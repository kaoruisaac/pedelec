use super::*;
use pedelec_core::{CoreRuntime, ProviderCode, ProviderRuntimeEvent, ThreadStatus};
use std::sync::mpsc;

fn request(kind: &str, id: &str) -> CoreIpcRequest {
    CoreIpcRequest {
        r#type: kind.into(),
        request_id: format!("{kind}-{id}"),
        caller_origin: None,
        caller_sdk_version: None,
        payload: Some(serde_json::json!({"threadId": id})),
    }
}

struct EndDispatcher(AtomicUsize);

impl PersistentRuntimeDispatcher for EndDispatcher {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError> {
        assert!(matches!(
            operation,
            PersistentRuntimeOperation::EndSession { .. }
        ));
        self.0.fetch_add(1, Ordering::Relaxed);
        if operation.thread_id() == "t0" {
            return Err(PedelecError::new(
                error_codes::PROVIDER_REQUEST_FAILED,
                "mock unsubscribe failed",
            ));
        }
        Ok(())
    }
}

#[test]
fn ipc_eviction_drains_terminal_events_and_rejects_old_session_requests() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = Arc::new(Mutex::new(CoreRuntime::new()));
    let dispatcher = Arc::new(EndDispatcher(AtomicUsize::new(0)));
    for n in 0..=50 {
        let id = format!("t{n}");
        crate::selection::test_session(&runtime, temp.path(), ProviderCode::Codex, &id);
        fs::create_dir_all(pedelec_core::thread_skills_root(temp.path(), &id)).unwrap();
    }
    let path = temp.path().join("ipc.json");
    let _server = start_core_ipc_server_with_runtime_path_services_and_dispatcher(
        Arc::clone(&runtime),
        &path,
        Arc::new(NoopCoreIpcPlatformServices),
        dispatcher.clone(),
    )
    .unwrap();
    let mut client = connect_core_ipc_with_runtime_path(&path).unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    write_json_line(&mut client, &request("subscribe_thread", "t0")).unwrap();
    let mut reader = BufReader::new(client);
    let subscribed: CoreIpcResponse =
        serde_json::from_slice(&read_bounded_json_line(&mut reader).unwrap()).unwrap();
    assert!(subscribed.ok);

    let failed =
        send_core_ipc_request_with_runtime_path(&request("end_thread", "t0"), &path).unwrap();
    assert_eq!(
        failed.error.unwrap().code,
        error_codes::PROVIDER_REQUEST_FAILED
    );
    assert_eq!(
        runtime.lock().unwrap().thread_status("t0"),
        Some(ThreadStatus::Ended)
    );
    assert!(
        send_core_ipc_request_with_runtime_path(&request("end_thread", "t0"), &path)
            .unwrap()
            .ok
    );
    for n in 1..=50 {
        assert!(
            send_core_ipc_request_with_runtime_path(
                &request("end_thread", &format!("t{n}")),
                &path
            )
            .unwrap()
            .ok
        );
    }
    assert_eq!(dispatcher.0.load(Ordering::Relaxed), 51);
    for expected in [ThreadStatus::Stopping, ThreadStatus::Ended] {
        let event: CoreIpcEventMessage =
            serde_json::from_slice(&read_bounded_json_line(&mut reader).unwrap()).unwrap();
        assert!(
            matches!(event.event, ThreadEvent::StatusChanged { status, .. } if status == expected)
        );
    }
    let event: CoreIpcEventMessage =
        serde_json::from_slice(&read_bounded_json_line(&mut reader).unwrap()).unwrap();
    assert!(matches!(event.event, ThreadEvent::Ended { .. }));
    assert_eq!(
        read_bounded_json_line(&mut reader).unwrap_err().kind(),
        io::ErrorKind::UnexpectedEof
    );

    for kind in ["resume_thread", "thread_snapshot", "subscribe_thread"] {
        let response =
            send_core_ipc_request_with_runtime_path(&request(kind, "t0"), &path).unwrap();
        assert_eq!(response.error.unwrap().code, error_codes::THREAD_NOT_FOUND);
    }
    let result =
        send_core_ipc_request_with_runtime_path(&request("resume_thread", "t1"), &path).unwrap();
    assert!(result.ok, "{:?}", result.error);
    assert_eq!(result.result.unwrap()["snapshot"]["status"], "idle");
    assert_eq!(
        runtime
            .lock()
            .unwrap()
            .provider_state("t1")
            .unwrap()
            .provider_session_id
            .as_deref(),
        Some("native-t1")
    );
}

