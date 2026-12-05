use super::*;
use std::sync::Barrier;
use std::thread;

fn insert_session(
    core: &mut CoreRuntime,
    workspace: &Path,
    id: &str,
    provider: ProviderCode,
    status: ThreadStatus,
) {
    let workspace_id = workspace.file_name().unwrap().to_str().unwrap();
    if !core
        .workspace_registry
        .workspaces
        .contains_key(workspace_id)
    {
        core.register_workspace_for_test(workspace_id, workspace, WorkspaceKind::Custom)
            .unwrap();
    }
    fs::create_dir_all(thread_skills_root(workspace, id)).unwrap();
    let now = DateTime::from_timestamp(0, 0).unwrap();
    core.thread_manager.insert_thread(
        ThreadState {
            thread_id: id.into(),
            workspace_id: workspace_id.into(),
            provider,
            status,
            runtime_full_access: false,
            runtime_authorization: None,
            effort_level: Some(EffortLevel::Default),
            effort_args: Vec::new(),
            skills: Vec::new(),
            created_at: now,
            updated_at: now,
            sdk_origin: None,
        },
        ProviderSessionState {
            provider_session_id: Some(format!("provider-{id}")),
            active_provider_turn_id: None,
        },
    );
}

fn end(core: &mut CoreRuntime, id: &str) {
    core.end_thread(EndThreadInput {
        thread_id: id.into(),
    })
    .unwrap();
}

fn resume(core: &mut CoreRuntime, id: &str) -> Result<ResumeThreadOutput, PedelecError> {
    core.resume_thread(ResumeThreadInput {
        thread_id: id.into(),
    })
}

#[test]
fn ended_fifo_is_global_and_keeps_only_resumable_state_and_durable_files() {
    let temp = tempfile::tempdir().unwrap();
    let workspaces = [temp.path().join("first"), temp.path().join("second")];
    let mut core = CoreRuntime::new();
    for (n, status) in [
        ThreadStatus::Idle,
        ThreadStatus::Starting,
        ThreadStatus::Running,
        ThreadStatus::WaitingToolResult,
        ThreadStatus::Stopping,
        ThreadStatus::Error,
    ]
    .into_iter()
    .enumerate()
    {
        insert_session(
            &mut core,
            &workspaces[0],
            &format!("active-{n}"),
            ProviderCode::Codex,
            status,
        );
    }
    for n in 0..100 {
        insert_session(
            &mut core,
            &workspaces[n % 2],
            &format!("ended-{n}"),
            if n % 2 == 0 {
                ProviderCode::Codex
            } else {
                ProviderCode::Claude
            },
            ThreadStatus::Idle,
        );
    }
    let oldest = "ended-99";
    let events = core
        .subscribe_thread(SubscribeThreadInput {
            thread_id: oldest.into(),
        })
        .unwrap();
    let log = workspaces[1].join("preserved.jsonl");
    core.event_bus.register_thread_log(oldest, log.clone());
    core.set_session_total_tokens(oldest, 15).unwrap();
    core.provider_usage
        .insert(oldest.into(), serde_json::json!({"total": 15}));
    core.deno_modules.insert(oldest.into(), Vec::new());
    core.pending_provider_operations.insert(
        oldest.into(),
        PendingProviderOperation::user("op".into(), "local_op".into()),
    );
    core.tool_request_broker
        .begin_or_join(oldest.into(), "test".into(), Value::Null, 1000)
        .unwrap();
    for count in 1..=100 {
        end(&mut core, &format!("ended-{}", 100 - count));
        if count == 50 {
            end(&mut core, oldest); // Duplicate must not refresh the FIFO.
        }
        assert_eq!(core.thread_manager.ended_sessions.len(), count.min(50));
        assert_eq!(
            core.thread_manager
                .threads
                .values()
                .filter(|thread| thread.status == ThreadStatus::Ended)
                .count(),
            count.min(50)
        );
        if count == 51 {
            assert!(!core.thread_manager.contains_thread(oldest));
            assert!(!core.thread_manager.provider_sessions.contains_key(oldest));
            assert!(!core.session_usage.contains_key(oldest));
            assert!(!core.provider_usage.contains_key(oldest));
            assert!(!core.deno_modules.contains_key(oldest));
            assert!(!core.last_completed_operations.contains_key(oldest));
            assert!(!core.pending_provider_operations.contains_key(oldest));
            assert!(!core.tool_registry.registries.contains_key(oldest));
            assert!(!core.debug_reactivating_threads.contains(oldest));
            assert!(!core.tool_request_broker.has_pending_for_thread(oldest));
            assert!(!core.event_bus.next_seq_by_thread.contains_key(oldest));
            assert!(!core.event_bus.subscribers_by_thread.contains_key(oldest));
            assert!(core.event_bus.event_log_path(oldest).is_none());
        }
    }
    for n in 0..6 {
        assert!(core.thread_manager.contains_thread(&format!("active-{n}")));
    }
    assert_eq!(
        resume(&mut core, oldest).unwrap_err().code,
        error_codes::THREAD_NOT_FOUND
    );
    let drained = events.try_iter().collect::<Vec<_>>();
    assert!(drained
        .windows(2)
        .all(|pair| pair[0].seq() + 1 == pair[1].seq()));
    assert!(matches!(
        &drained[drained.len() - 3..],
        [
            ThreadEvent::OperationCompleted { .. },
            ThreadEvent::StatusChanged {
                status: ThreadStatus::Ended,
                ..
            },
            ThreadEvent::Ended { .. }
        ]
    ));
    assert!(matches!(
        events.try_recv(),
        Err(mpsc::TryRecvError::Disconnected)
    ));
    assert!(fs::read_to_string(log).unwrap().contains("ended"));
    assert!(thread_skills_root(&workspaces[1], oldest).is_dir());
    assert_eq!(core.workspace_registry.workspaces.len(), 2);
    for n in 0..50 {
        let id = format!("ended-{n}");
        let resumed = resume(&mut core, &id).unwrap();
        assert_eq!(resumed.snapshot.status, ThreadStatus::Idle);
        assert_eq!(
            core.provider_state(&id).unwrap().provider_session_id,
            Some(format!("provider-{id}"))
        );
    }
    assert!(core.thread_manager.ended_sessions.is_empty());
}

