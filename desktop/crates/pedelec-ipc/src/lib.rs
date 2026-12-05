use base64::Engine;
pub use pedelec_core::DenoRuntimeDispatcher;
use pedelec_core::{
    error_codes, wait_for_provider_readiness, AbortSessionSetupInput, CreateAssetDownloadInput,
    CreateAssetUploadInput, CreateDenoModuleUploadInput, CreateThreadInput,
    CreateWorkspaceDenoModuleUploadInput, CreateWorkspaceFileDownloadInput,
    CreateWorkspaceFileUploadInput, DenoExecutionIntent, DenoRunInput, DenoRunOutput,
    EndThreadInput, ListAssetsInput, PedelecError, PedelecSettings, PersistentProviderStopIntent,
    PersistentRuntimeOperation, PrepareThreadInput, PrepareThreadOutput,
    PrepareWorkspaceDenoModulesInput, ProviderArtifactInput, ProviderArtifactKind,
    ProviderArtifactPayload, ProviderArtifactSource, ProviderCode, ProviderProtocolTraffic,
    ProviderRuntimeDiagnostic, ProviderStopDispatch, ResumeThreadInput, SendTextInput,
    SharedCoreRuntime, StopThreadInput, StopThreadOutput, StopThreadStart, SubmitToolResultInput,
    SubscribeThreadInput, ThreadEvent, ThreadSubscription, ToolCallInput, ToolInvocationOutcome,
    ToolInvocationRegistration, ToolInvocationWait, ToolSpecInput, UpdateSettingsInput,
    WorkspaceListInput, WorkspaceRunInput,
};
use pedelec_runtime::{
    CodexAppServerController, CodexApprovalPolicy, CodexInterruptRequest, CodexReasoningEffort,
    CodexRuntimeError, CodexRuntimeEvent, CodexRuntimeLaunchConfig, CodexSandboxMode,
    CodexSessionConfig, CodexTurnConfig, CodexTurnSandboxPolicy, CodexTurnStatus,
    PedelecAgentServerController, ProtocolTrafficRecord, ProviderRuntimeController,
    ProviderRuntimeOwner, RuntimeRegistryError, CODEX_RUNTIME_KEY,
};
use pedelec_shared::paths::path_for_external_use;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::env;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::RecvTimeoutError;
#[cfg(test)]
use std::sync::OnceLock;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

mod antigravity;
mod claude;
mod opencode;
mod pedelec_agent;
mod selection;
#[cfg(test)]
pub(crate) mod stop_test_support {
    use super::*;

    pub(crate) fn request_stop(
        runtime: &SharedCoreRuntime,
        dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
        thread_id: &str,
        timeout: Duration,
    ) -> StopThreadOutput {
        stop_thread_with_timeout(
            Arc::clone(runtime),
            dispatcher,
            Arc::new(RejectDenoRuntimeDispatcher),
            StopThreadInput {
                thread_id: thread_id.to_string(),
                expected_operation_id: None,
            },
            timeout,
        )
        .unwrap()
    }

    pub(crate) fn last_terminal(
        runtime: &SharedCoreRuntime,
        thread_id: &str,
    ) -> (bool, Option<String>) {
        let snapshot = runtime
            .lock()
            .unwrap()
            .thread_snapshot(SubscribeThreadInput {
                thread_id: thread_id.to_string(),
            })
            .unwrap();
        let completed = snapshot.last_completed_operation.unwrap();
        (completed.success, completed.error.map(|error| error.code))
    }
}

pub use antigravity::AntigravityRuntimeDispatcher;
pub use claude::ClaudeRuntimeDispatcher;

fn codex_image_format(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(("image/png", "image.png"))
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(("image/jpeg", "image.jpg"))
    } else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some(("image/webp", "image.webp"))
    } else {
        None
    }
}

fn materialize_codex_image(
    core: &mut pedelec_core::CoreRuntime,
    thread_id: &str,
    provider_turn_id: Option<&str>,
    item_id: &str,
    result: Option<&str>,
    saved_path: Option<&Path>,
    declared_mime_type: Option<&str>,
) -> Result<(), PedelecError> {
    let invalid = |stage: &str, message: &str| {
        PedelecError::with_details(
            error_codes::PROVIDER_ARTIFACT_INVALID,
            message,
            serde_json::json!({"provider":"codex", "threadId":thread_id,
            "providerTurnId":provider_turn_id, "providerArtifactId":item_id, "stage":stage}),
        )
    };
    if item_id.is_empty() {
        return Err(invalid(
            "metadata",
            "Codex image generation item id is missing",
        ));
    }
    let decoded = if let Some(encoded) = result {
        if encoded.len() as u64 > ((pedelec_core::MAX_ASSET_UPLOAD_BYTES + 2) / 3) * 4 {
            return Err(invalid("size", "Codex image exceeds the 100 MiB limit"));
        }
        Some(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| invalid("decode", "Codex image result is malformed base64"))?,
        )
    } else {
        None
    };
    let (payload, format) = if let Some(bytes) = decoded.as_deref() {
        (
            ProviderArtifactPayload::Bytes(bytes),
            codex_image_format(bytes),
        )
    } else if let Some(path) = saved_path {
        let metadata = fs::symlink_metadata(path).map_err(|error| {
            PedelecError::with_details(
                error_codes::PROVIDER_ARTIFACT_MATERIALIZATION_FAILED,
                "Codex generated image could not be opened",
                serde_json::json!({"provider":"codex", "threadId":thread_id,
                "providerTurnId":provider_turn_id, "providerArtifactId":item_id,
                "stage":"source", "reason":error.to_string()}),
            )
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_file() {
            return Err(invalid(
                "source",
                "Codex generated image source is not a regular file",
            ));
        }
        let mut file = fs::File::open(path)
            .map_err(|_| invalid("source", "Codex generated image could not be read"))?;
        let mut header = [0u8; 12];
        let count = file
            .read(&mut header)
            .map_err(|_| invalid("source", "Codex generated image could not be read"))?;
        (
            ProviderArtifactPayload::File(path),
            codex_image_format(&header[..count]),
        )
    } else {
        return Err(invalid(
            "payload",
            "Codex image generation returned no image",
        ));
    };
    let (mime_type, filename) =
        format.ok_or_else(|| invalid("format", "Codex image format is unsupported"))?;
    if declared_mime_type.is_some_and(|declared| !declared.eq_ignore_ascii_case(mime_type)) {
        return Err(invalid(
            "metadata",
            "Codex image MIME type does not match its content",
        ));
    }
    core.materialize_provider_artifact(ProviderArtifactInput {
        thread_id,
        provider: ProviderCode::Codex,
        provider_turn_id,
        kind: ProviderArtifactKind::Image,
        source: ProviderArtifactSource::ImageGeneration,
        provider_artifact_id: Some(item_id.to_string()),
        tool_call_id: None,
        suggested_filename: filename,
        mime_type,
        payload,
    })?;
    Ok(())
}
pub use opencode::{
    AcpProviderKind, AcpRuntimeDispatcher, CursorRuntimeDispatcher, OpenCodeRuntimeDispatcher,
    CURSOR_RUNTIME_KEY, OPENCODE_RUNTIME_KEY,
};
pub use pedelec_agent::{
    PedelecAgentRuntimeDispatcher, PEDELEC_AGENT_OLLAMA_PRODUCT, PEDELEC_AGENT_OLLAMA_RUNTIME_KEY,
};

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

pub const CORE_IPC_PROTOCOL: &str = "pedelec-core-ipc-v1";
pub const CORE_IPC_HOST: &str = "127.0.0.1";
pub const MAX_CORE_IPC_MESSAGE_BYTES: usize = 1024 * 1024;
const TOOL_CALL_REQUEST_IDEMPOTENCY_WINDOW: Duration = Duration::from_secs(10);
const TOOL_CALL_REQUEST_IDEMPOTENCY_MAX_ENTRIES: usize = 256;
const TOOL_CALL_REQUEST_IDEMPOTENCY_MAX_BYTES: usize = 16 * MAX_CORE_IPC_MESSAGE_BYTES;
const TOOL_CALL_REQUEST_IDEMPOTENCY_DELIVERY_ID_RESERVE_BYTES: usize = 256;
const STOP_CONFIRM_TIMEOUT: Duration = Duration::from_secs(15);
const STOP_POLL_INTERVAL: Duration = Duration::from_millis(20);

/// The IPC layer owns dispatch orchestration, while the desktop runtime owns
/// the persistent provider implementation. Implementations must enqueue or
/// otherwise accept the semantic operation without requiring the Core mutex.
pub trait PersistentRuntimeDispatcher: Send + Sync + 'static {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError>;

    /// Asks the runtime bound to this turn to stop it, keeping the provider
    /// session. Called without the Core lock and retried while it answers
    /// `NotReady`, so implementations must send their control at most once
    /// per turn. Success is never proof that the turn stopped: that comes
    /// from the turn's own terminal event.
    fn stop_turn(
        &self,
        intent: &PersistentProviderStopIntent,
    ) -> Result<ProviderStopDispatch, PedelecError> {
        Err(PedelecError::with_details(
            error_codes::PROVIDER_UNSUPPORTED,
            "provider runtime cannot stop a turn",
            serde_json::json!({ "provider": intent.provider, "threadId": intent.thread_id }),
        ))
    }

    /// Stop could not be proven and Core has already failed the turn. Retire
    /// whatever generation may still be running it.
    fn abandon_stop(&self, _intent: &PersistentProviderStopIntent, _error: &PedelecError) {}

    /// Trusted provider lifecycle hooks share Core IPC with normal runtime
    /// requests but never identify a Pedelec thread in the Workspace file.
    fn handle_provider_artifact_hook(
        &self,
        _provider: &str,
        _stage: &str,
        _payload: Value,
    ) -> Result<(), PedelecError> {
        Err(PedelecError::new(
            error_codes::PROVIDER_UNSUPPORTED,
            "provider artifact hook ingress is unavailable",
        ))
    }
}

/// Production provider router sharing one desktop-owned runtime registry.
#[derive(Debug, Clone)]
pub struct ProviderRuntimeDispatcher {
    codex: CodexRuntimeDispatcher,
    antigravity: AntigravityRuntimeDispatcher,
    opencode: OpenCodeRuntimeDispatcher,
    cursor: CursorRuntimeDispatcher,
    claude: ClaudeRuntimeDispatcher,
    pedelec_agent_ollama: PedelecAgentRuntimeDispatcher,
}

impl ProviderRuntimeDispatcher {
    pub fn new(owner: ProviderRuntimeOwner, core_runtime: SharedCoreRuntime) -> Self {
        Self {
            codex: CodexRuntimeDispatcher::new(owner.clone(), core_runtime.clone()),
            antigravity: AntigravityRuntimeDispatcher::new(owner.clone(), core_runtime.clone()),
            opencode: OpenCodeRuntimeDispatcher::new(owner.clone(), core_runtime.clone()),
            cursor: CursorRuntimeDispatcher::new(owner.clone(), core_runtime.clone()),
            claude: ClaudeRuntimeDispatcher::new(owner.clone(), core_runtime.clone()),
            pedelec_agent_ollama: PedelecAgentRuntimeDispatcher::for_ollama(owner, core_runtime),
        }
    }

    pub fn shutdown(&self) -> Vec<String> {
        self.antigravity.record_shutdown_diagnostics();
        self.opencode.record_shutdown_diagnostic();
        self.cursor.record_shutdown_diagnostic();
        self.claude.record_shutdown_diagnostics();
        self.pedelec_agent_ollama.record_shutdown_diagnostics();
        self.codex.shutdown()
    }

    pub fn update_settings(
        &self,
        runtime: &SharedCoreRuntime,
        input: UpdateSettingsInput,
    ) -> Result<PedelecSettings, PedelecError> {
        let previous = runtime
            .lock()
            .map_err(|_| {
                PedelecError::new(
                    error_codes::CORE_RUNTIME_UNAVAILABLE,
                    "Core runtime mutex was poisoned",
                )
            })?
            .get_settings()?;
        let updated = runtime
            .lock()
            .map_err(|_| {
                PedelecError::new(
                    error_codes::CORE_RUNTIME_UNAVAILABLE,
                    "Core runtime mutex was poisoned",
                )
            })?
            .update_settings(input)?;
        if previous.provider_settings.ollama != updated.provider_settings.ollama {
            let _ = self.retire_provider(ProviderCode::Ollama, "provider settings changed");
        }
        Ok(updated)
    }

    pub fn retire_provider(
        &self,
        provider: ProviderCode,
        reason: &str,
    ) -> Result<(), PedelecError> {
        match provider {
            ProviderCode::Ollama => self.pedelec_agent_ollama.retire(reason),
            _ => Ok(()),
        }
    }

    #[doc(hidden)]
    pub fn with_claude_program_for_test(self, program: impl Into<PathBuf>) -> Self {
        Self {
            claude: self.claude.with_program_for_test(program),
            ..self
        }
    }

    #[doc(hidden)]
    pub fn with_claude_env_for_test(
        self,
        key: impl Into<OsString>,
        value: impl Into<OsString>,
    ) -> Self {
        Self {
            claude: self.claude.with_env_for_test(key, value),
            ..self
        }
    }

    #[doc(hidden)]
    pub fn with_pedelec_agent_program_for_test(self, program: impl Into<PathBuf>) -> Self {
        Self {
            pedelec_agent_ollama: self.pedelec_agent_ollama.with_program_for_test(program),
            ..self
        }
    }

    #[doc(hidden)]
    pub fn with_pedelec_agent_env_for_test(
        self,
        key: impl Into<OsString>,
        value: impl Into<OsString>,
    ) -> Self {
        Self {
            pedelec_agent_ollama: self.pedelec_agent_ollama.with_env_for_test(key, value),
            ..self
        }
    }

    #[doc(hidden)]
    pub fn pedelec_agent_ollama_controller(&self) -> Option<Arc<PedelecAgentServerController>> {
        self.pedelec_agent_ollama.current_controller()
    }
}

impl PersistentRuntimeDispatcher for ProviderRuntimeDispatcher {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError> {
        match operation.provider() {
            pedelec_core::ProviderCode::Codex => self.codex.dispatch(operation),
            pedelec_core::ProviderCode::Antigravity => self.antigravity.dispatch(operation),
            pedelec_core::ProviderCode::OpenCode => self.opencode.dispatch(operation),
            pedelec_core::ProviderCode::Cursor => self.cursor.dispatch(operation),
            pedelec_core::ProviderCode::Claude => self.claude.dispatch(operation),
            pedelec_core::ProviderCode::Ollama => self.pedelec_agent_ollama.dispatch(operation),
        }
    }

    fn stop_turn(
        &self,
        intent: &PersistentProviderStopIntent,
    ) -> Result<ProviderStopDispatch, PedelecError> {
        match intent.provider {
            pedelec_core::ProviderCode::Codex => self.codex.stop_turn(intent),
            pedelec_core::ProviderCode::Antigravity => self.antigravity.stop_turn(intent),
            pedelec_core::ProviderCode::OpenCode => self.opencode.stop_turn(intent),
            pedelec_core::ProviderCode::Cursor => self.cursor.stop_turn(intent),
            pedelec_core::ProviderCode::Claude => self.claude.stop_turn(intent),
            pedelec_core::ProviderCode::Ollama => self.pedelec_agent_ollama.stop_turn(intent),
        }
    }

    fn abandon_stop(&self, intent: &PersistentProviderStopIntent, error: &PedelecError) {
        match intent.provider {
            pedelec_core::ProviderCode::Codex => self.codex.abandon_stop(intent, error),
            pedelec_core::ProviderCode::Antigravity => self.antigravity.abandon_stop(intent, error),
            pedelec_core::ProviderCode::OpenCode => self.opencode.abandon_stop(intent, error),
            pedelec_core::ProviderCode::Cursor => self.cursor.abandon_stop(intent, error),
            pedelec_core::ProviderCode::Claude => self.claude.abandon_stop(intent, error),
            pedelec_core::ProviderCode::Ollama => {
                self.pedelec_agent_ollama.abandon_stop(intent, error)
            }
        }
    }

    fn handle_provider_artifact_hook(
        &self,
        provider: &str,
        stage: &str,
        payload: Value,
    ) -> Result<(), PedelecError> {
        if provider != "antigravity" {
            return Err(PedelecError::new(
                error_codes::PROVIDER_UNSUPPORTED,
                "provider artifact hook only supports Antigravity",
            ));
        }
        self.antigravity
            .handle_provider_artifact_hook(stage, payload)
    }
}

/// Routes threads to selection-scoped Codex dispatchers. Each child retains
/// its own controller and pumps, so refresh does not invalidate old traffic.
/// Provider I/O never runs while the Core mutex is held.
#[derive(Debug, Clone)]
pub struct CodexRuntimeDispatcher {
    owner: ProviderRuntimeOwner,
    core_runtime: SharedCoreRuntime,
    program_override: Option<PathBuf>,
    process_cwd: PathBuf,
    typed_controller: Arc<Mutex<Option<Arc<CodexAppServerController>>>>,
    selection: Option<pedelec_core::ProviderRuntimeSelection>,
    registry_key: Option<String>,
    router: Arc<crate::selection::SelectionRouter<CodexRuntimeDispatcher>>,
    members: Arc<Mutex<HashSet<String>>>,
    event_pumps: Arc<Mutex<HashSet<u64>>>,
    traffic_pumps: Arc<Mutex<HashSet<u64>>>,
}

impl CodexRuntimeDispatcher {
    pub fn new(owner: ProviderRuntimeOwner, core_runtime: SharedCoreRuntime) -> Self {
        Self {
            owner,
            core_runtime,
            program_override: None,
            process_cwd: std::env::temp_dir(),
            typed_controller: Arc::new(Mutex::new(None)),
            selection: None,
            registry_key: None,
            router: Arc::new(crate::selection::SelectionRouter::default()),
            members: Arc::new(Mutex::new(HashSet::new())),
            event_pumps: Arc::new(Mutex::new(HashSet::new())),
            traffic_pumps: Arc::new(Mutex::new(HashSet::new())),
        }
    }

    /// Deterministic fake-server seam for protocol tests. Production callers
    /// should let the completed provider scan select the Codex executable.
    #[doc(hidden)]
    pub fn with_program_for_test(mut self, program: impl Into<PathBuf>) -> Self {
        self.program_override = Some(program.into());
        self
    }

    #[doc(hidden)]
    pub fn with_process_cwd_for_test(mut self, cwd: impl Into<PathBuf>) -> Self {
        self.process_cwd = cwd.into();
        self
    }

    fn controller_for(
        &self,
        runtime_file: &Path,
        operation_thread_id: &str,
    ) -> Result<Arc<CodexAppServerController>, PedelecError> {
        // A caller may reach the dispatcher before the old generation's
        // event-pump thread has delivered its disconnect event. Reduce its
        // Core impact before installing a replacement, otherwise the stale
        // pump would be correctly ignored but active old-generation threads
        // could remain stuck in Running/WaitingToolResult.
        self.fail_unhealthy_controller(Some(operation_thread_id));
        let program_override = self.program_override.clone();
        let core_runtime = Arc::clone(&self.core_runtime);
        let process_cwd = self.process_cwd.clone();
        let runtime_file = runtime_file.to_path_buf();
        let typed_controller = Arc::clone(&self.typed_controller);
        self.owner
            .get_or_init(
                self.registry_key
                    .clone()
                    .unwrap_or_else(|| CODEX_RUNTIME_KEY.to_string()),
                move || {
                    let program = match program_override {
                        Some(program) => program,
                        None => core_runtime
                            .lock()
                            .map_err(|_| {
                                RuntimeRegistryError::Initialization(
                                    "Core runtime mutex was poisoned".to_string(),
                                )
                            })?
                            .provider_executable_path(&pedelec_core::ProviderCode::Codex)
                            .map_err(|error| {
                                RuntimeRegistryError::Initialization(format!(
                                    "{} ({})",
                                    error.message, error.code
                                ))
                            })?,
                    };
                    let mut launch = CodexRuntimeLaunchConfig::new(program, process_cwd);
                    launch = launch.with_env("PEDELEC_PROVIDER", "codex");
                    launch = launch.with_env(
                        "PEDELEC_CORE_IPC_RUNTIME_FILE",
                        runtime_file.to_string_lossy().into_owned(),
                    );
                    if let Some(path) = std::env::var_os("PATH") {
                        launch = launch.with_env("PATH", path);
                    }
                    let controller = CodexAppServerController::spawn(launch)
                        .map_err(|error| RuntimeRegistryError::Initialization(error.to_string()))?;
                    *typed_controller.lock().map_err(|_| {
                        RuntimeRegistryError::Initialization(
                            "Codex controller mutex was poisoned".to_string(),
                        )
                    })? = Some(Arc::clone(&controller));
                    Ok(controller as std::sync::Arc<dyn ProviderRuntimeController>)
                },
            )
            .map_err(|error| runtime_registry_error_to_pedelec(error, "startup"))?;
        self.typed_controller
            .lock()
            .map_err(|_| {
                PedelecError::new(
                    error_codes::PROVIDER_PROTOCOL_ERROR,
                    "Codex controller mutex was poisoned",
                )
            })?
            .clone()
            .ok_or_else(|| {
                runtime_registry_error_to_pedelec(
                    RuntimeRegistryError::Initialization(
                        "Codex controller was not installed".to_string(),
                    ),
                    "startup",
                )
            })
    }

    fn fail_unhealthy_controller(&self, excluded_thread_id: Option<&str>) {
        let controller = self
            .typed_controller
            .lock()
            .ok()
            .and_then(|controller| controller.clone())
            .filter(|controller| !controller.is_healthy());
        let Some(controller) = controller else {
            return;
        };
        let error = PedelecError::with_details(
            error_codes::PROVIDER_RUNTIME_DISCONNECTED,
            "Codex App Server runtime disconnected",
            serde_json::json!({
                "provider": "codex",
                "operation": "runtime",
                "runtimeGeneration": controller.generation(),
                "processId": controller.process_id(),
                "reason": "replacement requested before disconnect event was reduced",
            }),
        );
        if let Ok(mut core) = self.core_runtime.lock() {
            crate::selection::fail_bound_runtime(
                &mut core,
                &self.members,
                excluded_thread_id,
                error,
            );
        }
    }

