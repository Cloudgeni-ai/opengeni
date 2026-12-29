use super::*;

/// A minimal 64-bit little-endian ELF image with one program header,
/// `PT_INTERP` when `loader` is given and `PT_LOAD` otherwise.
fn elf_image(loader: Option<&str>) -> Vec<u8> {
    let mut image = vec![0_u8; 0x78];
    image[..6].copy_from_slice(b"\x7fELF\x02\x01");
    image[0x20..0x28].copy_from_slice(&0x40_u64.to_le_bytes());
    image[0x36..0x38].copy_from_slice(&56_u16.to_le_bytes());
    image[0x38..0x3a].copy_from_slice(&1_u16.to_le_bytes());
    let path = loader.map(|path| format!("{path}\0")).unwrap_or_default();
    let kind: u32 = if loader.is_some() { 3 } else { 1 };
    image[0x40..0x44].copy_from_slice(&kind.to_le_bytes());
    image[0x48..0x50].copy_from_slice(&0x78_u64.to_le_bytes());
    image[0x60..0x68].copy_from_slice(&(path.len() as u64).to_le_bytes());
    image.extend_from_slice(path.as_bytes());
    image
}

#[test]
fn reads_the_program_loader_a_dynamic_controller_asks_for() {
    assert_eq!(
        elf_program_interpreter(&elf_image(Some("/lib/ld-linux-aarch64.so.1"))).as_deref(),
        Some("/lib/ld-linux-aarch64.so.1")
    );
    // Static binaries, scripts and truncated files ask for nothing.
    assert_eq!(elf_program_interpreter(&elf_image(None)), None);
    assert_eq!(elf_program_interpreter(b"#!/bin/sh\nexit 0\n"), None);
    let truncated = elf_image(Some("/lib/ld-linux-aarch64.so.1"));
    assert_eq!(elf_program_interpreter(&truncated[..0x60]), None);
}

/// A missing-loader refusal reaches the control plane as an unsupported
/// platform: code `Unsupported` with its fixed detail code, which the API
/// words itself (the free-form reason never crosses that boundary).
#[cfg(target_os = "linux")]
fn assert_unsupported_platform_on_the_wire(error: &PlatformError) {
    let wire = error.to_agent_error();
    assert_eq!(wire.code, v1::ErrorCode::Unsupported as i32);
    assert_eq!(
        wire.detail
            .get(opengeni_agent_platform::UNSUPPORTED_DETAIL_KEY)
            .map(String::as_str),
        Some(opengeni_agent_platform::UNSUPPORTED_PLATFORM)
    );
}

#[cfg(target_os = "linux")]
#[test]
fn a_controller_whose_loader_is_missing_is_refused_with_a_plain_reason() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let binary = directory.path().join("opengeni-browserd");
    let loader = directory.path().join("missing").join("ld-linux.so.1");
    let loader = loader.to_str().expect("utf-8 path");
    std::fs::write(&binary, elf_image(Some(loader))).expect("write controller");
    match BrowserSidecarManager::with_binary(directory.path(), &binary) {
        Err(error @ PlatformError::UnsupportedPlatform(_)) => {
            assert_unsupported_platform_on_the_wire(&error);
            let PlatformError::UnsupportedPlatform(reason) = error else {
                unreachable!()
            };
            assert!(reason.starts_with("Managed browsers can't run on this computer"));
            assert!(reason.contains(loader));
        }
        other => panic!("expected an unsupported refusal, got {other:?}"),
    }
    // A loader that exists is accepted.
    std::fs::write(&binary, elf_image(Some("/bin/sh"))).expect("write controller");
    assert!(BrowserSidecarManager::with_binary(directory.path(), &binary).is_ok());
}

/// Releases embed a glibc controller. On a musl Linux its loader is
/// missing, and the embedded controller is refused as an installed one
/// is, with the same plain reason, instead of failing to start later.
#[cfg(all(opengeni_embedded_runtime, target_os = "linux"))]
#[test]
fn an_embedded_controller_whose_loader_is_missing_is_refused_with_a_plain_reason() {
    let directory = tempfile::tempdir().expect("temporary directory");
    let loader = directory.path().join("missing").join("ld-linux.so.1");
    let loader = loader.to_str().expect("utf-8 path");
    match BrowserSidecarManager::embedded(directory.path().to_path_buf(), &elf_image(Some(loader)))
    {
        Err(error @ PlatformError::UnsupportedPlatform(_)) => {
            assert_unsupported_platform_on_the_wire(&error);
            assert_eq!(
                error.to_string(),
                format!("unsupported operation: {}", missing_loader_reason(loader))
            );
        }
        other => panic!("expected an unsupported refusal, got {other:?}"),
    }
    assert!(BrowserSidecarManager::embedded(
        directory.path().to_path_buf(),
        &elf_image(Some("/bin/sh"))
    )
    .is_ok());
    // Discovery reads the embedded controller's own headers: it is
    // refused exactly when the loader it names is missing here.
    let head = crate::embedded_runtime::browserd_head(ELF_HEAD_BYTES);
    let discovered = BrowserSidecarManager::discover(directory.path());
    match elf_program_interpreter(head) {
        Some(loader) if !Path::new(&loader).exists() => match discovered {
            Err(PlatformError::UnsupportedPlatform(reason)) => {
                assert_eq!(reason, missing_loader_reason(&loader));
            }
            other => panic!("expected an unsupported refusal, got {other:?}"),
        },
        _ => assert!(discovered.is_ok(), "{discovered:?}"),
    }
    assert!(
        !directory.path().join("interaction-runtime").exists(),
        "the check must not write out the embedded helpers"
    );
}

#[test]
fn screen_control_turned_off_starts_controllers_without_a_computer_backend() {
    let mut command = Command::new("browserd");
    command.env(COMPUTER_NATIVE_BINARY_ENV, "/opt/computer-native");
    without_computer_backend(&mut command);
    let environment = command
        .as_std()
        .get_envs()
        .collect::<std::collections::HashMap<_, _>>();
    assert_eq!(
        environment
            .get(std::ffi::OsStr::new(COMPUTER_BACKEND_ENV))
            .copied()
            .flatten(),
        Some(std::ffi::OsStr::new("native"))
    );
    // Removed, so neither an operator's path nor a discovered helper is used.
    assert_eq!(
        environment
            .get(std::ffi::OsStr::new(COMPUTER_NATIVE_BINARY_ENV))
            .copied(),
        Some(None)
    );
}

