//! A command started with `ExecRequest.github_gateway` gets a GitHub gateway
//! proxy of its own: gh's environment points at it, it answers on its socket
//! while the command runs, and it is gone once the command ends, is killed or
//! times out. A command without the field is untouched.

#[cfg(unix)]
mod unix {
    use std::collections::HashMap;
    use std::io::{Read as _, Write as _};
    use std::os::unix::net::UnixStream;
    use std::path::{Path, PathBuf};

    use opengeni_agent_platform::{NativePlatform, Platform};
    use opengeni_agent_proto::v1::{ExecRequest, GitHubGatewayProxy};
    use tokio::io::{AsyncBufReadExt as _, BufReader};

    const REPORT: &str = "printf '%s|%s|%s|%s|%s\\n' \"$GH_CONFIG_DIR\" \"${GH_HOST-unset}\" \"${GH_TOKEN-unset}\" \"$GH_PROMPT_DISABLED\" \"$GH_NO_UPDATE_NOTIFIER\"";

    fn request(command: String, home: &Path, gateway: Option<GitHubGatewayProxy>) -> ExecRequest {
        ExecRequest {
            command: vec![command],
            shell: true,
            timeout_ms: 20_000,
            env: HashMap::from([
                ("HOME".into(), home.display().to_string()),
                ("XDG_CONFIG_HOME".into(), String::new()),
                ("GH_CONFIG_DIR".into(), String::new()),
                ("GH_HOST".into(), "ghe.example.test".into()),
                ("GH_TOKEN".into(), String::new()),
                ("GITHUB_TOKEN".into(), String::new()),
                ("OPENGENI_PERSONAL_GIT_PASS_0".into(), "pass-0".into()),
            ]),
            github_gateway: gateway,
            ..Default::default()
        }
    }

    #[allow(clippy::unnecessary_wraps)] // reads as the request field it fills
    fn unavailable(message: &str) -> Option<GitHubGatewayProxy> {
        Some(GitHubGatewayProxy {
            origin: String::new(),
            pass_env: String::new(),
            unavailable_message: message.into(),
        })
    }

    fn ask(socket: &Path) -> String {
        let mut stream = UnixStream::connect(socket).expect("connect");
        stream
            .write_all(b"GET /user HTTP/1.1\r\nHost: api.github.com\r\nAuthorization: token machine\r\n\r\n")
            .expect("write");
        let mut response = String::new();
        stream.read_to_string(&mut response).expect("read");
        response
    }

    #[tokio::test]
    async fn the_command_reaches_its_own_proxy_and_it_is_gone_when_the_command_ends() {
        let root = tempfile::tempdir().expect("root");
        let platform = NativePlatform::with_root(root.path());
        let mut contained = platform
            .spawn_exec(&request(
                format!("{REPORT}; read _ignored"),
                root.path(),
                unavailable("Opengeni: reconnect Your GitHub."),
            ))
            .expect("spawn");
        let stdin = contained.stdin.take().expect("stdin");
        let mut lines = BufReader::new(contained.stdout.take().expect("stdout")).lines();
        let line = lines.next_line().await.expect("read").expect("a line");
        let fields: Vec<&str> = line.split('|').collect();
        let directory = PathBuf::from(fields[0]);
        // GH_HOST removed, the environment's (empty) token untouched, no prompts.
        assert_eq!(&fields[1..], ["unset", "", "1", "1"]);
        let config = std::fs::read_to_string(directory.join("config.yml")).expect("config");
        assert!(config.contains("http_unix_socket: '"));
        // No machine login: gh alone gets the placeholder.
        let hosts = std::fs::read_to_string(directory.join("hosts.yml")).expect("hosts");
        assert!(hosts.contains("oauth_token: opengeni-gateway"));
        let response = ask(&directory.join("gh.sock"));
        assert!(response.starts_with("HTTP/1.1 403 Forbidden"), "{response}");
        assert!(response.contains("Opengeni: reconnect Your GitHub."));

        drop(stdin);
        contained.wait().await.expect("wait");
        drop(contained);
        assert!(!directory.exists());
        assert!(UnixStream::connect(directory.join("gh.sock")).is_err());
    }