    fn start_rpc_traffic_pump(&self, controller: Arc<CodexAppServerController>) {
        let generation = controller.generation();
        if !self
            .traffic_pumps
            .lock()
            .map(|mut generations| generations.insert(generation))
            .unwrap_or(false)
        {
            return;
        }
        let runtime = Arc::clone(&self.core_runtime);
        let current_controller = Arc::clone(&self.typed_controller);
        let traffic_pumps = Arc::clone(&self.traffic_pumps);
        let process_id = controller.process_id();
        thread::spawn(move || {
            loop {
                match controller.recv_protocol_traffic_timeout(Duration::from_millis(50)) {
                    Ok(record) => {
                        let current = match current_controller.lock() {
                            Ok(current) => current,
                            Err(_) => break,
                        };
                        if !current
                            .as_ref()
                            .is_some_and(|active| active.generation() == generation)
                        {
                            break;
                        }
                        record_protocol_traffic(
                            &runtime,
                            pedelec_core::ProviderCode::Codex,
                            generation,
                            process_id,
                            record,
                        );
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        if !controller.is_healthy() {
                            break;
                        }
                        let is_current = current_controller
                            .lock()
                            .map(|current| {
                                current
                                    .as_ref()
                                    .is_some_and(|active| active.generation() == generation)
                            })
                            .unwrap_or(false);
                        if !is_current {
                            break;
                        }
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            if let Ok(mut generations) = traffic_pumps.lock() {
                generations.remove(&generation);
            }
        });
    }

    fn start_event_pump(&self, controller: Arc<CodexAppServerController>) {
        self.start_rpc_traffic_pump(Arc::clone(&controller));
        let generation = controller.generation();
        let should_start = self
            .event_pumps
            .lock()
            .map(|mut generations| generations.insert(generation))
            .unwrap_or(false);
        if !should_start {
            return;
        }
        let runtime = Arc::clone(&self.core_runtime);
        record_runtime_diagnostic(
            &runtime,
            ProviderRuntimeDiagnostic::ProviderRuntimeStarted {
                provider: pedelec_core::ProviderCode::Codex,
                runtime_generation: generation,
                process_id: controller.process_id(),
                selected_executable_path: self
                    .selection
                    .as_ref()
                    .map(|s| s.executable_path.clone()),
                selected_version: self.selection.as_ref().map(|s| s.version.clone()),
            },
        );
        let runtime = Arc::clone(&self.core_runtime);
        let current_controller = Arc::clone(&self.typed_controller);
        let event_pumps = Arc::clone(&self.event_pumps);
        let members = Arc::clone(&self.members);
        let generation = controller.generation();
        thread::spawn(move || {
            while let Ok(event) = controller.recv_event() {
                // Keep the generation identity held through the reduction.
                // A check followed by an unlocked Core mutation could let an
                // old callback land after a replacement controller is
                // installed.
                let current = match current_controller.lock() {
                    Ok(current) => current,
                    Err(_) => break,
                };
                if !current
                    .as_ref()
                    .is_some_and(|active| active.generation() == generation)
                {
                    // A late event from an older runtime generation must not
                    // mutate a replacement generation's Core state.
                    break;
                }
                match event {
                    CodexRuntimeEvent::TurnStarted {
                        pedelec_thread_id,
                        provider_thread_id,
                        provider_turn_id,
                    } => {
                        record_runtime_diagnostic(
                            &runtime,
                            ProviderRuntimeDiagnostic::ProviderRuntimeTurnStarted {
                                provider: pedelec_core::ProviderCode::Codex,
                                runtime_generation: controller.generation(),
                                process_id: controller.process_id(),
                                thread_id: pedelec_thread_id.clone(),
                                provider_thread_id: provider_thread_id.clone(),
                                provider_turn_id: provider_turn_id.clone(),
                            },
                        );
                        if let Ok(mut core) = runtime.lock() {
                            let _ = core.reduce_provider_runtime_event(
                                pedelec_core::ProviderRuntimeEvent::TurnStarted {
                                    thread_id: pedelec_thread_id,
                                    provider_turn_id,
                                },
                            );
                        }
                    }
                    CodexRuntimeEvent::AssistantDelta {
                        pedelec_thread_id,
                        provider_turn_id,
                        text,
                        ..
                    } => {
                        if let Ok(mut core) = runtime.lock() {
                            let _ = core.reduce_provider_runtime_event(
                                pedelec_core::ProviderRuntimeEvent::AssistantDelta {
                                    thread_id: pedelec_thread_id,
                                    provider_turn_id,
                                    text,
                                },
                            );
                        }
                    }
                    CodexRuntimeEvent::AssistantMessage {
                        pedelec_thread_id,
                        provider_turn_id,
                        text,
                        ..
                    } => {
                        if let Ok(mut core) = runtime.lock() {
                            let _ = core.reduce_provider_runtime_event(
                                pedelec_core::ProviderRuntimeEvent::AssistantMessage {
                                    thread_id: pedelec_thread_id,
                                    provider_turn_id,
                                    text,
                                },
                            );
                        }
                    }
                    CodexRuntimeEvent::ImageGeneration {
                        pedelec_thread_id,
                        provider_turn_id,
                        item_id,
                        result,
                        saved_path,
                        mime_type,
                        ..
                    } => {
                        if let Ok(mut core) = runtime.lock() {
                            if let Err(error) = materialize_codex_image(
                                &mut core,
                                &pedelec_thread_id,
                                provider_turn_id.as_deref(),
                                &item_id,
                                result.as_deref(),
                                saved_path.as_deref(),
                                mime_type.as_deref(),
                            ) {
                                let _ = core.reduce_provider_runtime_event(
                                    pedelec_core::ProviderRuntimeEvent::ProviderError {
                                        thread_id: pedelec_thread_id,
                                        provider_turn_id,
                                        error,
                                    },
                                );
                            }
                        }
                    }
                    CodexRuntimeEvent::UsageUpdated {
                        pedelec_thread_id,
                        provider_turn_id,
                        usage,
                        ..
                    } => {
                        let total_tokens = codex_cumulative_total_tokens(&usage);
                        if let Ok(mut core) = runtime.lock() {
                            // The opaque provider reducer is legacy,
                            // active-turn diagnostic state and may reject a
                            // restored/out-of-turn notification. Codex's
                            // cumulative session total below is independent
                            // of that validation.
                            let _ = core.reduce_provider_runtime_event(
                                pedelec_core::ProviderRuntimeEvent::UsageUpdated {
                                    thread_id: pedelec_thread_id.clone(),
                                    provider_turn_id,
                                    usage,
                                },
                            );
                            if let Some(total_tokens) = total_tokens {
                                // Codex reports a cumulative session/thread
                                // total. Repeated snapshots are assigned to
                                // Core's monotonic normalized state.
                                let _ =
                                    core.set_session_total_tokens(&pedelec_thread_id, total_tokens);
                            }
                        }
                    }
                    CodexRuntimeEvent::TurnCompleted {
                        pedelec_thread_id,
                        provider_thread_id,
                        provider_turn_id,
                        status,
                        error,
                    } => {
                        record_runtime_diagnostic(
                            &runtime,
                            ProviderRuntimeDiagnostic::ProviderRuntimeTurnCompleted {
                                provider: pedelec_core::ProviderCode::Codex,
                                runtime_generation: controller.generation(),
                                process_id: controller.process_id(),
                                thread_id: pedelec_thread_id.clone(),
                                provider_thread_id: provider_thread_id.clone(),
                                provider_turn_id: provider_turn_id.clone(),
                                status: codex_turn_status_label(status).to_string(),
                            },
                        );
                        let success = status == CodexTurnStatus::Completed;
                        let error = if success {
                            None
                        } else {
                            Some(codex_turn_completion_error(
                                &pedelec_thread_id,
                                &provider_thread_id,
                                provider_turn_id.as_deref(),
                                status,
                                error,
                                controller.generation(),
                                controller.process_id(),
                            ))
                        };
                        let event = match error {
                            Some(error) if status == CodexTurnStatus::Interrupted => {
                                pedelec_core::ProviderRuntimeEvent::TurnInterrupted {
                                    thread_id: pedelec_thread_id,
                                    provider_turn_id,
                                    error,
                                }
                            }
                            error => pedelec_core::ProviderRuntimeEvent::TurnCompleted {
                                thread_id: pedelec_thread_id,
                                provider_turn_id,
                                success,
                                error,
                            },
                        };
                        if let Ok(mut core) = runtime.lock() {
                            let _ = core.reduce_provider_runtime_event(event);
                        }
                    }
                    CodexRuntimeEvent::ProtocolError {
                        pedelec_thread_id,
                        provider_thread_id,
                        operation,
                        message,
                    } => {
                        controller.retire_for_protocol_error();
                        let error = PedelecError::with_details(
                            error_codes::PROVIDER_PROTOCOL_ERROR,
                            message,
                            serde_json::json!({
                                "provider": "codex",
                                "operation": operation,
                                "stage": "stream",
                                "providerThreadId": provider_thread_id,
                                "runtimeGeneration": controller.generation(),
                                "processId": controller.process_id(),
                            }),
                        );
                        record_runtime_diagnostic(
                            &runtime,
                            ProviderRuntimeDiagnostic::ProviderRuntimeError {
                                provider: pedelec_core::ProviderCode::Codex,
                                runtime_generation: Some(controller.generation()),
                                process_id: Some(controller.process_id()),
                                thread_id: pedelec_thread_id,
                                provider_thread_id,
                                provider_turn_id: None,
                                code: error_codes::PROVIDER_PROTOCOL_ERROR.to_string(),
                                message: error.message.clone(),
                                details: error.details.clone(),
                            },
                        );
                        if let Ok(mut core) = runtime.lock() {
                            crate::selection::fail_bound_runtime(&mut core, &members, None, error);
                        }
                    }
                    CodexRuntimeEvent::Disconnected {
                        generation,
                        pid,
                        attachments,
                        reason,
                    } => {
                        let reason_text = format!("{reason:?}");
                        record_runtime_diagnostic(
                            &runtime,
                            ProviderRuntimeDiagnostic::ProviderRuntimeDisconnected {
                                provider: pedelec_core::ProviderCode::Codex,
                                runtime_generation: generation,
                                process_id: pid,
                                thread_id: None,
                                provider_thread_id: None,
                                reason: reason_text.clone(),
                            },
                        );
                        for attachment in &attachments {
                            record_runtime_diagnostic(
                                &runtime,
                                ProviderRuntimeDiagnostic::ProviderRuntimeDisconnected {
                                    provider: pedelec_core::ProviderCode::Codex,
                                    runtime_generation: generation,
                                    process_id: pid,
                                    thread_id: Some(attachment.pedelec_thread_id.clone()),
                                    provider_thread_id: Some(attachment.provider_thread_id.clone()),
                                    reason: reason_text.clone(),
                                },
                            );
                        }
                        let error = PedelecError::with_details(
                            error_codes::PROVIDER_RUNTIME_DISCONNECTED,
                            "Codex App Server runtime disconnected",
                            serde_json::json!({
                                "provider": "codex",
                                "operation": "runtime",
                                "runtimeGeneration": generation,
                                "processId": pid,
                                "reason": reason_text,
                                "attachments": attachments
                                    .iter()
                                    .map(|attachment| {
                                        serde_json::json!({
                                            "pedelecThreadId": attachment.pedelec_thread_id,
                                            "providerThreadId": attachment.provider_thread_id,
                                        })
                                    })
                                    .collect::<Vec<_>>(),
                            }),
                        );
                        if let Ok(mut core) = runtime.lock() {
                            crate::selection::fail_bound_runtime(&mut core, &members, None, error);
                        }
                        mark_runtime_stopped(&runtime, &controller, "runtime disconnected");
                        break;
                    }
                    CodexRuntimeEvent::Notification { .. } => {}
                    CodexRuntimeEvent::Stderr { text } => {
                        record_runtime_diagnostic(
                            &runtime,
                            codex_runtime_stderr_diagnostic(
                                controller.generation(),
                                controller.process_id(),
                                text,
                            ),
                        );
                    }
                }
            }
            if let Ok(mut generations) = event_pumps.lock() {
                generations.remove(&generation);
            }
        });
    }
}

impl PersistentRuntimeDispatcher for CodexRuntimeDispatcher {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError> {
        if operation.provider() != &pedelec_core::ProviderCode::Codex {
            return Err(PedelecError::new(
                error_codes::PROVIDER_UNSUPPORTED,
                "provider runtime received an operation for another provider",
            ));
        }
        // Legacy protocol fixtures can bypass discovery; production always
        // captures Core's completed scan before entering a generation.
        if self.selection.is_none() && self.program_override.is_none() {
            return self.router.dispatch(
                &self.core_runtime,
                &self.owner,
                pedelec_core::ProviderCode::Codex,
                operation,
                |selection, key| {
                    let mut child = Self::new(self.owner.clone(), self.core_runtime.clone());
                    child.program_override = Some(selection.executable_path.clone());
                    child.process_cwd = self.process_cwd.clone();

                    child.selection = Some(selection);
                    child.registry_key = Some(key);
                    child
                },
                |child| {
                    child
                        .typed_controller
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_none_or(|c| c.is_healthy())
                },
                |child, operation| {
                    let id = operation.thread_id().to_owned();
                    let ending = matches!(operation, PersistentRuntimeOperation::EndSession { .. });
                    let already_bound = child.members.lock().unwrap().contains(&id);
                    let disconnected = child
                        .typed_controller
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_some_and(|c| !c.is_healthy());
                    if !ending && already_bound && disconnected {
                        child.fail_unhealthy_controller(None);
                        return Err(PedelecError::new(
                            error_codes::PROVIDER_RUNTIME_DISCONNECTED,
                            "bound provider runtime disconnected",
                        ));
                    }
                    child.members.lock().unwrap().insert(id.clone());
                    let result = child.dispatch_generation(operation);
                    if ending || (!already_bound && result.is_err()) {
                        child.members.lock().unwrap().remove(&id);
                    }
                    result
                },
            );
        }
        let id = operation.thread_id().to_owned();
        let ending = matches!(operation, PersistentRuntimeOperation::EndSession { .. });
        self.members.lock().unwrap().insert(id.clone());
        let result = self.dispatch_generation(operation);
        if ending {
            self.members.lock().unwrap().remove(&id);
        }
        result
    }

    fn stop_turn(
        &self,
        intent: &PersistentProviderStopIntent,
    ) -> Result<ProviderStopDispatch, PedelecError> {
        if self.selection.is_none() && self.program_override.is_none() {
            return match self.router.bound(&intent.thread_id) {
                Some(child) => child.stop_generation_turn(intent),
                None => Ok(ProviderStopDispatch::NotReady),
            };
        }
        self.stop_generation_turn(intent)
    }

    fn abandon_stop(&self, intent: &PersistentProviderStopIntent, error: &PedelecError) {
        if self.selection.is_none() && self.program_override.is_none() {
            if let Some(child) = self.router.bound(&intent.thread_id) {
                child.abandon_generation_stop(error);
            }
            return;
        }
        self.abandon_generation_stop(error);
    }
}

impl CodexRuntimeDispatcher {
    fn stop_generation_turn(
        &self,
        intent: &PersistentProviderStopIntent,
    ) -> Result<ProviderStopDispatch, PedelecError> {
        let controller = self.typed_controller.lock().unwrap().clone();
        let Some(controller) = controller else {
            return Ok(ProviderStopDispatch::NotReady);
        };
        match controller.request_interrupt(&intent.thread_id, &intent.local_turn_id) {
            Ok(CodexInterruptRequest::NotReady) => Ok(ProviderStopDispatch::NotReady),
            Ok(CodexInterruptRequest::Requested) => Ok(ProviderStopDispatch::Requested),
            Err(error) => Err(codex_error_to_pedelec_with_context(
                error,
                Some(&controller),
                &intent.thread_id,
                intent.provider_session_id.as_deref(),
                intent.active_provider_turn_id.as_deref(),
                "stop",
            )),
        }
    }

    /// An unconfirmed interrupt may still be mutating the workspace, and every
    /// thread on a generation shares its process, so the generation goes.
    fn abandon_generation_stop(&self, error: &PedelecError) {
        let Some(controller) = self.current_controller() else {
            return;
        };
        controller.retire_for_protocol_error();
        if let Ok(mut core) = self.core_runtime.lock() {
            crate::selection::fail_bound_runtime(&mut core, &self.members, None, error.clone());
        }
    }

    fn dispatch_generation(
        &self,
        operation: PersistentRuntimeOperation,
    ) -> Result<(), PedelecError> {
        if let PersistentRuntimeOperation::EndSession { session } = &operation {
            if session.provider != pedelec_core::ProviderCode::Codex {
                return Err(PedelecError::new(
                    error_codes::PROVIDER_UNSUPPORTED,
                    "Codex runtime received a non-Codex end operation",
                ));
            }
            return self.dispatch_end_session(session);
        }

        let (thread_id, runtime_file) = match &operation {
            PersistentRuntimeOperation::EnsureSession { session } => {
                if session.provider != pedelec_core::ProviderCode::Codex {
                    return Err(PedelecError::new(
                        error_codes::PROVIDER_UNSUPPORTED,
                        "Codex runtime received a non-Codex session",
                    ));
                }
                (
                    session.thread_id.clone(),
                    session.core_ipc_runtime_file_path.clone(),
                )
            }
            PersistentRuntimeOperation::StartTurn { turn } => {
                if turn.session.provider != pedelec_core::ProviderCode::Codex {
                    return Err(PedelecError::new(
                        error_codes::PROVIDER_UNSUPPORTED,
                        "Codex runtime received a non-Codex turn",
                    ));
                }
                (
                    turn.thread_id.clone(),
                    turn.session.core_ipc_runtime_file_path.clone(),
                )
            }
            PersistentRuntimeOperation::EndSession { .. } => {
                unreachable!("persistent Codex end operations are handled before session dispatch")
            }
        };

        let controller = self.controller_for(&runtime_file, &thread_id)?;
        // Install the pump after the controller is in the registry, so the
        // controller remains alive for its entire receive loop. Starting it
        // for every operation also makes a runtime replacement observable if
        // a later operation is the first one to reach the dispatcher.
        self.start_event_pump(Arc::clone(&controller));

        match operation {
            PersistentRuntimeOperation::EnsureSession { session } => {
                let config = codex_session_config(&session)?;
                let result = controller.ensure_session(
                    &thread_id,
                    session.provider_session_id.as_deref(),
                    &config,
                );
                match result {
                    Ok(result) => {
                        let provider_thread_id = result.provider_thread_id.clone();
                        self.core_runtime
                            .lock()
                            .map_err(|_| {
                                PedelecError::new(
                                    error_codes::CORE_RUNTIME_UNAVAILABLE,
                                    "Core runtime mutex was poisoned",
                                )
                            })?
                            .reduce_provider_runtime_event(
                                pedelec_core::ProviderRuntimeEvent::SessionReady {
                                    thread_id: thread_id.clone(),
                                    provider_session_id: provider_thread_id.clone(),
                                },
                            )?;
                        self.record_runtime_diagnostic(
                            ProviderRuntimeDiagnostic::ProviderRuntimeAttached {
                                provider: pedelec_core::ProviderCode::Codex,
                                runtime_generation: controller.generation(),
                                process_id: controller.process_id(),
                                thread_id,
                                provider_thread_id,
                                resumed: result.resumed,
                            },
                        );
                        Ok(())
                    }
                    Err(error) => Err(codex_error_to_pedelec_with_context(
                        error,
                        Some(&controller),
                        &thread_id,
                        session.provider_session_id.as_deref(),
                        None,
                        "admission",
                    )),
                }
            }
            PersistentRuntimeOperation::StartTurn { turn } => {
                let config = codex_session_config(&turn.session)?;
                let session = controller
                    .ensure_session(&thread_id, turn.provider_session_id.as_deref(), &config)
                    .map_err(|error| {
                        codex_error_to_pedelec_with_context(
                            error,
                            Some(&controller),
                            &thread_id,
                            turn.provider_session_id.as_deref(),
                            None,
                            "admission",
                        )
                    })?;
                if let Err(error) = self_reduce_session_ready(
                    &self.core_runtime,
                    &thread_id,
                    &session.provider_thread_id,
                ) {
                    return Err(error);
                }
                self.record_runtime_diagnostic(
                    ProviderRuntimeDiagnostic::ProviderRuntimeAttached {
                        provider: pedelec_core::ProviderCode::Codex,
                        runtime_generation: controller.generation(),
                        process_id: controller.process_id(),
                        thread_id: thread_id.clone(),
                        provider_thread_id: session.provider_thread_id.clone(),
                        resumed: session.resumed,
                    },
                );
                let turn_config = CodexTurnConfig {
                    input: turn.message,
                    cwd: turn.session.workspace_path,
                    model: turn.session.model,
                    effort: turn.session.reasoning_effort.map(|effort| match effort {
                        pedelec_core::CodexReasoningEffort::Low => CodexReasoningEffort::Low,
                        pedelec_core::CodexReasoningEffort::Medium => CodexReasoningEffort::Medium,
                        pedelec_core::CodexReasoningEffort::High => CodexReasoningEffort::High,
                        pedelec_core::CodexReasoningEffort::XHigh => CodexReasoningEffort::XHigh,
                        pedelec_core::CodexReasoningEffort::Max => CodexReasoningEffort::Max,
                    }),
                    approval_policy: CodexApprovalPolicy::Never,
                    sandbox_policy: CodexTurnSandboxPolicy::DangerFullAccess,
                };
                controller
                    .start_turn(
                        &thread_id,
                        &session.provider_thread_id,
                        &turn.local_turn_id,
                        &turn_config,
                    )
                    .map_err(|error| {
                        codex_error_to_pedelec_with_context(
                            error,
                            Some(&controller),
                            &thread_id,
                            Some(&session.provider_thread_id),
                            None,
                            "admission",
                        )
                    })?;
                Ok(())
            }
            PersistentRuntimeOperation::EndSession { .. } => Ok(()),
        }
    }
}

impl CodexRuntimeDispatcher {
    fn record_runtime_diagnostic(&self, diagnostic: ProviderRuntimeDiagnostic) {
        record_runtime_diagnostic(&self.core_runtime, diagnostic);
    }

    /// Stops the app-lifetime Codex runtime and publishes the lifecycle
    /// diagnostic before the owner closes its registry. The runtime is not
    /// stopped when the last Pedelec session ends.
    pub fn shutdown(&self) -> Vec<String> {
        self.router
            .for_each(|child| child.record_shutdown_diagnostic());
        self.record_shutdown_diagnostic();
        self.owner.shutdown()
    }

    fn record_shutdown_diagnostic(&self) {
        let controller = self
            .typed_controller
            .lock()
            .ok()
            .and_then(|controller| controller.clone());
        if let Some(controller) = controller {
            mark_runtime_stopped(&self.core_runtime, &controller, "desktop shutdown");
        }
    }

    fn current_controller(&self) -> Option<Arc<CodexAppServerController>> {
        self.typed_controller
            .lock()
            .ok()
            .and_then(|controller| controller.clone())
            .filter(|controller| controller.is_healthy())
    }

    fn dispatch_end_session(
        &self,
        session: &pedelec_core::PersistentProviderEndIntent,
    ) -> Result<(), PedelecError> {
        let Some(controller) = self.current_controller() else {
            if session.active_provider_turn_id.is_some() {
                let error = runtime_disconnect_end_error(
                    session,
                    "the active Codex turn has no healthy runtime generation",
                    None,
                );
                if let Ok(mut core) = self.core_runtime.lock() {
                    crate::selection::fail_bound_runtime(
                        &mut core,
                        &self.members,
                        None,
                        error.clone(),
                    );
                }
                return Err(error);
            }
            // An idle detached session must not cause a new App Server to be
            // started solely for unsubscribe cleanup.
            return Ok(());
        };

        match controller.end_session(
            &session.thread_id,
            session.active_provider_turn_id.as_deref(),
        ) {
            Ok(()) => Ok(()),
            Err(error) => {
                // Any inability to prove an active interrupt is a hard safety
                // failure. Stop the shared generation and reduce every active
                // Codex thread; Core finalizes the target end operation.
                controller.retire_for_protocol_error();
                let mapped =
                    runtime_disconnect_end_error(session, &error.to_string(), Some(&controller));
                if let Ok(mut core) = self.core_runtime.lock() {
                    crate::selection::fail_bound_runtime(&mut core, &self.members, None, mapped);
                }
                Err(codex_error_to_pedelec_with_context(
                    error,
                    Some(&controller),
                    &session.thread_id,
                    session.provider_session_id.as_deref(),
                    session.active_provider_turn_id.as_deref(),
                    "end",
                ))
            }
        }
    }
}

fn runtime_disconnect_end_error(
    session: &pedelec_core::PersistentProviderEndIntent,
    message: &str,
    controller: Option<&CodexAppServerController>,
) -> PedelecError {
    let mut details = serde_json::json!({
        "provider": "codex",
        "operation": "end",
        "threadId": session.thread_id,
        "reason": message,
    });
    if let Some(provider_session_id) = &session.provider_session_id {
        details["providerThreadId"] = serde_json::json!(provider_session_id);
    }
    if let Some(provider_turn_id) = &session.active_provider_turn_id {
        details["providerTurnId"] = serde_json::json!(provider_turn_id);
    }
    if let Some(controller) = controller {
        details["runtimeGeneration"] = serde_json::json!(controller.generation());
        details["processId"] = serde_json::json!(controller.process_id());
    }
    PedelecError::with_details(
        error_codes::PROVIDER_RUNTIME_DISCONNECTED,
        "Codex App Server runtime was hard-stopped after active interruption could not be confirmed",
        details,
    )
}

fn record_runtime_diagnostic(runtime: &SharedCoreRuntime, diagnostic: ProviderRuntimeDiagnostic) {
    if let Ok(mut core) = runtime.lock() {
        core.record_provider_runtime_diagnostic(diagnostic);
    }
}

fn codex_runtime_stderr_diagnostic(
    runtime_generation: u64,
    process_id: u32,
    text: String,
) -> ProviderRuntimeDiagnostic {
    ProviderRuntimeDiagnostic::ProviderRuntimeStderr {
        provider: pedelec_core::ProviderCode::Codex,
        runtime_generation,
        process_id,
        text,
    }
}

pub(crate) fn record_protocol_traffic(
    runtime: &SharedCoreRuntime,
    provider: pedelec_core::ProviderCode,
    runtime_generation: u64,
    process_id: u32,
    record: ProtocolTrafficRecord,
) {
    if let Ok(mut core) = runtime.lock() {
        core.record_provider_protocol_traffic(ProviderProtocolTraffic {
            event_type: "provider_protocol_traffic".to_string(),
            provider,
            runtime_generation,
            process_id,
            thread_id: record.thread_id,
            ts: record.ts,
            direction: record.direction,
            kind: record.kind,
            message: record.message,
            unmatched: record.unmatched.then_some(true),
        });
    }
}

fn mark_runtime_stopped(
    runtime: &SharedCoreRuntime,
    controller: &CodexAppServerController,
    reason: &str,
) {
    if controller.claim_stopped_diagnostic() {
        record_runtime_diagnostic(
            runtime,
            ProviderRuntimeDiagnostic::ProviderRuntimeStopped {
                provider: pedelec_core::ProviderCode::Codex,
                runtime_generation: controller.generation(),
                process_id: controller.process_id(),
                reason: reason.to_string(),
            },
        );
    }
}

fn codex_turn_status_label(status: CodexTurnStatus) -> &'static str {
    match status {
        CodexTurnStatus::Completed => "completed",
        CodexTurnStatus::Failed => "failed",
        CodexTurnStatus::Interrupted => "interrupted",
    }
}

fn codex_cumulative_total_tokens(usage: &Value) -> Option<u64> {
    usage
        .get("total")
        .and_then(Value::as_object)
        .and_then(|total| total.get("totalTokens"))
        .and_then(Value::as_u64)
}

const MAX_RUNTIME_DIAGNOSTIC_TEXT_BYTES: usize = 4096;

fn truncate_diagnostic_text(text: &str) -> String {
    if text.len() <= MAX_RUNTIME_DIAGNOSTIC_TEXT_BYTES {
        return text.to_string();
    }
    let mut end = MAX_RUNTIME_DIAGNOSTIC_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

fn self_reduce_session_ready(
    runtime: &SharedCoreRuntime,
    thread_id: &str,
    provider_thread_id: &str,
) -> Result<(), PedelecError> {
    runtime
        .lock()
        .map_err(|_| {
            PedelecError::new(
                error_codes::CORE_RUNTIME_UNAVAILABLE,
                "Core runtime mutex was poisoned",
            )
        })?
        .reduce_provider_runtime_event(pedelec_core::ProviderRuntimeEvent::SessionReady {
            thread_id: thread_id.to_string(),
            provider_session_id: provider_thread_id.to_string(),
        })
}

fn codex_session_config(
    session: &pedelec_core::PersistentProviderSessionIntent,
) -> Result<CodexSessionConfig, PedelecError> {
    let effort = session.reasoning_effort.map(|effort| match effort {
        pedelec_core::CodexReasoningEffort::Low => CodexReasoningEffort::Low,
        pedelec_core::CodexReasoningEffort::Medium => CodexReasoningEffort::Medium,
        pedelec_core::CodexReasoningEffort::High => CodexReasoningEffort::High,
        pedelec_core::CodexReasoningEffort::XHigh => CodexReasoningEffort::XHigh,
        pedelec_core::CodexReasoningEffort::Max => CodexReasoningEffort::Max,
    });
    let approval_policy = match session.approval_policy {
        pedelec_core::PersistentApprovalPolicy::Never => CodexApprovalPolicy::Never,
    };
    let sandbox = match session.sandbox_policy {
        pedelec_core::PersistentSandboxPolicy::ReadOnly => CodexSandboxMode::ReadOnly,
    };
    let config = CodexSessionConfig {
        model: session.model.clone(),
        effort,
        cwd: session.workspace_path.clone(),
        approval_policy,
        sandbox,
        developer_instructions: session.host_instructions.clone(),
        config: session.config.clone(),
    };
    config
        .validate()
        .map_err(|error| codex_error_to_pedelec(error, None))?;
    Ok(config)
}

fn runtime_registry_error_to_pedelec(error: RuntimeRegistryError, operation: &str) -> PedelecError {
    PedelecError::with_details(
        error_codes::PROVIDER_RUNTIME_START_FAILED,
        "Codex App Server runtime could not be started",
        serde_json::json!({
            "provider": "codex",
            "operation": operation,
            "error": error.to_string(),
        }),
    )
}

fn codex_error_to_pedelec(
    error: CodexRuntimeError,
    controller: Option<&CodexAppServerController>,
) -> PedelecError {
    let (code, operation) = match &error {
        CodexRuntimeError::RuntimeStart { operation, .. } => {
            (error_codes::PROVIDER_RUNTIME_START_FAILED, operation)
        }
        CodexRuntimeError::RuntimeDisconnected { operation, .. } => {
            (error_codes::PROVIDER_RUNTIME_DISCONNECTED, operation)
        }
        CodexRuntimeError::Protocol { operation, .. } => {
            (error_codes::PROVIDER_PROTOCOL_ERROR, operation)
        }
        CodexRuntimeError::Request { operation, .. } => {
            (error_codes::PROVIDER_REQUEST_FAILED, operation)
        }
    };
    let mut details = serde_json::json!({
        "provider": "codex",
        "operation": operation,
        "error": error.to_string(),
    });
    if let CodexRuntimeError::Request {
        details: Some(rpc_details),
        ..
    } = &error
    {
        details["rpc"] = rpc_details.clone();
    }
    if let Some(controller) = controller {
        details["runtimeGeneration"] = serde_json::json!(controller.generation());
        details["processId"] = serde_json::json!(controller.process_id());
    }
    PedelecError::with_details(code, error.to_string(), details)
}

fn codex_error_to_pedelec_with_context(
    error: CodexRuntimeError,
    controller: Option<&CodexAppServerController>,
    thread_id: &str,
    provider_thread_id: Option<&str>,
    provider_turn_id: Option<&str>,
    stage: &str,
) -> PedelecError {
    let mut mapped = codex_error_to_pedelec(error.clone(), controller);
    let mut details = mapped
        .details
        .take()
        .unwrap_or_else(|| serde_json::json!({}));
    details["provider"] = serde_json::json!("codex");
    details["threadId"] = serde_json::json!(thread_id);
    details["stage"] = serde_json::json!(stage);
    if let Some(provider_thread_id) = provider_thread_id {
        details["providerThreadId"] = serde_json::json!(provider_thread_id);
    }
    if let Some(provider_turn_id) = provider_turn_id {
        details["providerTurnId"] = serde_json::json!(provider_turn_id);
    }
    mapped.details = Some(details);
    mapped
}

fn codex_turn_completion_error(
    thread_id: &str,
    provider_thread_id: &str,
    provider_turn_id: Option<&str>,
    status: CodexTurnStatus,
    codex_error: Option<Value>,
    runtime_generation: u64,
    process_id: u32,
) -> PedelecError {
    let message = codex_error
        .as_ref()
        .and_then(|error| error.get("message"))
        .and_then(Value::as_str)
        .filter(|message| !message.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            match status {
                CodexTurnStatus::Failed => "Codex turn failed",
                CodexTurnStatus::Interrupted => "Codex turn was interrupted",
                CodexTurnStatus::Completed => "Codex turn failed",
            }
            .to_string()
        });
    let mut details = serde_json::json!({
        "provider": "codex",
        "operation": "turn",
        "stage": "completed",
        "threadId": thread_id,
        "providerThreadId": provider_thread_id,
        "runtimeGeneration": runtime_generation,
        "processId": process_id,
        "status": match status {
            CodexTurnStatus::Completed => "completed",
            CodexTurnStatus::Failed => "failed",
            CodexTurnStatus::Interrupted => "interrupted",
        },
    });
    if let Some(provider_turn_id) = provider_turn_id {
        details["providerTurnId"] = serde_json::json!(provider_turn_id);
    }
    if let Some(codex_error) = codex_error {
        details["codexError"] = codex_error;
    }
    PedelecError::with_details(error_codes::PROVIDER_REQUEST_FAILED, message, details)
}

#[derive(Debug, Default)]
pub struct RejectPersistentRuntimeDispatcher;

impl PersistentRuntimeDispatcher for RejectPersistentRuntimeDispatcher {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError> {
        Err(PedelecError::with_details(
            error_codes::PROVIDER_RUNTIME_START_FAILED,
            "persistent provider runtime dispatcher is unavailable",
            serde_json::json!({
                "threadId": operation.thread_id(),
                "operation": format!("{:?}", operation.kind())
            }),
        ))
    }
}

#[derive(Debug, Default)]
pub struct RejectDenoRuntimeDispatcher;

impl DenoRuntimeDispatcher for RejectDenoRuntimeDispatcher {
    fn dispatch(&self, intent: DenoExecutionIntent) -> Result<DenoRunOutput, PedelecError> {
        Err(PedelecError::with_details(
            error_codes::DENO_RUNTIME_UNAVAILABLE,
            "Deno runtime dispatcher is unavailable",
            serde_json::json!({
                "threadId": intent.thread_id,
                "target": intent.target,
            }),
        ))
    }
}

/// Desktop capabilities that Core IPC can invoke without coupling the Core
/// runtime to a particular desktop toolkit.
pub trait CoreIpcPlatformServices: Send + Sync + 'static {
    fn pick_directory(&self) -> Result<Option<PathBuf>, PedelecError>;

    /// Verify the request against an out-of-band managed Native session.
    /// Implementations must bind the authenticated Extension connection, SDK
    /// Instance requirement and current Agent/Full Access grants. Neither
    /// callerOrigin nor payload approval booleans are evidence of authority.
    /// Return the Core-issued capability stored in that managed session.
    /// For revoke requests, authenticate the session even after its grant has
    /// been withdrawn. Legacy/unconfigured transports fail closed.
    fn authorize_extension_runtime_request(
        &self,
        _request: &CoreIpcRequest,
    ) -> Result<pedelec_core::ExtensionRuntimeAuthorization, PedelecError> {
        Err(PedelecError::new(
            error_codes::INVALID_INPUT,
            "trusted Extension Runtime authorization is unavailable",
        ))
    }
}

#[derive(Debug, Default)]
pub struct NoopCoreIpcPlatformServices;

mod native_runtime;
pub use native_runtime::{attest_native_runtime_request, NativeRuntimePlatformServices};

impl CoreIpcPlatformServices for NoopCoreIpcPlatformServices {
    fn pick_directory(&self) -> Result<Option<PathBuf>, PedelecError> {
        Err(PedelecError::new(
            error_codes::DIRECTORY_PICKER_FAILED,
            "native directory picker is unavailable",
        ))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeFile {
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub endpoint: String,
    pub pid: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoreIpcRequest {
    pub request_id: String,
    pub r#type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_origin: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_sdk_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoreIpcResponse {
    pub request_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<PedelecError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CoreIpcEventMessage {
    pub r#type: String,
    pub event: ThreadEvent,
}

pub struct CoreIpcServerHandle {
    pub runtime_file: RuntimeFile,
    pub runtime_file_path: PathBuf,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawCoreIpcRequest {
    request_id: Option<String>,
    r#type: Option<String>,
    payload: Option<Value>,
    caller_origin: Option<String>,
    caller_sdk_version: Option<String>,
}

#[derive(Clone)]
struct HandledCoreIpcResponse {
    response: CoreIpcResponse,
    tool_delivery_request_id: Option<String>,
}

#[derive(Default)]
struct CoreIpcToolCallRequestCache {
    inner: Mutex<CoreIpcToolCallRequestCacheInner>,
}

#[derive(Default)]
struct CoreIpcToolCallRequestCacheInner {
    entries: HashMap<String, Arc<CoreIpcToolCallRequestCacheEntry>>,
    reserved_bytes: usize,
}

struct CoreIpcToolCallRequestCacheEntry {
    request_identity: Vec<u8>,
    request_id_bytes: usize,
    reserved_bytes: AtomicUsize,
    state: Mutex<CoreIpcToolCallRequestCacheEntryState>,
    ready: Condvar,
}

enum CoreIpcToolCallRequestCacheEntryState {
    Pending,
    Ready {
        response: Vec<u8>,
        tool_delivery_request_id: Option<String>,
        completed_at: Instant,
    },
}

enum CoreIpcToolCallRequestCacheClaim {
    Owner(Arc<CoreIpcToolCallRequestCacheEntry>),
    Existing(Arc<CoreIpcToolCallRequestCacheEntry>),
}

impl CoreIpcToolCallRequestCache {
    fn acquire(
        &self,
        request: &CoreIpcRequest,
    ) -> Result<Option<CoreIpcToolCallRequestCacheClaim>, PedelecError> {
        let mut inner = self.inner.lock().unwrap();
        Self::purge_expired(&mut inner, Instant::now());

        if let Some(entry) = inner.entries.get(&request.request_id).cloned() {
            let request_identity = serde_json::to_vec(request)
                .map_err(|_| Self::cache_capacity_error(&request.request_id))?;
            if entry.request_identity != request_identity {
                return Err(Self::request_id_collision_error(&request.request_id));
            }
            if request.r#type != "tool_call" {
                return Err(Self::request_id_collision_error(&request.request_id));
            }
            return Ok(Some(CoreIpcToolCallRequestCacheClaim::Existing(entry)));
        }

        if request.r#type != "tool_call" {
            return Ok(None);
        }

        let request_identity = serde_json::to_vec(request)
            .map_err(|_| Self::cache_capacity_error(&request.request_id))?;
        let reserved_bytes = request_identity
            .len()
            .saturating_add(request.request_id.len())
            .saturating_add(MAX_CORE_IPC_MESSAGE_BYTES)
            .saturating_add(TOOL_CALL_REQUEST_IDEMPOTENCY_DELIVERY_ID_RESERVE_BYTES);
        if reserved_bytes > TOOL_CALL_REQUEST_IDEMPOTENCY_MAX_BYTES {
            return Err(Self::cache_capacity_error(&request.request_id));
        }

        while inner.entries.len() >= TOOL_CALL_REQUEST_IDEMPOTENCY_MAX_ENTRIES
            || inner.reserved_bytes.saturating_add(reserved_bytes)
                > TOOL_CALL_REQUEST_IDEMPOTENCY_MAX_BYTES
        {
            let oldest_completed_id = inner
                .entries
                .iter()
                .filter_map(|(request_id, entry)| {
                    Self::completed_at(entry).map(|completed_at| (request_id.clone(), completed_at))
                })
                .min_by_key(|(_, completed_at)| *completed_at)
                .map(|(request_id, _)| request_id);
            let Some(oldest_completed_id) = oldest_completed_id else {
                return Err(Self::cache_capacity_error(&request.request_id));
            };
            Self::remove_entry(&mut inner, &oldest_completed_id);
        }

        let entry = Arc::new(CoreIpcToolCallRequestCacheEntry {
            request_identity,
            request_id_bytes: request.request_id.len(),
            reserved_bytes: AtomicUsize::new(reserved_bytes),
            state: Mutex::new(CoreIpcToolCallRequestCacheEntryState::Pending),
            ready: Condvar::new(),
        });
        inner.reserved_bytes += reserved_bytes;
        inner
            .entries
            .insert(request.request_id.clone(), Arc::clone(&entry));
        Ok(Some(CoreIpcToolCallRequestCacheClaim::Owner(entry)))
    }

    fn complete(
        &self,
        entry: &CoreIpcToolCallRequestCacheEntry,
        handled: HandledCoreIpcResponse,
    ) -> Result<(), PedelecError> {
        let response = serde_json::to_vec(&handled.response).map_err(|_| {
            PedelecError::new(
                error_codes::IPC_UNAVAILABLE,
                "Core IPC tool-call response could not be cached",
            )
        })?;
        let mut inner = self.inner.lock().unwrap();
        let mut state = entry.state.lock().unwrap();
        let retained_bytes = entry
            .request_identity
            .len()
            .saturating_add(entry.request_id_bytes)
            .saturating_add(response.len())
            .saturating_add(
                handled
                    .tool_delivery_request_id
                    .as_ref()
                    .map_or(0, String::len),
            );
        let reserved_bytes = entry.reserved_bytes.load(Ordering::Relaxed);
        if retained_bytes <= reserved_bytes {
            inner.reserved_bytes = inner
                .reserved_bytes
                .saturating_sub(reserved_bytes - retained_bytes);
            entry
                .reserved_bytes
                .store(retained_bytes, Ordering::Relaxed);
        }
        *state = CoreIpcToolCallRequestCacheEntryState::Ready {
            response,
            tool_delivery_request_id: handled.tool_delivery_request_id,
            completed_at: Instant::now(),
        };
        entry.ready.notify_all();
        Ok(())
    }

    fn wait_for_result(
        entry: &CoreIpcToolCallRequestCacheEntry,
    ) -> Result<HandledCoreIpcResponse, PedelecError> {
        let mut state = entry.state.lock().unwrap();
        loop {
            match &*state {
                CoreIpcToolCallRequestCacheEntryState::Pending => {
                    state = entry.ready.wait(state).unwrap();
                }
                CoreIpcToolCallRequestCacheEntryState::Ready {
                    response,
                    tool_delivery_request_id,
                    ..
                } => {
                    let response = serde_json::from_slice(response).map_err(|_| {
                        PedelecError::new(
                            error_codes::IPC_UNAVAILABLE,
                            "cached Core IPC tool-call response was invalid",
                        )
                    })?;
                    return Ok(HandledCoreIpcResponse {
                        response,
                        tool_delivery_request_id: tool_delivery_request_id.clone(),
                    });
                }
            }
        }
    }

    fn purge_expired(inner: &mut CoreIpcToolCallRequestCacheInner, now: Instant) {
        let expired_ids = inner
            .entries
            .iter()
            .filter_map(|(request_id, entry)| {
                Self::completed_at(entry)
                    .filter(|completed_at| {
                        now.saturating_duration_since(*completed_at)
                            >= TOOL_CALL_REQUEST_IDEMPOTENCY_WINDOW
                    })
                    .map(|_| request_id.clone())
            })
            .collect::<Vec<_>>();
        for request_id in expired_ids {
            Self::remove_entry(inner, &request_id);
        }
    }

    fn completed_at(entry: &CoreIpcToolCallRequestCacheEntry) -> Option<Instant> {
        match &*entry.state.lock().unwrap() {
            CoreIpcToolCallRequestCacheEntryState::Pending => None,
            CoreIpcToolCallRequestCacheEntryState::Ready { completed_at, .. } => {
                Some(*completed_at)
            }
        }
    }

    fn remove_entry(inner: &mut CoreIpcToolCallRequestCacheInner, request_id: &str) {
        if let Some(entry) = inner.entries.remove(request_id) {
            inner.reserved_bytes = inner
                .reserved_bytes
                .saturating_sub(entry.reserved_bytes.load(Ordering::Relaxed));
        }
    }

    fn request_id_collision_error(request_id: &str) -> PedelecError {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "Core IPC requestId was reused for a different request",
            serde_json::json!({ "requestId": bounded_response_request_id(request_id) }),
        )
    }

    fn cache_capacity_error(request_id: &str) -> PedelecError {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "Core IPC tool-call idempotency capacity is temporarily full",
            serde_json::json!({ "requestId": bounded_response_request_id(request_id) }),
        )
    }
}

#[cfg(test)]
static FORCED_TOOL_RESPONSE_WRITE_FAILURES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

/// Forces one actual Core IPC tool response write to fail in tests. The
/// request still runs through the socket handler and terminalizes normally,
/// so tests can verify the delivery acknowledgment contract.
#[cfg(test)]
pub fn force_tool_response_write_failure_for_test(request_id: impl Into<String>) {
    FORCED_TOOL_RESPONSE_WRITE_FAILURES
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap()
        .insert(request_id.into());
}

#[cfg(test)]
fn should_force_tool_response_write_failure(request_id: &str) -> bool {
    FORCED_TOOL_RESPONSE_WRITE_FAILURES
        .get_or_init(|| Mutex::new(HashSet::new()))
        .lock()
        .unwrap()
        .remove(request_id)
}

pub fn start_core_ipc_server(
    runtime: SharedCoreRuntime,
) -> Result<CoreIpcServerHandle, PedelecError> {
    let runtime_file_path = default_runtime_file_path()?;
    start_core_ipc_server_with_runtime_path_and_services(
        runtime,
        runtime_file_path,
        Arc::new(NoopCoreIpcPlatformServices),
    )
}

pub fn start_core_ipc_server_with_runtime_path(
    runtime: SharedCoreRuntime,
    runtime_file_path: impl Into<PathBuf>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    start_core_ipc_server_with_runtime_path_and_services(
        runtime,
        runtime_file_path,
        Arc::new(NoopCoreIpcPlatformServices),
    )
}

pub fn start_core_ipc_server_with_services(
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    let runtime_file_path = default_runtime_file_path()?;
    start_core_ipc_server_with_runtime_path_and_services(
        runtime,
        runtime_file_path,
        platform_services,
    )
}

pub fn start_core_ipc_server_with_services_and_dispatcher(
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    start_core_ipc_server_with_services_dispatchers(
        runtime,
        platform_services,
        persistent_dispatcher,
        Arc::new(RejectDenoRuntimeDispatcher),
    )
}

/// Starts Core IPC with both the persistent provider dispatcher and the
/// Desktop-owned Deno dispatcher.  The older constructor above intentionally
/// remains a compatibility wrapper for non-Desktop/test callers.
pub fn start_core_ipc_server_with_services_dispatchers(
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    let runtime_file_path = default_runtime_file_path()?;
    start_core_ipc_server_with_runtime_path_services_dispatchers(
        runtime,
        runtime_file_path,
        platform_services,
        persistent_dispatcher,
        deno_dispatcher,
    )
}

pub fn start_core_ipc_server_with_runtime_path_and_services(
    runtime: SharedCoreRuntime,
    runtime_file_path: impl Into<PathBuf>,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    start_core_ipc_server_with_runtime_path_services_dispatchers(
        runtime,
        runtime_file_path,
        platform_services,
        Arc::new(RejectPersistentRuntimeDispatcher),
        Arc::new(RejectDenoRuntimeDispatcher),
    )
}

pub fn start_core_ipc_server_with_runtime_path_services_and_dispatcher(
    runtime: SharedCoreRuntime,
    runtime_file_path: impl Into<PathBuf>,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    start_core_ipc_server_with_runtime_path_services_dispatchers(
        runtime,
        runtime_file_path,
        platform_services,
        persistent_dispatcher,
        Arc::new(RejectDenoRuntimeDispatcher),
    )
}

pub fn start_core_ipc_server_with_runtime_path_services_dispatchers(
    runtime: SharedCoreRuntime,
    runtime_file_path: impl Into<PathBuf>,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
) -> Result<CoreIpcServerHandle, PedelecError> {
    let listener = TcpListener::bind((CORE_IPC_HOST, 0)).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "cannot bind Core IPC server",
            serde_json::json!({ "host": CORE_IPC_HOST, "error": err.to_string() }),
        )
    })?;
    let local_addr = listener.local_addr().map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "cannot resolve Core IPC server address",
            serde_json::json!({ "error": err.to_string() }),
        )
    })?;

    let runtime_file = RuntimeFile {
        protocol: CORE_IPC_PROTOCOL.to_string(),
        host: CORE_IPC_HOST.to_string(),
        port: local_addr.port(),
        endpoint: local_addr.to_string(),
        pid: std::process::id(),
    };
    let runtime_file_path = runtime_file_path.into();
    let platform_services: Arc<dyn CoreIpcPlatformServices> =
        Arc::new(NativeRuntimePlatformServices::install(
            platform_services,
            runtime.clone(),
            &runtime_file_path,
        )?);
    write_runtime_file(&runtime_file_path, &runtime_file)?;
    runtime
        .lock()
        .unwrap()
        .set_core_ipc_runtime(runtime_file.endpoint.clone(), runtime_file_path.clone());

    let tool_call_request_cache = Arc::new(CoreIpcToolCallRequestCache::default());
    thread::spawn(move || {
        for incoming in listener.incoming() {
            let Ok(stream) = incoming else {
                continue;
            };
            let runtime = Arc::clone(&runtime);
            let platform_services = Arc::clone(&platform_services);
            let persistent_dispatcher = Arc::clone(&persistent_dispatcher);
            let deno_dispatcher = Arc::clone(&deno_dispatcher);
            let tool_call_request_cache = Arc::clone(&tool_call_request_cache);
            thread::spawn(move || {
                let _ = handle_core_ipc_connection(
                    stream,
                    runtime,
                    platform_services,
                    persistent_dispatcher,
                    deno_dispatcher,
                    tool_call_request_cache,
                );
            });
        }
    });

    Ok(CoreIpcServerHandle {
        runtime_file,
        runtime_file_path,
    })
}