#[cfg(unix)]
fn idle_fixture_manager(directory: &Path, port: u16) -> BrowserSidecarManager {
    use std::os::unix::fs::PermissionsExt as _;
    let binary = directory.join("idle-browserd");
    let ready = serde_json::json!({
        "service": "opengeni-browserd", "status": "ready", "protocolVersion": 1,
        "computer": true,
        "runtimeBuildId": expected_runtime_build_id(), "hostname": "127.0.0.1", "port": port,
    });
    std::fs::write(&binary, format!(
            "#!/bin/sh\nprintf '%s\\n' '{ready}'\ntrap 'exit 0' INT\nwhile :; do sleep 1 & wait $!; done\n"
        )).unwrap();
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
    BrowserSidecarManager::with_binary(directory.join("config"), binary).unwrap()
}

#[cfg(unix)]
async fn serve_idle_proofs(listener: tokio::net::TcpListener, replies: Vec<(u16, String)>) {
    use tokio::io::AsyncWriteExt as _;
    for (status, body) in replies {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut chunk = [0_u8; 1_024];
        while !request.windows(4).any(|part| part == b"\r\n\r\n") {
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0 && request.len() + count <= 8_192);
            request.extend_from_slice(&chunk[..count]);
        }
        let request = String::from_utf8(request).unwrap();
        assert!(request.starts_with("GET /v1/runtime HTTP/1.1\r\n"));
        assert!(request.contains(&format!("authorization: Bearer {}\r\n", "p".repeat(32))));
        socket.write_all(format!(
                "HTTP/1.1 {status} Fixture\r\nconnection: close\r\ncontent-type: application/json\r\ncontent-length: {}\r\nlocation: http://127.0.0.1:1/refused\r\n\r\n{body}", body.len()
            ).as_bytes()).await.unwrap();
    }
}

#[cfg(unix)]
async fn ensure_idle_fixture(manager: &BrowserSidecarManager, scope: &str) {
    manager
        .ensure(&v1::BrowserControlEnsureRequest {
            scope_id: scope.into(),
            scope_generation: "fixture-generation".into(),
            admin_token: "p".repeat(32),
            allowed_origins: vec![],
        })
        .await
        .unwrap();
}

#[cfg(target_os = "linux")]
fn process_is_gone(pid: u32) -> bool {
    // An exited child of a dead parent may linger briefly as a zombie
    // until its new parent reaps it; it no longer runs either way.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat
            .rsplit_once(") ")
            .is_some_and(|(_, rest)| rest.starts_with('Z')),
        Err(_) => true,
    }
}

#[cfg(unix)]
#[tokio::test]
async fn http_resolves_the_exact_scope_and_never_guesses_a_port() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    assert!(manager.http_supported());
    let request = |scope: &str, generation: &str| v1::BrowserControlHttpRequest {
        scope_id: scope.into(),
        scope_generation: generation.into(),
        method: "GET".into(),
        path: "/v1/runtime".into(),
        bearer_token: "p".repeat(32),
        body: prost::bytes::Bytes::new(),
        has_body: false,
        timeout_ms: 5_000,
        max_response_bytes: 4_096,
    };
    // Nothing ensured yet: the caller learns to ensure, and nothing is sent.
    let absent = manager
        .http(&request("scope-http", "fixture-generation"), None)
        .await
        .unwrap_err();
    assert!(matches!(absent, PlatformError::NotFound(_)), "{absent:?}");

    ensure_idle_fixture(&manager, "scope-http").await;
    let stale = manager
        .http(&request("scope-http", "older-generation"), None)
        .await
        .unwrap_err();
    assert!(matches!(stale, PlatformError::NotFound(_)), "{stale:?}");

    let body = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true}}"#;
    let server = tokio::spawn(serve_idle_proofs(listener, vec![(200, body.into())]));
    let response = manager
        .http(&request("scope-http", "fixture-generation"), Some(16))
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(response.status, 200);
    assert_eq!(response.total_bytes, body.len() as u64);
    assert_eq!(&response.body[..], &body.as_bytes()[..16]);
    let rest = manager
        .http_read(
            &v1::BrowserControlHttpReadRequest {
                spool_id: response.spool_id,
                offset: 16,
            },
            None,
        )
        .await
        .unwrap();
    assert!(rest.done);
    assert_eq!(&rest.data[..], &body.as_bytes()[16..]);
    assert!(response
        .headers
        .iter()
        .any(|header| header.name == "content-type" && header.value == "application/json"));
    manager.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn an_empty_controller_is_stopped_after_its_grace_and_restarts_on_demand() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    let empty = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true,"empty":true}}"#;
    let server = tokio::spawn(serve_idle_proofs(
        listener,
        vec![(200, empty.into()), (200, empty.into())],
    ));
    ensure_idle_fixture(&manager, "unused").await;
    let pid = manager.sidecar_pid("unused").await.unwrap();
    let grace = Duration::from_millis(300);
    assert_eq!(
        manager.retire_empty_controllers(grace).await,
        0,
        "the first empty report only starts the grace period"
    );
    tokio::time::sleep(grace + Duration::from_millis(50)).await;
    assert_eq!(manager.retire_empty_controllers(grace).await, 1);
    assert!(manager.sidecars.lock().await.is_empty());
    assert!(
        nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap()),
            None
        )
        .is_err(),
        "the retired controller process was stopped and reaped"
    );
    ensure_idle_fixture(&manager, "unused").await;
    assert_ne!(manager.sidecar_pid("unused").await.unwrap(), pid);
    manager.shutdown().await;
    server.await.unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn a_scope_with_browsers_left_running_gets_its_controller_back_at_startup() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let port = listener.local_addr().unwrap().port();
    let first = idle_fixture_manager(directory.path(), port);
    ensure_idle_fixture(&first, "handed-off").await;
    ensure_idle_fixture(&first, "nothing-left").await;
    first.shutdown().await;
    let scopes = directory
        .path()
        .join("config")
        .join("browserd")
        .join("scopes");
    let session = scopes
        .join(scope_storage_key("handed-off"))
        .join("state")
        .join("sessions")
        .join("11111111-1111-4111-8111-111111111111");
    std::fs::create_dir_all(&session).unwrap();
    std::fs::write(session.join(DETACHED_BROWSER_FILE), b"{}").unwrap();
    assert_eq!(
        read_scope_authority(&scopes.join(scope_storage_key("handed-off")))
            .map(|(record, token)| (record.scope_generation, token)),
        Some(("fixture-generation".to_string(), "p".repeat(32))),
    );

    // The restarted agent starts only the scope with a browser to stop,
    // with the authority its last controller had, and only once.
    let second = idle_fixture_manager(directory.path(), port);
    assert_eq!(second.resume_scopes_with_detached_browsers().await, 1);
    assert!(second.sidecar_pid("handed-off").await.is_some());
    assert!(second.sidecar_pid("nothing-left").await.is_none());
    assert_eq!(second.resume_scopes_with_detached_browsers().await, 0);
    // The control plane's own ensure reuses that controller.
    let pid = second.sidecar_pid("handed-off").await.unwrap();
    ensure_idle_fixture(&second, "handed-off").await;
    assert_eq!(second.sidecar_pid("handed-off").await, Some(pid));
    second.shutdown().await;
    drop(listener);
}