#[test]
fn end_and_resume_race_preserves_fifo_and_a_resumed_session_reenters_at_the_tail() {
    let temp = tempfile::tempdir().unwrap();
    let mut core = CoreRuntime::new();
    for n in 0..=50 {
        insert_session(
            &mut core,
            temp.path(),
            &format!("t{n}"),
            ProviderCode::Codex,
            ThreadStatus::Idle,
        );
        if n < 50 {
            end(&mut core, &format!("t{n}"));
        }
    }
    let core = Mutex::new(core);
    let start = Barrier::new(2);
    let did_resume = thread::scope(|scope| {
        let resumer = scope.spawn(|| {
            start.wait();
            match resume(&mut core.lock().unwrap(), "t0") {
                Ok(_) => true,
                Err(error) => {
                    assert_eq!(error.code, error_codes::THREAD_NOT_FOUND);
                    false
                }
            }
        });
        start.wait();
        end(&mut core.lock().unwrap(), "t50");
        resumer.join().unwrap()
    });
    let mut core = core.into_inner().unwrap();
    assert_eq!(core.thread_manager.ended_sessions.len(), 50);
    if did_resume {
        end(&mut core, "t0");
        assert_eq!(core.thread_manager.ended_sessions.back().unwrap(), "t0");
        assert!(core.thread_status("t1").is_none());
    }
    assert_eq!(
        core.thread_manager
            .ended_sessions
            .iter()
            .collect::<HashSet<_>>()
            .len(),
        50
    );
}