pub fn default_runtime_file_path() -> Result<PathBuf, PedelecError> {
    dirs::home_dir()
        .map(|home| home.join(".pedelec").join("runtime.json"))
        .ok_or_else(|| {
            PedelecError::new(
                error_codes::IPC_UNAVAILABLE,
                "cannot resolve user home directory for runtime.json",
            )
        })
}

pub fn send_core_ipc_request(request: &CoreIpcRequest) -> Result<CoreIpcResponse, PedelecError> {
    let runtime_file_path = default_runtime_file_path()?;
    send_core_ipc_request_with_runtime_path(request, runtime_file_path)
}

pub fn send_core_ipc_request_with_runtime_path(
    request: &CoreIpcRequest,
    runtime_file_path: impl AsRef<Path>,
) -> Result<CoreIpcResponse, PedelecError> {
    let mut stream = connect_core_ipc_with_runtime_path(runtime_file_path)?;
    write_json_line(&mut stream, request).map_err(core_unavailable_error)?;

    let mut reader = BufReader::new(stream);
    let line = read_bounded_json_line(&mut reader).map_err(core_unavailable_error)?;
    let value: Value = serde_json::from_slice(&line).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "Core IPC response was not valid JSON",
            serde_json::json!({ "error": err.to_string() }),
        )
    })?;

    serde_json::from_value(value).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "Core IPC response had invalid shape",
            serde_json::json!({ "error": err.to_string() }),
        )
    })
}