#[cfg(unix)]
#[tokio::test]
async fn controllers_with_sessions_older_reports_or_recent_use_are_kept() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    // A retained live browser is idle (a restart preserves it) but not empty.
    let retained = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true,"empty":false}}"#;
    // A controller from before the `empty` report.
    let older = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true}}"#;
    let empty = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true,"empty":true}}"#;
    let server = tokio::spawn(serve_idle_proofs(
        listener,
        vec![
            (200, retained.into()),
            (200, older.into()),
            (200, empty.into()),
            (200, empty.into()),
        ],
    ));
    ensure_idle_fixture(&manager, "first").await;
    ensure_idle_fixture(&manager, "second").await;
    assert_eq!(manager.retire_empty_controllers(Duration::ZERO).await, 0);
    assert_eq!(manager.sidecars.lock().await.len(), 2);
    manager.shutdown().await;

    ensure_idle_fixture(&manager, "busy").await;
    let grace = Duration::from_millis(300);
    assert_eq!(manager.retire_empty_controllers(grace).await, 0);
    tokio::time::sleep(grace + Duration::from_millis(50)).await;
    // An ensure is about to create a session; the controller stays.
    ensure_idle_fixture(&manager, "busy").await;
    assert_eq!(manager.retire_empty_controllers(grace).await, 0);
    assert_eq!(manager.sidecars.lock().await.len(), 1);
    manager.shutdown().await;
    server.await.unwrap();
}

const REAL_BROWSERD_ENTRYPOINT_ENV: &str = "OPENGENI_REAL_BROWSERD_ENTRYPOINT";
const LIFELINE_CHILD_ENV: &str = "OPENGENI_TEST_LIFELINE_AGENT_CONFIG";

#[cfg(unix)]
fn real_browserd_manager(config: &Path) -> BrowserSidecarManager {
    use std::os::unix::fs::PermissionsExt as _;
    let entrypoint = std::env::var(REAL_BROWSERD_ENTRYPOINT_ENV)
        .expect("set OPENGENI_REAL_BROWSERD_ENTRYPOINT to packages/browserd/src/main.ts");
    let wrapper = config.join("browserd");
    std::fs::create_dir_all(config).unwrap();
    // `exec` keeps the controller's PID and inherited stdin.
    std::fs::write(&wrapper, format!("#!/bin/sh\nexec bun '{entrypoint}'\n")).unwrap();
    std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
    BrowserSidecarManager::with_binary(config.join("config"), wrapper).unwrap()
}

/// Re-executed as the "agent" process by the lifeline test below.
#[cfg(unix)]
#[ignore = "needs bun and the browserd source (OPENGENI_REAL_BROWSERD_ENTRYPOINT)"]
#[tokio::test]
async fn real_controller_agent_process() {
    let Some(config) = std::env::var_os(LIFELINE_CHILD_ENV) else {
        return;
    };
    let manager = real_browserd_manager(Path::new(&config));
    ensure_idle_fixture(&manager, "lifeline").await;
    println!(
        "browserd-pid={}",
        manager.sidecar_pid("lifeline").await.unwrap()
    );
    tokio::time::sleep(Duration::from_secs(120)).await;
}

