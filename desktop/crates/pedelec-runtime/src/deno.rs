use pedelec_core::{
    error_codes, DenoExecutionIntent, DenoExecutionOwner, DenoExecutionTarget, DenoRunOutput,
    DenoRuntimeDispatcher, PedelecError,
};
use pedelec_shared::paths::path_for_external_use;
use std::collections::HashMap;
use std::ffi::OsString;
use std::fs;
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

#[path = "deno_process_tree.rs"]
pub(crate) mod process_tree;
use process_tree::ManagedChild;

pub const DEFAULT_DENO_EXECUTION_TIMEOUT: Duration = Duration::from_secs(60);
pub const DEFAULT_DENO_STDOUT_CAP_BYTES: usize = 1024 * 1024;
pub const DEFAULT_DENO_STDERR_CAP_BYTES: usize = 1024 * 1024;

/// Fixed Pedelec-owned limits for one Deno invocation.  The public command
/// contract intentionally has no way to override these values; the policy is
/// injectable only for deterministic Desktop/runtime tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DenoRuntimePolicy {
    pub execution_timeout: Duration,
    pub stdout_cap_bytes: usize,
    pub stderr_cap_bytes: usize,
}

impl Default for DenoRuntimePolicy {
    fn default() -> Self {
        Self {
            execution_timeout: DEFAULT_DENO_EXECUTION_TIMEOUT,
            stdout_cap_bytes: DEFAULT_DENO_STDOUT_CAP_BYTES,
            stderr_cap_bytes: DEFAULT_DENO_STDERR_CAP_BYTES,
        }
    }
}

#[derive(Debug)]
struct ActiveDenoRun {
    child: Mutex<Option<ManagedChild>>,
    cancel_requested: AtomicBool,
    cleanup_error: Mutex<Option<String>>,
}

#[derive(Debug)]
struct ActiveDenoRunEntry {
    execution_id: String,
    owner: DenoExecutionOwner,
    run: Arc<ActiveDenoRun>,
}

impl Drop for ActiveDenoRun {
    fn drop(&mut self) {
        if let Ok(mut child_slot) = self.child.lock() {
            if let Some(child) = child_slot.as_mut() {
                let _ = terminate_child(child);
            }
        }
    }
}

/// Managed Deno executable and the Deno-owned cache that belongs to it.
/// Both values are installed together so dispatch never sees a half-configured runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManagedDenoRuntime {
    pub executable_path: PathBuf,
    pub cache_dir: PathBuf,
}

impl ManagedDenoRuntime {
    /// Validates and creates `cache_dir` as a real directory. Does not touch a workspace.
    pub fn new(
        executable_path: impl Into<PathBuf>,
        cache_dir: impl Into<PathBuf>,
    ) -> Result<Self, PedelecError> {
        let runtime = Self {
            executable_path: executable_path.into(),
            cache_dir: cache_dir.into(),
        };
        ensure_managed_cache_directory(&runtime.cache_dir)?;
        Ok(runtime)
    }
}

#[derive(Debug)]
struct DenoRuntimeInner {
    runtime: Mutex<Option<ManagedDenoRuntime>>,
    policy: DenoRuntimePolicy,
    active_runs: Mutex<HashMap<String, ActiveDenoRunEntry>>,
    shutting_down: AtomicBool,
}

/// Desktop-owned raw-Deno process owner.  It has no dependency on the App
/// Tool broker and maintains one active child per Pedelec thread.
///
/// The owner starts unconfigured. Dispatch fails until [`Self::configure`]
/// installs the managed executable and cache together.
#[derive(Debug, Clone)]
pub struct DenoRuntimeOwner {
    inner: Arc<DenoRuntimeInner>,
}

impl DenoRuntimeOwner {
    pub fn new() -> Self {
        Self::with_policy(DenoRuntimePolicy::default())
    }

    pub fn with_policy(policy: DenoRuntimePolicy) -> Self {
        Self {
            inner: Arc::new(DenoRuntimeInner {
                runtime: Mutex::new(None),
                policy,
                active_runs: Mutex::new(HashMap::new()),
                shutting_down: AtomicBool::new(false),
            }),
        }
    }

    /// Installs the managed executable and cache as one runtime configuration.
    pub fn configure(&self, runtime: ManagedDenoRuntime) -> Result<(), PedelecError> {
        ensure_managed_cache_directory(&runtime.cache_dir)?;
        let mut slot = self.inner.runtime.lock().map_err(|_| {
            PedelecError::new(
                error_codes::DENO_RUNTIME_UNAVAILABLE,
                "Deno runtime configuration is unavailable",
            )
        })?;
        *slot = Some(runtime);
        Ok(())
    }

    fn managed_runtime(&self) -> Result<ManagedDenoRuntime, PedelecError> {
        self.inner
            .runtime
            .lock()
            .map_err(|_| {
                PedelecError::new(
                    error_codes::DENO_RUNTIME_UNAVAILABLE,
                    "Deno runtime configuration is unavailable",
                )
            })?
            .clone()
            .ok_or_else(|| {
                PedelecError::new(
                    error_codes::DENO_RUNTIME_UNAVAILABLE,
                    "Deno runtime is not configured",
                )
            })
    }

    pub fn active_run_count(&self) -> usize {
        self.inner
            .active_runs
            .lock()
            .map(|runs| runs.len())
            .unwrap_or_default()
    }

    pub fn is_thread_active(&self, thread_id: &str) -> bool {
        self.inner
            .active_runs
            .lock()
            .map(|runs| {
                runs.values().any(|entry| {
                    matches!(
                        &entry.owner,
                        DenoExecutionOwner::Thread { thread_id: owner_thread_id }
                            if owner_thread_id == thread_id
                    )
                })
            })
            .unwrap_or(false)
    }

    pub fn dispatch(&self, intent: DenoExecutionIntent) -> Result<DenoRunOutput, PedelecError> {
        self.dispatch_intent(intent)
    }