pub fn connect_core_ipc() -> Result<TcpStream, PedelecError> {
    let runtime_file_path = default_runtime_file_path()?;
    connect_core_ipc_with_runtime_path(runtime_file_path)
}

pub fn connect_core_ipc_with_runtime_path(
    runtime_file_path: impl AsRef<Path>,
) -> Result<TcpStream, PedelecError> {
    let runtime_file = read_runtime_file(runtime_file_path)?;
    if runtime_file.protocol != CORE_IPC_PROTOCOL || runtime_file.host != CORE_IPC_HOST {
        return Err(PedelecError::new(
            error_codes::CORE_RUNTIME_UNAVAILABLE,
            "pedelec-app is not running",
        ));
    }

    TcpStream::connect(&runtime_file.endpoint).map_err(|_| {
        PedelecError::new(
            error_codes::CORE_RUNTIME_UNAVAILABLE,
            "pedelec-app is not running",
        )
    })
}

pub fn write_json_line<W, T>(writer: &mut W, value: &T) -> io::Result<()>
where
    W: Write,
    T: Serialize,
{
    let payload = serde_json::to_vec(value)?;
    writer.write_all(&payload)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

pub fn read_bounded_json_line<R: BufRead>(reader: &mut R) -> io::Result<Vec<u8>> {
    let mut output = Vec::new();

    loop {
        let (consumed, found_newline) = {
            let available = reader.fill_buf()?;
            if available.is_empty() {
                if output.is_empty() {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "Core IPC connection closed",
                    ));
                }
                return Ok(output);
            }

            match available.iter().position(|byte| *byte == b'\n') {
                Some(index) => {
                    output.extend_from_slice(&available[..index]);
                    (index + 1, true)
                }
                None => {
                    output.extend_from_slice(available);
                    (available.len(), false)
                }
            }
        };
        reader.consume(consumed);

        if output.len() > MAX_CORE_IPC_MESSAGE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Core IPC message exceeds size limit",
            ));
        }

        if found_newline {
            break;
        }
    }

    Ok(output)
}

struct CoreIpcConnectionLifetime {
    socket: TcpStream,
    closed: Arc<AtomicBool>,
}

impl Drop for CoreIpcConnectionLifetime {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        let _ = self.socket.shutdown(Shutdown::Both);
    }
}