#[cfg(target_os = "linux")]
#[ignore = "needs bun and the browserd source (OPENGENI_REAL_BROWSERD_ENTRYPOINT)"]
#[test]
fn a_real_controller_ends_with_its_killed_agent() {
    use std::io::BufRead as _;
    let directory = tempfile::tempdir().unwrap();
    let mut agent = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "browser_sidecar::tests::real_controller_agent_process",
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(LIFELINE_CHILD_ENV, directory.path())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut lines = std::io::BufReader::new(agent.stdout.take().unwrap()).lines();
    let pid = loop {
        let line = lines
            .next()
            .expect("agent printed the controller pid")
            .unwrap();
        // libtest prints the test name on the same line.
        if let Some((_, pid)) = line.split_once("browserd-pid=") {
            break pid.trim().parse::<u32>().unwrap();
        }
    };
    assert!(!process_is_gone(pid), "the controller is running");
    // An abrupt agent death: no destructor or shutdown path runs.
    agent.kill().unwrap();
    agent.wait().unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    while !process_is_gone(pid) {
        if std::time::Instant::now() > deadline {
            let _ = nix::sys::signal::kill(
                nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap()),
                nix::sys::signal::Signal::SIGKILL,
            );
            panic!("the controller outlived its killed agent");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[cfg(unix)]
#[ignore = "needs bun and the browserd source (OPENGENI_REAL_BROWSERD_ENTRYPOINT)"]
#[tokio::test]
async fn a_real_empty_controller_is_retired_gracefully() {
    let directory = tempfile::tempdir().unwrap();
    let manager = real_browserd_manager(directory.path());
    ensure_idle_fixture(&manager, "unused").await;
    let pid = manager.sidecar_pid("unused").await.unwrap();
    let grace = Duration::from_millis(200);
    assert_eq!(manager.retire_empty_controllers(grace).await, 0);
    tokio::time::sleep(grace + Duration::from_millis(50)).await;
    assert_eq!(manager.retire_empty_controllers(grace).await, 1);
    assert!(nix::sys::signal::kill(
        nix::unistd::Pid::from_raw(i32::try_from(pid).unwrap()),
        None
    )
    .is_err());
    assert!(
        manager.update_drain.snapshot().is_some(),
        "the controller stopped cooperatively"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn an_older_extensions_attached_controller_holds_back_an_update() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    let idle = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true}}"#;
    let server = tokio::spawn(serve_idle_proofs(
        listener,
        vec![(200, idle.into()), (200, idle.into()), (200, idle.into())],
    ));
    ensure_idle_fixture(&manager, "attached").await;
    let bridge_directory = tempfile::tempdir().unwrap();
    let bridge = crate::browser_bridge::BrowserBridgeServer::start(bridge_directory.path())
        .await
        .unwrap();
    manager.observe_attached_inventory(bridge.inventory());
    let device = "11111111-1111-4111-8111-111111111111";
    // An older extension: its placement is the port the controller is
    // bound to, which a restart replaces.
    let legacy = crate::browser_bridge::test_support::connect_extension(
        bridge_directory.path(),
        device,
        "fixture-generation",
        None,
    )
    .await;
    while bridge.inventory().snapshot().devices.is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(
        !manager.is_idle().await.unwrap(),
        "a restart would end the older extension's sessions"
    );
    drop(legacy);
    while !bridge.inventory().snapshot().devices.is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    // A current extension keeps its placement across reconnects.
    let current = crate::browser_bridge::test_support::connect_extension(
        bridge_directory.path(),
        device,
        "port-2",
        Some("fixture-generation"),
    )
    .await;
    while bridge.inventory().snapshot().devices.is_empty() {
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert!(manager.is_idle().await.unwrap());
    drop(current);
    manager.shutdown().await;
    bridge.shutdown().await.unwrap();
    server.abort();
}

#[cfg(unix)]
#[tokio::test]
async fn update_idle_proof_checks_all_scopes_without_stopping_children() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    let idle = r#"{"protocolVersion":1,"ok":true,"data":{"idle":true}}"#;
    let busy = r#"{"protocolVersion":1,"ok":true,"data":{"idle":false}}"#;
    let server = tokio::spawn(serve_idle_proofs(
        listener,
        vec![
            (200, idle.into()),
            (200, busy.into()),
            (200, idle.into()),
            (200, idle.into()),
        ],
    ));
    assert!(
        manager.is_idle().await.unwrap(),
        "never-started controller is idle"
    );
    ensure_idle_fixture(&manager, "first").await;
    ensure_idle_fixture(&manager, "second").await;
    assert!(
        !manager.is_idle().await.unwrap(),
        "one idle scope cannot authorize host restart"
    );
    assert!(manager.is_idle().await.unwrap());
    server.await.unwrap();
    for sidecar in manager.sidecars.lock().await.values_mut() {
        assert!(
            sidecar.child.try_wait().unwrap().is_none(),
            "proof must never stop a controller"
        );
    }
    manager.shutdown().await;
    assert!(manager.is_idle().await.unwrap());
}

#[cfg(unix)]
async fn serve_update_proofs(
    listener: tokio::net::TcpListener,
    operations: Vec<(&str, String, u16)>,
) {
    use tokio::io::AsyncWriteExt as _;
    for (method, operation_id, status) in operations {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut request = Vec::new();
        let mut chunk = [0; 1024];
        let (header_end, length) = loop {
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0 && request.len() + count <= 8192);
            request.extend_from_slice(&chunk[..count]);
            if let Some(index) = request.windows(4).position(|part| part == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&request[..index]);
                assert!(headers.starts_with(&format!("{method} /v1/runtime/update HTTP/1.1")));
                let length = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|value| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap();
                break (index + 4, length);
            }
        };
        while request.len() < header_end + length {
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0);
            request.extend_from_slice(&chunk[..count]);
        }
        let body: serde_json::Value =
            serde_json::from_slice(&request[header_end..header_end + length]).unwrap();
        assert_eq!(body["operationId"], operation_id);
        if status == 0 {
            continue;
        } // Installed fence, lost response.
        let mut data = serde_json::json!({"idle":true,"operationId":operation_id});
        if method == "DELETE" {
            data["released"] = true.into();
        }
        let body = serde_json::json!({"protocolVersion":1,"ok":true,"data":data}).to_string();
        socket.write_all(format!(
                "HTTP/1.1 {status} Fixture\r\nconnection: close\r\ncontent-length: {}\r\n\r\n{body}", body.len()
            ).as_bytes()).await.unwrap();
    }
}

#[cfg(unix)]
#[tokio::test]
async fn lost_update_release_retains_exact_owner_for_ordinary_recovery() {
    use crate::uploads::update_drain::{UpdateDrain, UpdateReservation};
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let drain = Arc::new(UpdateDrain::default());
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port())
        .with_update_drain(drain.clone());
    ensure_idle_fixture(&manager, "scope").await;
    let first = uuid::Uuid::new_v4().to_string();
    let next = uuid::Uuid::new_v4().to_string();
    let operations = vec![
        ("POST", first.clone(), 0),
        ("DELETE", first.clone(), 500),
        ("DELETE", first.clone(), 200),
        ("POST", next.clone(), 200),
        ("DELETE", next.clone(), 200),
    ];
    let server = tokio::spawn(serve_update_proofs(listener, operations));
    assert_eq!(drain.reserve_update(&first), UpdateReservation::Started);
    assert!(manager.begin_update(&first).await.is_err());
    assert!(manager.release_update(&first).await.is_err());
    assert_eq!(
        manager.sidecars.lock().await["scope"]
            .pending_update
            .as_deref(),
        Some(first.as_str())
    );
    manager
        .resolve("scope", "fixture-generation")
        .await
        .unwrap();
    assert_eq!(
        manager.sidecars.lock().await["scope"]
            .pending_update
            .as_deref(),
        Some(first.as_str()),
        "ordinary recovery cannot release a live updater"
    );
    drain.release_update(&first);
    manager
        .resolve("scope", "fixture-generation")
        .await
        .unwrap();
    assert!(manager.sidecars.lock().await["scope"]
        .pending_update
        .is_none());
    assert_eq!(drain.reserve_update(&next), UpdateReservation::Started);
    assert!(manager.begin_update(&next).await.unwrap().idle);
    manager.release_update(&next).await.unwrap();
    drain.release_update(&next);
    server.await.unwrap();
    manager.shutdown().await;
    assert_eq!(drain.snapshot().unwrap().routed, 0);
}