    #[tokio::test]
    async fn a_killed_or_timed_out_command_loses_its_proxy() {
        let root = tempfile::tempdir().expect("root");
        let platform = NativePlatform::with_root(root.path());
        let mut contained = platform
            .spawn_exec(&request(
                format!("{REPORT}; sleep 30"),
                root.path(),
                unavailable("x"),
            ))
            .expect("spawn");
        let mut lines = BufReader::new(contained.stdout.take().expect("stdout")).lines();
        let line = lines.next_line().await.expect("read").expect("a line");
        let directory = PathBuf::from(line.split('|').next().expect("dir"));
        assert!(directory.exists());
        contained.terminate().expect("kill");
        drop(contained);
        assert!(!directory.exists());

        // A deadline does the same through the whole-reply exec path.
        let mut timed_out = request(
            format!("{REPORT} > {}/dir; sleep 30", root.path().display()),
            root.path(),
            unavailable("x"),
        );
        timed_out.timeout_ms = 1_000;
        let response = platform.exec(&timed_out).await.expect("exec");
        assert!(response.timed_out);
        let line = std::fs::read_to_string(root.path().join("dir")).expect("report");
        let directory = PathBuf::from(line.split('|').next().expect("dir"));
        assert!(!directory.exists());
    }

    #[tokio::test]
    async fn a_machine_login_is_linked_for_git_and_other_programs_keep_their_tokens() {
        let root = tempfile::tempdir().expect("root");
        let machine = root.path().join(".config").join("gh");
        std::fs::create_dir_all(&machine).expect("gh dir");
        std::fs::write(
            machine.join("hosts.yml"),
            "github.com:\n    user: machine\n",
        )
        .expect("hosts");
        let platform = NativePlatform::with_root(root.path());
        let mut with_tokens = request(
            format!(
                "{REPORT}; printf '%s\\n' \"${{GITHUB_TOKEN-unset}}\"; cat \"$GH_CONFIG_DIR/hosts.yml\""
            ),
            root.path(),
            unavailable("x"),
        );
        with_tokens
            .env
            .insert("GITHUB_TOKEN".into(), "machine-token".into());
        let response = platform.exec(&with_tokens).await.expect("exec");
        let stdout = String::from_utf8(response.stdout.to_vec()).expect("utf-8");
        let lines: Vec<&str> = stdout.lines().collect();
        assert_eq!(lines[1], "machine-token");

        let response = platform
            .exec(&request(
                format!("{REPORT}; cat \"$GH_CONFIG_DIR/hosts.yml\""),
                root.path(),
                unavailable("x"),
            ))
            .await
            .expect("exec");
        let stdout = String::from_utf8(response.stdout.to_vec()).expect("utf-8");
        let mut lines = stdout.lines();
        let fields: Vec<&str> = lines.next().expect("report").split('|').collect();
        assert_eq!(fields[2], "");
        assert_eq!(lines.next(), Some("github.com:"));
        assert_eq!(lines.next(), Some("    user: machine"));
    }

    #[tokio::test]
    async fn concurrent_commands_never_share_a_proxy() {
        let root = tempfile::tempdir().expect("root");
        let platform = NativePlatform::with_root(root.path());
        let requests: Vec<ExecRequest> = (0..4)
            .map(|index| {
                request(
                    format!("{REPORT}; sleep 0.3"),
                    root.path(),
                    unavailable(&format!("command {index}")),
                )
            })
            .collect();
        let (a, b, c, d) = tokio::join!(
            platform.exec(&requests[0]),
            platform.exec(&requests[1]),
            platform.exec(&requests[2]),
            platform.exec(&requests[3]),
        );
        let directories: std::collections::HashSet<String> = [a, b, c, d]
            .into_iter()
            .map(|response| {
                String::from_utf8(response.expect("exec").stdout.to_vec())
                    .expect("utf-8")
                    .split('|')
                    .next()
                    .expect("dir")
                    .to_string()
            })
            .collect();
        assert_eq!(directories.len(), 4);
        assert!(directories
            .iter()
            .all(|directory| !Path::new(directory).exists()));
    }

    #[tokio::test]
    async fn a_command_without_the_field_keeps_the_machine_s_gh() {
        let root = tempfile::tempdir().expect("root");
        let platform = NativePlatform::with_root(root.path());
        let response = platform
            .exec(&request(REPORT.to_string(), root.path(), None))
            .await
            .expect("exec");
        assert_eq!(
            String::from_utf8(response.stdout.to_vec()).expect("utf-8"),
            "|ghe.example.test|||\n"
        );
    }
}