fn handle_core_ipc_connection(
    stream: TcpStream,
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
    tool_call_request_cache: Arc<CoreIpcToolCallRequestCache>,
) -> io::Result<()> {
    let connection = CoreIpcConnectionLifetime {
        socket: stream.try_clone()?,
        closed: Arc::new(AtomicBool::new(false)),
    };
    let reader_stream = stream.try_clone()?;
    let mut reader = BufReader::new(reader_stream);
    let writer = Arc::new(Mutex::new(stream));

    loop {
        let line = match read_bounded_json_line(&mut reader) {
            Ok(line) => line,
            Err(err) if err.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(err) if err.kind() == io::ErrorKind::InvalidData => {
                let response = error_response(
                    "",
                    PedelecError::new(
                        error_codes::MESSAGE_TOO_LARGE,
                        "Core IPC message exceeds size limit",
                    ),
                );
                let mut writer = writer.lock().unwrap();
                write_json_line(&mut *writer, &response)?;
                return Ok(());
            }
            Err(err) => return Err(err),
        };

        let value = match serde_json::from_slice::<Value>(&line) {
            Ok(value) => value,
            Err(err) => {
                let response = error_response(
                    "",
                    PedelecError::with_details(
                        error_codes::IPC_UNAVAILABLE,
                        "Core IPC request was not valid JSON",
                        serde_json::json!({ "error": err.to_string() }),
                    ),
                );
                let mut writer = writer.lock().unwrap();
                write_json_line(&mut *writer, &response)?;
                continue;
            }
        };

        let request = match parse_core_ipc_request(value) {
            Ok(request) => request,
            Err(response) => {
                let mut writer = writer.lock().unwrap();
                write_json_line(&mut *writer, &response)?;
                continue;
            }
        };

        let tool_call_claim = match tool_call_request_cache.acquire(&request) {
            Ok(claim) => claim,
            Err(err) => {
                let response = error_response(&request.request_id, err);
                let mut writer = writer.lock().unwrap();
                write_core_ipc_response(&mut *writer, &response, Some(&request.r#type))?;
                continue;
            }
        };

        if request.r#type == "subscribe_thread" {
            connection
                .socket
                .set_write_timeout(Some(Duration::from_secs(5)))?;
            let (response, subscription) = handle_subscribe_thread(&request, &runtime);
            {
                let mut writer = writer.lock().unwrap();
                write_core_ipc_response(&mut *writer, &response, Some(&request.r#type))?;
            }
            if let Some(subscription) = subscription {
                spawn_thread_subscription_forwarder(
                    subscription,
                    Arc::clone(&writer),
                    CoreIpcConnectionLifetime {
                        socket: connection.socket.try_clone()?,
                        closed: Arc::clone(&connection.closed),
                    },
                );
            }
            continue;
        }

        let request_type = request.r#type.clone();
        let handled = if request.r#type == "tool_call" {
            match tool_call_claim {
                Some(CoreIpcToolCallRequestCacheClaim::Owner(entry)) => {
                    let mut handled =
                        handle_tool_call_request_with_metadata(&request, Arc::clone(&runtime));
                    handled.response =
                        bounded_core_ipc_response(&handled.response, Some(&request_type));
                    match tool_call_request_cache.complete(&entry, handled.clone()) {
                        Ok(()) => handled,
                        Err(err) => {
                            let fallback = HandledCoreIpcResponse {
                                response: error_response(&request.request_id, err),
                                tool_delivery_request_id: None,
                            };
                            let _ = tool_call_request_cache.complete(&entry, fallback.clone());
                            fallback
                        }
                    }
                }
                Some(CoreIpcToolCallRequestCacheClaim::Existing(entry)) => {
                    match CoreIpcToolCallRequestCache::wait_for_result(&entry) {
                        Ok(handled) => handled,
                        Err(err) => HandledCoreIpcResponse {
                            response: error_response(&request.request_id, err),
                            tool_delivery_request_id: None,
                        },
                    }
                }
                None => HandledCoreIpcResponse {
                    response: error_response(
                        &request.request_id,
                        PedelecError::new(
                            error_codes::IPC_UNAVAILABLE,
                            "Core IPC tool-call request could not be registered",
                        ),
                    ),
                    tool_delivery_request_id: None,
                },
            }
        } else {
            HandledCoreIpcResponse {
                response: handle_core_ipc_request_with_services(
                    request,
                    Arc::clone(&runtime),
                    Arc::clone(&platform_services),
                    Arc::clone(&persistent_dispatcher),
                    Arc::clone(&deno_dispatcher),
                ),
                tool_delivery_request_id: None,
            }
        };
        let mut writer = writer.lock().unwrap();
        let write_succeeded = write_tool_delivery_response(
            &mut *writer,
            &handled.response,
            handled.tool_delivery_request_id.as_deref(),
            Some(&request_type),
        )
        .is_ok();
        drop(writer);
        if write_succeeded {
            if let Some(request_id) = handled.tool_delivery_request_id {
                runtime
                    .lock()
                    .unwrap()
                    .tool_request_broker
                    .acknowledge_tool_delivery(&request_id);
            }
        } else {
            return Ok(());
        }
    }
}

fn write_tool_delivery_response<W: Write>(
    writer: &mut W,
    response: &CoreIpcResponse,
    _tool_delivery_request_id: Option<&str>,
    request_type: Option<&str>,
) -> io::Result<()> {
    #[cfg(test)]
    if _tool_delivery_request_id.is_some()
        && should_force_tool_response_write_failure(&response.request_id)
    {
        return Err(io::Error::new(
            io::ErrorKind::BrokenPipe,
            "test-forced Core IPC tool response write failure",
        ));
    }

    write_core_ipc_response(writer, response, request_type)
}

fn write_core_ipc_response<W: Write>(
    writer: &mut W,
    response: &CoreIpcResponse,
    request_type: Option<&str>,
) -> io::Result<()> {
    let bounded_response = bounded_core_ipc_response(response, request_type);
    let payload = serde_json::to_vec(&bounded_response)?;
    writer.write_all(&payload)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn bounded_core_ipc_response(
    response: &CoreIpcResponse,
    request_type: Option<&str>,
) -> CoreIpcResponse {
    let payload_too_large = serde_json::to_vec(response)
        .map(|payload| payload.len() > MAX_CORE_IPC_MESSAGE_BYTES)
        .unwrap_or(true);
    if !payload_too_large {
        return response.clone();
    }

    let error = match request_type {
        Some("workspace_list_files") | Some("workspace_list_folders") => PedelecError::new(
            error_codes::WORKSPACE_LIST_TOO_LARGE,
            "workspace listing is too large; list a narrower path",
        ),
        Some("workspace_run") => PedelecError::new(
            error_codes::WORKSPACE_RUN_OUTPUT_TOO_LARGE,
            "workspace run output is too large",
        ),
        _ => PedelecError::new(
            error_codes::MESSAGE_TOO_LARGE,
            "Core IPC response exceeds size limit",
        ),
    };
    let fallback = error_response(&bounded_response_request_id(&response.request_id), error);
    if serde_json::to_vec(&fallback)
        .map(|payload| payload.len() <= MAX_CORE_IPC_MESSAGE_BYTES)
        .unwrap_or(false)
    {
        return fallback;
    }

    error_response(
        "",
        PedelecError::new(
            error_codes::MESSAGE_TOO_LARGE,
            "Core IPC response exceeds size limit",
        ),
    )
}

fn bounded_response_request_id(request_id: &str) -> String {
    request_id.chars().take(256).collect()
}

fn parse_core_ipc_request(value: Value) -> Result<CoreIpcRequest, CoreIpcResponse> {
    let raw: RawCoreIpcRequest = serde_json::from_value(value).map_err(|err| {
        error_response(
            "",
            PedelecError::with_details(
                error_codes::IPC_UNAVAILABLE,
                "Core IPC request had invalid shape",
                serde_json::json!({ "error": err.to_string() }),
            ),
        )
    })?;

    let request_id = raw.request_id.unwrap_or_default();
    if request_id.trim().is_empty() {
        return Err(error_response(
            "",
            PedelecError::new(error_codes::IPC_UNAVAILABLE, "requestId is required"),
        ));
    }

    let request_type = raw.r#type.unwrap_or_default();
    if request_type.trim().is_empty() {
        return Err(error_response(
            &request_id,
            PedelecError::new(error_codes::IPC_UNAVAILABLE, "type is required"),
        ));
    }

    Ok(CoreIpcRequest {
        request_id,
        r#type: request_type,
        caller_origin: raw.caller_origin,
        caller_sdk_version: raw.caller_sdk_version,
        payload: raw.payload,
    })
}

#[allow(dead_code)]
fn handle_core_ipc_request(request: CoreIpcRequest, runtime: SharedCoreRuntime) -> CoreIpcResponse {
    handle_core_ipc_request_with_services(
        request,
        runtime,
        Arc::new(NoopCoreIpcPlatformServices),
        Arc::new(RejectPersistentRuntimeDispatcher),
        Arc::new(RejectDenoRuntimeDispatcher),
    )
}

fn handle_core_ipc_request_with_services(
    request: CoreIpcRequest,
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
) -> CoreIpcResponse {
    // SDK-origin requests are the browser-facing trust boundary. Capture the
    // managed path set before dispatch because individual handlers consume the
    // shared runtime handle. Desktop-internal requests deliberately retain
    // their richer diagnostics.
    let managed_paths = request
        .caller_origin
        .as_ref()
        .map(|_| managed_workspace_path_strings(&runtime));
    let response = match request.r#type.as_str() {
        "open_workspace" => handle_open_workspace_request(&request, runtime, platform_services),
        "create_thread" => match decode_payload::<CreateThreadInput>(&request) {
            Ok(input) => match if input.runtime_full_access {
                platform_services
                    .authorize_extension_runtime_request(&request)
                    .and_then(|authorization| {
                        ensure_runtime_authorization_origin(&request, &authorization)?;
                        runtime
                            .lock()
                            .unwrap()
                            .create_trusted_extension_thread(input, &authorization)
                    })
            } else {
                match request.caller_origin.as_deref() {
                    Some(origin) => runtime.lock().unwrap().create_sdk_thread(
                        input,
                        origin,
                        request.caller_sdk_version.as_deref(),
                    ),
                    None => runtime.lock().unwrap().create_thread(input),
                }
            } {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "revoke_runtime_full_access" => {
            let result = platform_services
                .authorize_extension_runtime_request(&request)
                .and_then(|authorization| {
                    ensure_runtime_authorization_origin(&request, &authorization)?;
                    runtime
                        .lock()
                        .unwrap()
                        .revoke_extension_runtime_full_access(&authorization)
                });
            match result {
                Ok(thread_ids) => {
                    for thread_id in &thread_ids {
                        deno_dispatcher.cancel_thread(thread_id);
                    }
                    ok_response(
                        &request.request_id,
                        serde_json::json!({ "revoked": true, "threadIds": thread_ids }),
                    )
                }
                Err(error) => error_response(&request.request_id, error),
            }
        }
        "list_providers" => match wait_for_provider_readiness(&runtime) {
            Ok(()) => match runtime.lock().unwrap().list_sdk_providers() {
                Ok(providers) => ok_response(&request.request_id, serde_json::json!(providers)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "get_settings" => match runtime.lock().unwrap().get_sdk_settings() {
            Ok(settings) => ok_response(&request.request_id, serde_json::json!(settings)),
            Err(err) => error_response(&request.request_id, err),
        },
        "ping" => ok_response(
            &request.request_id,
            serde_json::json!({
                "connected": true,
                "version": env!("CARGO_PKG_VERSION"),
                "processId": std::process::id(),
            }),
        ),
        "send_text" => match decode_payload::<SendTextInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| {
                    start_provider_turn_with_dispatcher(
                        runtime,
                        Arc::clone(&persistent_dispatcher),
                        input,
                    )
                }) {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "prepare_thread" => match decode_payload::<PrepareThreadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| {
                    prepare_provider_session_with_dispatcher(
                        runtime,
                        Arc::clone(&persistent_dispatcher),
                        input,
                    )
                }) {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "deno_run" => handle_deno_run_request(&request, runtime, deno_dispatcher),
        "workspace_list_files" => handle_workspace_list_request(&request, runtime, false),
        "workspace_list_folders" => handle_workspace_list_request(&request, runtime, true),
        "workspace_run" => {
            handle_workspace_run_request(&request, runtime, platform_services, deno_dispatcher)
        }
        "prepare_workspace_deno_modules" => {
            match decode_payload::<PrepareWorkspaceDenoModulesInput>(&request) {
                Ok(input) => {
                    let result =
                        authorize_workspace_request(&runtime, &request, &input.workspace_id)
                            .and_then(|_| {
                                let origin = request.caller_origin.as_deref().ok_or_else(|| {
                                    PedelecError::new(
                                        error_codes::IPC_UNAUTHORIZED,
                                        "workspace operation requires an approved caller origin",
                                    )
                                })?;
                                runtime
                                    .lock()
                                    .unwrap()
                                    .prepare_workspace_deno_modules(input, origin)
                            });
                    match result {
                        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                        Err(error) => error_response(&request.request_id, error),
                    }
                }
                Err(error) => error_response(&request.request_id, error),
            }
        }
        "create_workspace_deno_module_upload" => {
            match decode_payload::<CreateWorkspaceDenoModuleUploadInput>(&request) {
                Ok(input) => {
                    let result =
                        authorize_workspace_request(&runtime, &request, &input.workspace_id)
                            .and_then(|_| {
                                let origin = request.caller_origin.as_deref().ok_or_else(|| {
                                    PedelecError::new(
                                        error_codes::IPC_UNAUTHORIZED,
                                        "workspace operation requires an approved caller origin",
                                    )
                                })?;
                                runtime
                                    .lock()
                                    .unwrap()
                                    .create_workspace_deno_module_upload(input, origin)
                            });
                    match result {
                        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                        Err(error) => error_response(&request.request_id, error),
                    }
                }
                Err(error) => error_response(&request.request_id, error),
            }
        }
        "create_workspace_file_upload" => {
            match decode_payload::<CreateWorkspaceFileUploadInput>(&request) {
                Ok(input) => {
                    let result =
                        authorize_workspace_request(&runtime, &request, &input.workspace_id)
                            .and_then(|_| {
                                runtime.lock().unwrap().create_workspace_file_upload(input)
                            });
                    match result {
                        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                        Err(error) => error_response(&request.request_id, error),
                    }
                }
                Err(error) => error_response(&request.request_id, error),
            }
        }
        "create_workspace_file_download" => {
            match decode_payload::<CreateWorkspaceFileDownloadInput>(&request) {
                Ok(input) => {
                    let result =
                        authorize_workspace_request(&runtime, &request, &input.workspace_id)
                            .and_then(|_| {
                                runtime
                                    .lock()
                                    .unwrap()
                                    .create_workspace_file_download(input)
                            });
                    match result {
                        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                        Err(error) => error_response(&request.request_id, error),
                    }
                }
                Err(error) => error_response(&request.request_id, error),
            }
        }
        "create_asset_upload" => match decode_payload::<CreateAssetUploadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().create_asset_upload(input))
            {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "create_deno_module_upload" => {
            match decode_payload::<CreateDenoModuleUploadInput>(&request) {
                Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                    .and_then(|_| runtime.lock().unwrap().create_deno_module_upload(input))
                {
                    Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                    Err(err) => error_response(&request.request_id, err),
                },
                Err(err) => error_response(&request.request_id, err),
            }
        }
        "create_asset_download" => match decode_payload::<CreateAssetDownloadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().create_asset_download(input))
            {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "list_assets" => match decode_payload::<ListAssetsInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().list_assets(input))
            {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "end_thread" => match decode_payload::<EndThreadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| {
                    end_thread_with_dispatchers(
                        runtime,
                        Arc::clone(&persistent_dispatcher),
                        Arc::clone(&deno_dispatcher),
                        input,
                    )
                }) {
                Ok(()) => ok_response(&request.request_id, serde_json::json!({})),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "stop_thread" => match decode_payload::<StopThreadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| {
                    stop_thread_with_dispatchers(
                        runtime,
                        Arc::clone(&persistent_dispatcher),
                        Arc::clone(&deno_dispatcher),
                        input,
                    )
                }) {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "abort_session_setup" => match decode_payload::<AbortSessionSetupInput>(&request) {
            Ok(input) => match authorize_abort_session_setup(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().abort_session_setup(input))
            {
                Ok(()) => ok_response(&request.request_id, serde_json::json!({})),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "resume_thread" => match decode_payload::<ResumeThreadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().resume_thread(input))
            {
                Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "thread_snapshot" => match decode_payload::<SubscribeThreadInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().thread_snapshot(input))
            {
                Ok(snapshot) => ok_response(&request.request_id, serde_json::json!(snapshot)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "submit_tool_result" => match decode_payload::<SubmitToolResultInput>(&request) {
            Ok(input) => match authorize_thread_request(&runtime, &request, &input.thread_id)
                .and_then(|_| runtime.lock().unwrap().submit_tool_result(input))
            {
                Ok(()) => ok_response(&request.request_id, serde_json::json!({})),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        "tool_call" => handle_tool_call_request(&request, runtime),
        "provider_artifact_hook" => {
            handle_provider_artifact_hook_request(&request, persistent_dispatcher.as_ref())
        }
        "tool_spec" => match decode_payload::<ToolSpecInput>(&request) {
            Ok(input) => match runtime.lock().unwrap().tool_spec(input) {
                Ok(spec) => ok_response(&request.request_id, serde_json::json!(spec)),
                Err(err) => error_response(&request.request_id, err),
            },
            Err(err) => error_response(&request.request_id, err),
        },
        _ => error_response(
            &request.request_id,
            PedelecError::with_details(
                error_codes::IPC_UNAVAILABLE,
                "unknown Core IPC request type",
                serde_json::json!({ "type": request.r#type }),
            ),
        ),
    };

    match managed_paths {
        Some(paths) => sanitize_sdk_error_response(response, &paths),
        None => response,
    }
}

fn ensure_runtime_authorization_origin(
    request: &CoreIpcRequest,
    authorization: &pedelec_core::ExtensionRuntimeAuthorization,
) -> Result<(), PedelecError> {
    if request.caller_origin.as_deref() != Some(authorization.origin()) {
        return Err(PedelecError::new(
            error_codes::IPC_UNAUTHORIZED,
            "Runtime authorization does not match the caller Origin",
        ));
    }
    Ok(())
}

fn handle_open_workspace_request(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
) -> CoreIpcResponse {
    if request
        .caller_origin
        .as_deref()
        .map(str::trim)
        .filter(|origin| !origin.is_empty())
        .is_none()
    {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::IPC_UNAUTHORIZED,
                "open_workspace requires an approved caller origin",
            ),
        );
    }

    let caller_origin = request.caller_origin.as_deref().unwrap_or_default();
    let selected_path = match request.payload.as_ref() {
        Some(Value::Object(payload)) if payload.contains_key("path") => {
            let Some(path) = payload.get("path").and_then(Value::as_str) else {
                return error_response(
                    &request.request_id,
                    PedelecError::new(
                        error_codes::INVALID_INPUT,
                        "open_workspace path must be a string",
                    ),
                );
            };
            if path.trim().is_empty() {
                return error_response(
                    &request.request_id,
                    PedelecError::new(
                        error_codes::INVALID_INPUT,
                        "open_workspace path must not be empty",
                    ),
                );
            }
            PathBuf::from(path)
        }
        _ => match platform_services.pick_directory() {
            Ok(Some(path)) => path,
            Ok(None) => {
                return ok_response(
                    &request.request_id,
                    serde_json::json!({ "workspace": null }),
                )
            }
            Err(err) => return error_response(&request.request_id, err),
        },
    };

    match runtime.lock().unwrap().open_workspace(
        pedelec_core::OpenWorkspaceInput {
            path: selected_path,
        },
        caller_origin,
        request.caller_sdk_version.as_deref(),
    ) {
        Ok(output) => ok_response(
            &request.request_id,
            serde_json::json!({
                "workspace": {
                    "workspaceId": output.workspace_id,
                    "path": output.path,
                }
            }),
        ),
        Err(err) => error_response(&request.request_id, err),
    }
}

fn handle_deno_run_request(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
) -> CoreIpcResponse {
    let input = match decode_payload::<DenoRunInput>(request) {
        Ok(input) => input,
        Err(err) => return error_response(&request.request_id, err),
    };

    // `deno_run` is a trusted local-helper operation issued by `pedelec-deno`
    // on behalf of the agent running inside the thread's active provider turn,
    // not a Web SDK-origin operation. It therefore does not go through
    // `authorize_thread_request()`: an SDK-owned thread (`sdk_origin: Some(_)`)
    // must still be usable by the local helper, which sends
    // `caller_origin: None`. `prepare_deno_run_intent()` below remains the
    // authoritative admission boundary.
    //
    // Admission and workspace resolution happen while Core is locked, but
    // the child process itself is owned and waited by Desktop after this
    // guard is dropped.
    let intent = match runtime.lock().unwrap().prepare_deno_run_intent(input) {
        Ok(intent) => intent,
        Err(err) => return error_response(&request.request_id, err),
    };

    match deno_dispatcher.dispatch(intent) {
        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
        Err(err) => error_response(&request.request_id, err),
    }
}

fn authorize_workspace_request(
    runtime: &SharedCoreRuntime,
    request: &CoreIpcRequest,
    workspace_id: &str,
) -> Result<(), PedelecError> {
    let caller_origin = request.caller_origin.as_deref().ok_or_else(|| {
        PedelecError::new(
            error_codes::IPC_UNAUTHORIZED,
            "workspace operation requires an approved caller origin",
        )
    })?;
    runtime
        .lock()
        .unwrap()
        .authorize_workspace_access(workspace_id, caller_origin)
}

fn handle_workspace_list_request(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
    folders: bool,
) -> CoreIpcResponse {
    let input = match decode_payload::<WorkspaceListInput>(request) {
        Ok(input) => input,
        Err(error) => return error_response(&request.request_id, error),
    };
    if let Err(error) = authorize_workspace_request(&runtime, request, &input.workspace_id) {
        return error_response(&request.request_id, error);
    }
    let result = if folders {
        runtime.lock().unwrap().list_folders(input)
    } else {
        runtime.lock().unwrap().list_files(input)
    };
    match result {
        Ok(output) => ok_response(&request.request_id, serde_json::json!(output)),
        Err(error) => error_response(&request.request_id, error),
    }
}

fn handle_workspace_run_request(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
    platform_services: Arc<dyn CoreIpcPlatformServices>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
) -> CoreIpcResponse {
    let input = match decode_payload::<WorkspaceRunInput>(request) {
        Ok(input) => input,
        Err(error) => return error_response(&request.request_id, error),
    };
    if let Err(error) = authorize_workspace_request(&runtime, request, &input.workspace_id) {
        return error_response(&request.request_id, error);
    }

    let caller_origin = match request.caller_origin.as_deref() {
        Some(origin) => origin,
        None => {
            return error_response(
                &request.request_id,
                PedelecError::new(
                    error_codes::IPC_UNAUTHORIZED,
                    "workspace operation requires an approved caller origin",
                ),
            )
        }
    };
    let start_result = if input.runtime_full_access {
        platform_services
            .authorize_extension_runtime_request(request)
            .and_then(|authorization| {
                ensure_runtime_authorization_origin(request, &authorization)?;
                runtime
                    .lock()
                    .unwrap()
                    .begin_trusted_workspace_run_for_origin(input, caller_origin, &authorization)
            })
    } else {
        runtime
            .lock()
            .unwrap()
            .begin_workspace_run_for_origin(input, caller_origin)
    };
    let start = match start_result {
        Ok(start) => start,
        Err(error) => return error_response(&request.request_id, error),
    };
    let workspace_id = start.workspace_id.clone();
    let run_id = start.run_id.clone();
    let runtime_full_access_applied = start.intent.runtime_full_access;
    let dispatch_result = deno_dispatcher.dispatch(start.intent);
    runtime
        .lock()
        .unwrap()
        .finish_workspace_run(&workspace_id, &run_id);

    match dispatch_result {
        Ok(output) => {
            let mut result = serde_json::to_value(output).unwrap();
            result["runtimeFullAccessApplied"] = serde_json::json!(runtime_full_access_applied);
            ok_response(&request.request_id, result)
        }
        Err(error) => error_response(&request.request_id, error),
    }
}

fn handle_subscribe_thread(
    request: &CoreIpcRequest,
    runtime: &SharedCoreRuntime,
) -> (CoreIpcResponse, Option<ThreadSubscription>) {
    let input = match decode_payload::<SubscribeThreadInput>(request) {
        Ok(input) => input,
        Err(err) => return (error_response(&request.request_id, err), None),
    };

    if let Err(err) = authorize_thread_request(runtime, request, &input.thread_id) {
        return (error_response(&request.request_id, err), None);
    }
    let subscription = match runtime
        .lock()
        .unwrap()
        .subscribe_thread_with_snapshot(input)
    {
        Ok(subscription) => subscription,
        Err(err) => return (error_response(&request.request_id, err), None),
    };

    let snapshot = subscription.snapshot.clone();
    let workspace = match runtime.lock().unwrap().workspace(&snapshot.workspace_id) {
        Ok(workspace) => serde_json::json!({
            "workspaceId": workspace.workspace_id,
            "path": if matches!(workspace.kind, pedelec_core::WorkspaceKind::Managed) {
                Value::Null
            } else {
                Value::String(path_for_external_use(&workspace.canonical_path))
            },
        }),
        Err(error) => return (error_response(&request.request_id, error), None),
    };
    (
        ok_response(
            &request.request_id,
            serde_json::json!({ "subscribed": true, "snapshot": snapshot, "workspace": workspace }),
        ),
        Some(subscription),
    )
}

fn spawn_thread_subscription_forwarder(
    subscription: ThreadSubscription,
    writer: Arc<Mutex<TcpStream>>,
    connection: CoreIpcConnectionLifetime,
) -> thread::JoinHandle<()> {
    let cutoff = subscription.snapshot.latest_seq;
    thread::spawn(move || {
        while !connection.closed.load(Ordering::Acquire) {
            let event = match subscription.events.recv_timeout(Duration::from_millis(100)) {
                Ok(event) => event,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
            };
            if event.seq() <= cutoff {
                continue;
            }
            let message = CoreIpcEventMessage {
                r#type: "thread_event".to_string(),
                event,
            };
            let Ok(mut writer) = writer.lock() else {
                break;
            };
            if write_json_line(&mut *writer, &message).is_err() {
                break;
            }
        }
        drop(connection);
    })
}

fn authorize_thread_request(
    runtime: &SharedCoreRuntime,
    request: &CoreIpcRequest,
    thread_id: &str,
) -> Result<(), PedelecError> {
    runtime
        .lock()
        .unwrap()
        .authorize_thread_access(thread_id, request.caller_origin.as_deref())
}

fn authorize_abort_session_setup(
    runtime: &SharedCoreRuntime,
    request: &CoreIpcRequest,
    thread_id: &str,
) -> Result<(), PedelecError> {
    match authorize_thread_request(runtime, request, thread_id) {
        Err(error) if error.code == error_codes::THREAD_NOT_FOUND => Ok(()),
        result => result,
    }
}

fn handle_tool_call_request(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
) -> CoreIpcResponse {
    handle_tool_call_request_with_metadata(request, runtime).response
}

fn handle_tool_call_request_with_metadata(
    request: &CoreIpcRequest,
    runtime: SharedCoreRuntime,
) -> HandledCoreIpcResponse {
    let input = match decode_payload::<ToolCallInput>(request) {
        Ok(input) => input,
        Err(err) => {
            return HandledCoreIpcResponse {
                response: error_response(&request.request_id, err),
                tool_delivery_request_id: None,
            }
        }
    };

    let registration = match runtime.lock().unwrap().begin_tool_call(input) {
        Ok(registration) => registration,
        Err(err) => {
            return HandledCoreIpcResponse {
                response: error_response(&request.request_id, err),
                tool_delivery_request_id: None,
            }
        }
    };
    let tool_delivery_request_id = match &registration {
        ToolInvocationRegistration::Created(wait)
        | ToolInvocationRegistration::Joined(wait)
        | ToolInvocationRegistration::Replayed(wait) => Some(wait.request_id.clone()),
    };
    let wait = match registration {
        ToolInvocationRegistration::Created(wait)
        | ToolInvocationRegistration::Joined(wait)
        | ToolInvocationRegistration::Replayed(wait) => wait,
    };
    let ToolInvocationWait {
        request_id,
        remaining_timeout,
        result_rx,
        ..
    } = wait;

    let response = match result_rx.recv_timeout(remaining_timeout) {
        Ok(ToolInvocationOutcome::Result(result)) => ok_response(&request.request_id, result),
        Ok(ToolInvocationOutcome::CoreError(error)) => error_response(&request.request_id, error),
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
            runtime.lock().unwrap().timeout_tool_call(&request_id);
            error_response(
                &request.request_id,
                PedelecError::new(error_codes::TOOL_TIMEOUT, "tool timeout"),
            )
        }
        Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
            runtime.lock().unwrap().timeout_tool_call(&request_id);
            error_response(
                &request.request_id,
                PedelecError::new(error_codes::TOOL_TIMEOUT, "tool timeout"),
            )
        }
    };
    HandledCoreIpcResponse {
        response,
        tool_delivery_request_id,
    }
}

fn handle_provider_artifact_hook_request(
    request: &CoreIpcRequest,
    dispatcher: &dyn PersistentRuntimeDispatcher,
) -> CoreIpcResponse {
    if request.caller_origin.is_some() {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::IPC_UNAUTHORIZED,
                "provider artifact hook ingress is reserved for provider processes",
            ),
        );
    }
    let Some(payload) = request.payload.as_ref().and_then(Value::as_object) else {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::INVALID_INPUT,
                "provider artifact hook payload must be an object",
            ),
        );
    };
    let Some(provider) = payload.get("provider").and_then(Value::as_str) else {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::INVALID_INPUT,
                "provider artifact hook provider is missing",
            ),
        );
    };
    let Some(stage) = payload.get("stage").and_then(Value::as_str) else {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::INVALID_INPUT,
                "provider artifact hook stage is missing",
            ),
        );
    };
    let Some(hook_payload) = payload.get("hookPayload").cloned() else {
        return error_response(
            &request.request_id,
            PedelecError::new(
                error_codes::INVALID_INPUT,
                "provider artifact hook lifecycle payload is missing",
            ),
        );
    };
    match dispatcher.handle_provider_artifact_hook(provider, stage, hook_payload) {
        Ok(()) => ok_response(&request.request_id, serde_json::json!({})),
        Err(error) => error_response(&request.request_id, error),
    }
}

fn decode_payload<T>(request: &CoreIpcRequest) -> Result<T, PedelecError>
where
    T: for<'de> Deserialize<'de>,
{
    let payload = request.payload.clone().unwrap_or(Value::Null);
    serde_json::from_value(payload).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "Core IPC request payload had invalid shape",
            serde_json::json!({
                "type": request.r#type,
                "error": err.to_string()
            }),
        )
    })
}

pub fn start_provider_turn(
    runtime: SharedCoreRuntime,
    input: SendTextInput,
) -> Result<pedelec_core::SendTextOutput, PedelecError> {
    start_provider_turn_with_dispatcher(runtime, Arc::new(RejectPersistentRuntimeDispatcher), input)
}

pub fn start_provider_turn_with_dispatcher(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    input: SendTextInput,
) -> Result<pedelec_core::SendTextOutput, PedelecError> {
    wait_for_provider_readiness(&runtime)?;
    let thread_id = input.thread_id.clone();
    let admission = runtime
        .lock()
        .unwrap()
        .provider_admission_lock(&thread_id)?;
    let _admission = admission.try_lock().map_err(|_| {
        PedelecError::new(
            error_codes::THREAD_BUSY,
            "provider admission is in progress",
        )
    })?;
    let start = runtime.lock().unwrap().begin_send_text_intent(input)?;
    dispatch_provider_execution(runtime, persistent_dispatcher, thread_id, start.intent)?;
    Ok(start.output)
}

pub fn start_debug_provider_turn(
    runtime: SharedCoreRuntime,
    input: SendTextInput,
) -> Result<pedelec_core::SendTextOutput, PedelecError> {
    start_debug_provider_turn_with_dispatcher(
        runtime,
        Arc::new(RejectPersistentRuntimeDispatcher),
        input,
    )
}

pub fn start_debug_provider_turn_with_dispatcher(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    input: SendTextInput,
) -> Result<pedelec_core::SendTextOutput, PedelecError> {
    wait_for_provider_readiness(&runtime)?;
    let thread_id = input.thread_id.clone();
    let admission = runtime
        .lock()
        .unwrap()
        .provider_admission_lock(&thread_id)?;
    let _admission = admission.try_lock().map_err(|_| {
        PedelecError::new(
            error_codes::THREAD_BUSY,
            "provider admission is in progress",
        )
    })?;
    let start = runtime
        .lock()
        .unwrap()
        .begin_debug_send_text_intent(input)?;
    dispatch_provider_execution(runtime, persistent_dispatcher, thread_id, start.intent)?;
    Ok(start.output)
}

pub fn prepare_provider_session(
    runtime: SharedCoreRuntime,
    input: PrepareThreadInput,
) -> Result<PrepareThreadOutput, PedelecError> {
    prepare_provider_session_with_dispatcher(
        runtime,
        Arc::new(RejectPersistentRuntimeDispatcher),
        input,
    )
}

pub fn prepare_provider_session_with_dispatcher(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    input: PrepareThreadInput,
) -> Result<PrepareThreadOutput, PedelecError> {
    wait_for_provider_readiness(&runtime)?;
    let thread_id = input.thread_id.clone();
    let admission = runtime
        .lock()
        .unwrap()
        .provider_admission_lock(&thread_id)?;
    let _admission = admission.try_lock().map_err(|_| {
        PedelecError::new(
            error_codes::THREAD_BUSY,
            "provider admission is in progress",
        )
    })?;
    let start = runtime.lock().unwrap().begin_prepare_thread_intent(input)?;
    let Some(intent) = start.intent else {
        return Ok(start.output);
    };
    dispatch_provider_execution(runtime, persistent_dispatcher, thread_id, intent)?;
    Ok(start.output)
}

pub fn end_thread_with_dispatcher(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    input: EndThreadInput,
) -> Result<(), PedelecError> {
    end_thread_with_dispatchers(
        runtime,
        persistent_dispatcher,
        Arc::new(RejectDenoRuntimeDispatcher),
        input,
    )
}

pub fn end_thread_with_dispatchers(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
    input: EndThreadInput,
) -> Result<(), PedelecError> {
    let Some(admission) = runtime
        .lock()
        .unwrap()
        .reserve_end_dispatch(&input.thread_id)?
    else {
        return Ok(());
    };
    let _admission = admission.lock().unwrap();
    let start = runtime.lock().unwrap().begin_end_thread(input)?;
    deno_dispatcher.cancel_thread(&start.thread_id);
    let dispatch_result = persistent_dispatcher.dispatch(start.execution);
    runtime
        .lock()
        .unwrap()
        .finish_end_thread(&start.thread_id)?;
    dispatch_result
}

/// Admits a soft stop and returns its acknowledgement at once. The provider
/// work runs on its own thread because it can block for seconds and an IPC
/// connection serves one request at a time.
pub fn stop_thread_with_dispatchers(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
    input: StopThreadInput,
) -> Result<StopThreadOutput, PedelecError> {
    stop_thread_with_timeout(
        runtime,
        persistent_dispatcher,
        deno_dispatcher,
        input,
        STOP_CONFIRM_TIMEOUT,
    )
}

#[doc(hidden)]
pub fn stop_thread_with_timeout(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
    input: StopThreadInput,
    timeout: Duration,
) -> Result<StopThreadOutput, PedelecError> {
    let start = runtime.lock().unwrap().begin_stop_thread(input)?;
    let (output, intent, first_request) = match start {
        StopThreadStart::NoOp { output } => return Ok(output),
        StopThreadStart::Stop {
            output,
            intent,
            first_request,
        } => (output, intent, first_request),
    };
    if !first_request {
        return Ok(output);
    }
    let worker_runtime = Arc::clone(&runtime);
    let worker_intent = intent.clone();
    let spawned = std::thread::Builder::new()
        .name(format!("pedelec-stop-{}", intent.operation_id))
        .spawn(move || {
            run_stop_worker(
                worker_runtime,
                persistent_dispatcher,
                deno_dispatcher,
                worker_intent,
                timeout,
            )
        });
    if let Err(error) = spawned {
        let error = stop_failure(&intent, format!("could not start stop worker: {error}"));
        runtime.lock().unwrap().fail_stop_thread(
            &intent.thread_id,
            &intent.operation_id,
            error.clone(),
        );
        return Err(error);
    }
    Ok(output)
}