#[cfg(unix)]
#[tokio::test]
async fn a_crashed_controller_holds_updates_only_until_its_process_group_is_gone() {
    use crate::uploads::update_drain::{UpdateDrain, UpdateReservation};
    let directory = tempfile::tempdir().unwrap();
    let drain = Arc::new(UpdateDrain::default());
    let manager = idle_fixture_manager(directory.path(), 1).with_update_drain(drain.clone());
    ensure_idle_fixture(&manager, "scope").await;
    // A helper the controller started in its own process group outlives
    // the crash for a moment, like an orphaned child would.
    let group = manager.sidecar_pid("scope").await.unwrap();
    {
        let mut sidecars = manager.sidecars.lock().await;
        let old = sidecars.get_mut("scope").unwrap();
        let mut helper = Command::new("sh")
            .args(["-c", "exec sleep 2"])
            .process_group(i32::try_from(group).unwrap())
            .spawn()
            .unwrap();
        // Reaped when it exits, like an orphan adopted by init.
        tokio::spawn(async move { helper.wait().await });
        old.child.kill().await.unwrap();
        old.child.wait().await.unwrap();
    }
    assert!(manager
        .resolve("scope", "fixture-generation")
        .await
        .is_err());
    assert!(manager.sidecars.lock().await.is_empty());
    // The crash is not a permanent host failure: the update is accepted
    // and waits (busy) while anything of the controller remains.
    assert!(drain.snapshot().is_some());
    assert_eq!(drain.reserve_update("update"), UpdateReservation::Started);
    assert!(!manager.begin_update("update").await.unwrap().idle);
    assert!(!manager.is_idle().await.unwrap());
    manager.release_update("update").await.unwrap();
    drain.release_update("update");
    // Once the group is empty, the same host proves idle again.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !manager.is_idle().await.unwrap() {
        assert!(
            Instant::now() < deadline,
            "crashed controller never settled"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(drain.reserve_update("later"), UpdateReservation::Started);
    assert!(manager.begin_update("later").await.unwrap().idle);
    manager.release_update("later").await.unwrap();
    drain.release_update("later");
    // Ordinary scoped recovery still works afterwards.
    ensure_idle_fixture(&manager, "scope").await;
    manager.shutdown().await;
    assert!(drain.snapshot().is_some());
}

#[cfg(unix)]
#[tokio::test]
async fn update_idle_proof_refuses_missing_incompatible_or_redirected_state() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    let replies = vec![
        (404, "older controller".into()),
        (302, String::new()),
        (200, "not JSON".into()),
        (
            200,
            r#"{"protocolVersion":2,"ok":true,"data":{"idle":true}}"#.into(),
        ),
        (
            200,
            r#"{"protocolVersion":1,"ok":false,"data":{"idle":true}}"#.into(),
        ),
        (200, r#"{"protocolVersion":1,"ok":true,"data":{}}"#.into()),
        (200, "x".repeat(MAX_IDLE_RESPONSE_BYTES + 1)),
    ];
    let count = replies.len();
    let server = tokio::spawn(serve_idle_proofs(listener, replies));
    ensure_idle_fixture(&manager, "scope").await;
    for _ in 0..count {
        let error = manager.is_idle().await.unwrap_err();
        assert!(!error.to_string().contains(&"p".repeat(32)));
    }
    server.await.unwrap();
    assert!(!format!("{manager:?}").contains(&"p".repeat(32)));
    let mut sidecars = manager.sidecars.lock().await;
    let sidecar = sidecars.values_mut().next().unwrap();
    std::fs::write(&sidecar.token_file, "q".repeat(32)).unwrap();
    drop(sidecars);
    assert!(
        manager.is_idle().await.is_err(),
        "changed authority is not idle proof"
    );
    let mut sidecars = manager.sidecars.lock().await;
    let sidecar = sidecars.values_mut().next().unwrap();
    sidecar.child.start_kill().unwrap();
    sidecar.child.wait().await.unwrap();
    drop(sidecars);
    // A crashed controller is retired from the map and holds idle back
    // only while something of its own process group remains.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !manager.is_idle().await.unwrap() {
        assert!(
            Instant::now() < deadline,
            "crashed controller never settled"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(manager.sidecars.lock().await.is_empty());
    manager.shutdown().await;
}

#[cfg(unix)]
#[tokio::test]
async fn update_idle_proof_has_one_bounded_host_deadline() {
    let directory = tempfile::tempdir().unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let manager = idle_fixture_manager(directory.path(), listener.local_addr().unwrap().port());
    ensure_idle_fixture(&manager, "scope").await;
    let socket = tokio::spawn(async move { listener.accept().await.unwrap().0 });
    let probe = manager.is_idle();
    tokio::pin!(probe);
    let response = tokio::select! {
        result = &mut probe => panic!("probe ended before request: {result:?}"),
        socket = socket => socket.unwrap(),
    };
    let started = std::time::Instant::now();
    assert!(tokio::time::timeout(Duration::from_secs(7), &mut probe)
        .await
        .unwrap()
        .is_err());
    assert!(started.elapsed() < Duration::from_secs(7));
    drop(response);
    manager.shutdown().await;
}

#[test]
fn authority_inputs_are_bounded_and_storage_keys_hide_scope_names() {
    assert_eq!(validate_token(&"a".repeat(32)).unwrap().len(), 32);
    assert!(validate_token("short").is_err());
    assert!(bounded_identifier("workspace/device:1", 64, "scope").is_ok());
    assert!(bounded_identifier("../device", 64, "scope").is_err());
    let key = scope_storage_key("workspace/device:1");
    assert_eq!(key.len(), 64);
    assert!(!key.contains("workspace"));
}

#[test]
fn origins_are_canonical_and_reject_separator_injection() {
    let origins = canonical_origins(&[
        "https://b.example".to_string(),
        "https://a.example".to_string(),
        "https://b.example".to_string(),
    ])
    .unwrap();
    assert_eq!(origins, ["https://a.example", "https://b.example"]);
    assert!(canonical_origins(&["https://a.example,https://b.example".to_string()]).is_err());
}

#[test]
fn ready_document_requires_the_exact_runtime_identity() {
    let legacy = r#"{"service":"opengeni-browserd","status":"ready","protocolVersion":1,"computer":true,"hostname":"127.0.0.1","port":1234}"#;
    assert!(
        serde_json::from_str::<ReadyDocument>(legacy).is_err(),
        "a pre-identity sidecar must not be silently mixed into the runtime"
    );
    let current = format!(
        r#"{{"service":"opengeni-browserd","status":"ready","protocolVersion":1,"runtimeBuildId":"{}","computer":true,"hostname":"127.0.0.1","port":1234}}"#,
        expected_runtime_build_id()
    );
    let ready = serde_json::from_str::<ReadyDocument>(&current).expect("current ready document");
    assert_eq!(ready.runtime_build_id, expected_runtime_build_id());
    assert!(ready_document_mismatches(&ready, "test-secret").is_none());
}

/// Starting the agent only names an embedded runtime: the helpers are
/// written out (or read back and checked) when the first controller
/// needs them, and once.
#[cfg(opengeni_embedded_runtime)]
#[tokio::test]
async fn an_embedded_runtime_is_written_out_for_the_first_controller_not_at_start() {
    let config = tempfile::tempdir().expect("config root");
    let manager = BrowserSidecarManager::discover(config.path()).expect("discover");
    assert!(
        !config.path().join("interaction-runtime").exists(),
        "discovery must not touch the embedded helpers"
    );
    let binary = manager.browserd().await.expect("first controller's helper");
    assert!(binary.is_file());
    assert!(binary.starts_with(config.path().join("interaction-runtime")));
    assert_eq!(manager.browserd().await.expect("again"), binary);
}

/// A new version's controller runs once, whoever waits for it, and a later
/// start has nothing left to do.
#[cfg(all(unix, opengeni_embedded_runtime))]
#[tokio::test]
async fn a_new_embedded_runtime_awaits_its_first_run_once() {
    let config = tempfile::tempdir().expect("config root");
    let manager = BrowserSidecarManager::discover(config.path()).expect("discover");
    let binary = manager.browserd().await.expect("controller");
    assert!(manager.awaits_first_run(), "written out is not yet run");
    let runs = config.path().join("runs");
    let helper = || {
        let mut command = Command::new("sh");
        command
            .args([
                "-c",
                r#"echo run >> "$1"; sleep 0.3; exec "$2" --version"#,
                "sh",
            ])
            .arg(&runs)
            .arg(&binary);
        Ok(command)
    };
    let (first, second) = tokio::join!(
        manager.first_run_with(helper),
        manager.first_run_with(helper)
    );
    assert!(first && second, "the controller ran");
    assert_eq!(std::fs::read_to_string(&runs).expect("runs"), "run\n");
    let restarted = BrowserSidecarManager::discover(config.path()).expect("discover again");
    assert!(!restarted.awaits_first_run());
}

/// A first run that failed, or that ended with its agent, is tried again by
/// the next start.
#[cfg(all(unix, opengeni_embedded_runtime))]
#[tokio::test]
async fn an_unfinished_first_run_is_tried_again_by_the_next_start() {
    let config = tempfile::tempdir().expect("config root");
    let manager = BrowserSidecarManager::discover(config.path()).expect("discover");
    manager.browserd().await.expect("controller");
    let stopped = manager.first_run_with(|| {
        let mut command = Command::new("sleep");
        command.arg("60");
        Ok(command)
    });
    assert!(tokio::time::timeout(Duration::from_millis(200), stopped)
        .await
        .is_err());
    assert!(manager.awaits_first_run());
    assert!(!manager.first_run_with(|| Ok(Command::new("false"))).await);
    let restarted = BrowserSidecarManager::discover(config.path()).expect("discover again");
    assert!(restarted.awaits_first_run());
}

#[cfg(unix)]
#[test]
fn the_first_run_helper_reports_how_the_controller_ended() {
    assert!(run_controller_once(Path::new("true")).is_ok());
    assert!(run_controller_once(Path::new("false")).is_err());
    assert!(run_controller_once(Path::new("/nonexistent/browserd")).is_err());
}

#[test]
fn an_installed_controller_awaits_no_first_run() {
    let directory = tempfile::tempdir().expect("config root");
    let binary = directory.path().join("opengeni-browserd");
    std::fs::write(&binary, b"#!/bin/sh\nexit 0\n").expect("controller");
    let manager = BrowserSidecarManager::with_binary(directory.path(), &binary).expect("manager");
    assert!(!manager.awaits_first_run());
}

/// A helper that fails its check leaves browser control answering as an
/// agent without a controller does, for good, as when it was checked at
/// start.
#[cfg(opengeni_embedded_runtime)]
#[tokio::test]
async fn a_changed_embedded_helper_answers_as_an_agent_without_browser_control() {
    let config = tempfile::tempdir().expect("config root");
    let binary = crate::embedded_runtime::materialize(config.path())
        .expect("materialize")
        .expect("embedded");
    std::fs::write(&binary, b"changed materialized helper").expect("modify helper");
    let manager = BrowserSidecarManager::discover(config.path()).expect("discover");
    let request = v1::BrowserControlEnsureRequest {
        scope_id: "scope".to_string(),
        scope_generation: "generation".to_string(),
        admin_token: "t".repeat(MIN_TOKEN_BYTES),
        ..Default::default()
    };
    for _ in 0..2 {
        match manager.ensure(&request).await {
            Err(PlatformError::Unsupported(message)) => assert_eq!(
                message,
                "browser_control_ensure: browser controller sidecar is unavailable"
            ),
            other => panic!("expected the no-controller answer, got {other:?}"),
        }
    }
    assert_eq!(
        std::fs::read(&binary).expect("helper"),
        b"changed materialized helper"
    );
}

#[cfg(opengeni_embedded_runtime)]
#[test]
fn complete_embedded_bundle_ignores_stale_adjacent_helpers_and_refuses_changed_materialization() {
    let directory = tempfile::tempdir().expect("fixture runtime root");
    let adjacent = directory.path().join("adjacent");
    std::fs::create_dir(&adjacent).expect("adjacent fixture directory");
    for name in ["opengeni-browserd", "opengeni-computer-native"] {
        std::fs::write(adjacent.join(companion_name(name)), b"stale helper")
            .expect("stale adjacent fixture");
    }
    let binary = select_packaged_browserd(directory.path(), false, || {
        panic!("embedded runtime must not select adjacent helpers")
    })
    .expect("select embedded runtime");
    let runtime = binary.parent().expect("embedded directory");
    assert_ne!(runtime, adjacent);
    let mut command = Command::new(&binary);
    configure_companion_binaries(&mut command, &binary);
    let environment = command.as_std().get_envs().collect::<HashMap<_, _>>();
    let mut expected_companions = vec![(COMPUTER_NATIVE_BINARY_ENV, COMPUTER_NATIVE_FILE)];
    if cfg!(opengeni_embedded_pasta) {
        expected_companions.push((PASTA_BINARY_ENV, PASTA_FILE));
    }
    for (key, name) in expected_companions {
        let expected = runtime.join(companion_name(name));
        assert_eq!(
            environment
                .get(std::ffi::OsStr::new(key))
                .copied()
                .flatten(),
            Some(expected.as_os_str())
        );
    }
    let ready = ReadyDocument {
        service: "opengeni-browserd".to_string(),
        status: "ready".to_string(),
        protocol_version: 1,
        runtime_build_id: expected_runtime_build_id().to_string(),
        _computer_available: true,
        hostname: "127.0.0.1".to_string(),
        port: 1234,
    };
    assert!(ready_document_mismatches(&ready, "test-secret").is_none());
    let stale_ready = ReadyDocument {
        runtime_build_id: "other-build".to_string(),
        ..ready
    };
    assert!(ready_document_mismatches(&stale_ready, "test-secret").is_some());
    std::fs::write(&binary, b"changed materialized helper").expect("modify fixture helper");
    assert!(select_packaged_browserd(directory.path(), false, || {
        panic!("failed embedded digest must not fall back to adjacent helpers")
    })
    .is_err());
}

#[test]
fn incompatible_ready_document_names_every_mismatched_field() {
    let ready = ReadyDocument {
        service: "other-service".to_string(),
        status: "starting".to_string(),
        protocol_version: 2,
        runtime_build_id: "other-build".to_string(),
        _computer_available: true,
        hostname: "::1".to_string(),
        port: 0,
    };
    let mismatches = ready_document_mismatches(&ready, "test-secret").expect("mismatched document");
    for field in [
        "service expected \"opengeni-browserd\", received \"other-service\"",
        "status expected \"ready\", received \"starting\"",
        "runtimeBuildId expected",
        "received \"other-build\"",
        "hostname expected \"127.0.0.1\", received \"::1\"",
        "protocolVersion expected 1, received 2",
        "port expected nonzero, received 0",
    ] {
        assert!(mismatches.contains(field), "missing {field}: {mismatches}");
    }
    assert_eq!(
        bounded_ready_value(&format!("{}\nsecret", "x".repeat(128)), "test-secret"),
        format!("\"{}\"", "x".repeat(128))
    );
    assert_eq!(
        bounded_ready_value("before-test-secret-after", "test-secret"),
        "\"before-[redacted]-after\""
    );
}

#[cfg(unix)]
#[tokio::test]
async fn shutdown_waits_for_slow_owned_cleanup_across_scopes_concurrently() {
    use std::os::unix::fs::PermissionsExt as _;
    let temporary = tempfile::tempdir().expect("temporary sidecar root");
    let binary = temporary.path().join("slow-browserd");
    // The optional fixture runs real browsers in the isolated acceptance
    // environment. The default needs only POSIX sh, including on macOS CI.
    let script = if let Ok(fixture) = std::env::var("OPENGENI_TEST_SLOW_BROWSERD") {
        std::fs::read_to_string(fixture)
            .expect("read slow browser fixture")
            .replace("@RUNTIME_BUILD_ID@", expected_runtime_build_id())
    } else {
        format!(
                "#!/bin/sh\nmkdir -p \"$OPENGENI_BROWSERD_ROOT\"\ntrap 'sleep 12; touch \"$OPENGENI_BROWSERD_ROOT/cleaned\"; exit 0' INT\nprintf '%s\\n' '{{\"service\":\"opengeni-browserd\",\"status\":\"ready\",\"protocolVersion\":1,\"runtimeBuildId\":\"{}\",\"computer\":false,\"hostname\":\"127.0.0.1\",\"port\":12345}}'\nwhile :; do sleep 1; done\n",
                expected_runtime_build_id()
            )
    };
    std::fs::write(&binary, script).expect("write slow browserd");
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
        .expect("make slow browserd executable");
    let config = temporary.path().join("config");
    let manager = BrowserSidecarManager::with_binary(&config, &binary).expect("manager");
    for scope in ["slow-first", "slow-second"] {
        manager
            .ensure(&v1::BrowserControlEnsureRequest {
                scope_id: scope.to_string(),
                scope_generation: "generation".to_string(),
                admin_token: "s".repeat(32),
                allowed_origins: vec![],
            })
            .await
            .expect("start slow sidecar");
    }
    let started = std::time::Instant::now();
    manager.shutdown().await;
    assert!(
        started.elapsed() < Duration::from_secs(23),
        "scope drains must overlap"
    );
    for scope in ["slow-first", "slow-second"] {
        assert!(
            config
                .join("browserd/scopes")
                .join(scope_storage_key(scope))
                .join("state/cleaned")
                .is_file(),
            "owned cleanup must finish after old 10s cutoff"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn sidecar_startup_failure_includes_bounded_redacted_stderr() {
    use std::os::unix::fs::PermissionsExt as _;

    let temporary = tempfile::tempdir().expect("temporary sidecar root");
    let binary = temporary.path().join("failing-browserd");
    std::fs::write(
        &binary,
        concat!(
            "#!/bin/sh\n",
            "IFS= read -r token < \"$OPENGENI_BROWSERD_ADMIN_TOKEN_FILE\"\n",
            "printf '%s pinned helper digest mismatch\\n' \"$token\" >&2\n",
            "exit 17\n",
        ),
    )
    .expect("write failing browserd double");
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
        .expect("make failing browserd double executable");
    let manager = BrowserSidecarManager::with_binary(temporary.path().join("config"), &binary)
        .expect("construct sidecar manager");
    let token = "private-token-that-must-not-escape-1234";
    let error = manager
        .ensure(&v1::BrowserControlEnsureRequest {
            scope_id: "workspace:diagnostic".to_string(),
            scope_generation: "generation-1".to_string(),
            admin_token: token.to_string(),
            allowed_origins: vec!["https://app.opengeni.test".to_string()],
        })
        .await
        .expect_err("failing sidecar must not become ready");
    let rendered = error.to_string();
    assert!(rendered.contains("pinned helper digest mismatch"));
    assert!(rendered.contains("[redacted]"));
    assert!(!rendered.contains(token));
}

#[cfg(unix)]
#[tokio::test]
#[allow(clippy::too_many_lines)]
async fn sidecar_authority_is_owner_only_idempotent_and_generation_fenced() {
    use std::os::unix::fs::PermissionsExt as _;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let temporary = tempfile::tempdir().expect("temporary sidecar root");
    let origin_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .expect("bind origin-update fixture");
    let controller_port = origin_listener
        .local_addr()
        .expect("read origin-update fixture address")
        .port();
    let origin_update = tokio::spawn(async move {
        let (mut socket, _) = origin_listener
            .accept()
            .await
            .expect("accept origin update");
        let mut request = Vec::new();
        let mut chunk = [0_u8; 1_024];
        loop {
            let count = socket.read(&mut chunk).await.expect("read origin update");
            assert!(count > 0, "origin update ended before its JSON body");
            request.extend_from_slice(&chunk[..count]);
            assert!(
                request.len() <= 16 * 1_024,
                "origin update exceeded test bound"
            );
            if request
                .windows(b"https://second.opengeni.test".len())
                .any(|window| window == b"https://second.opengeni.test")
            {
                break;
            }
        }
        let request = String::from_utf8(request).expect("origin update is UTF-8");
        assert!(request.starts_with("PUT /v1/origins HTTP/1.1\r\n"));
        assert!(request.contains(&format!("authorization: Bearer {}", "a".repeat(32))));
        socket
            .write_all(b"HTTP/1.1 204 No Content\r\nconnection: close\r\n\r\n")
            .await
            .expect("settle origin update");
    });
    let binary = temporary.path().join("fake-browserd");
    let environment_capture = temporary.path().join("sidecar-environment");
    let lightpanda = temporary.path().join(companion_name("lightpanda"));
    let computer_native = temporary.path().join(companion_name(COMPUTER_NATIVE_FILE));
    let pasta = temporary.path().join(companion_name(PASTA_FILE));
    for companion in [&lightpanda, &computer_native, &pasta] {
        std::fs::write(companion, "companion").expect("write sidecar companion");
        std::fs::set_permissions(companion, std::fs::Permissions::from_mode(0o700))
            .expect("make sidecar companion executable");
    }
    std::fs::write(
            &binary,
            format!(
                concat!(
                    "#!/bin/sh\n",
                    "printf '%s\\n%s\\n%s\\n' \"$OPENGENI_BROWSERD_LIGHTPANDA_BINARY\" \"$OPENGENI_BROWSERD_COMPUTER_NATIVE_BINARY\" \"$OPENGENI_BROWSERD_PASTA_BINARY\" > '{capture}'\n",
                    "printf '%s\\n' '{{\"service\":\"opengeni-browserd\",\"status\":\"ready\",",
                    "\"protocolVersion\":1,\"runtimeBuildId\":\"{build_id}\",\"computer\":true,\"hostname\":\"127.0.0.1\",\"port\":{port}}}'\n",
                    "exec sleep 30\n",
                ),
                capture = environment_capture.display(),
                build_id = expected_runtime_build_id(),
                port = controller_port,
            ),
        )
        .expect("write browserd double");
    std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700))
        .expect("make browserd double executable");
    let config_dir = temporary.path().join("agent-config");
    let manager = BrowserSidecarManager::with_binary(&config_dir, &binary)
        .expect("construct sidecar manager");
    let mut request = v1::BrowserControlEnsureRequest {
        scope_id: "workspace:attached:profile-1".to_string(),
        scope_generation: "connection-1".to_string(),
        admin_token: "a".repeat(32),
        allowed_origins: vec!["https://app.opengeni.test".to_string()],
    };

    let first = manager.ensure(&request).await.expect("start sidecar");
    assert_eq!(
        std::fs::read_to_string(&environment_capture)
            .expect("read packaged companion environment")
            .lines()
            .map(PathBuf::from)
            .collect::<Vec<_>>(),
        [lightpanda, computer_native, pasta],
    );
    let replay = manager
        .ensure(&request)
        .await
        .expect("replay sidecar ensure");
    assert_eq!(
        replay, first,
        "identical authority input must not restart browserd"
    );
    assert_eq!(first.port, controller_port);
    request
        .allowed_origins
        .push("https://second.opengeni.test".to_string());
    assert_eq!(
        manager
            .ensure(&request)
            .await
            .expect("additive origin must preserve the sidecar"),
        first,
    );
    origin_update
        .await
        .expect("origin update fixture completed");
    assert_eq!(
        manager
            .resolve(&request.scope_id, &request.scope_generation)
            .await
            .expect("resolve live sidecar"),
        first,
    );

    let token_file = config_dir
        .join("browserd/scopes")
        .join(scope_storage_key(&request.scope_id))
        .join("authority/admin-token");
    assert_eq!(
        std::fs::read_to_string(&token_file).expect("read sidecar authority"),
        format!("{}\n", request.admin_token),
    );
    assert_eq!(
        std::fs::metadata(&token_file)
            .expect("sidecar authority metadata")
            .permissions()
            .mode()
            & 0o077,
        0,
    );

    request.scope_generation = "connection-2".to_string();
    let replacement = manager
        .ensure(&request)
        .await
        .expect("replace stale sidecar");
    assert_ne!(replacement.sidecar_generation, first.sidecar_generation);
    let stale = manager.resolve(&request.scope_id, "connection-1").await;
    assert!(matches!(stale, Err(PlatformError::Unsupported(_))));
    assert_eq!(
        manager
            .resolve(&request.scope_id, "connection-2")
            .await
            .expect("resolve replacement sidecar"),
        replacement,
    );
}