    /// Requests and waits for one thread's child to terminate.  The
    /// dispatcher remains the owner of the registry entry until its own
    /// terminal path has collected output and returned.
    pub fn cancel_thread(&self, thread_id: &str) {
        let run = self
            .inner
            .active_runs
            .lock()
            .ok()
            .map(|runs| {
                runs.values()
                    .filter_map(|entry| match &entry.owner {
                        DenoExecutionOwner::Thread {
                            thread_id: owner_thread_id,
                        } if owner_thread_id == thread_id => Some(Arc::clone(&entry.run)),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        for run in run {
            run.cancel_requested.store(true, Ordering::Release);
            let _ = terminate_active_child(&run);
        }
    }

    /// Stops every active child.  The owner is permanently closed after this
    /// call because it belongs to one Desktop application lifetime.
    pub fn shutdown_all(&self) -> Vec<String> {
        self.inner.shutting_down.store(true, Ordering::Release);
        let runs = self
            .inner
            .active_runs
            .lock()
            .map(|runs| {
                runs.values()
                    .map(|entry| (entry.execution_id.clone(), Arc::clone(&entry.run)))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let mut errors = Vec::new();
        for (_, run) in &runs {
            run.cancel_requested.store(true, Ordering::Release);
            if let Some(error) = terminate_active_child(run) {
                errors.push(error);
            }
        }

        if let Ok(mut active_runs) = self.inner.active_runs.lock() {
            for (execution_id, _) in runs {
                active_runs.remove(&execution_id);
            }
        }
        errors
    }

    fn dispatch_intent(&self, intent: DenoExecutionIntent) -> Result<DenoRunOutput, PedelecError> {
        let execution_id = execution_label(&intent);
        if intent.session_ended() {
            return Err(cancelled_error(
                &execution_id,
                Ok(CapturedOutput::default()),
            ));
        }
        let (registry_id, run) = self.reserve_run(&intent)?;
        let _registration = ActiveRunRegistration {
            owner: self.clone(),
            execution_id: registry_id,
            run: Arc::clone(&run),
        };

        if intent.session_ended() {
            return Err(cancelled_error(
                &execution_id,
                Ok(CapturedOutput::default()),
            ));
        }

        let runtime = self.managed_runtime()?;
        validate_executable_path(&runtime.executable_path, &execution_id)?;
        ensure_managed_cache_directory(&runtime.cache_dir)?;
        let prepared = PreparedDenoExecution::prepare(&intent)?;
        let command_args = build_deno_command_args(&prepared);

        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(deno_unavailable_error(
                &execution_id,
                &runtime.executable_path,
                "Deno runtime owner is shutting down",
            ));
        }

        let mut command = Command::new(&runtime.executable_path);
        command
            .args(command_args)
            .current_dir(prepared.workspace())
            .stdin(if prepared.stdin_source().is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if !prepared.runtime_full_access {
            // Do not inherit arbitrary host variables.  These are runtime
            // implementation values, not script-visible host configuration.
            // DENO_DIR is the managed runtime cache, not a script permission.
            command.env_clear();
        }
        command
            .env("DENO_DIR", path_for_external_use(&runtime.cache_dir))
            .env("DENO_NO_UPDATE_CHECK", "1")
            .env("NO_COLOR", "1");
        let spawn = || {
            ManagedChild::spawn(&mut command).map_err(|err| {
                PedelecError::with_details(
                    error_codes::DENO_PROCESS_SPAWN_FAILED,
                    "could not start the configured Deno runtime",
                    serde_json::json!({
                        "executionId": execution_id,
                        "executablePath": &runtime.executable_path,
                        "error": err.to_string(),
                    }),
                )
            })
        };
        let mut child = if prepared.runtime_full_access {
            intent
                .runtime_authorization
                .as_ref()
                .ok_or_else(|| {
                    PedelecError::new(
                        error_codes::INVALID_INPUT,
                        "Runtime authorization is absent",
                    )
                })?
                .while_active(spawn)?
        } else {
            let mut spawn = spawn;
            spawn()?
        };

        let child_stdin = if let Some(source) = prepared.stdin_source() {
            Some((
                child.stdin.take().ok_or_else(|| {
                    terminate_child_best_effort(&mut child);
                    PedelecError::with_details(
                        error_codes::DENO_PROCESS_IO_FAILED,
                        "Deno stdin pipe was not available",
                        serde_json::json!({ "executionId": execution_id }),
                    )
                })?,
                source.to_owned(),
            ))
        } else {
            None
        };
        let stdout = child.stdout.take().ok_or_else(|| {
            terminate_child_best_effort(&mut child);
            PedelecError::new(
                error_codes::DENO_PROCESS_IO_FAILED,
                "Deno stdout pipe was not available",
            )
        })?;
        let stderr = child.stderr.take().ok_or_else(|| {
            terminate_child_best_effort(&mut child);
            PedelecError::new(
                error_codes::DENO_PROCESS_IO_FAILED,
                "Deno stderr pipe was not available",
            )
        })?;

        let stdout_rx = spawn_capture(stdout, self.inner.policy.stdout_cap_bytes);
        let stderr_rx = spawn_capture(stderr, self.inner.policy.stderr_cap_bytes);
        let stdin_write_rx = child_stdin.map(|(mut stdin, source)| {
            let (tx, rx) = mpsc::channel();
            thread::spawn(move || {
                let result = stdin
                    .write_all(source.as_bytes())
                    .and_then(|_| stdin.flush())
                    .map_err(|error| error.to_string());
                drop(stdin);
                let _ = tx.send(result);
            });
            rx
        });
        {
            let mut child_slot = run.child.lock().map_err(|_| {
                terminate_child_best_effort(&mut child);
                PedelecError::new(
                    error_codes::DENO_PROCESS_IO_FAILED,
                    "Deno runtime child state was poisoned",
                )
            })?;
            *child_slot = Some(child);
        }

        if intent.session_ended() || run.cancel_requested.load(Ordering::Acquire) {
            let _ = terminate_active_child(&run);
        }

        let started_at = Instant::now();
        let timeout = if intent.timeout_ms == 0 {
            // Existing direct runtime callers may still rely on the injected
            // policy. Core-admitted production intents always carry a
            // positive per-execution timeout.
            self.inner.policy.execution_timeout
        } else {
            Duration::from_millis(intent.timeout_ms)
        };
        let exit_status = loop {
            if prepared.runtime_full_access && !runtime_authorization_active(&intent) {
                let _ = terminate_active_child(&run);
                let capture = collect_captures(stdout_rx, stderr_rx);
                return Err(with_cleanup_diagnostics(
                    cancelled_error(&execution_id, capture),
                    &run,
                ));
            }
            if intent.session_ended() || run.cancel_requested.load(Ordering::Acquire) {
                let _ = terminate_active_child(&run);
                let capture = collect_captures(stdout_rx, stderr_rx);
                return Err(with_cleanup_diagnostics(
                    cancelled_error(&execution_id, capture),
                    &run,
                ));
            }
            if self.inner.shutting_down.load(Ordering::Acquire) {
                let _ = terminate_active_child(&run);
                let capture = collect_captures(stdout_rx, stderr_rx);
                return Err(with_cleanup_diagnostics(
                    cancelled_error(&execution_id, capture),
                    &run,
                ));
            }

            let status = {
                let mut child_slot = run.child.lock().map_err(|_| {
                    PedelecError::new(
                        error_codes::DENO_PROCESS_IO_FAILED,
                        "Deno runtime child state was poisoned",
                    )
                })?;
                match child_slot.as_mut() {
                    Some(child) => child.try_wait().map_err(|err| {
                        PedelecError::with_details(
                            error_codes::DENO_PROCESS_IO_FAILED,
                            "could not poll the Deno runtime process",
                            serde_json::json!({ "error": err.to_string() }),
                        )
                    })?,
                    None => None,
                }
            };

            if let Some(status) = status {
                break status;
            }

            if started_at.elapsed() >= timeout {
                let _ = terminate_active_child(&run);
                let capture = collect_captures(stdout_rx, stderr_rx);
                return Err(with_cleanup_diagnostics(
                    timeout_error(&execution_id, capture),
                    &run,
                ));
            }
            thread::sleep(Duration::from_millis(10));
        };

        // Even a successful parent may leave descendants holding output pipes.
        // End the run's container before collecting stdin/stdout/stderr.
        if let Some(error) = terminate_active_child(&run) {
            return Err(PedelecError::with_details(
                error_codes::DENO_PROCESS_IO_FAILED,
                "could not clean up Deno process tree",
                serde_json::json!({ "executionId": execution_id, "processTreeCleanupError": error }),
            ));
        }
        if let Some(stdin_write_rx) = stdin_write_rx {
            match stdin_write_rx.recv_timeout(Duration::from_secs(1)) {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    return Err(PedelecError::with_details(
                        error_codes::DENO_PROCESS_IO_FAILED,
                        "could not write Deno source to process stdin",
                        serde_json::json!({ "executionId": execution_id, "error": error }),
                    ));
                }
                Err(error) => {
                    return Err(PedelecError::with_details(
                        error_codes::DENO_PROCESS_IO_FAILED,
                        "could not observe Deno stdin writer completion",
                        serde_json::json!({ "executionId": execution_id, "error": error.to_string() }),
                    ));
                }
            }
        }

        let capture = collect_captures(stdout_rx, stderr_rx).map_err(|error| {
            PedelecError::with_details(
                error_codes::DENO_PROCESS_IO_FAILED,
                "could not collect Deno process output",
                serde_json::json!({ "executionId": execution_id, "error": error }),
            )
        })?;

        Ok(DenoRunOutput {
            exit_code: exit_status.code().unwrap_or(-1),
            stdout: capture.stdout,
            stderr: capture.stderr,
            stdout_truncated: capture.stdout_truncated,
            stderr_truncated: capture.stderr_truncated,
        })
    }

    fn reserve_run(
        &self,
        intent: &DenoExecutionIntent,
    ) -> Result<(String, Arc<ActiveDenoRun>), PedelecError> {
        if self.inner.shutting_down.load(Ordering::Acquire) {
            return Err(PedelecError::new(
                error_codes::DENO_RUNTIME_UNAVAILABLE,
                "Deno runtime owner is shutting down",
            ));
        }
        let mut active_runs = self.inner.active_runs.lock().map_err(|_| {
            PedelecError::new(
                error_codes::DENO_PROCESS_IO_FAILED,
                "Deno active-run registry was poisoned",
            )
        })?;
        if let DenoExecutionOwner::Thread { thread_id } = &intent.owner {
            if active_runs.values().any(|entry| {
                matches!(
                    &entry.owner,
                    DenoExecutionOwner::Thread { thread_id: owner_thread_id }
                        if owner_thread_id == thread_id
                )
            }) {
                return Err(PedelecError::with_details(
                    error_codes::DENO_EXECUTION_BUSY,
                    "a Deno execution is already active for this thread",
                    serde_json::json!({ "threadId": thread_id }),
                ));
            }
        }
        let run = Arc::new(ActiveDenoRun {
            child: Mutex::new(None),
            cancel_requested: AtomicBool::new(false),
            cleanup_error: Mutex::new(None),
        });
        let execution_id = format!("deno_{}", Uuid::new_v4().simple());
        active_runs.insert(
            execution_id.clone(),
            ActiveDenoRunEntry {
                execution_id: execution_id.clone(),
                owner: intent.owner.clone(),
                run: Arc::clone(&run),
            },
        );
        Ok((execution_id, run))
    }
}

impl DenoRuntimeDispatcher for DenoRuntimeOwner {
    fn dispatch(&self, intent: DenoExecutionIntent) -> Result<DenoRunOutput, PedelecError> {
        self.dispatch_intent(intent)
    }

    fn cancel_thread(&self, thread_id: &str) {
        self.cancel_thread(thread_id);
    }

    fn shutdown(&self) {
        let _ = self.shutdown_all();
    }
}

struct ActiveRunRegistration {
    owner: DenoRuntimeOwner,
    execution_id: String,
    run: Arc<ActiveDenoRun>,
}

impl Drop for ActiveRunRegistration {
    fn drop(&mut self) {
        if let Ok(mut active_runs) = self.owner.inner.active_runs.lock() {
            if active_runs
                .get(&self.execution_id)
                .is_some_and(|active| Arc::ptr_eq(&active.run, &self.run))
            {
                active_runs.remove(&self.execution_id);
            }
        }
    }
}

fn execution_label(intent: &DenoExecutionIntent) -> String {
    match &intent.owner {
        DenoExecutionOwner::Thread { thread_id } => thread_id.clone(),
        DenoExecutionOwner::Workspace {
            workspace_id,
            run_id,
        } => format!("workspace:{workspace_id}/{run_id}"),
    }
}

/// One Deno execution resolved to a single canonical workspace root.
///
/// Filesystem permission flags, process cwd, the executed entrypoint, and a
/// thread import map are derived from `workspace`, so no two aliases of the
/// same directory (for example macOS `/var` versus `/private/var`) can be
/// mixed inside one invocation. The Deno-owned cache is not part of this
/// value; it belongs to the managed runtime.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PreparedDenoTarget {
    WorkspaceFile(PathBuf),
    StdinSource(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedDenoExecution {
    runtime_full_access: bool,
    workspace: PathBuf,
    target: PreparedDenoTarget,
    import_map_path: Option<PathBuf>,
    args: Vec<String>,
}

impl PreparedDenoExecution {
    /// Resolves the canonical workspace root once and validates every other
    /// path against it.  Caller-provided script arguments are carried through
    /// unchanged; they only ever become script arguments.
    pub fn prepare(intent: &DenoExecutionIntent) -> Result<Self, PedelecError> {
        let runtime_full_access = intent.runtime_full_access;
        if runtime_full_access && !runtime_authorization_active(intent) {
            return Err(PedelecError::new(
                error_codes::INVALID_INPUT,
                "Runtime Full Access authorization is absent or revoked",
            ));
        }
        let workspace = canonical_execution_path(&intent.workspace_path, "Deno workspace")?;
        if !workspace.is_dir() {
            return Err(PedelecError::with_details(
                error_codes::DENO_RUNTIME_UNAVAILABLE,
                "the Deno workspace is not a directory",
                serde_json::json!({ "path": path_for_external_use(&workspace) }),
            ));
        }

        let target = match &intent.target {
            DenoExecutionTarget::WorkspaceFile { entrypoint } => {
                let entrypoint = canonical_execution_path(entrypoint, "Deno entrypoint")?;
                if !entrypoint.starts_with(&workspace) {
                    return Err(PedelecError::with_details(
                        error_codes::DENO_ENTRYPOINT_INVALID,
                        "Deno entrypoint resolves outside the canonical workspace",
                        serde_json::json!({
                            "threadId": intent.thread_id,
                            "path": path_for_external_use(&entrypoint),
                            "workspacePath": path_for_external_use(&workspace),
                        }),
                    ));
                }
                if !entrypoint.is_file() {
                    return Err(PedelecError::with_details(
                        error_codes::DENO_ENTRYPOINT_INVALID,
                        "Deno entrypoint must resolve to a regular file",
                        serde_json::json!({
                            "threadId": intent.thread_id,
                            "path": path_for_external_use(&entrypoint),
                        }),
                    ));
                }
                PreparedDenoTarget::WorkspaceFile(entrypoint)
            }
            DenoExecutionTarget::StdinSource { source } => {
                PreparedDenoTarget::StdinSource(source.clone())
            }
        };

        let import_map_path = match &intent.owner {
            DenoExecutionOwner::Workspace { run_id, .. } => intent
                .import_map_path
                .as_deref()
                .map(|path| prepare_workspace_import_map_path(path, &workspace, run_id))
                .transpose()?,
            DenoExecutionOwner::Thread { .. } => intent
                .import_map_path
                .as_deref()
                .map(|path| prepare_import_map_path(path, &workspace, &intent.thread_id))
                .transpose()?,
        };
        Ok(Self {
            runtime_full_access,
            workspace,
            target,
            import_map_path,
            args: intent.args.clone(),
        })
    }

    /// The single canonical workspace root backing this execution.
    pub fn workspace(&self) -> &Path {
        &self.workspace
    }

    /// The canonical file entrypoint when this is a file-backed execution.
    pub fn entrypoint(&self) -> Option<&Path> {
        match &self.target {
            PreparedDenoTarget::WorkspaceFile(entrypoint) => Some(entrypoint.as_path()),
            PreparedDenoTarget::StdinSource(_) => None,
        }
    }

    pub fn stdin_source(&self) -> Option<&str> {
        match &self.target {
            PreparedDenoTarget::WorkspaceFile(_) => None,
            PreparedDenoTarget::StdinSource(source) => Some(source.as_str()),
        }
    }

    /// The canonical Core-owned import map, when this execution belongs to a
    /// thread with registered Deno Modules.
    pub fn import_map_path(&self) -> Option<&Path> {
        self.import_map_path.as_deref()
    }
}

/// Builds the only raw-Deno argv accepted by the Desktop owner.  The first
/// `--` ends Deno option parsing before the authoritative script path; every
/// caller-provided argument is appended after the script path and therefore
/// cannot become a permission/runtime option.
pub fn build_deno_command_args(prepared: &PreparedDenoExecution) -> Vec<OsString> {
    let workspace = path_for_external_use(prepared.workspace());
    let mut args = vec![
        OsString::from("run"),
        OsString::from("--no-prompt"),
        OsString::from("--no-config"),
    ];
    if prepared.runtime_full_access {
        args.push(OsString::from("--allow-all"));
        // Avoid implicit workspace node_modules/lockfile mutations while still
        // allowing remote and npm resolution through the managed DENO_DIR.
        args.push(OsString::from("--node-modules-dir=none"));
        args.push(OsString::from("--no-lock"));
    } else {
        args.extend(["--no-remote", "--cached-only", "--no-npm"].map(OsString::from));
    }
    if let Some(import_map_path) = prepared.import_map_path() {
        args.push(OsString::from(format!(
            "--import-map={}",
            path_for_external_use(import_map_path)
        )));
    }
    if !prepared.runtime_full_access {
        args.extend([
            OsString::from(format!("--allow-read={workspace}")),
            OsString::from(format!("--allow-write={workspace}")),
            OsString::from("--deny-net"),
            OsString::from("--deny-env"),
            OsString::from("--deny-run"),
            OsString::from("--deny-ffi"),
            OsString::from("--deny-sys"),
        ]);
    }
    args.push(OsString::from("--"));
    match &prepared.target {
        PreparedDenoTarget::WorkspaceFile(entrypoint) => {
            args.push(entrypoint.as_os_str().to_os_string());
        }
        PreparedDenoTarget::StdinSource(_) => args.push(OsString::from("-")),
    }
    args.extend(prepared.args.iter().cloned().map(OsString::from));
    args
}

fn runtime_authorization_active(intent: &DenoExecutionIntent) -> bool {
    intent
        .runtime_authorization
        .as_ref()
        .is_some_and(|authorization| authorization.is_active())
}

/// Workspace runs may only use the map created for their own Core run,
/// inside the private per-origin scope. Never fall back to a Thread map.
fn prepare_workspace_import_map_path(
    path: &Path,
    workspace: &Path,
    run_id: &str,
) -> Result<PathBuf, PedelecError> {
    let invalid = || {
        PedelecError::with_details(
            error_codes::DENO_IMPORT_MAP_INVALID,
            "Deno Workspace import map does not belong to this run",
            serde_json::json!({ "runId": run_id }),
        )
    };
    // Core may supply a Windows canonical verbatim (\\\\?\\) path while
    // workspace was normalized for Deno. Normalize only the prefix, not the
    // path components: traversal and alternate owners still fail closed.
    let normalized_path = PathBuf::from(path_for_external_use(path));
    if !valid_workspace_import_map_layout(&normalized_path, workspace, run_id) {
        return Err(invalid());
    }
    let canonical = prepare_import_map_path(&normalized_path, workspace, "")?;
    if !valid_workspace_import_map_layout(&canonical, workspace, run_id) {
        return Err(invalid());
    }
    Ok(canonical)
}

fn valid_workspace_import_map_layout(path: &Path, workspace: &Path, run_id: &str) -> bool {
    let Some(run_suffix) = run_id.strip_prefix("wr_") else {
        return false;
    };
    if run_suffix.len() != 32 || !run_suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return false;
    }
    let Ok(relative) = path.strip_prefix(workspace) else {
        return false;
    };
    let Some(parts) = relative
        .components()
        .map(|component| match component {
            Component::Normal(name) => name.to_str(),
            _ => None,
        })
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    match parts.as_slice() {
        [".pedelec-runtime", "deno", "workspace", scope, "runs", run, "import-map.json"] => {
            scope.strip_prefix("scope_").is_some_and(|suffix| {
                suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
            }) && *run == run_id
        }
        _ => false,
    }
}

fn prepare_import_map_path(
    path: &Path,
    workspace: &Path,
    thread_id: &str,
) -> Result<PathBuf, PedelecError> {
    let invalid = |message: &'static str, detail: Option<String>| {
        let mut details = serde_json::Map::new();
        details.insert("threadId".into(), serde_json::json!(thread_id));
        if let Some(detail) = detail {
            details.insert("error".into(), serde_json::json!(detail));
        }
        PedelecError::with_details(
            error_codes::DENO_IMPORT_MAP_INVALID,
            message,
            serde_json::Value::Object(details),
        )
    };

    let metadata = fs::symlink_metadata(path).map_err(|error| {
        invalid(
            "Deno import map does not exist or could not be inspected",
            Some(error.to_string()),
        )
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(invalid(
            "Deno import map must be a regular file",
            Some("symbolic links and non-file entries are not accepted".into()),
        ));
    }
    if path_has_symlink_component(path, workspace) {
        return Err(invalid(
            "Deno import map path contains a symbolic-link component",
            None,
        ));
    }

    let canonical = path.canonicalize().map_err(|error| {
        invalid(
            "Deno import map could not be canonicalized",
            Some(error.to_string()),
        )
    })?;
    let canonical = PathBuf::from(path_for_external_use(&canonical));
    if !canonical.starts_with(workspace) {
        return Err(invalid(
            "Deno import map resolves outside the canonical workspace",
            None,
        ));
    }
    Ok(PathBuf::from(path_for_external_use(&canonical)))
}

/// Checks the original path spelling for symlinked components.  The Core
/// path is already authoritative, but this second runtime-owned check keeps a
/// directly constructed `DenoExecutionIntent` from widening the trust root.
fn path_has_symlink_component(path: &Path, workspace: &Path) -> bool {
    let Ok(relative) = path.strip_prefix(workspace) else {
        return false;
    };
    let mut current = workspace.to_path_buf();
    for component in relative.components() {
        let Component::Normal(part) = component else {
            return true;
        };
        current.push(part);
        let Ok(metadata) = fs::symlink_metadata(&current) else {
            return true;
        };
        if metadata.file_type().is_symlink() {
            return true;
        }
    }
    false
}

/// Canonicalizes one execution path and returns it in the form Deno itself
/// reports for that file.  On Windows `canonicalize` yields a verbatim
/// `\\?\` path, which would not match the plain-drive paths Deno compares
/// permission prefixes against, so the verbatim prefix is removed again.
fn canonical_execution_path(path: &Path, label: &str) -> Result<PathBuf, PedelecError> {
    let canonical = path.canonicalize().map_err(|err| {
        PedelecError::with_details(
            error_codes::DENO_RUNTIME_UNAVAILABLE,
            format!("cannot canonicalize the {label}"),
            serde_json::json!({
                "path": path_for_external_use(path),
                "error": err.to_string(),
            }),
        )
    })?;
    Ok(PathBuf::from(path_for_external_use(&canonical)))
}

fn validate_executable_path(path: &Path, thread_id: &str) -> Result<(), PedelecError> {
    if !path.is_absolute() || !path.is_file() {
        return Err(deno_unavailable_error(
            thread_id,
            path,
            "configured Deno executable is unavailable",
        ));
    }
    Ok(())
}

fn is_link_or_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_type().is_symlink()
            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn ensure_managed_cache_directory(path: &Path) -> Result<(), PedelecError> {
    if !path.is_absolute() {
        return Err(PedelecError::with_details(
            error_codes::DENO_RUNTIME_UNAVAILABLE,
            "managed Deno cache directory must be an absolute path",
            serde_json::json!({ "path": path }),
        ));
    }
    ensure_owned_directory(path, "managed Deno cache directory")
}

/// Creates a real directory and rejects a symlink or reparse-point root.
/// This does not require the directory to live inside a workspace.
fn ensure_owned_directory(path: &Path, label: &str) -> Result<(), PedelecError> {
    let invalid = |reason: &str| {
        PedelecError::with_details(
            error_codes::DENO_RUNTIME_UNAVAILABLE,
            format!("{label} is not a safe directory"),
            serde_json::json!({ "path": path, "reason": reason }),
        )
    };

    match fs::symlink_metadata(path) {
        Ok(metadata) if is_link_or_reparse(&metadata) => {
            return Err(invalid(
                "symbolic links and reparse points are not accepted",
            ));
        }
        Ok(metadata) if !metadata.is_dir() => {
            return Err(invalid("path is not a directory"));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(|error| {
                PedelecError::with_details(
                    error_codes::DENO_RUNTIME_UNAVAILABLE,
                    format!("cannot create {label}"),
                    serde_json::json!({ "path": path, "error": error.to_string() }),
                )
            })?;
            let metadata = fs::symlink_metadata(path).map_err(|error| {
                PedelecError::with_details(
                    error_codes::DENO_RUNTIME_UNAVAILABLE,
                    format!("cannot inspect {label}"),
                    serde_json::json!({ "path": path, "error": error.to_string() }),
                )
            })?;
            if is_link_or_reparse(&metadata) || !metadata.is_dir() {
                return Err(invalid("path changed to a non-directory entry"));
            }
        }
        Err(error) => {
            return Err(PedelecError::with_details(
                error_codes::DENO_RUNTIME_UNAVAILABLE,
                format!("cannot inspect {label}"),
                serde_json::json!({ "path": path, "error": error.to_string() }),
            ));
        }
    }
    Ok(())
}

fn deno_unavailable_error(
    thread_id: &str,
    executable_path: &Path,
    message: &'static str,
) -> PedelecError {
    PedelecError::with_details(
        error_codes::DENO_RUNTIME_UNAVAILABLE,
        message,
        serde_json::json!({
            "threadId": thread_id,
            "executablePath": executable_path,
        }),
    )
}

#[derive(Debug, Default)]
struct CapturedOutput {
    stdout: String,
    stderr: String,
    stdout_truncated: bool,
    stderr_truncated: bool,
}

#[derive(Debug)]
struct CapturedStream {
    bytes: Vec<u8>,
    truncated: bool,
}

fn spawn_capture<R>(mut reader: R, cap: usize) -> Receiver<io::Result<CapturedStream>>
where
    R: Read + Send + 'static,
{
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut bytes = Vec::with_capacity(cap.min(64 * 1024));
        let mut truncated = false;
        let mut buffer = [0u8; 16 * 1024];
        let result = loop {
            match reader.read(&mut buffer) {
                Ok(0) => break Ok(CapturedStream { bytes, truncated }),
                Ok(read) => {
                    if bytes.len() < cap {
                        let remaining = cap - bytes.len();
                        let retained = read.min(remaining);
                        bytes.extend_from_slice(&buffer[..retained]);
                        if retained < read {
                            truncated = true;
                        }
                    } else {
                        truncated = true;
                    }
                }
                Err(error) => break Err(error),
            }
        };
        let _ = tx.send(result);
    });
    rx
}

fn collect_captures(
    stdout_rx: Receiver<io::Result<CapturedStream>>,
    stderr_rx: Receiver<io::Result<CapturedStream>>,
) -> Result<CapturedOutput, String> {
    const CAPTURE_COMPLETION_GRACE: Duration = Duration::from_secs(1);
    let stdout = stdout_rx
        .recv_timeout(CAPTURE_COMPLETION_GRACE)
        .map_err(|_| "stdout capture thread did not finish".to_string())?
        .map_err(|err| err.to_string())?;
    let stderr = stderr_rx
        .recv_timeout(CAPTURE_COMPLETION_GRACE)
        .map_err(|_| "stderr capture thread did not finish".to_string())?
        .map_err(|err| err.to_string())?;
    Ok(CapturedOutput {
        stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
    })
}

fn timeout_error(thread_id: &str, capture: Result<CapturedOutput, String>) -> PedelecError {
    let mut details = serde_json::json!({ "threadId": thread_id });
    if let Err(error) = &capture {
        details["captureError"] = serde_json::json!(error);
    }
    if let Ok(capture) = capture {
        details["stdout"] = serde_json::json!(capture.stdout);
        details["stderr"] = serde_json::json!(capture.stderr);
        details["stdoutTruncated"] = serde_json::json!(capture.stdout_truncated);
        details["stderrTruncated"] = serde_json::json!(capture.stderr_truncated);
    }
    PedelecError::with_details(
        error_codes::DENO_EXECUTION_TIMEOUT,
        "Deno execution timed out",
        details,
    )
}

fn cancelled_error(thread_id: &str, capture: Result<CapturedOutput, String>) -> PedelecError {
    let mut details = serde_json::json!({ "threadId": thread_id });
    if let Err(error) = &capture {
        details["captureError"] = serde_json::json!(error);
    }
    if let Ok(capture) = capture {
        details["stdout"] = serde_json::json!(capture.stdout);
        details["stderr"] = serde_json::json!(capture.stderr);
        details["stdoutTruncated"] = serde_json::json!(capture.stdout_truncated);
        details["stderrTruncated"] = serde_json::json!(capture.stderr_truncated);
    }
    PedelecError::with_details(
        error_codes::DENO_EXECUTION_CANCELLED,
        "Deno execution was cancelled",
        details,
    )
}

fn with_cleanup_diagnostics(mut error: PedelecError, run: &ActiveDenoRun) -> PedelecError {
    let cleanup = run
        .cleanup_error
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(cleanup) = cleanup.as_ref() {
        let details = error.details.get_or_insert_with(|| serde_json::json!({}));
        details["processTreeCleanupError"] = serde_json::json!(cleanup);
    }
    error
}

fn terminate_active_child(run: &ActiveDenoRun) -> Option<String> {
    // Publish diagnostics while still holding the child lock, so concurrent
    // cancel/dispatch cleanup cannot observe success before a prior failure.
    let mut child_slot = run.child.lock();
    let result = match &mut child_slot {
        Ok(slot) => slot
            .as_mut()
            .and_then(|child| terminate_child(child).err())
            .map(|error| error.to_string()),
        Err(_) => {
            Some("Deno child state poisoned; process-tree cleanup could not be confirmed".into())
        }
    };
    let mut saved = run
        .cleanup_error
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if result.is_some() {
        *saved = result;
    }
    saved.clone()
}

fn terminate_child_best_effort(child: &mut ManagedChild) {
    let _ = terminate_child(child);
}

fn terminate_child(child: &mut ManagedChild) -> io::Result<ExitStatus> {
    child.terminate()
}

#[cfg(test)]
mod tests {
    use super::*;
    use pedelec_core::{DenoExecutionIntent, DenoExecutionTarget};
    use std::fs;
    use std::sync::mpsc;

    /// Every intent used here points at a real entrypoint because the runtime
    /// resolves and contains the script before spawning Deno.
    fn intent(workspace: &Path, entrypoint: &str, args: Vec<String>) -> DenoExecutionIntent {
        let entrypoint_path = workspace.join(entrypoint);
        if !entrypoint_path.exists() {
            if let Some(parent) = entrypoint_path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(&entrypoint_path, "// test entrypoint\n").unwrap();
        }
        DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: workspace.to_path_buf(),
            target: DenoExecutionTarget::WorkspaceFile {
                entrypoint: entrypoint_path,
            },
            args,
            timeout_ms: 0,
            import_map_path: None,
        }
    }

    fn stdin_intent(workspace: &Path, source: &str, args: Vec<String>) -> DenoExecutionIntent {
        DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: workspace.to_path_buf(),
            target: DenoExecutionTarget::StdinSource {
                source: source.into(),
            },
            args,
            timeout_ms: 0,
            import_map_path: None,
        }
    }

    fn prepared(workspace: &Path, entrypoint: &str, args: Vec<String>) -> PreparedDenoExecution {
        PreparedDenoExecution::prepare(&intent(workspace, entrypoint, args)).unwrap()
    }

    fn canonical(path: &Path) -> PathBuf {
        PathBuf::from(path_for_external_use(&path.canonicalize().unwrap()))
    }

    fn configured_owner(
        executable: impl Into<PathBuf>,
        cache_dir: impl Into<PathBuf>,
        policy: DenoRuntimePolicy,
    ) -> DenoRuntimeOwner {
        let owner = DenoRuntimeOwner::with_policy(policy);
        owner
            .configure(ManagedDenoRuntime {
                executable_path: executable.into(),
                cache_dir: cache_dir.into(),
            })
            .unwrap();
        owner
    }

    fn permission_value(args: &[OsString], flag: &str) -> String {
        args.iter()
            .find_map(|arg| {
                arg.to_string_lossy()
                    .strip_prefix(&format!("{flag}="))
                    .map(str::to_string)
            })
            .unwrap_or_else(|| panic!("missing {flag}"))
    }

    #[test]
    fn command_args_put_caller_values_after_the_runtime_separator() {
        let temp = tempfile::tempdir().unwrap();
        let args = build_deno_command_args(&prepared(
            temp.path(),
            "script.ts",
            vec!["--allow-net".into(), "value".into()],
        ));
        let separator = args.iter().position(|arg| arg == "--").unwrap();
        assert!(args[..separator].iter().all(|arg| arg != "--allow-net"));
        assert_eq!(
            args[separator + 1],
            canonical(&temp.path().join("script.ts")).as_os_str()
        );
        assert_eq!(args[separator + 2], "--allow-net");
        for fixed_flag in [
            "--no-prompt",
            "--no-config",
            "--no-remote",
            "--cached-only",
            "--no-npm",
            "--deny-net",
            "--deny-env",
            "--deny-run",
            "--deny-ffi",
            "--deny-sys",
        ] {
            assert!(
                args[..separator].iter().any(|arg| arg == fixed_flag),
                "missing fixed flag: {fixed_flag}"
            );
        }
        assert!(args
            .iter()
            .all(|arg| !arg.to_string_lossy().starts_with("--import-map=")));
    }

    #[test]
    fn stdin_command_args_use_literal_dash_after_the_runtime_separator() {
        let temp = tempfile::tempdir().unwrap();
        let prepared = PreparedDenoExecution::prepare(&stdin_intent(
            temp.path(),
            "console.log('stdin')",
            vec!["arg1".into(), "--allow-net".into()],
        ))
        .unwrap();
        let args = build_deno_command_args(&prepared);
        let separator = args.iter().position(|arg| arg == "--").unwrap();

        assert_eq!(args[separator + 1], "-");
        assert_eq!(args[separator + 2], "arg1");
        assert_eq!(args[separator + 3], "--allow-net");
        assert_eq!(prepared.stdin_source(), Some("console.log('stdin')"));
        assert_eq!(prepared.entrypoint(), None);
        for fixed_flag in [
            "--no-prompt",
            "--no-config",
            "--no-remote",
            "--cached-only",
            "--no-npm",
            "--deny-net",
            "--deny-env",
            "--deny-run",
            "--deny-ffi",
            "--deny-sys",
        ] {
            assert!(args[..separator].iter().any(|arg| arg == fixed_flag));
        }
    }

    #[test]
    fn module_execution_adds_only_the_core_owned_import_map_flag() {
        let temp = tempfile::tempdir().unwrap();
        let map_path = temp
            .path()
            .join(".pedelec-runtime/deno/threads/thread-deno-test/import-map.json");
        fs::create_dir_all(map_path.parent().unwrap()).unwrap();
        fs::write(&map_path, "{\"imports\":{}}").unwrap();
        let mut run_intent = intent(temp.path(), "script.ts", vec!["--allow-net".into()]);
        run_intent.import_map_path = Some(map_path.clone());

        let prepared = PreparedDenoExecution::prepare(&run_intent).unwrap();
        assert_eq!(
            prepared.import_map_path(),
            Some(canonical(&map_path).as_path())
        );
        let args = build_deno_command_args(&prepared);
        let separator = args.iter().position(|arg| arg == "--").unwrap();
        let import_map_flag = format!(
            "--import-map={}",
            path_for_external_use(&map_path.canonicalize().unwrap())
        );
        assert_eq!(
            args[..separator]
                .iter()
                .filter(|arg| arg.to_string_lossy().starts_with("--import-map="))
                .count(),
            1
        );
        assert!(args[..separator]
            .iter()
            .any(|arg| arg.to_string_lossy() == import_map_flag));
        assert!(
            args[..separator]
                .iter()
                .position(|arg| arg.to_string_lossy().starts_with("--import-map="))
                .unwrap()
                < args[..separator]
                    .iter()
                    .position(|arg| arg.to_string_lossy().starts_with("--allow-read="))
                    .unwrap()
        );
        assert_eq!(args[separator + 2], "--allow-net");
    }

    #[test]
    fn import_map_outside_workspace_is_rejected_before_execution() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let outside = temp.path().join("outside-import-map.json");
        fs::write(&outside, "{\"imports\":{}}").unwrap();
        let mut run_intent = intent(&workspace, "script.ts", Vec::new());
        run_intent.import_map_path = Some(outside);

        let error = PreparedDenoExecution::prepare(&run_intent).unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
    }