/// Drives one stop to a proven terminal or a fail-closed error. The Core lock
/// is held only to read the current target, never across provider work.
fn run_stop_worker(
    runtime: SharedCoreRuntime,
    dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    deno_dispatcher: Arc<dyn DenoRuntimeDispatcher>,
    target: PersistentProviderStopIntent,
    timeout: Duration,
) {
    let deadline = Instant::now() + timeout;
    let mut requested = false;
    deno_dispatcher.cancel_thread(&target.thread_id);
    let timed_out_intent = loop {
        let current = match runtime.lock() {
            Ok(core) => core.stop_intent(&target.thread_id, &target.operation_id),
            Err(_) => return,
        };
        let Some(intent) = current else {
            return;
        };
        if !requested {
            match dispatcher.stop_turn(&intent) {
                Ok(ProviderStopDispatch::Requested) => {
                    requested = true;
                    // A run admitted just before the stop flag was set may
                    // have registered after the first cancel.
                    deno_dispatcher.cancel_thread(&target.thread_id);
                }
                Ok(ProviderStopDispatch::NotReady) => {}
                Err(error) => {
                    fail_stop(&runtime, dispatcher.as_ref(), &intent, error);
                    return;
                }
            }
        }
        if Instant::now() >= deadline {
            break intent;
        }
        std::thread::sleep(STOP_POLL_INTERVAL);
    };
    let error = stop_failure(
        &timed_out_intent,
        "provider did not confirm the stop before the deadline".to_string(),
    );
    fail_stop(&runtime, dispatcher.as_ref(), &timed_out_intent, error);
}

fn fail_stop(
    runtime: &SharedCoreRuntime,
    dispatcher: &dyn PersistentRuntimeDispatcher,
    intent: &PersistentProviderStopIntent,
    error: PedelecError,
) {
    let failed = match runtime.lock() {
        Ok(mut core) => {
            core.fail_stop_thread(&intent.thread_id, &intent.operation_id, error.clone())
        }
        Err(_) => false,
    };
    if failed {
        dispatcher.abandon_stop(intent, &error);
    }
}

fn stop_failure(intent: &PersistentProviderStopIntent, reason: String) -> PedelecError {
    PedelecError::with_details(
        error_codes::TURN_STOP_FAILED,
        "provider turn could not be confirmed as stopped",
        serde_json::json!({
            "provider": intent.provider,
            "threadId": intent.thread_id,
            "operationId": intent.operation_id,
            "reason": reason,
        }),
    )
}

fn dispatch_provider_execution(
    runtime: SharedCoreRuntime,
    persistent_dispatcher: Arc<dyn PersistentRuntimeDispatcher>,
    thread_id: String,
    operation: PersistentRuntimeOperation,
) -> Result<(), PedelecError> {
    let operation_kind = operation.kind();
    if let Err(error) = persistent_dispatcher.dispatch(operation) {
        runtime.lock().unwrap().fail_provider_execution_dispatch(
            &thread_id,
            operation_kind,
            error.clone(),
        );
        return Err(error);
    }
    runtime
        .lock()
        .unwrap()
        .complete_provider_execution_dispatch(&thread_id);
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ResolvedProviderProgram {
    Direct(PathBuf),
    #[cfg(windows)]
    CmdScript(PathBuf),
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ProviderProgramResolveError {
    candidates: Vec<PathBuf>,
    error: String,
}

fn resolve_provider_program(
    program: &str,
    command_env: &[(String, String)],
) -> Result<ResolvedProviderProgram, ProviderProgramResolveError> {
    let program_path = Path::new(program);
    if has_path_separator(program) {
        return resolve_provider_program_path(program_path);
    }

    let Some(path_value) = command_env_path(command_env).or_else(|| env::var_os("PATH")) else {
        return Err(ProviderProgramResolveError {
            candidates: Vec::new(),
            error: "PATH was not available".to_string(),
        });
    };

    let path_dirs = env::split_paths(&path_value).collect::<Vec<_>>();
    let candidates = provider_program_lookup_candidates(program, &path_dirs);
    for candidate in &candidates {
        if candidate.is_file() {
            return resolved_provider_program_for_existing_path(candidate);
        }
    }

    Err(ProviderProgramResolveError {
        candidates,
        error: "program was not found in PATH".to_string(),
    })
}

fn resolve_provider_program_path(
    program_path: &Path,
) -> Result<ResolvedProviderProgram, ProviderProgramResolveError> {
    let candidates = provider_program_path_candidates(program_path);
    for candidate in &candidates {
        if candidate.is_file() {
            return resolved_provider_program_for_existing_path(candidate);
        }
    }

    Err(ProviderProgramResolveError {
        candidates,
        error: "program path was not found".to_string(),
    })
}

fn resolved_provider_program_for_existing_path(
    path: &Path,
) -> Result<ResolvedProviderProgram, ProviderProgramResolveError> {
    #[cfg(windows)]
    {
        let extension = path
            .extension()
            .and_then(OsStr::to_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        if matches!(extension.as_str(), "cmd" | "bat") {
            return Ok(ResolvedProviderProgram::CmdScript(path.to_path_buf()));
        }
    }

    Ok(ResolvedProviderProgram::Direct(path.to_path_buf()))
}

fn provider_program_lookup_candidates(program: &str, path_dirs: &[PathBuf]) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        let program_path = Path::new(program);
        if program_path.extension().is_some() {
            return path_dirs.iter().map(|dir| dir.join(program)).collect();
        }

        return ["exe", "cmd", "bat"]
            .iter()
            .flat_map(|extension| {
                path_dirs
                    .iter()
                    .map(move |dir| dir.join(format!("{program}.{extension}")))
            })
            .collect();
    }

    #[cfg(not(windows))]
    {
        path_dirs.iter().map(|dir| dir.join(program)).collect()
    }
}

fn provider_program_path_candidates(program_path: &Path) -> Vec<PathBuf> {
    #[cfg(windows)]
    {
        if program_path.extension().is_some() {
            return vec![program_path.to_path_buf()];
        }

        return ["exe", "cmd", "bat"]
            .iter()
            .map(|extension| program_path.with_extension(extension))
            .collect();
    }

    #[cfg(not(windows))]
    {
        vec![program_path.to_path_buf()]
    }
}

fn build_provider_process_command(
    spec: &pedelec_core::CommandSpec,
    resolved_program: &ResolvedProviderProgram,
) -> Command {
    let mut command = match resolved_program {
        ResolvedProviderProgram::Direct(program) => {
            let mut command = Command::new(program);
            command.args(&spec.args);
            command
        }
        #[cfg(windows)]
        ResolvedProviderProgram::CmdScript(program) => {
            let mut command = Command::new("cmd.exe");
            command.arg("/d").arg("/c").arg("call").arg(program);
            command.args(&spec.args);
            command
        }
    };

    command
        .current_dir(&spec.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (key, value) in &spec.env {
        command.env(key, value);
    }
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

/// Captured output from a one-shot provider invocation.
///
/// This runner is intentionally separate from the normal SDK thread process
/// lifecycle. It is used by desktop-only capability probes and never creates
/// a Core thread or emits ThreadEvents.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedProviderProcessOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub timed_out: bool,
    pub cancelled: bool,
}

const MAX_CAPTURED_PROVIDER_OUTPUT_BYTES: usize = 1024 * 1024;
const CAPTURE_READ_BUFFER_BYTES: usize = 16 * 1024;

/// Runs one provider command with bounded output capture and a hard timeout.
///
/// The exact executable path supplied by a provider scan is passed through the
/// existing resolver. In particular, Windows `.cmd`/`.bat` scripts continue to
/// use the existing `cmd.exe /d /c call` wrapper.
pub fn run_provider_command_captured(
    command_spec: pedelec_core::CommandSpec,
    timeout: Duration,
) -> Result<CapturedProviderProcessOutput, PedelecError> {
    run_provider_command_captured_with_cancel(
        command_spec,
        timeout,
        Arc::new(AtomicBool::new(false)),
    )
}

/// Cancellable form used by the desktop wizard when a run is reset or the app
/// is shutting down.
pub fn run_provider_command_captured_with_cancel(
    command_spec: pedelec_core::CommandSpec,
    timeout: Duration,
    cancellation: Arc<AtomicBool>,
) -> Result<CapturedProviderProcessOutput, PedelecError> {
    let resolved_program = resolve_provider_program(&command_spec.program, &command_spec.env)
        .map_err(|error| {
            PedelecError::with_details(
                error_codes::PROVIDER_PROCESS_START_FAILED,
                "provider program could not be found",
                serde_json::json!({
                    "program": command_spec.program,
                    "cwd": path_for_external_use(&command_spec.cwd),
                    "error": error.error,
                    "programLookupCandidates": error.candidates.iter()
                        .map(|candidate| candidate.to_string_lossy().to_string())
                        .collect::<Vec<_>>(),
                }),
            )
        })?;

    let mut command = build_provider_process_command(&command_spec, &resolved_program);
    let mut child = command.spawn().map_err(|error| {
        PedelecError::with_details(
            error_codes::PROVIDER_PROCESS_START_FAILED,
            "provider process could not be started",
            serde_json::json!({
                "program": command_spec.program,
                "cwd": path_for_external_use(&command_spec.cwd),
                "error": error.to_string(),
            }),
        )
    })?;

    let mut stdin = child.stdin.take().ok_or_else(|| {
        PedelecError::new(
            error_codes::PROVIDER_STDIN_CLOSED,
            "provider stdin was not available",
        )
    })?;
    if let Err(error) = stdin.write_all(command_spec.stdin.as_bytes()) {
        let _ = child.kill();
        let _ = child.wait();
        return Err(PedelecError::with_details(
            error_codes::PROVIDER_STDIN_CLOSED,
            "provider stdin closed before probe prompt was written",
            serde_json::json!({ "error": error.to_string() }),
        ));
    }
    drop(stdin);

    let stdout = child.stdout.take().ok_or_else(|| {
        PedelecError::new(
            error_codes::PROVIDER_PROCESS_START_FAILED,
            "provider stdout was not available",
        )
    })?;
    let stderr = child.stderr.take().ok_or_else(|| {
        PedelecError::new(
            error_codes::PROVIDER_PROCESS_START_FAILED,
            "provider stderr was not available",
        )
    })?;
    let stdout_reader = thread::spawn(move || capture_provider_output(stdout));
    let stderr_reader = thread::spawn(move || capture_provider_output(stderr));

    let deadline = Instant::now() + timeout;
    let mut timed_out = false;
    let mut cancelled = false;
    let exit_status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if cancellation.load(Ordering::Acquire) => {
                cancelled = true;
                let _ = child.kill();
                break child.wait().map_err(|error| {
                    PedelecError::with_details(
                        error_codes::PROVIDER_PROCESS_STOP_FAILED,
                        "cancelled provider process could not be reaped",
                        serde_json::json!({ "error": error.to_string() }),
                    )
                })?;
            }
            Ok(None) if Instant::now() >= deadline => {
                timed_out = true;
                let _ = child.kill();
                break child.wait().map_err(|error| {
                    PedelecError::with_details(
                        error_codes::PROVIDER_PROCESS_STOP_FAILED,
                        "timed-out provider process could not be reaped",
                        serde_json::json!({ "error": error.to_string() }),
                    )
                })?;
            }
            Ok(None) => thread::sleep(Duration::from_millis(10)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(PedelecError::with_details(
                    error_codes::PROVIDER_PROCESS_STOP_FAILED,
                    "provider process status could not be read",
                    serde_json::json!({ "error": error.to_string() }),
                ));
            }
        }
    };

    let stdout = stdout_reader.join().map_err(|_| {
        PedelecError::new(
            error_codes::PROVIDER_PROCESS_STOP_FAILED,
            "provider stdout capture thread panicked",
        )
    })?;
    let stderr = stderr_reader.join().map_err(|_| {
        PedelecError::new(
            error_codes::PROVIDER_PROCESS_STOP_FAILED,
            "provider stderr capture thread panicked",
        )
    })?;

    Ok(CapturedProviderProcessOutput {
        exit_code: exit_status.code(),
        stdout: stdout.text,
        stderr: stderr.text,
        stdout_truncated: stdout.truncated,
        stderr_truncated: stderr.truncated,
        timed_out,
        cancelled,
    })
}

#[derive(Debug)]
struct CapturedOutput {
    text: String,
    truncated: bool,
}

fn capture_provider_output<R: Read>(mut reader: R) -> CapturedOutput {
    let mut output = Vec::with_capacity(MAX_CAPTURED_PROVIDER_OUTPUT_BYTES.min(64 * 1024));
    let mut buffer = [0u8; CAPTURE_READ_BUFFER_BYTES];
    let mut truncated = false;
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                if output.len() < MAX_CAPTURED_PROVIDER_OUTPUT_BYTES {
                    let remaining = MAX_CAPTURED_PROVIDER_OUTPUT_BYTES - output.len();
                    output.extend_from_slice(&buffer[..read.min(remaining)]);
                    if read > remaining {
                        truncated = true;
                    }
                } else {
                    truncated = true;
                }
            }
            Err(_) => break,
        }
    }
    CapturedOutput {
        text: bounded_capture_text(&output),
        truncated,
    }
}

fn bounded_capture_text(bytes: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    if text.len() > MAX_CAPTURED_PROVIDER_OUTPUT_BYTES {
        let mut end = MAX_CAPTURED_PROVIDER_OUTPUT_BYTES;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

fn command_env_path(command_env: &[(String, String)]) -> Option<OsString> {
    command_env
        .iter()
        .rev()
        .find(|(key, _)| env_key_is_path(key))
        .map(|(_, value)| OsString::from(value))
}

#[cfg(windows)]
fn env_key_is_path(key: &str) -> bool {
    key.eq_ignore_ascii_case("PATH")
}

#[cfg(not(windows))]
fn env_key_is_path(key: &str) -> bool {
    key == "PATH"
}

fn has_path_separator(program: &str) -> bool {
    program.contains('/') || program.contains('\\')
}

fn ok_response(request_id: &str, result: Value) -> CoreIpcResponse {
    CoreIpcResponse {
        request_id: request_id.to_string(),
        ok: true,
        result: Some(result),
        error: None,
    }
}

fn error_response(request_id: &str, error: PedelecError) -> CoreIpcResponse {
    CoreIpcResponse {
        request_id: request_id.to_string(),
        ok: false,
        result: None,
        error: Some(error),
    }
}

fn managed_workspace_path_strings(runtime: &SharedCoreRuntime) -> Vec<String> {
    let paths = runtime
        .lock()
        .unwrap()
        .managed_workspace_paths_for_error_sanitization();
    let mut values = paths
        .iter()
        .flat_map(|path| {
            [
                path.to_string_lossy().into_owned(),
                path_for_external_use(path),
            ]
        })
        .filter(|path| !path.is_empty())
        .collect::<Vec<_>>();
    values.sort_by_key(|path| std::cmp::Reverse(path.len()));
    values.dedup();
    values
}

fn sanitize_sdk_error_response(
    mut response: CoreIpcResponse,
    managed_paths: &[String],
) -> CoreIpcResponse {
    if let Some(error) = response.error.as_mut() {
        error.message = redact_managed_paths(&error.message, managed_paths);
        error.details = error
            .details
            .take()
            .map(|details| redact_managed_paths_in_value(details, managed_paths));
    }
    response
}

fn redact_managed_paths(value: &str, managed_paths: &[String]) -> String {
    managed_paths.iter().fold(value.to_string(), |value, path| {
        value.replace(path, "[managed workspace]")
    })
}

fn redact_managed_paths_in_value(value: Value, managed_paths: &[String]) -> Value {
    match value {
        Value::String(value) => Value::String(redact_managed_paths(&value, managed_paths)),
        Value::Array(values) => Value::Array(
            values
                .into_iter()
                .map(|value| redact_managed_paths_in_value(value, managed_paths))
                .collect(),
        ),
        Value::Object(values) => Value::Object(
            values
                .into_iter()
                .map(|(key, value)| (key, redact_managed_paths_in_value(value, managed_paths)))
                .collect(),
        ),
        value => value,
    }
}

fn write_runtime_file(path: &Path, runtime_file: &RuntimeFile) -> Result<(), PedelecError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| {
            PedelecError::with_details(
                error_codes::IPC_UNAVAILABLE,
                "cannot create runtime.json directory",
                serde_json::json!({ "path": parent.to_string_lossy(), "error": err.to_string() }),
            )
        })?;
    }

    let payload = serde_json::to_string_pretty(runtime_file).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "cannot serialize runtime.json",
            serde_json::json!({ "error": err.to_string() }),
        )
    })?;
    fs::write(path, payload).map_err(|err| {
        PedelecError::with_details(
            error_codes::IPC_UNAVAILABLE,
            "cannot write runtime.json",
            serde_json::json!({ "path": path.to_string_lossy(), "error": err.to_string() }),
        )
    })
}

fn read_runtime_file(path: impl AsRef<Path>) -> Result<RuntimeFile, PedelecError> {
    let path = path.as_ref();
    let payload = fs::read_to_string(path).map_err(|_| {
        PedelecError::new(
            error_codes::CORE_RUNTIME_UNAVAILABLE,
            "pedelec-app is not running",
        )
    })?;
    serde_json::from_str(&payload).map_err(|_| {
        PedelecError::new(
            error_codes::CORE_RUNTIME_UNAVAILABLE,
            "pedelec-app is not running",
        )
    })
}