#[test]
fn ten_thousand_usage_turns_keep_only_active_deduplication_and_monotonic_totals() {
    let temp = tempfile::tempdir().unwrap();
    let mut core = CoreRuntime::new();
    let id = "usage";
    insert_session(
        &mut core,
        temp.path(),
        id,
        ProviderCode::Ollama,
        ThreadStatus::Idle,
    );
    let mut total = 0;
    for n in 0..10_000 {
        let turn = format!("turn-{n}");
        let operation = format!("operation-{n}");
        core.thread_manager.thread_mut(id).unwrap().status = ThreadStatus::Running;
        core.thread_manager
            .provider_state_mut(id)
            .unwrap()
            .active_provider_turn_id = Some(turn.clone());
        core.pending_provider_operations.insert(
            id.into(),
            PendingProviderOperation::user(operation.clone(), turn.clone()),
        );
        if n % 2 == 0 {
            core.begin_session_usage_turn(id, &turn).unwrap();
            assert!(core.set_session_turn_total_tokens(id, &turn, 2).unwrap());
            core.begin_session_usage_turn(id, &turn).unwrap(); // Replay TurnStarted.
            assert!(!core.set_session_turn_total_tokens(id, &turn, 2).unwrap());
            assert!(core.set_session_turn_total_tokens(id, &turn, 5).unwrap());
            assert_eq!(core.session_usage_turn_baselines.len(), 1);
        } else {
            assert!(core
                .add_session_token_delta_once(id, &operation, 5)
                .unwrap());
            assert!(!core
                .add_session_token_delta_once(id, &operation, 5)
                .unwrap());
            assert_eq!(core.session_usage_operations.len(), 1);
        }
        total += 5;
        assert_eq!(core.session_total_tokens(id), Some(total));
        let error = PedelecError::new(error_codes::PROVIDER_RUNTIME_DISCONNECTED, "mock terminal");
        match n % 5 {
            0 => core.finish_persistent_operation(id, true, None).unwrap(),
            1 => core
                .finish_persistent_operation(id, false, Some(error))
                .unwrap(),
            2 => {
                core.pending_provider_operations
                    .get_mut(id)
                    .unwrap()
                    .stop_requested = true;
                core.reduce_runtime_turn_interrupted(id, Some(turn.clone()), error)
                    .unwrap();
                assert_eq!(core.thread_status(id), Some(ThreadStatus::Idle));
            }
            3 => core.fail_persistent_runtime_thread(id, &error),
            _ => {
                end(&mut core, id);
                let snapshot = resume(&mut core, id).unwrap().snapshot;
                assert_eq!(snapshot.usage.unwrap().total_tokens, total);
            }
        }
        assert!(core.session_usage_turn_baselines.is_empty());
        assert!(core.session_usage_operations.is_empty());
        assert_eq!(core.last_completed_operations[id].operation_id, operation);
        assert!(core.set_session_turn_total_tokens(id, &turn, 99).is_err());
        assert!(!core
            .add_session_token_delta_once(id, &operation, 99)
            .unwrap());
        assert_eq!(core.session_total_tokens(id), Some(total));
    }
}

#[test]
fn event_receiver_drop_unregisters_immediately_and_slow_session_events_drain_in_order() {
    let mut bus = EventBus::default();
    let active = bus.subscribe("active");
    let fast = bus.subscribe_all();
    for _ in 0..2_000 {
        drop(bus.subscribe("active"));
        drop(bus.subscribe_all());
    }
    assert_eq!(bus.subscribers_by_thread["active"].lock().unwrap().len(), 1);
    assert_eq!(bus.all_thread_subscribers.lock().unwrap().len(), 1);
    for seq in 1..=2_000 {
        bus.emit_assistant_delta("active", "test".into());
        assert_eq!(fast.try_recv().unwrap().seq(), seq);
    }
    bus.remove_thread("active");
    assert!(active.iter().map(|event| event.seq()).eq(1..=2_000));
}

#[test]
fn protocol_monitor_backpressure_is_bounded_and_does_not_block_fast_consumers() {
    let mut bus = ProviderProtocolTrafficBus::default();
    let slow = bus.subscribe();
    let fast = bus.subscribe();
    for n in 0..2_000 {
        bus.emit(ProviderProtocolTraffic {
            event_type: "provider_protocol_traffic".into(),
            provider: ProviderCode::Codex,
            runtime_generation: 1,
            process_id: 2,
            ts: n.to_string(),
            direction: "provider_to_client".into(),
            kind: "notification".into(),
            thread_id: None,
            message: Value::Null,
            unmatched: None,
        });
        assert_eq!(fast.try_recv().unwrap().ts, n.to_string());
    }
    assert_eq!(slow.try_iter().count(), 512);
}

fn file_upload(owner: FileTransferOwner, workspace: &Path, now: DateTime<Utc>) -> FileUploadTicket {
    FileUploadTicket {
        owner,
        audience: FileTransferAudience::Asset,
        workspace_path: workspace.into(),
        commit_root: workspace.into(),
        response_path: "/test.txt".into(),
        relative_path: "test.txt".into(),
        expected_size_bytes: 4,
        token_hash: "hash".into(),
        expires_at: now + chrono::Duration::seconds(120),
        state: FileUploadState::Pending,
        terminal_at: None,
        transport: None,
    }
}