    #[cfg(unix)]
    #[test]
    fn import_map_symlink_is_rejected_before_execution() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let target = workspace.join("real-import-map.json");
        fs::write(&target, "{\"imports\":{}}").unwrap();
        let link = workspace.join("import-map.json");
        symlink(&target, &link).unwrap();
        let mut run_intent = intent(&workspace, "script.ts", Vec::new());
        run_intent.import_map_path = Some(link);

        let error = PreparedDenoExecution::prepare(&run_intent).unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
    }

    #[test]
    fn output_capture_is_bounded_and_marks_truncation() {
        let (tx, rx) = mpsc::channel();
        tx.send(Ok(CapturedStream {
            bytes: b"012345".to_vec(),
            truncated: true,
        }))
        .unwrap();
        let (stderr_tx, stderr_rx) = mpsc::channel();
        stderr_tx
            .send(Ok(CapturedStream {
                bytes: b"err".to_vec(),
                truncated: false,
            }))
            .unwrap();
        let output = collect_captures(rx, stderr_rx).unwrap();
        assert_eq!(output.stdout, "012345");
        assert!(output.stdout_truncated);
        assert_eq!(output.stderr, "err");
    }

    #[test]
    fn owner_reports_missing_executable_as_runtime_unavailable() {
        let temp = tempfile::tempdir().unwrap();
        let owner = configured_owner(
            temp.path().join("missing-deno"),
            temp.path().join("managed-cache"),
            DenoRuntimePolicy::default(),
        );
        let error = owner
            .dispatch_intent(intent(temp.path(), "script.ts", Vec::new()))
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn fake_executable_captures_output_and_uses_workspace_cwd() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fake-deno.sh");
        fs::write(
            &script,
            "#!/bin/sh\nprintf 'cwd=%s\\n' \"$PWD\"\nprintf 'args=%s\\n' \"$*\"\nprintf 'stderr\\n' >&2\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(2),
                stdout_cap_bytes: 4096,
                stderr_cap_bytes: 4096,
            },
        );
        let output = owner
            .dispatch_intent(intent(
                temp.path(),
                "script.ts",
                vec!["--allow-net".into(), "hello".into()],
            ))
            .unwrap();
        assert_eq!(output.exit_code, 0);
        assert!(output
            .stdout
            .contains(&canonical(temp.path()).to_string_lossy().into_owned()));
        assert!(output.stdout.contains("--allow-net"));
        assert!(output.stderr.contains("stderr"));
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn fake_executable_receives_stdin_source_and_eof() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fake-deno-stdin.sh");
        fs::write(
            &script,
            "#!/bin/sh\ninput=$(cat)\nprintf 'stdin=%s\\n' \"$input\"\nprintf 'args=%s\\n' \"$*\"\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(2),
                stdout_cap_bytes: 4096,
                stderr_cap_bytes: 4096,
            },
        );

        let output = owner
            .dispatch_intent(stdin_intent(
                temp.path(),
                "console.log('stdin-delivered')",
                vec!["arg1".into()],
            ))
            .unwrap();
        assert_eq!(output.exit_code, 0);
        assert!(output.stdout.contains("console.log('stdin-delivered')"));
        assert!(output.stdout.contains("-- - arg1"));
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn fake_executable_returns_non_zero_exit_and_bounded_streams() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fake-deno-output.sh");
        fs::write(
            &script,
            "#!/bin/sh\nprintf '0123456789'\nprintf 'abcdefghij' >&2\nexit 7\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(2),
                stdout_cap_bytes: 5,
                stderr_cap_bytes: 5,
            },
        );

        let output = owner
            .dispatch_intent(intent(temp.path(), "script.ts", Vec::new()))
            .unwrap();
        assert_eq!(output.exit_code, 7);
        assert_eq!(output.stdout, "01234");
        assert_eq!(output.stderr, "abcde");
        assert!(output.stdout_truncated);
        assert!(output.stderr_truncated);
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn spawn_failure_releases_the_active_run_registry() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("not-executable-deno");
        fs::write(&script, "#!/bin/sh\nexit 0\n").unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(2),
                stdout_cap_bytes: 1024,
                stderr_cap_bytes: 1024,
            },
        );

        let error = owner
            .dispatch_intent(intent(temp.path(), "script.ts", Vec::new()))
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_PROCESS_SPAWN_FAILED);
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn timeout_and_cancel_release_the_registry() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("sleep-deno.sh");
        fs::write(&script, "#!/bin/sh\nsleep 5\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_millis(100),
                stdout_cap_bytes: 1024,
                stderr_cap_bytes: 1024,
            },
        );
        let error = owner
            .dispatch_intent(stdin_intent(
                temp.path(),
                "console.log('timeout')",
                Vec::new(),
            ))
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_EXECUTION_TIMEOUT);
        assert_eq!(owner.active_run_count(), 0);

        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(5),
                stdout_cap_bytes: 1024,
                stderr_cap_bytes: 1024,
            },
        );
        let thread_owner = owner.clone();
        let workspace = temp.path().to_path_buf();
        let handle = thread::spawn(move || {
            thread_owner.dispatch_intent(stdin_intent(
                &workspace,
                "console.log('cancel')",
                Vec::new(),
            ))
        });
        for _ in 0..100 {
            if owner.is_thread_active("thread-deno-test") {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        let busy = owner
            .dispatch_intent(intent(temp.path(), "script.ts", Vec::new()))
            .unwrap_err();
        assert_eq!(busy.code, error_codes::DENO_EXECUTION_BUSY);
        owner.cancel_thread("thread-deno-test");
        let error = handle.join().unwrap().unwrap_err();
        assert_eq!(error.code, error_codes::DENO_EXECUTION_CANCELLED);
        assert_eq!(owner.active_run_count(), 0);

        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(5),
                stdout_cap_bytes: 1024,
                stderr_cap_bytes: 1024,
            },
        );
        let shutdown_owner = owner.clone();
        let workspace = temp.path().to_path_buf();
        let handle = thread::spawn(move || {
            shutdown_owner.dispatch_intent(intent(&workspace, "script.ts", Vec::new()))
        });
        for _ in 0..100 {
            if owner.is_thread_active("thread-deno-test") {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(owner.shutdown_all().is_empty());
        let error = handle.join().unwrap().unwrap_err();
        assert_eq!(error.code, error_codes::DENO_EXECUTION_CANCELLED);
        assert_eq!(owner.active_run_count(), 0);
    }

    #[cfg(unix)]
    fn workspace_intent(
        workspace: &Path,
        workspace_id: &str,
        run_id: &str,
        timeout_ms: u64,
    ) -> DenoExecutionIntent {
        DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: String::new(),
            owner: DenoExecutionOwner::Workspace {
                workspace_id: workspace_id.into(),
                run_id: run_id.into(),
            },
            workspace_path: workspace.to_path_buf(),
            target: DenoExecutionTarget::StdinSource {
                source: "console.log('workspace')".into(),
            },
            args: Vec::new(),
            timeout_ms,
            import_map_path: None,
        }
    }

    #[cfg(unix)]
    #[test]
    fn workspace_runs_are_concurrent_and_have_independent_timeouts() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("sleep-deno.sh");
        fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\nsleep 0.20\nprintf 'done=%s\\n' \"$1\"\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(5),
                stdout_cap_bytes: 4096,
                stderr_cap_bytes: 4096,
            },
        );

        let first_owner = owner.clone();
        let first_workspace = temp.path().to_path_buf();
        let first = thread::spawn(move || {
            first_owner.dispatch_intent(workspace_intent(
                &first_workspace,
                "workspace-runtime",
                "run-a",
                60,
            ))
        });
        let second_owner = owner.clone();
        let second_workspace = temp.path().to_path_buf();
        let second = thread::spawn(move || {
            second_owner.dispatch_intent(workspace_intent(
                &second_workspace,
                "workspace-runtime",
                "run-b",
                2_000,
            ))
        });

        for _ in 0..100 {
            if owner.active_run_count() == 2 {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(owner.active_run_count(), 2);
        assert!(!owner.is_thread_active("run-a"));
        assert!(!owner.is_thread_active("run-b"));

        let first_error = first.join().unwrap().unwrap_err();
        assert_eq!(first_error.code, error_codes::DENO_EXECUTION_TIMEOUT);
        let second_output = second.join().unwrap().unwrap();
        assert_eq!(second_output.exit_code, 0);
        assert!(second_output.stdout.contains("done="));
        assert_eq!(owner.active_run_count(), 0);
        assert!(temp.path().join("managed-cache").is_dir());
        assert!(!temp
            .path()
            .join(".pedelec-runtime")
            .join("deno")
            .join("gen")
            .exists());
    }

    #[cfg(unix)]
    #[test]
    fn cancel_thread_only_cancels_thread_owned_runs_and_shutdown_cancels_workspace_runs() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("long-deno.sh");
        fs::write(&script, "#!/bin/sh\ncat >/dev/null\nsleep 5\n").unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let owner = configured_owner(
            &script,
            &temp.path().join("managed-cache"),
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(10),
                stdout_cap_bytes: 1024,
                stderr_cap_bytes: 1024,
            },
        );

        let thread_owner = owner.clone();
        let thread_workspace = temp.path().to_path_buf();
        let thread_run = thread::spawn(move || {
            thread_owner.dispatch_intent(DenoExecutionIntent {
                runtime_full_access: false,
                runtime_authorization: None,
                session_lifetime: None,
                thread_id: "agent-thread".into(),
                owner: DenoExecutionOwner::Thread {
                    thread_id: "agent-thread".into(),
                },
                workspace_path: thread_workspace,
                target: DenoExecutionTarget::StdinSource {
                    source: "agent".into(),
                },
                args: Vec::new(),
                timeout_ms: 10_000,
                import_map_path: None,
            })
        });
        let workspace_owner = owner.clone();
        let workspace_path = temp.path().to_path_buf();
        let workspace_run = thread::spawn(move || {
            workspace_owner.dispatch_intent(workspace_intent(
                &workspace_path,
                "workspace-runtime",
                "run-cancel",
                10_000,
            ))
        });
        for _ in 0..100 {
            if owner.active_run_count() == 2 {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(owner.active_run_count(), 2);

        owner.cancel_thread("agent-thread");
        assert_eq!(
            thread_run.join().unwrap().unwrap_err().code,
            error_codes::DENO_EXECUTION_CANCELLED
        );
        assert_eq!(owner.active_run_count(), 1);
        assert!(!owner.is_thread_active("agent-thread"));

        owner.shutdown_all();
        assert_eq!(
            workspace_run.join().unwrap().unwrap_err().code,
            error_codes::DENO_EXECUTION_CANCELLED
        );
        assert_eq!(owner.active_run_count(), 0);
    }

    #[test]
    fn prepared_execution_derives_every_path_from_one_canonical_root() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path();
        fs::write(workspace.join("input.txt"), "workspace input\n").unwrap();

        let prepared = prepared(workspace, "script.ts", Vec::new());
        let canonical_workspace = canonical(workspace);

        assert_eq!(prepared.workspace(), canonical_workspace);
        assert!(prepared
            .entrypoint()
            .is_some_and(|entrypoint| entrypoint.starts_with(&canonical_workspace)));
        assert!(!workspace.join(".pedelec-runtime").exists());
        // Workspace-local files stay reachable through the canonical root.
        assert!(canonical_workspace.join("input.txt").is_file());

        let args = build_deno_command_args(&prepared);
        let expected = path_for_external_use(&canonical_workspace);
        assert_eq!(permission_value(&args, "--allow-read"), expected);
        assert_eq!(permission_value(&args, "--allow-write"), expected);
        // The cwd used by the dispatcher is the very same value.
        assert_eq!(path_for_external_use(prepared.workspace()), expected);
    }

    #[test]
    fn caller_arguments_cannot_broaden_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let outside = temp.path().parent().unwrap().to_path_buf();
        let prepared = prepared(
            temp.path(),
            "script.ts",
            vec![
                "--allow-all".into(),
                format!("--allow-read={}", outside.display()),
                "--deny-net=false".into(),
            ],
        );
        let args = build_deno_command_args(&prepared);
        let separator = args.iter().position(|arg| arg == "--").unwrap();

        let expected = path_for_external_use(prepared.workspace());
        assert_eq!(
            permission_value(&args[..separator], "--allow-read"),
            expected
        );
        assert_eq!(
            permission_value(&args[..separator], "--allow-write"),
            expected
        );
        assert!(args[..separator].iter().all(|arg| arg != "--allow-all"));
        // Everything the caller supplied sits after the entrypoint.
        assert_eq!(args[separator + 2], "--allow-all");
        assert_eq!(args.last().unwrap(), "--deny-net=false");
    }

    #[test]
    fn entrypoint_outside_the_workspace_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let outside = temp.path().join("outside.ts");
        fs::write(&outside, "// outside\n").unwrap();

        let error = PreparedDenoExecution::prepare(&DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: workspace,
            target: DenoExecutionTarget::WorkspaceFile {
                entrypoint: outside,
            },
            args: Vec::new(),
            timeout_ms: 0,
            import_map_path: None,
        })
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_ENTRYPOINT_INVALID);
    }

    #[test]
    fn traversal_out_of_the_workspace_is_rejected() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        fs::write(temp.path().join("outside.ts"), "// outside\n").unwrap();

        let error = PreparedDenoExecution::prepare(&DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: workspace.clone(),
            target: DenoExecutionTarget::WorkspaceFile {
                entrypoint: workspace.join("..").join("outside.ts"),
            },
            args: Vec::new(),
            timeout_ms: 0,
            import_map_path: None,
        })
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_ENTRYPOINT_INVALID);
    }

    #[cfg(unix)]
    #[test]
    fn workspace_reached_through_a_symlink_uses_the_canonical_target() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_workspace = temp.path().join("real-workspace");
        fs::create_dir_all(&real_workspace).unwrap();
        fs::write(real_workspace.join("input.txt"), "workspace input\n").unwrap();
        fs::write(real_workspace.join("script.ts"), "// script\n").unwrap();
        let alias = temp.path().join("alias-workspace");
        symlink(&real_workspace, &alias).unwrap();

        let prepared = PreparedDenoExecution::prepare(&DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: alias.clone(),
            target: DenoExecutionTarget::WorkspaceFile {
                entrypoint: alias.join("script.ts"),
            },
            args: Vec::new(),
            timeout_ms: 0,
            import_map_path: None,
        })
        .unwrap();

        let canonical_workspace = canonical(&real_workspace);
        assert_eq!(prepared.workspace(), canonical_workspace);
        assert_eq!(
            prepared.entrypoint(),
            Some(canonical_workspace.join("script.ts").as_path())
        );
        assert!(!real_workspace.join(".pedelec-runtime").exists());

        // The granted permission covers the canonical contents the script
        // actually reads and writes, not the alias Deno never sees.
        let args = build_deno_command_args(&prepared);
        let granted = PathBuf::from(permission_value(&args, "--allow-read"));
        assert_eq!(granted, canonical_workspace);
        assert!(canonical(&real_workspace.join("input.txt")).starts_with(&granted));
        assert_eq!(
            permission_value(&args, "--allow-write"),
            permission_value(&args, "--allow-read")
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escaping_the_workspace_is_not_made_accessible() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let outside = temp.path().join("outside.ts");
        fs::write(&outside, "// outside\n").unwrap();
        let escape = workspace.join("escape.ts");
        symlink(&outside, &escape).unwrap();

        let error = PreparedDenoExecution::prepare(&DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: "thread-deno-test".into(),
            owner: DenoExecutionOwner::Thread {
                thread_id: "thread-deno-test".into(),
            },
            workspace_path: workspace.clone(),
            target: DenoExecutionTarget::WorkspaceFile { entrypoint: escape },
            args: Vec::new(),
            timeout_ms: 0,
            import_map_path: None,
        })
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_ENTRYPOINT_INVALID);

        // The escape target is outside the only granted permission root.
        let prepared = prepared(&workspace, "script.ts", Vec::new());
        let granted = PathBuf::from(permission_value(
            &build_deno_command_args(&prepared),
            "--allow-read",
        ));
        assert!(!canonical(&outside).starts_with(&granted));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_private_var_alias_is_resolved_before_granting_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let prepared = prepared(temp.path(), "script.ts", Vec::new());
        let args = build_deno_command_args(&prepared);
        let granted = PathBuf::from(permission_value(&args, "--allow-read"));

        // macOS exposes the temporary root through the /var alias while
        // canonicalization resolves it through /private/var.
        assert_eq!(granted, canonical(temp.path()));
        assert!(prepared
            .entrypoint()
            .is_some_and(|entrypoint| entrypoint.starts_with(&granted)));
        assert!(!temp.path().join(".pedelec-runtime").exists());
        if temp.path().starts_with("/var/") {
            assert!(granted.starts_with("/private/var/"));
        }
    }

    fn assert_no_deno_owned_workspace_cache(workspace: &Path) {
        let deno_root = workspace.join(".pedelec-runtime").join("deno");
        for name in ["node_compat_bin", "gen", "npm"] {
            assert!(
                !deno_root.join(name).exists(),
                "workspace gained Deno-owned cache entry {name}"
            );
        }
        if !deno_root.is_dir() {
            return;
        }
        for entry in fs::read_dir(&deno_root).unwrap() {
            let name = entry.unwrap().file_name();
            let name = name.to_string_lossy();
            assert!(
                name == "threads" || name == "workspace",
                "unexpected Deno-owned cache entry in workspace: {name}"
            );
        }
    }

    #[test]
    fn unconfigured_runtime_dispatch_fails_without_a_workspace_cache() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let owner = DenoRuntimeOwner::new();
        let error = owner
            .dispatch_intent(intent(&workspace, "script.ts", Vec::new()))
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert_eq!(error.message, "Deno runtime is not configured");
        assert_eq!(owner.active_run_count(), 0);
        assert_no_deno_owned_workspace_cache(&workspace);
    }

    #[test]
    fn cache_creation_failure_does_not_fall_back_to_the_workspace() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let blocked = temp.path().join("blocked-cache");
        fs::write(&blocked, b"not a directory").unwrap();

        let error = ManagedDenoRuntime::new(temp.path().join("deno"), &blocked).unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert!(error.message.contains("cache"));
        assert_no_deno_owned_workspace_cache(&workspace);

        let owner = DenoRuntimeOwner::new();
        let error = owner
            .configure(ManagedDenoRuntime {
                executable_path: temp.path().join("deno"),
                cache_dir: blocked,
            })
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert!(owner.managed_runtime().is_err());

        let cache_dir = temp.path().join("usable-cache");
        let executable = temp.path().join("deno-placeholder");
        fs::write(&executable, b"not a real binary").unwrap();
        let owner = configured_owner(&executable, &cache_dir, DenoRuntimePolicy::default());
        fs::remove_dir_all(&cache_dir).unwrap();
        fs::write(&cache_dir, b"blocked").unwrap();
        let error = owner
            .dispatch_intent(intent(&workspace, "script.ts", Vec::new()))
            .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert!(error.message.contains("cache"));
        assert_no_deno_owned_workspace_cache(&workspace);
    }

    #[test]
    fn managed_cache_is_independent_of_workspace_permissions() {
        let temp = tempfile::tempdir().unwrap();
        let workspace_a = temp.path().join("workspace-a");
        let workspace_b = temp.path().join("workspace-b");
        fs::create_dir_all(&workspace_a).unwrap();
        fs::create_dir_all(&workspace_b).unwrap();
        let cache_dir = temp.path().join("managed-cache");
        let owner = DenoRuntimeOwner::new();
        let runtime = ManagedDenoRuntime::new(temp.path().join("deno"), &cache_dir).unwrap();
        owner.configure(runtime).unwrap();
        assert!(cache_dir.is_dir());
        assert!(!cache_dir.starts_with(&workspace_a));
        assert!(!cache_dir.starts_with(&workspace_b));
        assert_eq!(owner.managed_runtime().unwrap().cache_dir, cache_dir);

        let prepared_a = prepared(&workspace_a, "script.ts", Vec::new());
        let prepared_b = prepared(&workspace_b, "script.ts", Vec::new());
        let args_a = build_deno_command_args(&prepared_a);
        let args_b = build_deno_command_args(&prepared_b);
        let read_a = permission_value(&args_a, "--allow-read");
        let read_b = permission_value(&args_b, "--allow-read");
        assert_ne!(read_a, read_b);
        assert_eq!(read_a, path_for_external_use(prepared_a.workspace()));
        assert_eq!(read_b, path_for_external_use(prepared_b.workspace()));
        assert_eq!(permission_value(&args_a, "--allow-write"), read_a);
        assert_eq!(permission_value(&args_b, "--allow-write"), read_b);
        assert_no_deno_owned_workspace_cache(&workspace_a);
        assert_no_deno_owned_workspace_cache(&workspace_b);
    }

    const WORKSPACE_RUN_ID: &str = "wr_11111111111111111111111111111111";
    const WORKSPACE_SCOPE_ID: &str = "scope_22222222222222222222222222222222";

    fn workspace_import_map_path(workspace: &Path) -> PathBuf {
        workspace
            .join(".pedelec-runtime/deno/workspace")
            .join(WORKSPACE_SCOPE_ID)
            .join("runs")
            .join(WORKSPACE_RUN_ID)
            .join("import-map.json")
    }

    fn workspace_import_map_intent(workspace: &Path, map: Option<PathBuf>) -> DenoExecutionIntent {
        DenoExecutionIntent {
            runtime_full_access: false,
            runtime_authorization: None,
            session_lifetime: None,
            thread_id: String::new(),
            owner: DenoExecutionOwner::Workspace {
                workspace_id: "workspace-runtime".into(),
                run_id: WORKSPACE_RUN_ID.into(),
            },
            workspace_path: workspace.to_path_buf(),
            target: DenoExecutionTarget::StdinSource {
                source: "console.log(1)".into(),
            },
            args: Vec::new(),
            timeout_ms: 0,
            import_map_path: map,
        }
    }

    #[test]
    fn workspace_execution_uses_only_its_validated_run_import_map() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let map = workspace_import_map_path(&workspace);
        fs::create_dir_all(map.parent().unwrap()).unwrap();
        fs::write(&map, "{\"imports\":{}}").unwrap();
        let prepared = PreparedDenoExecution::prepare(&workspace_import_map_intent(
            &workspace,
            Some(map.clone()),
        ))
        .unwrap();
        assert_eq!(prepared.import_map_path(), Some(canonical(&map).as_path()));
        assert!(prepared.stdin_source().is_some());
        let args = build_deno_command_args(&prepared);
        assert_eq!(
            args.iter()
                .filter(|arg| arg.to_string_lossy().starts_with("--import-map="))
                .count(),
            1
        );
        assert!(args.iter().any(|arg| arg.to_string_lossy()
            == format!("--import-map={}", path_for_external_use(&canonical(&map)))));
        for flag in ["--no-remote", "--cached-only", "--no-npm", "--deny-net"] {
            assert!(args.iter().any(|arg| arg == flag), "missing {flag}");
        }
        assert_no_deno_owned_workspace_cache(&workspace);
    }

    #[test]
    fn workspace_execution_without_modules_has_no_import_map() {
        let temp = tempfile::tempdir().unwrap();
        let prepared =
            PreparedDenoExecution::prepare(&workspace_import_map_intent(temp.path(), None))
                .unwrap();
        assert!(prepared.import_map_path().is_none());
        assert!(build_deno_command_args(&prepared)
            .iter()
            .all(|arg| !arg.to_string_lossy().starts_with("--import-map=")));
    }

    #[test]
    fn workspace_execution_rejects_foreign_import_maps() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let valid = workspace_import_map_path(&workspace);
        let other_run = valid
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("wr_33333333333333333333333333333333/import-map.json");
        let other_scope = workspace
            .join(".pedelec-runtime/deno/workspace/scope_44444444444444444444444444444444/runs")
            .join(WORKSPACE_RUN_ID)
            .join("nested/import-map.json");
        let paths = [
            workspace.join(".pedelec-runtime/deno/threads/thread-1/import-map.json"),
            other_run,
            other_scope,
            workspace.join("custom/import-map.json"),
            temp.path().join("outside-import-map.json"),
            workspace
                .join(".pedelec-runtime/deno/workspace/scope-not-valid/runs")
                .join(WORKSPACE_RUN_ID)
                .join("import-map.json"),
        ];
        for path in paths {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, "{\"imports\":{}}").unwrap();
            let error = PreparedDenoExecution::prepare(&workspace_import_map_intent(
                &workspace,
                Some(path.clone()),
            ))
            .unwrap_err();
            assert_eq!(
                error.code,
                error_codes::DENO_IMPORT_MAP_INVALID,
                "{}",
                path.display()
            );
        }
        fs::create_dir_all(valid.parent().unwrap()).unwrap();
        fs::write(&valid, "{\"imports\":{}}").unwrap();
        let traversal = valid.parent().unwrap().join("nested/../import-map.json");
        let error = PreparedDenoExecution::prepare(&workspace_import_map_intent(
            &workspace,
            Some(traversal),
        ))
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
    }

    #[test]
    fn workspace_execution_rejects_missing_or_non_file_import_maps() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let map = workspace_import_map_path(&workspace);
        fs::create_dir_all(map.parent().unwrap()).unwrap();
        let error = PreparedDenoExecution::prepare(&workspace_import_map_intent(
            &workspace,
            Some(map.clone()),
        ))
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
        fs::create_dir(&map).unwrap();
        let error =
            PreparedDenoExecution::prepare(&workspace_import_map_intent(&workspace, Some(map)))
                .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
    }

    #[cfg(unix)]
    #[test]
    fn workspace_execution_rejects_symlinked_map_and_parent() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        let map = workspace_import_map_path(&workspace);
        fs::create_dir_all(map.parent().unwrap()).unwrap();
        let outside = temp.path().join("actual-map.json");
        fs::write(&outside, "{\"imports\":{}}").unwrap();
        symlink(&outside, &map).unwrap();
        let error = PreparedDenoExecution::prepare(&workspace_import_map_intent(
            &workspace,
            Some(map.clone()),
        ))
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);

        fs::remove_file(&map).unwrap();
        fs::write(&map, "{\"imports\":{}}").unwrap();
        let actual_scope = map.parent().unwrap().parent().unwrap().parent().unwrap();
        let alias_scope = actual_scope
            .parent()
            .unwrap()
            .join("scope_55555555555555555555555555555555");
        symlink(actual_scope, &alias_scope).unwrap();
        let alias_map = alias_scope
            .join("runs")
            .join(WORKSPACE_RUN_ID)
            .join("import-map.json");
        let error = PreparedDenoExecution::prepare(&workspace_import_map_intent(
            &workspace,
            Some(alias_map),
        ))
        .unwrap_err();
        assert_eq!(error.code, error_codes::DENO_IMPORT_MAP_INVALID);
    }

    #[cfg(unix)]
    #[test]
    fn managed_cache_symlink_is_rejected() {
        use std::os::unix::fs::symlink;

        let temp = tempfile::tempdir().unwrap();
        let real_cache = temp.path().join("real-cache");
        fs::create_dir_all(&real_cache).unwrap();
        let link = temp.path().join("link-cache");
        symlink(&real_cache, &link).unwrap();
        let error = ManagedDenoRuntime::new(temp.path().join("deno"), &link).unwrap_err();
        assert_eq!(error.code, error_codes::DENO_RUNTIME_UNAVAILABLE);
        assert!(error.message.contains("cache"));
    }

    #[cfg(unix)]
    #[test]
    fn shared_cache_dispatch_stays_parallel_and_workspace_scoped() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("fake-deno.sh");
        fs::write(
            &script,
            "#!/bin/sh\ncat >/dev/null\nsleep 0.25\nprintf 'deno_dir=%s\\n' \"$DENO_DIR\"\nprintf 'args=%s\\n' \"$*\"\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
        let cache_dir = temp.path().join("managed-cache");
        let workspace_a = temp.path().join("workspace-a");
        let workspace_b = temp.path().join("workspace-b");
        fs::create_dir_all(&workspace_a).unwrap();
        fs::create_dir_all(&workspace_b).unwrap();
        let owner = configured_owner(
            &script,
            &cache_dir,
            DenoRuntimePolicy {
                execution_timeout: Duration::from_secs(5),
                stdout_cap_bytes: 4096,
                stderr_cap_bytes: 4096,
            },
        );
        let cache_marker = path_for_external_use(&cache_dir);

        let first_owner = owner.clone();
        let first_workspace = workspace_a.clone();
        let first = thread::spawn(move || {
            first_owner.dispatch_intent(workspace_intent(
                &first_workspace,
                "workspace-a",
                "run-a",
                5_000,
            ))
        });
        let second_owner = owner.clone();
        let second_workspace = workspace_b.clone();
        let second = thread::spawn(move || {
            second_owner.dispatch_intent(workspace_intent(
                &second_workspace,
                "workspace-b",
                "run-b",
                5_000,
            ))
        });

        for _ in 0..100 {
            if owner.active_run_count() == 2 {
                break;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(owner.active_run_count(), 2);

        let first_output = first.join().unwrap().unwrap();
        let second_output = second.join().unwrap().unwrap();
        assert_eq!(first_output.exit_code, 0, "{}", first_output.stderr);
        assert_eq!(second_output.exit_code, 0, "{}", second_output.stderr);
        assert!(first_output
            .stdout
            .contains(&format!("deno_dir={cache_marker}")));
        assert!(second_output
            .stdout
            .contains(&format!("deno_dir={cache_marker}")));
        let granted_a = path_for_external_use(&canonical(&workspace_a));
        let granted_b = path_for_external_use(&canonical(&workspace_b));
        assert!(first_output
            .stdout
            .contains(&format!("--allow-read={granted_a}")));
        assert!(first_output
            .stdout
            .contains(&format!("--allow-write={granted_a}")));
        assert!(!first_output
            .stdout
            .contains(&format!("--allow-read={granted_b}")));
        assert!(second_output
            .stdout
            .contains(&format!("--allow-read={granted_b}")));
        assert!(second_output
            .stdout
            .contains(&format!("--allow-write={granted_b}")));
        assert!(!second_output
            .stdout
            .contains(&format!("--allow-read={granted_a}")));
        assert_no_deno_owned_workspace_cache(&workspace_a);
        assert_no_deno_owned_workspace_cache(&workspace_b);
        assert_eq!(owner.active_run_count(), 0);
    }
}

#[cfg(test)]
#[path = "deno_execution_fixture.rs"]
mod deno_execution_fixture;

#[cfg(test)]
#[path = "runtime_access_tests.rs"]
mod runtime_access_tests;