fn core_unavailable_error(_err: io::Error) -> PedelecError {
    PedelecError::new(
        error_codes::CORE_RUNTIME_UNAVAILABLE,
        "pedelec-app is not running",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::{mpsc, Barrier};
    use std::time::Duration;

    #[test]
    fn codex_image_ingress_rejects_malformed_inline_data_before_path_fallback() {
        let mut core = pedelec_core::CoreRuntime::new();
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("image.png");
        fs::write(&path, b"\x89PNG\r\n\x1a\nrest").unwrap();
        let error = materialize_codex_image(
            &mut core,
            "thread",
            Some("turn"),
            "image-1",
            Some("invalid base64"),
            Some(&path),
            None,
        )
        .unwrap_err();
        assert_eq!(error.code, error_codes::PROVIDER_ARTIFACT_INVALID);
        assert_eq!(error.details.unwrap()["stage"], "decode");
        let encoded = base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\nrest");
        let error = materialize_codex_image(
            &mut core,
            "thread",
            Some("turn"),
            "image-2",
            Some(&encoded),
            None,
            Some("image/jpeg"),
        )
        .unwrap_err();
        assert_eq!(error.details.unwrap()["stage"], "metadata");
        assert_eq!(
            codex_image_format(b"\x89PNG\r\n\x1a\nrest"),
            Some(("image/png", "image.png"))
        );
        assert_eq!(
            codex_image_format(b"\xff\xd8\xffrest"),
            Some(("image/jpeg", "image.jpg"))
        );
    }

    #[test]
    fn codex_runtime_stderr_diagnostic_preserves_runtime_identity() {
        let diagnostic = codex_runtime_stderr_diagnostic(42, 4242, "codex stderr".to_string());
        assert!(matches!(
            &diagnostic,
            ProviderRuntimeDiagnostic::ProviderRuntimeStderr {
                provider: pedelec_core::ProviderCode::Codex,
                runtime_generation: 42,
                process_id: 4242,
                text,
            } if text == "codex stderr"
        ));
        assert_eq!(
            serde_json::to_value(diagnostic).unwrap()["type"],
            "provider_runtime_stderr"
        );
    }

    #[test]
    fn codex_usage_parser_uses_only_the_native_cumulative_total() {
        let usage = serde_json::json!({
            "total": { "totalTokens": 100 },
            "last": { "totalTokens": 12 },
        });
        assert_eq!(codex_cumulative_total_tokens(&usage), Some(100));
        assert_eq!(
            codex_cumulative_total_tokens(&serde_json::json!({
                "last": { "totalTokens": 12 }
            })),
            None
        );
        assert_eq!(
            codex_cumulative_total_tokens(&serde_json::json!({
                "total": { "totalTokens": "100" }
            })),
            None
        );
    }

    #[test]
    fn codex_resume_usage_reaches_core_without_an_active_turn() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let fake_program = fake_codex_resume_program(temp.path());
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        let now = chrono::Utc::now();
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = "workspace-codex-resume";
        runtime_guard
            .register_workspace_for_test(
                workspace_id,
                &workspace,
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            pedelec_core::ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: "thread-codex".into(),
                workspace_id: workspace_id.into(),
                provider: pedelec_core::ProviderCode::Codex,
                effort_level: Some(pedelec_core::EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: pedelec_core::ThreadStatus::Idle,
                created_at: now,
                updated_at: now,
                sdk_origin: None,
            },
            pedelec_core::ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        drop(runtime_guard);

        let owner = ProviderRuntimeOwner::new();
        let dispatcher = CodexRuntimeDispatcher::new(owner.clone(), Arc::clone(&runtime))
            .with_program_for_test(fake_program)
            .with_process_cwd_for_test(temp.path());
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession {
                session: pedelec_core::PersistentProviderSessionIntent {
                    thread_id: "thread-codex".into(),
                    provider: pedelec_core::ProviderCode::Codex,
                    provider_session_id: Some("codex-restored".into()),
                    workspace_path: workspace.clone(),
                    effort_level: Some(pedelec_core::EffortLevel::Default),
                    model: None,
                    cursor_settings: None,
                    reasoning_effort: None,
                    antigravity_reasoning_effort: None,
                    claude_reasoning_effort: None,
                    approval_policy: pedelec_core::PersistentApprovalPolicy::Never,
                    sandbox_policy: pedelec_core::PersistentSandboxPolicy::ReadOnly,
                    host_instructions: "instructions".into(),
                    config: std::collections::HashMap::new(),
                    core_ipc_runtime_file_path: workspace.join("runtime.json"),
                    tools: Vec::new(),
                    guidance: None,
                },
            })
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline
            && runtime.lock().unwrap().session_total_tokens("thread-codex") != Some(123)
        {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(
            runtime.lock().unwrap().session_total_tokens("thread-codex"),
            Some(123)
        );
        assert_eq!(
            runtime
                .lock()
                .unwrap()
                .thread_manager
                .provider_session_state("thread-codex")
                .unwrap()
                .provider_session_id
                .as_deref(),
            Some("codex-restored")
        );
        let _ = owner.shutdown();
    }

    #[test]
    fn list_providers_waits_for_initial_provider_scan_without_holding_runtime_lock() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime {
            settings_file_path: Some(temp.path().join("settings.json")),
            ..pedelec_core::CoreRuntime::new()
        }));
        runtime.lock().unwrap().provider_path_value_override = Some(OsString::new());

        // Prevent the request from entering the runtime until it has started.
        // Once released, the request must wait on the readiness primitive
        // rather than hold this mutex during the wait.
        let startup_guard = runtime.lock().unwrap();
        let request_runtime = Arc::clone(&runtime);
        let (response_tx, response_rx) = mpsc::channel();
        let barrier = Arc::new(Barrier::new(2));
        let request_barrier = barrier.clone();
        let request_thread = thread::spawn(move || {
            request_barrier.wait();
            let response = handle_core_ipc_request(
                CoreIpcRequest {
                    request_id: "providers_wait".into(),
                    r#type: "list_providers".into(),
                    caller_origin: None,
                    caller_sdk_version: None,
                    payload: Some(serde_json::json!({})),
                },
                request_runtime,
            );
            response_tx.send(response).unwrap();
        });

        barrier.wait();
        assert!(response_rx.try_recv().is_err());
        drop(startup_guard);

        let refresh_runtime = Arc::clone(&runtime);
        let (refresh_tx, refresh_rx) = mpsc::channel();
        thread::spawn(move || {
            refresh_runtime.lock().unwrap().refresh_providers();
            refresh_tx.send(()).unwrap();
        });

        assert!(refresh_rx.recv_timeout(Duration::from_secs(2)).is_ok());
        let response = response_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        request_thread.join().unwrap();
        assert!(response.ok);
        let providers = response.result.unwrap().as_array().unwrap().clone();
        assert!(
            providers
                .iter()
                .filter(|provider| provider.get("code") != Some(&serde_json::json!("ollama")))
                .all(|provider| {
                    provider.get("error")
                        != Some(&serde_json::json!("provider scan has not completed"))
                }),
            "providers were returned before the completed scan was installed: {providers:?}"
        );
    }

    #[test]
    fn ping_is_not_blocked_by_initial_provider_scan() {
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));

        let response = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "ping_during_scan".into(),
                r#type: "ping".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: None,
            },
            runtime,
        );

        assert!(response.ok);
        assert_eq!(
            response.result,
            Some(serde_json::json!({
                "connected": true,
                "version": env!("CARGO_PKG_VERSION"),
                "processId": std::process::id(),
            }))
        );
    }

    #[test]
    fn resume_thread_ipc_authorizes_and_returns_idle_snapshot_without_dispatching_provider_work() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let thread_id = "thread-ipc-resume";
        let now = chrono::Utc::now();
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = "workspace-ipc-resume";
        runtime_guard
            .register_workspace_for_test(
                workspace_id,
                &workspace,
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        std::fs::create_dir_all(pedelec_core::thread_skills_root(&workspace, thread_id)).unwrap();
        runtime_guard.thread_manager.insert_thread(
            pedelec_core::ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: thread_id.into(),
                workspace_id: workspace_id.into(),
                provider: pedelec_core::ProviderCode::Codex,
                effort_level: Some(pedelec_core::EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: pedelec_core::ThreadStatus::Ended,
                created_at: now,
                updated_at: now,
                sdk_origin: Some("https://app.example.test".into()),
            },
            pedelec_core::ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        drop(runtime_guard);

        let unauthorized = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "resume_wrong_origin".into(),
                r#type: "resume_thread".into(),
                caller_origin: Some("https://other.example.test".into()),
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            Arc::clone(&runtime),
        );
        assert!(!unauthorized.ok);
        assert_eq!(
            unauthorized.error.as_ref().unwrap().code,
            error_codes::THREAD_ACCESS_DENIED
        );

        let response = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "resume_authorized".into(),
                r#type: "resume_thread".into(),
                caller_origin: Some("https://app.example.test".into()),
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            Arc::clone(&runtime),
        );
        assert!(response.ok);
        assert_eq!(response.result.unwrap()["snapshot"]["status"], "idle");
        assert_eq!(
            runtime.lock().unwrap().thread_status(thread_id),
            Some(pedelec_core::ThreadStatus::Idle)
        );
    }

    #[test]
    fn thread_snapshot_ipc_returns_current_authoritative_state_and_authorizes_origin() {
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        let thread_id = "thread-ipc-snapshot";
        let now = chrono::Utc::now();
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = "workspace-ipc-snapshot";
        runtime_guard
            .register_workspace_for_test(
                workspace_id,
                PathBuf::from("."),
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            pedelec_core::ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: thread_id.into(),
                workspace_id: workspace_id.into(),
                provider: pedelec_core::ProviderCode::Codex,
                effort_level: Some(pedelec_core::EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: pedelec_core::ThreadStatus::Idle,
                created_at: now,
                updated_at: now,
                sdk_origin: Some("https://app.example.test".into()),
            },
            pedelec_core::ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        drop(runtime_guard);

        let request = CoreIpcRequest {
            request_id: "snapshot_authorized".into(),
            r#type: "thread_snapshot".into(),
            caller_origin: Some("https://app.example.test".into()),
            caller_sdk_version: None,
            payload: Some(serde_json::json!({ "threadId": thread_id })),
        };
        let response = handle_core_ipc_request(request, Arc::clone(&runtime));
        assert!(response.ok);
        assert_eq!(
            response.result.as_ref().unwrap()["threadId"],
            json!(thread_id)
        );
        assert_eq!(response.result.as_ref().unwrap()["status"], json!("idle"));
        assert_eq!(response.result.as_ref().unwrap()["latestSeq"], json!(0));

        runtime
            .lock()
            .unwrap()
            .thread_manager
            .thread_mut(thread_id)
            .unwrap()
            .status = pedelec_core::ThreadStatus::Ended;
        let wrong_origin = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "snapshot_wrong_origin".into(),
                r#type: "thread_snapshot".into(),
                caller_origin: Some("https://other.example.test".into()),
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            Arc::clone(&runtime),
        );
        assert!(!wrong_origin.ok);
        assert_eq!(
            wrong_origin.error.as_ref().unwrap().code,
            error_codes::THREAD_ACCESS_DENIED
        );

        let current = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "snapshot_current".into(),
                r#type: "thread_snapshot".into(),
                caller_origin: Some("https://app.example.test".into()),
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            runtime,
        );
        assert!(current.ok);
        assert_eq!(current.result.unwrap()["status"], json!("ended"));
    }

    #[test]
    fn resume_thread_ipc_passthroughs_thread_not_found_and_missing_workspace_errors() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        let not_found = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "resume_missing_thread".into(),
                r#type: "resume_thread".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": "thread_missing" })),
            },
            Arc::clone(&runtime),
        );
        assert!(!not_found.ok);
        assert_eq!(not_found.error.unwrap().code, error_codes::THREAD_NOT_FOUND);

        let thread_id = "thread_missing_workspace";
        let now = chrono::Utc::now();
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = "workspace-missing";
        let workspace_path = temp.path().join("does-not-exist");
        runtime_guard
            .register_workspace_for_test(
                workspace_id,
                &workspace_path,
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            pedelec_core::ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: thread_id.into(),
                workspace_id: workspace_id.into(),
                provider: pedelec_core::ProviderCode::Codex,
                effort_level: Some(pedelec_core::EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: pedelec_core::ThreadStatus::Ended,
                created_at: now,
                updated_at: now,
                sdk_origin: Some("https://app.example.test".into()),
            },
            pedelec_core::ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        drop(runtime_guard);

        let missing_workspace = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "resume_missing_workspace".into(),
                r#type: "resume_thread".into(),
                caller_origin: Some("https://app.example.test".into()),
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            Arc::clone(&runtime),
        );
        assert!(!missing_workspace.ok);
        assert_eq!(
            missing_workspace.error.unwrap().code,
            error_codes::WORKSPACE_OPEN_FAILED
        );
        assert_eq!(
            runtime.lock().unwrap().thread_status(thread_id),
            Some(pedelec_core::ThreadStatus::Ended)
        );
    }

    #[test]
    fn ping_includes_package_version() {
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));

        let response = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "ping_version".into(),
                r#type: "ping".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: None,
            },
            runtime,
        );

        assert!(response.ok);
        let result = response.result.expect("ping should return a result object");
        assert_eq!(result["connected"], serde_json::json!(true));
        assert_eq!(
            result["version"],
            serde_json::json!(env!("CARGO_PKG_VERSION"))
        );
        assert!(
            result["version"]
                .as_str()
                .is_some_and(|version| !version.is_empty()),
            "ping version should be the compile-time package version"
        );
        assert_eq!(result["processId"], serde_json::json!(std::process::id()));
        assert!(
            result["processId"]
                .as_u64()
                .is_some_and(|process_id| process_id > 0),
            "ping processId should be the Desktop/Core process id"
        );
    }

    #[test]
    fn send_text_waits_for_initial_provider_readiness_before_dispatch() {
        let runtime = waiting_provider_runtime("send_text_wait");
        let request_runtime = Arc::clone(&runtime);
        let (response_tx, response_rx) = mpsc::channel();
        let request_thread = thread::spawn(move || {
            response_tx
                .send(start_provider_turn(
                    request_runtime,
                    SendTextInput {
                        thread_id: "send_text_wait".into(),
                        message: "hello".into(),
                        operation_id: None,
                    },
                ))
                .unwrap();
        });

        assert!(response_rx
            .recv_timeout(Duration::from_millis(100))
            .is_err());
        assert_eq!(
            runtime
                .lock()
                .unwrap()
                .thread_manager
                .thread("send_text_wait")
                .unwrap()
                .status,
            pedelec_core::ThreadStatus::Idle
        );

        runtime
            .lock()
            .unwrap()
            .provider_readiness
            .mark_ready_for_test();

        let error = response_rx
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap_err();
        request_thread.join().unwrap();
        assert_eq!(error.code, error_codes::PROVIDER_RUNTIME_START_FAILED);
    }

    #[test]
    fn prepare_thread_uses_the_same_provider_readiness_gate() {
        let runtime = waiting_provider_runtime("prepare_thread_wait");
        let request_runtime = Arc::clone(&runtime);
        let (response_tx, response_rx) = mpsc::channel();
        let request_thread = thread::spawn(move || {
            response_tx
                .send(prepare_provider_session(
                    request_runtime,
                    PrepareThreadInput {
                        thread_id: "prepare_thread_wait".into(),
                        operation_id: None,
                    },
                ))
                .unwrap();
        });

        assert!(response_rx
            .recv_timeout(Duration::from_millis(100))
            .is_err());

        runtime
            .lock()
            .unwrap()
            .provider_readiness
            .mark_ready_for_test();

        let error = response_rx
            .recv_timeout(Duration::from_secs(1))
            .unwrap()
            .unwrap_err();
        request_thread.join().unwrap();
        assert_eq!(error.code, error_codes::PROVIDER_RUNTIME_START_FAILED);
    }

    #[cfg(unix)]
    #[test]
    fn captured_runner_reuses_exact_program_cwd_env_and_stdin() {
        let temp = tempfile::tempdir().unwrap();
        let spec = pedelec_core::CommandSpec {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf '%s|%s|' \"$PEDELEC_RUNNER_TEST\" \"$(pwd)\"; cat".into(),
            ],
            cwd: temp.path().to_path_buf(),
            env: vec![("PEDELEC_RUNNER_TEST".into(), "env-value".into())],
            prompt: String::new(),
            stdin: "stdin-value\n".into(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(2)).unwrap();
        assert_eq!(output.exit_code, Some(0));
        assert_eq!(
            output.stdout,
            format!("env-value|{}|stdin-value\n", temp.path().display())
        );
        assert!(output.stderr.is_empty());
        assert!(!output.timed_out);
    }

    #[cfg(unix)]
    #[test]
    fn captured_runner_returns_non_zero_output_for_classification() {
        let spec = pedelec_core::CommandSpec {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "printf 'stdout'; printf 'stderr' >&2; exit 7".into(),
            ],
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(2)).unwrap();
        assert_eq!(output.exit_code, Some(7));
        assert_eq!(output.stdout, "stdout");
        assert_eq!(output.stderr, "stderr");
    }

    #[cfg(unix)]
    #[test]
    fn captured_runner_bounds_stdout_and_stderr() {
        let spec = pedelec_core::CommandSpec {
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                "dd if=/dev/zero bs=1024 count=2048 2>/dev/null; dd if=/dev/zero bs=1024 count=2048 1>&2 2>/dev/null".into(),
            ],
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(2)).unwrap();
        assert_eq!(output.stdout.len(), MAX_CAPTURED_PROVIDER_OUTPUT_BYTES);
        assert_eq!(output.stderr.len(), MAX_CAPTURED_PROVIDER_OUTPUT_BYTES);
        assert!(output.stdout_truncated);
        assert!(output.stderr_truncated);
    }

    #[cfg(unix)]
    #[test]
    fn captured_runner_timeout_kills_and_reaps_child() {
        let spec = pedelec_core::CommandSpec {
            program: "/bin/sleep".into(),
            args: vec!["10".into()],
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let started = std::time::Instant::now();
        let output = run_provider_command_captured(spec, Duration::from_millis(50)).unwrap();
        assert!(output.timed_out);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[cfg(windows)]
    #[test]
    fn captured_runner_reuses_cmd_script_wrapper() {
        let temp = tempfile::tempdir().unwrap();
        let script = temp.path().join("probe.cmd");
        fs::write(&script, "@echo off\r\necho wrapper-ok\r\n").unwrap();
        let spec = pedelec_core::CommandSpec {
            program: script.to_string_lossy().into_owned(),
            args: Vec::new(),
            cwd: temp.path().to_path_buf(),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(2)).unwrap();
        assert_eq!(output.exit_code, Some(0));
        assert!(output.stdout.contains("wrapper-ok"));
    }

    #[cfg(windows)]
    #[test]
    fn captured_runner_captures_windows_stdin_and_environment() {
        let comspec = std::env::var_os("ComSpec").unwrap();
        let temp = tempfile::tempdir().unwrap();
        let spec = pedelec_core::CommandSpec {
            program: comspec.to_string_lossy().into_owned(),
            args: vec!["/d".into(), "/c".into(), "more".into()],
            cwd: temp.path().to_path_buf(),
            env: vec![("PEDELEC_RUNNER_TEST".into(), "env-value".into())],
            prompt: String::new(),
            stdin: "stdin-value\r\n".into(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(2)).unwrap();
        assert_eq!(output.exit_code, Some(0));
        assert!(output.stdout.contains("stdin-value"));
    }

    #[cfg(windows)]
    #[test]
    fn captured_runner_timeout_kills_windows_child() {
        let powershell_exe = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if !powershell_exe.is_file() {
            return;
        }
        let spec = pedelec_core::CommandSpec {
            program: powershell_exe.to_string_lossy().into_owned(),
            args: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                "Start-Sleep -Seconds 10".into(),
            ],
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let output = run_provider_command_captured(spec, Duration::from_millis(50)).unwrap();
        assert!(output.timed_out);
    }

    #[cfg(windows)]
    #[test]
    fn captured_runner_bounds_windows_output() {
        let powershell_exe = PathBuf::from(std::env::var_os("SystemRoot").unwrap())
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        if !powershell_exe.is_file() {
            return;
        }
        let spec = pedelec_core::CommandSpec {
            program: powershell_exe.to_string_lossy().into_owned(),
            args: vec![
                "-NoProfile".into(),
                "-NonInteractive".into(),
                "-Command".into(),
                "$s='x'*2097152; [Console]::Out.Write($s); [Console]::Error.Write($s)".into(),
            ],
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let output = run_provider_command_captured(spec, Duration::from_secs(5)).unwrap();
        assert_eq!(output.stdout.len(), MAX_CAPTURED_PROVIDER_OUTPUT_BYTES);
        assert_eq!(output.stderr.len(), MAX_CAPTURED_PROVIDER_OUTPUT_BYTES);
        assert!(output.stdout_truncated);
        assert!(output.stderr_truncated);
    }

    #[test]
    fn captured_runner_reports_spawn_failure() {
        let spec = pedelec_core::CommandSpec {
            program: "pedelec-runner-program-that-does-not-exist".into(),
            args: Vec::new(),
            cwd: PathBuf::from("."),
            env: Vec::new(),
            prompt: String::new(),
            stdin: String::new(),
        };

        let error = run_provider_command_captured(spec, Duration::from_secs(1)).unwrap_err();
        assert_eq!(error.code, error_codes::PROVIDER_PROCESS_START_FAILED);
    }

    #[test]
    fn codex_in_place_upgrade_keeps_bound_process_and_retires_it_after_end() {
        use pedelec_core::ProviderCode;
        let temp = tempfile::tempdir().unwrap();
        let program = fake_codex_resume_program(temp.path());
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        runtime.lock().unwrap().set_provider_selection_for_test(
            ProviderCode::Codex,
            program.clone(),
            "0.147.0",
        );
        let old_selection = runtime
            .lock()
            .unwrap()
            .provider_runtime_selection(&ProviderCode::Codex)
            .unwrap();
        let a = selection::test_session(&runtime, temp.path(), ProviderCode::Codex, "a");
        let b = selection::test_session(&runtime, temp.path(), ProviderCode::Codex, "b");
        let owner = ProviderRuntimeOwner::new();
        let dispatcher = CodexRuntimeDispatcher::new(owner.clone(), runtime.clone());
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: a.clone() })
            .unwrap();
        let old = dispatcher
            .router
            .state_for_test("a", |child| child.current_controller().unwrap());
        // Replace the fake executable's behavior while retaining its path.
        let script = if cfg!(windows) {
            temp.path().join("fake-codex-resume.ps1")
        } else {
            program.clone()
        };
        fs::write(
            &script,
            fs::read_to_string(&script).unwrap().replace("123", "160"),
        )
        .unwrap();
        runtime.lock().unwrap().set_provider_selection_for_test(
            ProviderCode::Codex,
            program.clone(),
            "0.160.0",
        );
        assert_ne!(
            old_selection.runtime_key(),
            runtime
                .lock()
                .unwrap()
                .provider_runtime_selection(&ProviderCode::Codex)
                .unwrap()
                .runtime_key()
        );
        assert_eq!(
            runtime
                .lock()
                .unwrap()
                .list_providers()
                .into_iter()
                .find(|p| p.code == ProviderCode::Codex)
                .unwrap()
                .version
                .as_deref(),
            Some("0.160")
        );
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: a })
            .unwrap();
        assert_eq!(
            dispatcher.router.state_for_test("a", |child| child
                .current_controller()
                .unwrap()
                .process_id()),
            old.process_id()
        );
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: b.clone() })
            .unwrap();
        let new = dispatcher
            .router
            .state_for_test("b", |child| child.current_controller().unwrap());
        assert_ne!(old.process_id(), new.process_id());
        let deadline = Instant::now() + Duration::from_secs(2);
        while runtime.lock().unwrap().session_total_tokens("b") != Some(160)
            && Instant::now() < deadline
        {
            thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(runtime.lock().unwrap().session_total_tokens("a"), Some(123));
        assert_eq!(runtime.lock().unwrap().session_total_tokens("b"), Some(160));
        assert!(runtime.lock().unwrap().provider_runtime_diagnostic_history().iter().any(|d| matches!(d,
            ProviderRuntimeDiagnostic::ProviderRuntimeStarted { selected_version: Some(v), selected_executable_path: Some(p), .. } if v == "0.160" && p == &program)));
        dispatcher
            .dispatch(selection::end_operation(ProviderCode::Codex, "a"))
            .unwrap();
        assert!(!old.is_healthy());
        assert!(new.is_healthy());
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: b })
            .unwrap();
        assert!(!dispatcher.router.has_binding_for_test("a"));
        dispatcher.shutdown();
        assert!(!new.is_healthy());
    }

    #[test]
    fn disconnected_bound_thread_never_moves_to_a_replacement_process() {
        use pedelec_core::{ProviderCode, ThreadStatus};
        let temp = tempfile::tempdir().unwrap();
        let program = fake_codex_resume_program(temp.path());
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        runtime.lock().unwrap().set_provider_selection_for_test(
            ProviderCode::Codex,
            program,
            "0.160.0",
        );
        let a = selection::test_session(&runtime, temp.path(), ProviderCode::Codex, "a");
        let b = selection::test_session(&runtime, temp.path(), ProviderCode::Codex, "b");
        let owner = ProviderRuntimeOwner::new();
        let dispatcher = CodexRuntimeDispatcher::new(owner, runtime.clone());
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: a.clone() })
            .unwrap();
        let old = dispatcher
            .router
            .state_for_test("a", |child| child.current_controller().unwrap());
        old.retire_for_protocol_error();
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: b.clone() })
            .unwrap();
        let new = dispatcher
            .router
            .state_for_test("b", |child| child.current_controller().unwrap());
        assert_ne!(old.process_id(), new.process_id());
        {
            let mut core = runtime.lock().unwrap();
            core.thread_manager.thread_mut("a").unwrap().status = ThreadStatus::Running;
            core.thread_manager.thread_mut("b").unwrap().status = ThreadStatus::Running;
        }
        let error = dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: a })
            .unwrap_err();
        assert_eq!(error.code, error_codes::PROVIDER_RUNTIME_DISCONNECTED);
        assert_eq!(
            runtime.lock().unwrap().thread_status("b"),
            Some(ThreadStatus::Running)
        );
        assert!(new.is_healthy());
        assert!(new.loaded_provider_thread_id("a").is_none());
        dispatcher
            .dispatch(PersistentRuntimeOperation::EnsureSession { session: b })
            .unwrap();
        dispatcher
            .dispatch(selection::end_operation(ProviderCode::Codex, "a"))
            .unwrap();
        dispatcher.shutdown();
    }

    fn fake_codex_resume_program(directory: &Path) -> PathBuf {
        #[cfg(windows)]
        {
            let script = directory.join("fake-codex-resume.ps1");
            fs::write(
                &script,
                r#"$utf8 = [System.Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
while ($null -ne ($line = [Console]::In.ReadLine())) {
    $request = $line | ConvertFrom-Json
    if ($null -eq $request.id -or $null -eq $request.method) { continue }
    if ($request.method -eq 'initialize') {
        $result = @{ userAgent = 'fake-codex'; codexHome = 'fake-home'; platformFamily = 'windows'; platformOs = 'windows' }
    } elseif ($request.method -eq 'thread/resume') {
        $threadId = $request.params.threadId
        $usage = @{ method = 'thread/tokenUsage/updated'; params = @{ threadId = $threadId; tokenUsage = @{ total = @{ totalTokens = 123 } } } } | ConvertTo-Json -Compress -Depth 10
        [Console]::Out.WriteLine($usage)
        [Console]::Out.Flush()
        $result = @{ thread = @{ id = $threadId } }
    } else {
        $result = @{}
    }
    $response = @{ id = $request.id; result = $result } | ConvertTo-Json -Compress -Depth 10
    [Console]::Out.WriteLine($response)
    [Console]::Out.Flush()
}"#,
            )
            .unwrap();
            let target = directory.join("fake-codex-resume.cmd");
            fs::write(
                &target,
                format!(
                    "@echo off\r\npowershell.exe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"{}\"\r\n",
                    script.display()
                ),
            )
            .unwrap();
            target
        }
        #[cfg(unix)]
        {
            let target = directory.join("fake-codex-resume");
            fs::write(
                &target,
                r#"#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9][0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialize"'*) printf '{"id":%s,"result":{"userAgent":"fake-codex","codexHome":"fake-home","platformFamily":"unix","platformOs":"unix"}}\n' "$id" ;;
    *'"method":"initialized"'*) : ;;
    *'"method":"thread/resume"'*) thread_id=$(printf '%s' "$line" | sed -n 's/.*"threadId":"\([^"]*\)".*/\1/p'); printf '{"method":"thread/tokenUsage/updated","params":{"threadId":"%s","tokenUsage":{"total":{"totalTokens":123}}}}\n' "$thread_id"; printf '{"id":%s,"result":{"thread":{"id":"%s"}}}\n' "$id" "$thread_id" ;;
    *) printf '{"id":%s,"result":{}}\n' "$id" ;;
  esac