fn file_download(
    owner: FileTransferOwner,
    workspace: &Path,
    now: DateTime<Utc>,
) -> FileDownloadTicket {
    FileDownloadTicket {
        owner,
        audience: FileTransferAudience::Asset,
        workspace_path: workspace.into(),
        commit_root: workspace.into(),
        response_path: "/test.txt".into(),
        relative_path: "test.txt".into(),
        expected_size_bytes: 4,
        token_hash: "hash".into(),
        expires_at: now + chrono::Duration::seconds(120),
        state: FileDownloadState::Pending,
        terminal_at: None,
        transport: None,
    }
}

fn module_upload(
    owner: DenoModuleUploadOwner,
    workspace: &Path,
    now: DateTime<Utc>,
) -> DenoModuleUploadTicket {
    let thread_id = match &owner {
        DenoModuleUploadOwner::Thread { thread_id } => thread_id.clone(),
        DenoModuleUploadOwner::Workspace { .. } => String::new(),
    };
    DenoModuleUploadTicket {
        owner,
        thread_id,
        workspace_path: workspace.into(),
        module_name: "test".into(),
        expected_size_bytes: 4,
        token_hash: "hash".into(),
        expires_at: now + chrono::Duration::seconds(120),
        state: DenoModuleUploadState::Pending,
        terminal_at: None,
        transport: None,
    }
}

#[test]
fn terminal_ticket_capacity_and_grace_are_independent_of_active_transfer_counts() {
    let now = DateTime::from_timestamp(100, 0).unwrap();
    let workspace = Path::new("workspace");
    let thread = FileTransferOwner::Thread {
        thread_id: "session".into(),
    };
    let scope = DenoModuleUploadOwner::Workspace {
        workspace_id: "workspace".into(),
        sdk_origin: "https://example.test".into(),
        scope_id: "scope".into(),
    };
    let mut core = CoreRuntime::new();
    for n in 0..300 {
        let id = format!("active-{n}");
        let mut upload = file_upload(thread.clone(), workspace, now);
        let mut download = file_download(thread.clone(), workspace, now);
        let mut module = module_upload(scope.clone(), workspace, now);
        if n % 2 == 0 {
            upload.state = FileUploadState::Uploading;
            download.state = FileDownloadState::Downloading;
            module.state = DenoModuleUploadState::Uploading;
        }
        core.file_upload_tickets.insert(id.clone(), upload);
        core.file_download_tickets.insert(id.clone(), download);
        core.deno_module_upload_tickets.insert(id, module);
    }
    for n in 0..1_000 {
        let time = now + chrono::Duration::milliseconds(n);
        let id = format!("terminal-{n}");
        let mut upload = file_upload(thread.clone(), workspace, time);
        let mut download = file_download(thread.clone(), workspace, time);
        let mut module = module_upload(scope.clone(), workspace, time);
        upload.finish_at(
            [
                FileUploadState::Completed,
                FileUploadState::Failed,
                FileUploadState::Expired,
            ][n as usize % 3],
            time,
        );
        download.finish_at(
            [
                FileDownloadState::Completed,
                FileDownloadState::Failed,
                FileDownloadState::Expired,
            ][n as usize % 3],
            time,
        );
        module.finish_at(
            [
                DenoModuleUploadState::Completed,
                DenoModuleUploadState::Failed,
                DenoModuleUploadState::Expired,
            ][n as usize % 3],
            time,
        );
        core.file_upload_tickets.insert(id.clone(), upload);
        core.file_download_tickets.insert(id.clone(), download);
        core.deno_module_upload_tickets.insert(id, module);
        purge_terminal_tickets(&mut core.file_upload_tickets, time, |ticket| {
            ticket.terminal_at
        });
        purge_terminal_tickets(&mut core.file_download_tickets, time, |ticket| {
            ticket.terminal_at
        });
        purge_terminal_tickets(&mut core.deno_module_upload_tickets, time, |ticket| {
            ticket.terminal_at
        });
        let expected = 300 + (n as usize + 1).min(MAX_TERMINAL_TRANSFER_TICKETS);
        assert_eq!(core.file_upload_tickets.len(), expected);
        assert_eq!(core.file_download_tickets.len(), expected);
        assert_eq!(core.deno_module_upload_tickets.len(), expected);
    }
    let before = now + chrono::Duration::milliseconds(60_999 - 1);
    let cutoff = now + chrono::Duration::milliseconds(60_999);
    macro_rules! verify_grace {
        ($tickets:expr) => {{
            let tickets = $tickets;
            assert!(!tickets.contains_key("terminal-743"));
            assert!(tickets.contains_key("terminal-744"));
            purge_terminal_tickets(tickets, before, |ticket| ticket.terminal_at);
            assert!(tickets.contains_key("terminal-999"));
            purge_terminal_tickets(tickets, cutoff, |ticket| ticket.terminal_at);
            assert_eq!(tickets.len(), 300);
            assert!(tickets.keys().all(|id| id.starts_with("active-")));
        }};
    }
    verify_grace!(&mut core.file_upload_tickets);
    verify_grace!(&mut core.file_download_tickets);
    verify_grace!(&mut core.deno_module_upload_tickets);
}