struct HeldEnd {
    entered: mpsc::SyncSender<()>,
    release: Mutex<mpsc::Receiver<()>>,
}

impl PersistentRuntimeDispatcher for HeldEnd {
    fn dispatch(&self, operation: PersistentRuntimeOperation) -> Result<(), PedelecError> {
        assert!(matches!(
            operation,
            PersistentRuntimeOperation::EndSession { .. }
        ));
        self.entered.send(()).unwrap();
        self.release
            .lock()
            .unwrap()
            .recv_timeout(Duration::from_secs(5))
            .unwrap();
        Ok(())
    }
}

#[test]
fn disconnect_and_duplicate_end_cannot_make_a_session_resumable_mid_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let runtime = Arc::new(Mutex::new(CoreRuntime::new()));
    let id = "held";
    crate::selection::test_session(&runtime, temp.path(), ProviderCode::Codex, id);
    fs::create_dir_all(pedelec_core::thread_skills_root(temp.path(), id)).unwrap();
    let (entered, waiting) = mpsc::sync_channel(0);
    let (release, held) = mpsc::channel();
    let dispatcher: Arc<dyn PersistentRuntimeDispatcher> = Arc::new(HeldEnd {
        entered,
        release: Mutex::new(held),
    });
    thread::scope(|scope| {
        let worker_runtime = Arc::clone(&runtime);
        let worker_dispatcher = Arc::clone(&dispatcher);
        let end = scope.spawn(move || {
            end_thread_with_dispatcher(
                worker_runtime,
                worker_dispatcher,
                EndThreadInput {
                    thread_id: id.into(),
                },
            )
        });
        waiting.recv_timeout(Duration::from_secs(5)).unwrap();
        end_thread_with_dispatcher(
            Arc::clone(&runtime),
            dispatcher,
            EndThreadInput {
                thread_id: id.into(),
            },
        )
        .unwrap();
        {
            let mut core = runtime.lock().unwrap();
            core.fail_persistent_runtime_thread(
                id,
                &PedelecError::new(
                    error_codes::PROVIDER_RUNTIME_DISCONNECTED,
                    "mock disconnect",
                ),
            );
            assert!(core
                .reduce_provider_runtime_event(ProviderRuntimeEvent::SessionReady {
                    thread_id: id.into(),
                    provider_session_id: "stale".into()
                })
                .is_err());
            assert_eq!(
                core.resume_thread(pedelec_core::ResumeThreadInput {
                    thread_id: id.into()
                })
                .unwrap_err()
                .code,
                error_codes::THREAD_BUSY
            );
        }
        release.send(()).unwrap();
        end.join().unwrap().unwrap();
    });
    let mut core = runtime.lock().unwrap();
    assert_eq!(
        core.resume_thread(pedelec_core::ResumeThreadInput {
            thread_id: id.into()
        })
        .unwrap()
        .snapshot
        .status,
        ThreadStatus::Idle
    );
    assert_eq!(
        core.provider_state(id)
            .unwrap()
            .provider_session_id
            .as_deref(),
        Some("native-held")
    );
}

#[test]
fn tcp_disconnect_releases_an_idle_forwarder_without_waiting_for_a_session_event() {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let client = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (server, _) = listener.accept().unwrap();
    let mut events = pedelec_core::EventBus::default();
    let closed = Arc::new(AtomicBool::new(false));
    let receiver = events.subscribe("idle");
    let worker = spawn_thread_subscription_forwarder(
        ThreadSubscription {
            events: receiver,
            snapshot: pedelec_core::ThreadSnapshot {
                runtime_full_access: false,
                thread_id: "idle".into(),
                workspace_id: "workspace".into(),
                status: ThreadStatus::Idle,
                latest_seq: 0,
                usage: None,
                active_operation: None,
                last_completed_operation: None,
                pending_tool_request: None,
            },
        },
        Arc::new(Mutex::new(server.try_clone().unwrap())),
        CoreIpcConnectionLifetime {
            socket: server.try_clone().unwrap(),
            closed: Arc::clone(&closed),
        },
    );
    let observer = thread::spawn(move || {
        let _connection = CoreIpcConnectionLifetime {
            socket: server.try_clone().unwrap(),
            closed,
        };
        assert_eq!(
            read_bounded_json_line(&mut BufReader::new(server))
                .unwrap_err()
                .kind(),
            io::ErrorKind::UnexpectedEof
        );
    });
    drop(client);
    observer.join().unwrap();
    worker.join().unwrap();
}