done
"#,
            )
            .unwrap();
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
            target
        }
    }

    fn waiting_provider_runtime(thread_id: &str) -> SharedCoreRuntime {
        let runtime = Arc::new(Mutex::new(pedelec_core::CoreRuntime::new()));
        let now = chrono::Utc::now();
        let mut runtime_guard = runtime.lock().unwrap();
        runtime_guard
            .provider_readiness
            .mark_initial_scanning_for_test();
        runtime_guard
            .register_workspace_for_test(
                format!("workspace-{thread_id}"),
                PathBuf::from("."),
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            pedelec_core::ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: thread_id.into(),
                workspace_id: format!("workspace-{thread_id}"),
                provider: pedelec_core::ProviderCode::Codex,
                effort_level: Some(pedelec_core::EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: pedelec_core::ThreadStatus::Idle,
                created_at: now,
                updated_at: now,
                sdk_origin: None,
            },
            pedelec_core::ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        runtime_guard
            .tool_registry
            .insert(thread_id, pedelec_core::ToolRegistry::default());
        drop(runtime_guard);
        runtime
    }
}

#[cfg(test)]
mod runtime_access_tests;

#[cfg(test)]
mod deno_ipc_tests {
    use super::*;
    use pedelec_core::{
        CoreRuntime, DenoExecutionIntent, DenoExecutionTarget, DenoRunOutput, EffortLevel,
        ProviderSessionState, ThreadState, ThreadStatus, WorkspaceManager,
    };
    use std::sync::Mutex;

    #[derive(Debug, Default)]
    struct RecordingDenoDispatcher {
        intents: Mutex<Vec<DenoExecutionIntent>>,
        error: Option<PedelecError>,
    }

    impl DenoRuntimeDispatcher for RecordingDenoDispatcher {
        fn dispatch(&self, intent: DenoExecutionIntent) -> Result<DenoRunOutput, PedelecError> {
            self.intents.lock().unwrap().push(intent);
            if let Some(error) = &self.error {
                return Err(error.clone());
            }
            Ok(DenoRunOutput {
                exit_code: 0,
                stdout: "recorded stdout".into(),
                stderr: String::new(),
                stdout_truncated: false,
                stderr_truncated: false,
            })
        }
    }

    fn active_runtime(temp: &std::path::Path, thread_id: &str) -> SharedCoreRuntime {
        active_runtime_with_sdk_origin(temp, thread_id, None)
    }

    fn active_runtime_with_sdk_origin(
        temp: &std::path::Path,
        thread_id: &str,
        sdk_origin: Option<String>,
    ) -> SharedCoreRuntime {
        let workspace = temp.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        std::fs::write(workspace.join("script.ts"), "console.log('ok')").unwrap();
        let now = chrono::Utc::now();
        let runtime = Arc::new(Mutex::new(CoreRuntime {
            workspace_manager: WorkspaceManager::with_workspace_root(temp.join("managed")),
            ..CoreRuntime::default()
        }));
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = format!("workspace-{thread_id}");
        runtime_guard
            .register_workspace_for_test(
                &workspace_id,
                &workspace,
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: thread_id.into(),
                workspace_id,
                provider: ProviderCode::Codex,
                effort_level: Some(EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: ThreadStatus::Running,
                created_at: now,
                updated_at: now,
                sdk_origin,
            },
            ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: Some("turn-1".into()),
            },
        );
        drop(runtime_guard);
        runtime
    }

    fn create_managed_sdk_thread(
        temp: &std::path::Path,
        origin: &str,
    ) -> (SharedCoreRuntime, String, String, std::path::PathBuf) {
        let runtime = Arc::new(Mutex::new(CoreRuntime {
            workspace_manager: WorkspaceManager::with_workspace_root(temp.join("managed")),
            ..CoreRuntime::default()
        }));
        let mut runtime_guard = runtime.lock().unwrap();
        let created = runtime_guard
            .create_sdk_thread(
                CreateThreadInput {
                    runtime_full_access: false,
                    provider: ProviderCode::Codex,
                    effort_level: None,
                    model: Some("managed-test-model".into()),
                    effort: None,
                    skills: None,
                    workspace_id: None,
                },
                origin,
                Some("0.4.0"),
            )
            .unwrap();
        let workspace_path = runtime_guard
            .workspace(&created.workspace_id)
            .unwrap()
            .canonical_path
            .clone();
        drop(runtime_guard);
        (
            runtime,
            created.thread_id,
            created.workspace_id,
            workspace_path,
        )
    }

    #[test]
    fn sdk_workspace_run_errors_redact_managed_workspace_paths() {
        let temp = tempfile::tempdir().unwrap();
        let origin = "https://app.example.test";
        let (runtime, _thread_id, workspace_id, workspace_path) =
            create_managed_sdk_thread(temp.path(), origin);
        let workspace_path_text = path_for_external_use(&workspace_path);
        let dispatcher = Arc::new(RecordingDenoDispatcher {
            intents: Mutex::new(Vec::new()),
            error: Some(PedelecError::with_details(
                error_codes::DENO_EXECUTION_TIMEOUT,
                format!("cannot prepare Deno at {workspace_path_text}"),
                serde_json::json!({
                    "workspacePath": workspace_path_text,
                    "nested": [{ "message": format!("failed at {workspace_path_text}") }],
                }),
            )),
        });

        let response = handle_core_ipc_request_with_services(
            CoreIpcRequest {
                request_id: "managed-workspace-run-error".into(),
                r#type: "workspace_run".into(),
                caller_origin: Some(origin.into()),
                caller_sdk_version: Some("0.4.0".into()),
                payload: Some(serde_json::json!({
                    "workspaceId": workspace_id,
                    "script": "throw new Error('test')",
                })),
            },
            runtime,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher,
        );

        assert!(!response.ok);
        assert_eq!(
            response.error.as_ref().unwrap().code,
            error_codes::DENO_EXECUTION_TIMEOUT
        );
        let serialized = serde_json::to_string(&response).unwrap();
        assert!(!serialized.contains(&workspace_path_text));
        assert!(!serialized.contains(temp.path().to_string_lossy().as_ref()));
        assert!(serialized.contains("[managed workspace]"));
    }

    #[test]
    fn sdk_resume_errors_redact_managed_workspace_paths() {
        let temp = tempfile::tempdir().unwrap();
        let origin = "https://app.example.test";
        let (runtime, thread_id, _workspace_id, workspace_path) =
            create_managed_sdk_thread(temp.path(), origin);
        {
            let mut runtime_guard = runtime.lock().unwrap();
            runtime_guard
                .thread_manager
                .thread_mut(&thread_id)
                .unwrap()
                .status = ThreadStatus::Ended;
            runtime_guard
                .workspace_manager
                .remove_managed_workspace(&workspace_path)
                .unwrap();
        }

        let response = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "managed-workspace-resume-error".into(),
                r#type: "resume_thread".into(),
                caller_origin: Some(origin.into()),
                caller_sdk_version: Some("0.4.0".into()),
                payload: Some(serde_json::json!({ "threadId": thread_id })),
            },
            runtime,
        );

        assert!(!response.ok);
        assert_eq!(
            response.error.as_ref().unwrap().code,
            error_codes::WORKSPACE_OPEN_FAILED
        );
        let serialized = serde_json::to_string(&response).unwrap();
        assert!(!serialized.contains(workspace_path.to_string_lossy().as_ref()));
        assert!(!serialized.contains(temp.path().to_string_lossy().as_ref()));
        assert_eq!(
            response.error.as_ref().unwrap().details.as_ref().unwrap()["threadId"],
            thread_id
        );
    }

    #[test]
    fn sdk_managed_workspace_creation_errors_redact_allocated_paths() {
        let temp = tempfile::tempdir().unwrap();
        let managed_root = temp.path().join("managed-root");
        std::fs::write(&managed_root, "not a directory").unwrap();
        let runtime = Arc::new(Mutex::new(CoreRuntime {
            workspace_manager: WorkspaceManager::with_workspace_root(&managed_root),
            ..CoreRuntime::default()
        }));

        let response = handle_core_ipc_request(
            CoreIpcRequest {
                request_id: "managed-workspace-create-error".into(),
                r#type: "create_thread".into(),
                caller_origin: Some("https://app.example.test".into()),
                caller_sdk_version: Some("0.4.0".into()),
                payload: Some(serde_json::json!({
                    "provider": "codex",
                    "model": "managed-test-model",
                    "effort": null,
                    "skills": null,
                    "workspaceId": null,
                })),
            },
            runtime,
        );

        assert!(!response.ok);
        assert_eq!(
            response.error.as_ref().unwrap().code,
            error_codes::WORKSPACE_CREATE_FAILED
        );
        let serialized = serde_json::to_string(&response).unwrap();
        assert!(!serialized.contains(managed_root.to_string_lossy().as_ref()));
        assert!(!serialized.contains(temp.path().to_string_lossy().as_ref()));
    }

    #[test]
    fn deno_ipc_admits_authoritative_workspace_without_tool_state() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime(temp.path(), "thread-deno-ipc");
        let dispatcher = Arc::new(RecordingDenoDispatcher::default());
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher.clone(),
        )
        .unwrap();

        let response = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-1".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-ipc",
                    "target": { "kind": "workspaceFile", "entrypoint": "script.ts" },
                    "args": ["--allow-net", "value"],
                })),
            },
            &runtime_path,
        )
        .unwrap();

        assert!(response.ok);
        assert_eq!(response.result.unwrap()["stdout"], "recorded stdout");
        let intent = dispatcher.intents.lock().unwrap().pop().unwrap();
        assert_eq!(intent.thread_id, "thread-deno-ipc");
        assert_eq!(
            intent.workspace_path,
            temp.path().join("workspace").canonicalize().unwrap()
        );
        assert_eq!(
            intent.target,
            DenoExecutionTarget::WorkspaceFile {
                entrypoint: intent.workspace_path.join("script.ts")
            }
        );
        assert_eq!(intent.args, vec!["--allow-net", "value"]);

        let runtime = runtime.lock().unwrap();
        assert_eq!(
            runtime.thread_status("thread-deno-ipc"),
            Some(ThreadStatus::Running)
        );
        assert!(!runtime
            .tool_request_broker
            .has_pending_for_thread("thread-deno-ipc"));
    }

    #[test]
    fn deno_ipc_carries_stdin_source_to_the_runtime_dispatcher() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime(temp.path(), "thread-deno-stdin-ipc");
        let dispatcher = Arc::new(RecordingDenoDispatcher::default());
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher.clone(),
        )
        .unwrap();

        let response = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-stdin".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-stdin-ipc",
                    "target": {
                        "kind": "stdinSource",
                        "source": "console.log('ipc-stdin')"
                    },
                    "args": ["arg1"],
                })),
            },
            &runtime_path,
        )
        .unwrap();

        assert!(
            response.ok,
            "stdin IPC request failed: {:?}",
            response.error
        );
        let intent = dispatcher.intents.lock().unwrap().pop().unwrap();
        assert_eq!(
            intent.target,
            DenoExecutionTarget::StdinSource {
                source: "console.log('ipc-stdin')".into()
            }
        );
        assert_eq!(intent.args, vec!["arg1"]);
        assert_eq!(
            intent.workspace_path,
            temp.path().join("workspace").canonicalize().unwrap()
        );
    }

    /// `pedelec-deno` is a trusted local helper, not a Web SDK caller: it sends
    /// `caller_origin: None`. Web SDK ownership of a thread must not prevent the
    /// helper from running during that thread's active provider turn, while
    /// ordinary SDK-facing operations keep enforcing `sdk_origin`.
    #[test]
    fn deno_ipc_admits_sdk_owned_thread_for_local_helper_without_caller_origin() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime_with_sdk_origin(
            temp.path(),
            "thread-deno-sdk-owned",
            Some("https://app.example.test".into()),
        );
        let dispatcher = Arc::new(RecordingDenoDispatcher::default());
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher.clone(),
        )
        .unwrap();

        let response = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-sdk-owned".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-sdk-owned",
                    "target": { "kind": "workspaceFile", "entrypoint": "script.ts" },
                })),
            },
            &runtime_path,
        )
        .unwrap();

        assert!(
            response.ok,
            "SDK-owned thread rejected the local helper: {:?}",
            response.error
        );
        assert_eq!(response.result.unwrap()["stdout"], "recorded stdout");
        let intent = dispatcher.intents.lock().unwrap().pop().unwrap();
        assert_eq!(intent.thread_id, "thread-deno-sdk-owned");
        assert_eq!(
            intent.workspace_path,
            temp.path().join("workspace").canonicalize().unwrap()
        );
        assert_eq!(
            intent.target,
            DenoExecutionTarget::WorkspaceFile {
                entrypoint: intent.workspace_path.join("script.ts")
            }
        );

        // Ordinary SDK-facing operations still require a matching origin.
        let snapshot = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-sdk-owned-snapshot".into(),
                r#type: "thread_snapshot".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({ "threadId": "thread-deno-sdk-owned" })),
            },
            &runtime_path,
        )
        .unwrap();
        assert_eq!(
            snapshot.error.unwrap().code,
            error_codes::THREAD_ACCESS_DENIED
        );

        let runtime = runtime.lock().unwrap();
        assert_eq!(
            runtime.thread_status("thread-deno-sdk-owned"),
            Some(ThreadStatus::Running)
        );
    }

    #[test]
    fn deno_ipc_rejects_inactive_or_invalid_entrypoints_before_dispatch() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime(temp.path(), "thread-deno-inactive");
        runtime
            .lock()
            .unwrap()
            .thread_manager
            .thread_mut("thread-deno-inactive")
            .unwrap()
            .status = ThreadStatus::Idle;
        let dispatcher = Arc::new(RecordingDenoDispatcher::default());
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher.clone(),
        )
        .unwrap();

        let inactive = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-inactive".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-inactive",
                    "target": { "kind": "workspaceFile", "entrypoint": "script.ts" },
                })),
            },
            &runtime_path,
        )
        .unwrap();
        assert_eq!(
            inactive.error.unwrap().code,
            error_codes::DENO_THREAD_NOT_ACTIVE
        );

        runtime
            .lock()
            .unwrap()
            .thread_manager
            .thread_mut("thread-deno-inactive")
            .unwrap()
            .status = ThreadStatus::Running;
        let invalid = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-invalid".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-inactive",
                    "target": { "kind": "workspaceFile", "entrypoint": "../outside.ts" },
                })),
            },
            &runtime_path,
        )
        .unwrap();
        assert_eq!(
            invalid.error.unwrap().code,
            error_codes::DENO_ENTRYPOINT_INVALID
        );
        assert!(dispatcher.intents.lock().unwrap().is_empty());
    }

    #[test]
    fn deno_ipc_rejects_unknown_and_ended_threads_before_dispatch() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime(temp.path(), "thread-deno-ended");
        runtime
            .lock()
            .unwrap()
            .thread_manager
            .thread_mut("thread-deno-ended")
            .unwrap()
            .status = ThreadStatus::Ended;
        let dispatcher = Arc::new(RecordingDenoDispatcher::default());
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher.clone(),
        )
        .unwrap();

        for (request_id, thread_id, expected_code) in [
            (
                "deno-ipc-unknown",
                "thread-does-not-exist",
                error_codes::THREAD_NOT_FOUND,
            ),
            (
                "deno-ipc-ended",
                "thread-deno-ended",
                error_codes::THREAD_ENDED,
            ),
        ] {
            let response = send_core_ipc_request_with_runtime_path(
                &CoreIpcRequest {
                    request_id: request_id.into(),
                    r#type: "deno_run".into(),
                    caller_origin: None,
                    caller_sdk_version: None,
                    payload: Some(serde_json::json!({
                        "threadId": thread_id,
                        "target": { "kind": "workspaceFile", "entrypoint": "script.ts" },
                    })),
                },
                &runtime_path,
            )
            .unwrap();
            assert_eq!(response.error.unwrap().code, expected_code);
        }
        assert!(dispatcher.intents.lock().unwrap().is_empty());
    }

    #[test]
    fn deno_ipc_round_trips_dispatcher_errors() {
        let temp = tempfile::tempdir().unwrap();
        let runtime = active_runtime(temp.path(), "thread-deno-error");
        let dispatcher = Arc::new(RecordingDenoDispatcher {
            intents: Mutex::new(Vec::new()),
            error: Some(PedelecError::with_details(
                error_codes::DENO_EXECUTION_TIMEOUT,
                "fake Deno timeout",
                serde_json::json!({ "threadId": "thread-deno-error" }),
            )),
        });
        let runtime_path = temp.path().join("runtime.json");
        start_core_ipc_server_with_runtime_path_services_dispatchers(
            Arc::clone(&runtime),
            &runtime_path,
            Arc::new(NoopCoreIpcPlatformServices),
            Arc::new(RejectPersistentRuntimeDispatcher),
            dispatcher,
        )
        .unwrap();

        let response = send_core_ipc_request_with_runtime_path(
            &CoreIpcRequest {
                request_id: "deno-ipc-error".into(),
                r#type: "deno_run".into(),
                caller_origin: None,
                caller_sdk_version: None,
                payload: Some(serde_json::json!({
                    "threadId": "thread-deno-error",
                    "target": { "kind": "workspaceFile", "entrypoint": "script.ts" },
                })),
            },
            &runtime_path,
        )
        .unwrap();
        let error = response.error.unwrap();
        assert_eq!(error.code, error_codes::DENO_EXECUTION_TIMEOUT);
        assert_eq!(error.details.unwrap()["threadId"], "thread-deno-error");
    }

    #[test]
    fn deno_module_setup_routes_authorize_origin_and_abort_transient_state() {
        let temp = tempfile::tempdir().unwrap();
        let workspace = temp.path().join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let runtime = Arc::new(Mutex::new(CoreRuntime {
            asset_upload_port: Some(43123),
            ..CoreRuntime::default()
        }));
        let now = chrono::Utc::now();
        let mut runtime_guard = runtime.lock().unwrap();
        let workspace_id = "workspace-module-ipc";
        runtime_guard
            .register_workspace_for_test(
                workspace_id,
                &workspace,
                pedelec_core::WorkspaceKind::Custom,
            )
            .unwrap();
        runtime_guard.thread_manager.insert_thread(
            ThreadState {
                runtime_full_access: false,
                runtime_authorization: None,
                thread_id: "thread-module-ipc".into(),
                workspace_id: workspace_id.into(),
                provider: ProviderCode::Codex,
                effort_level: Some(EffortLevel::Default),
                effort_args: Vec::new(),
                skills: Vec::new(),
                status: ThreadStatus::Idle,
                created_at: now,
                updated_at: now,
                sdk_origin: Some("https://app.example.test".into()),
            },
            ProviderSessionState {
                provider_session_id: None,
                active_provider_turn_id: None,
            },
        );
        drop(runtime_guard);
        runtime.lock().unwrap().deno_modules.insert(
            "thread-module-ipc".into(),
            vec![pedelec_core::DenoModuleState {
                name: "sprite-tools".into(),
                description: "Sprite helpers".into(),
                usage: "import \"sprite-tools\";".into(),
                prefer_stdin_execution: false,
                state: pedelec_core::DenoModuleSetupState::Pending,
            }],
        );

        let request = |request_id: &str, request_type: &str, origin: &str, payload: Value| {
            handle_core_ipc_request(
                CoreIpcRequest {
                    request_id: request_id.into(),
                    r#type: request_type.into(),
                    caller_origin: Some(origin.into()),
                    caller_sdk_version: Some("0.3.3".into()),
                    payload: Some(payload),
                },
                Arc::clone(&runtime),
            )
        };

        let ticket = request(
            "module-ticket",
            "create_deno_module_upload",
            "https://app.example.test",
            serde_json::json!({
                "threadId": "thread-module-ipc",
                "moduleName": "sprite-tools",
                "expectedSizeBytes": 42,
            }),
        );
        assert!(ticket.ok, "ticket request failed: {:?}", ticket.error);
        assert_eq!(
            ticket.result.unwrap()["uploadId"].as_str().unwrap().len(),
            12
        );

        let denied = request(
            "module-ticket-denied",
            "create_deno_module_upload",
            "https://other.example.test",
            serde_json::json!({
                "threadId": "thread-module-ipc",
                "moduleName": "sprite-tools",
                "expectedSizeBytes": 42,
            }),
        );
        assert_eq!(
            denied.error.unwrap().code,
            error_codes::THREAD_ACCESS_DENIED
        );

        let aborted = request(
            "module-abort",
            "abort_session_setup",
            "https://app.example.test",
            serde_json::json!({ "threadId": "thread-module-ipc" }),
        );
        assert!(aborted.ok, "abort request failed: {:?}", aborted.error);
        assert!(runtime
            .lock()
            .unwrap()
            .thread_manager
            .thread("thread-module-ipc")
            .is_err());
        assert!(
            request(
                "module-abort-again",
                "abort_session_setup",
                "https://app.example.test",
                serde_json::json!({ "threadId": "thread-module-ipc" }),
            )
            .ok
        );
    }
}

#[cfg(test)]
#[path = "../../../tauri/src/pedelec_ipc/tests/mod.rs"]
mod tauri_ipc_tests;

#[cfg(test)]
mod session_retention_tests;