#[test]
fn session_end_rejects_late_transfer_commits_and_evicts_only_session_tickets() {
    let temp = tempfile::tempdir().unwrap();
    let mut core = CoreRuntime::new();
    let id = "transfer";
    let workspace = temp.path();
    insert_session(
        &mut core,
        workspace,
        id,
        ProviderCode::Codex,
        ThreadStatus::Idle,
    );
    let thread = FileTransferOwner::Thread {
        thread_id: id.into(),
    };
    let workspace_owner = FileTransferOwner::Workspace {
        workspace_id: "workspace".into(),
    };
    let now = Utc::now();
    let mut upload = file_upload(thread.clone(), workspace, now);
    upload.state = FileUploadState::Uploading;
    let mut download = file_download(thread, workspace, now);
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut download_client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    download_client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let (download_server, _) = listener.accept().unwrap();
    download.bind_transport(&download_server).unwrap();
    download.state = FileDownloadState::Downloading;
    let mut module = module_upload(
        DenoModuleUploadOwner::Thread {
            thread_id: id.into(),
        },
        workspace,
        now,
    );
    module.state = DenoModuleUploadState::Uploading;
    core.file_upload_tickets.insert("session".into(), upload);
    core.file_download_tickets
        .insert("session".into(), download);
    core.deno_module_upload_tickets
        .insert("session".into(), module);
    core.file_upload_tickets.insert(
        "workspace".into(),
        file_upload(workspace_owner.clone(), workspace, now),
    );
    core.file_download_tickets.insert(
        "workspace".into(),
        file_download(workspace_owner, workspace, now),
    );
    core.deno_module_upload_tickets.insert(
        "workspace".into(),
        module_upload(
            DenoModuleUploadOwner::Workspace {
                workspace_id: "workspace".into(),
                sdk_origin: "https://example.test".into(),
                scope_id: "scope".into(),
            },
            workspace,
            now,
        ),
    );

    let staged = workspace.join("stage");
    fs::write(&staged, "test").unwrap();
    end(&mut core, id);
    assert_eq!(download_client.read(&mut [0]).unwrap(), 0);

    assert_eq!(
        core.file_upload_tickets["session"].state,
        FileUploadState::Failed
    );
    assert_eq!(
        core.file_download_tickets["session"].state,
        FileDownloadState::Failed
    );
    assert_eq!(
        core.deno_module_upload_tickets["session"].state,
        DenoModuleUploadState::Failed
    );
    assert!(core
        .commit_admitted_file_upload(
            "session",
            &staged,
            workspace,
            Path::new("test.txt"),
            FileTransferAudience::Asset
        )
        .is_err());
    assert_eq!(
        core.complete_deno_module_upload("session", &staged)
            .unwrap_err()
            .code,
        error_codes::DENO_MODULE_UPLOAD_UNAUTHORIZED
    );
    assert!(!workspace.join("test.txt").exists());
    assert_eq!(fs::read(&staged).unwrap(), b"test");

    for n in 0..50 {
        let replacement = format!("replacement-{n}");
        insert_session(
            &mut core,
            workspace,
            &replacement,
            ProviderCode::Claude,
            ThreadStatus::Idle,
        );
        end(&mut core, &replacement);
    }
    assert_eq!(core.file_upload_tickets.len(), 1);
    assert_eq!(core.file_download_tickets.len(), 1);
    assert_eq!(core.deno_module_upload_tickets.len(), 1);
    assert_eq!(
        core.file_upload_tickets["workspace"].state,
        FileUploadState::Pending
    );
    assert_eq!(
        core.file_download_tickets["workspace"].state,
        FileDownloadState::Pending
    );
    assert_eq!(
        core.deno_module_upload_tickets["workspace"].state,
        DenoModuleUploadState::Pending
    );
}
