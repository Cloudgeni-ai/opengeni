//! The `opengeni-agent` command-line surface.
//!
//! Subcommands:
//!
//! * [`Command::Run`] — the DEFAULT, FOREGROUND run model: enroll-if-needed, then
//!   dial the control plane and serve until stopped. The machine is online while
//!   this runs and offline when it stops.
//! * [`Command::Connect`] — add this machine to another Opengeni workspace or
//!   deployment without replacing any existing connection.
//! * [`Command::Start`] — idempotently install, enable, and start the ordinary
//!   always-on background service. `run` remains the explicit foreground mode.
//! * [`Command::Update`] — check for and apply a signed self-update (minisign +
//!   sha256 verify, atomic swap, rollback on a failed health gate).
//! * [`Command::Codemode`] — call the exact attempt-scoped programmatic tool
//!   catalog already exposed to the model, without requiring a JS runtime.
//! * [`Command::Restart`] — restart a running agent onto the installed binary.
//! * [`Command::Uninstall`] — stop any service and (with `--purge`) remove the
//!   machine from Opengeni + delete credentials. The binary stays;
//!   `uninstall.sh` deletes it.

use std::path::PathBuf;

use clap::{Parser, Subcommand};

/// Opengeni Runner: run your own machine as a first-class Opengeni
/// sandbox.
#[derive(Debug, Parser)]
#[command(name = "opengeni-agent", version, about, long_about = None)]
pub struct Cli {
    /// The subcommand to run. Defaults to `run` when omitted.
    #[command(subcommand)]
    pub command: Option<Command>,

    /// The control-plane API base URL used for enrollment (for managed Opengeni,
    /// `https://app.opengeni.ai`). Falls back to `$OPENGENI_API_URL`, then the
    /// managed Opengeni origin.
    #[arg(long, global = true, env = "OPENGENI_API_URL")]
    pub api_url: Option<String>,
}

/// Whether `--api-url` was typed on the command line, rather than taken from
/// `$OPENGENI_API_URL`.
pub fn api_url_on_command_line(args: impl IntoIterator<Item = std::ffi::OsString>) -> bool {
    args.into_iter()
        .skip(1)
        .take_while(|arg| arg != "--")
        .any(|arg| arg == "--api-url" || arg.to_string_lossy().starts_with("--api-url="))
}

/// The Runner subcommands.
#[derive(Debug, Subcommand)]
pub enum Command {
    /// Enroll if needed, then dial the control plane and serve in the foreground
    /// (the default). The machine is online while this process runs.
    Run(RunArgs),
    /// Connect this machine to an Opengeni workspace. Repeat for as many
    /// workspaces or deployments as you need; existing connections are retained.
    Connect(EnrollArgs),
    /// Backward-compatible spelling of `connect`.
    #[command(hide = true)]
    Enroll(EnrollArgs),
    /// List every workspace/deployment this machine is configured to serve.
    Connections,
    /// Stop serving and forget one local workspace/deployment connection.
    Disconnect(DisconnectArgs),
    /// Install if needed and keep the Runner running in the background across
    /// logouts and reboots. This is the normal post-connect command.
    Start(StartArgs),
    /// Pause the background Runner, including across logins, until start resumes it.
    Stop(ServiceScopeArgs),
    /// Show whether the background Runner is installed and running.
    Status(ServiceStatusArgs),
    /// Restart a running Runner onto the installed binary, whether its service
    /// or a hand-started `run`. Starts nothing (exit status 3) when none runs.
    Restart,
    /// Advanced service management (install/uninstall/start/stop/status).
    Service(ServiceArgs),
    /// Print the operating-system permissions this Runner holds for screen
    /// control, as one JSON line. `--request` first asks for one of them.
    Permissions(PermissionsArgs),
    /// Check for and apply a signed self-update for this channel + target.
    Update(UpdateArgs),
    /// Call the active attempt's programmatic tool catalog. This is a native,
    /// dependency-free fallback for Connected Machine commands; it uses the
    /// same public Codemode API and execution journal as `@opengeni/codemode`.
    Codemode(CodemodeArgs),
    /// Remove the Runner: stop any service and (with `--purge`) remove this
    /// machine from Opengeni + delete its credentials. The binary stays.
    Uninstall(UninstallArgs),
    /// Chrome Native Messaging stdio proxy. Installed and invoked by Chrome;
    /// not an operator command.
    #[command(hide = true)]
    BrowserNativeHost(BrowserNativeHostArgs),
    /// Runs a newly installed browser controller once. Started by the agent
    /// itself; not an operator command.
    #[command(hide = true)]
    BrowserFirstRun {
        /// The controller's executable.
        controller: std::path::PathBuf,
    },
}

impl Default for Command {
    fn default() -> Self {
        Self::Run(RunArgs::default())
    }
}

/// Arguments for the foreground `run` subcommand.
#[derive(Debug, Default, clap::Args)]
pub struct RunArgs {
    /// The update channel to follow when enrolling (`stable` or `beta`).
    #[arg(long, default_value = "stable")]
    pub channel: String,

    /// The workspace (UUID) this machine enrolls into. Required by the control
    /// plane's device/start when `run` needs to enroll (no existing credentials).
    /// Falls back to `$OPENGENI_WORKSPACE_ID`.
    #[arg(long, env = "OPENGENI_WORKSPACE_ID")]
    pub workspace_id: Option<String>,

    /// Override the machine name advertised to the control plane (defaults to the
    /// hostname).
    #[arg(long)]
    pub machine_name: Option<String>,

    /// Spawn an Xvfb virtual framebuffer so a HEADLESS Linux box exposes a desktop
    /// (off by default). On a host with a real display this is ignored.
    /// Linux-only.
    #[arg(long)]
    pub virtual_desktop: bool,

    /// The Xvfb display + geometry used by `--virtual-desktop` (e.g. `:99`).
    #[arg(long, default_value = ":99")]
    pub virtual_display: String,

    /// The virtual-desktop framebuffer geometry `WIDTHxHEIGHT`.
    #[arg(long, default_value = "1280x800")]
    pub virtual_geometry: String,

    /// Run inside an Opengeni compute sandbox, as its guest init starts the
    /// agent: the link file names the enrollment and the loopback address of
    /// the sandbox's host. No enrollment, renewal, update or service
    /// installation happens in this mode.
    #[arg(long, value_name = "LINK_FILE")]
    pub compute: Option<std::path::PathBuf>,
}

/// Arguments for the `enroll` subcommand.
#[derive(Debug, Default, clap::Args)]
pub struct EnrollArgs {
    /// The update channel to follow (`stable` or `beta`).
    #[arg(long, default_value = "stable")]
    pub channel: String,

    /// The workspace (UUID) this machine enrolls into. REQUIRED by the control
    /// plane's device/start (the user who approves must hold a grant in this
    /// workspace). Falls back to `$OPENGENI_WORKSPACE_ID`.
    #[arg(long, env = "OPENGENI_WORKSPACE_ID")]
    pub workspace_id: Option<String>,

    /// Override the machine name advertised to the control plane.
    #[arg(long)]
    pub machine_name: Option<String>,

    /// Refresh this exact deployment/workspace connection even if it already
    /// exists. Other connections are never replaced.
    #[arg(long)]
    pub force: bool,

    /// A non-interactive enrollment token (CI/automation): skip the device flow
    /// and enroll directly. Pair with `--non-interactive`.
    #[arg(long, env = "OPENGENI_ENROLL_TOKEN")]
    pub token: Option<String>,

    /// Do not prompt or print a device-flow code; fail if a token is not provided.
    #[arg(long)]
    pub non_interactive: bool,
}

/// Arguments for `disconnect`.
#[derive(Debug, clap::Args)]
pub struct DisconnectArgs {
    /// The connection id (or an unambiguous prefix) shown by `connections`.
    pub connection: String,
}

/// Arguments for the advanced `service` subcommand.
#[derive(Debug, clap::Args)]
pub struct ServiceArgs {
    /// The service action to perform.
    #[command(subcommand)]
    pub action: ServiceAction,
}

/// The service lifecycle actions.
#[derive(Debug, Subcommand)]
pub enum ServiceAction {
    /// Install + enable the always-on service (writes the unit/plist/registration
    /// and enables it). The default is a per-user service (no root).
    Install(ServiceInstallArgs),
    /// Uninstall the service (disable + remove the unit/plist/registration).
    Uninstall(ServiceScopeArgs),
    /// Start the installed service.
    Start(ServiceScopeArgs),
    /// Pause the service, including automatic login startup, until start resumes it.
    Stop(ServiceScopeArgs),
    /// Report the service status.
    Status(ServiceStatusArgs),
}

/// Arguments for `service install`.
#[derive(Debug, Default, clap::Args)]
pub struct ServiceInstallArgs {
    /// Install a system-wide service (Linux `/etc/systemd/system`, needs root)
    /// instead of the default per-user service.
    #[arg(long)]
    pub system: bool,

    /// Print the generated service definition (systemd unit / launchd plist /
    /// Windows registration commands) and exit WITHOUT touching the system — a
    /// dry-run so you can review exactly what would be installed.
    #[arg(long)]
    pub print: bool,

    /// Restart an already-running service so a newly-installed binary or unit is
    /// activated immediately. Without this, `install` is non-disruptive.
    #[arg(long)]
    pub restart: bool,
}

/// Arguments for the simple top-level `start` command.
#[derive(Debug, Default, clap::Args)]
pub struct StartArgs {
    /// Install a system-wide service instead of the default per-user service.
    #[arg(long)]
    pub system: bool,

    /// Restart an already-running service to activate a newly-installed binary.
    #[arg(long)]
    pub restart: bool,
}

/// Shared scope argument for the non-install service actions.
#[derive(Debug, Default, clap::Args)]
pub struct ServiceScopeArgs {
    /// Operate on the system-wide service rather than the per-user one (Linux).
    #[arg(long)]
    pub system: bool,
}

/// Read-only service inspection, including whether a pause survives login.
#[derive(Debug, Default, clap::Args)]
pub struct ServiceStatusArgs {
    #[command(flatten)]
    pub scope: ServiceScopeArgs,
    /// Print structured status for desktop hosts without changing the service.
    #[arg(long)]
    pub json: bool,
}

/// Arguments for the `update` subcommand.
#[derive(Debug, Default, clap::Args)]
pub struct UpdateArgs {
    /// Only CHECK whether a newer build is available (verify the manifest), do not
    /// download or apply.
    #[arg(long)]
    pub check: bool,

    /// Override the release base URL (defaults to the enrolled value /
    /// `https://app.opengeni.ai`). Honors `$OPENGENI_INSTALL_BASE_URL`.
    #[arg(long, env = "OPENGENI_INSTALL_BASE_URL")]
    pub base_url: Option<String>,

    /// Override the channel (defaults to the enrolled channel).
    #[arg(long)]
    pub channel: Option<String>,
}

/// Arguments for the native Codemode client.
#[derive(Debug, clap::Args)]
pub struct CodemodeArgs {
    /// The Codemode operation to perform.
    #[command(subcommand)]
    pub action: CodemodeAction,
}

/// Native Codemode client operations.
#[derive(Debug, Subcommand)]
pub enum CodemodeAction {
    /// List all callable paths and short descriptions from the frozen catalog.
    List(CodemodeListArgs),
    /// Show one tool's complete details and schemas.
    Show(CodemodeShowArgs),
    /// Call one tool by generated path, model name, or `server.tool` identity.
    Call(CodemodeCallArgs),
    /// Read an existing operation without executing or resubmitting its tool.
    Read { operation_id: uuid::Uuid },
    /// Generate one canonical document object ID offline. Copy the namespace
    /// from the document summary; this neither reads nor edits an artifact.
    DocumentId {
        #[arg(value_enum)]
        kind: DocumentIdKind,
        #[arg(value_parser = parse_document_namespace)]
        namespace: u64,
    },
    /// Report whether the attempt-scoped client environment is usable. Secret
    /// values are never printed.
    Doctor,
}

#[derive(Debug, Clone, Copy, clap::ValueEnum)]
pub enum DocumentIdKind {
    Paragraph,
    Table,
    PageBreak,
    Section,
    Header,
    Footer,
    Comment,
    TrackedChange,
}

impl DocumentIdKind {
    pub fn prefix(self) -> &'static str {
        match self {
            Self::Paragraph => "p",
            Self::Table => "dt",
            Self::PageBreak => "pb",
            Self::Section => "sec",
            Self::Header => "hdr",
            Self::Footer => "ftr",
            Self::Comment => "dc",
            Self::TrackedChange => "chg",
        }
    }
}

fn parse_document_namespace(value: &str) -> Result<u64, String> {
    if value.is_empty()
        || (value.len() > 1 && value.starts_with('0'))
        || !value.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(
            "document namespace must be an unsigned decimal integer from the summary".into(),
        );
    }
    value
        .parse()
        .map_err(|_| "document namespace exceeds uint64".into())
}

/// Output selection for `codemode list`.
#[derive(Debug, Default, clap::Args)]
pub struct CodemodeListArgs {
    /// Retain the complete legacy catalog JSON output.
    #[arg(long, conflicts_with_all = ["json", "query", "limit", "offset"])]
    pub full: bool,
    /// Emit compact machine-readable paths and descriptions.
    #[arg(long)]
    pub json: bool,
    /// Literal case-sensitive substring in the path or full normalized description.
    #[arg(long)]
    pub query: Option<String>,
    /// Opt-in maximum tools (range 1..100); omitted lists all matching tools.
    #[arg(long, value_parser = parse_list_limit)]
    pub limit: Option<usize>,
    /// Nonnegative offset in the filtered frozen catalog (default 0).
    #[arg(long, value_parser = parse_list_offset)]
    pub offset: Option<usize>,
}

fn parse_list_offset(value: &str) -> Result<usize, String> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err("expected a nonnegative safe integer".to_string());
    }
    let number: u64 = value
        .parse()
        .map_err(|_| "expected a nonnegative safe integer")?;
    if number > 9_007_199_254_740_991 {
        return Err("expected a nonnegative safe integer".to_string());
    }
    usize::try_from(number).map_err(|_| "offset is too large for this platform".to_string())
}

fn parse_list_limit(value: &str) -> Result<usize, String> {
    let number = parse_list_offset(value)?;
    if !(1..=100).contains(&number) {
        return Err("limit must be between 1 and 100".to_string());
    }
    Ok(number)
}

/// Arguments for `codemode show`.
#[derive(Debug, clap::Args)]
pub struct CodemodeShowArgs {
    /// Path (`server.tool`), `server__tool`, model name, or the tool's own name
    /// when one tool has it. Several names print an array.
    #[arg(required = true, num_args = 1..)]
    pub tools: Vec<String>,
}

/// Arguments for `codemode call`.
#[derive(Debug, clap::Args)]
pub struct CodemodeCallArgs {
    /// Generated path, model name, or `server.tool` identity from `codemode list`.
    pub tool: String,

    /// Tool arguments as a JSON object, `-` to read stdin, or `@path` to read a
    /// UTF-8 JSON file. Defaults to `{}`; stdin is read only when requested.
    #[arg(default_value = "{}")]
    pub arguments: String,

    /// Print the exact result. By default a text block that only repeats
    /// `structuredContent` as JSON is omitted.
    #[arg(long)]
    pub full: bool,

    /// Save the result's single image (such as a browser screenshot) at this
    /// path; an existing file is never overwritten. Without it, images are
    /// written to a private temporary file. Either way the printed result
    /// names the file instead of carrying base64 pixels, unless --full is set.
    #[arg(long, value_name = "PATH")]
    pub save_image: Option<PathBuf>,
}

/// Arguments for the `permissions` subcommand.
#[derive(Debug, Default, clap::Args)]
pub struct PermissionsArgs {
    /// Show the system prompt for one permission before printing them. A
    /// desktop app runs this as its own helper, so the prompt names the app.
    #[arg(long, value_enum)]
    pub request: Option<PermissionRequest>,
}

/// A screen-control permission a desktop app can ask for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, clap::ValueEnum)]
pub enum PermissionRequest {
    ScreenRecording,
    Accessibility,
    InputMonitoring,
}

/// Arguments for the `uninstall` subcommand.
#[derive(Debug, Default, clap::Args)]
pub struct UninstallArgs {
    /// Also stop an agent started by hand, remove this machine from every
    /// deployment it is connected to (each at the server it was connected
    /// with; `--api-url` limits it to that one) and delete its credentials.
    /// Without this the credentials are kept so a re-install reconnects.
    #[arg(long)]
    pub purge: bool,
}

/// Browser-supplied Native Messaging arguments (origin and, on Windows, parent
/// window handle). The pinned native-host manifest is the origin allowlist.
#[derive(Debug, Default, clap::Args)]
#[command(trailing_var_arg = true)]
pub struct BrowserNativeHostArgs {
    /// Opaque arguments appended by Chrome.
    #[arg(allow_hyphen_values = true)]
    pub browser_arguments: Vec<String>,
}

impl ServiceAction {
    /// A stable label for the action, for status/log messages.
    #[must_use]
    pub fn label(&self) -> &'static str {
        match self {
            Self::Install(_) => "install",
            Self::Uninstall(_) => "uninstall",
            Self::Start(_) => "start",
            Self::Stop(_) => "stop",
            Self::Status(_) => "status",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory as _;

    #[test]
    fn cli_definition_is_valid() {
        // clap's own assert catches duplicate args / bad definitions at test time.
        Cli::command().debug_assert();
    }

    #[test]
    fn managed_cloud_default_is_the_reachable_app_origin() {
        assert_eq!(crate::DEFAULT_API_URL, "https://app.opengeni.ai");
    }

    #[test]
    fn run_is_the_default_command() {
        let cli = Cli::parse_from(["opengeni-agent"]);
        assert!(cli.command.is_none());
        assert!(matches!(Command::default(), Command::Run(_)));
    }

    #[test]
    fn enroll_parses_flags() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "enroll",
            "--channel",
            "beta",
            "--workspace-id",
            "11111111-1111-1111-1111-111111111111",
            "--force",
        ]);
        match cli.command {
            Some(Command::Enroll(args)) => {
                assert_eq!(args.channel, "beta");
                assert_eq!(
                    args.workspace_id.as_deref(),
                    Some("11111111-1111-1111-1111-111111111111")
                );
                assert!(args.force);
            }
            other => panic!("expected enroll, got {other:?}"),
        }
    }

    #[test]
    fn run_parses_workspace_id() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "run",
            "--workspace-id",
            "22222222-2222-2222-2222-222222222222",
        ]);
        match cli.command {
            Some(Command::Run(args)) => assert_eq!(
                args.workspace_id.as_deref(),
                Some("22222222-2222-2222-2222-222222222222")
            ),
            other => panic!("expected run, got {other:?}"),
        }
    }

    #[test]
    fn enroll_parses_non_interactive_token() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "enroll",
            "--token",
            "tok-123",
            "--non-interactive",
        ]);
        match cli.command {
            Some(Command::Enroll(args)) => {
                assert_eq!(args.token.as_deref(), Some("tok-123"));
                assert!(args.non_interactive);
            }
            other => panic!("expected enroll, got {other:?}"),
        }
    }

    #[test]
    fn connect_is_the_primary_multi_connection_command() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "connect",
            "--workspace-id",
            "33333333-3333-3333-3333-333333333333",
        ]);
        assert!(matches!(cli.command, Some(Command::Connect(_))));
    }

    #[test]
    fn connections_and_disconnect_parse() {
        let list = Cli::parse_from(["opengeni-agent", "connections"]);
        assert!(matches!(list.command, Some(Command::Connections)));
        let remove = Cli::parse_from(["opengeni-agent", "disconnect", "abc123"]);
        match remove.command {
            Some(Command::Disconnect(args)) => assert_eq!(args.connection, "abc123"),
            other => panic!("expected disconnect, got {other:?}"),
        }
    }

    #[test]
    fn service_subcommands_parse() {
        let cli = Cli::parse_from(["opengeni-agent", "service", "status"]);
        match cli.command {
            Some(Command::Service(args)) => assert_eq!(args.action.label(), "status"),
            other => panic!("expected service, got {other:?}"),
        }
    }

    #[test]
    fn structured_service_status_is_explicit_and_read_only() {
        let cli = Cli::parse_from(["opengeni-agent", "service", "status", "--json"]);
        assert!(matches!(
            cli.command,
            Some(Command::Service(ServiceArgs {
                action: ServiceAction::Status(ServiceStatusArgs { json: true, .. })
            }))
        ));
        let cli = Cli::parse_from(["opengeni-agent", "status"]);
        assert!(matches!(
            cli.command,
            Some(Command::Status(ServiceStatusArgs { json: false, .. }))
        ));
    }

    #[test]
    fn simple_service_lifecycle_commands_parse() {
        let start = Cli::parse_from(["opengeni-agent", "start", "--restart"]);
        match start.command {
            Some(Command::Start(args)) => assert!(args.restart),
            other => panic!("expected start, got {other:?}"),
        }
        assert!(matches!(
            Cli::parse_from(["opengeni-agent", "stop"]).command,
            Some(Command::Stop(_))
        ));
        assert!(matches!(
            Cli::parse_from(["opengeni-agent", "status"]).command,
            Some(Command::Status(_))
        ));
    }

    #[test]
    fn service_install_parses_print_and_system() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "service",
            "install",
            "--print",
            "--system",
        ]);
        match cli.command {
            Some(Command::Service(args)) => match args.action {
                ServiceAction::Install(a) => {
                    assert!(a.print);
                    assert!(a.system);
                }
                other => panic!("expected install, got {other:?}"),
            },
            other => panic!("expected service, got {other:?}"),
        }
    }

    #[test]
    fn update_parses_check_flag() {
        let cli = Cli::parse_from(["opengeni-agent", "update", "--check"]);
        match cli.command {
            Some(Command::Update(args)) => assert!(args.check),
            other => panic!("expected update, got {other:?}"),
        }
    }

    #[test]
    fn codemode_document_id_accepts_kinds_and_exact_uint64_namespaces() {
        for kind in [
            "paragraph",
            "table",
            "page-break",
            "section",
            "header",
            "footer",
            "comment",
            "tracked-change",
        ] {
            for namespace in ["0", "1", "9007199254740993", "18446744073709551615"] {
                assert!(
                    Cli::try_parse_from([
                        "opengeni-agent",
                        "codemode",
                        "document-id",
                        kind,
                        namespace
                    ])
                    .is_ok(),
                    "{kind} {namespace}"
                );
            }
        }
        for namespace in ["-1", "01", "0x10", "1e2", "1.5", "18446744073709551616"] {
            assert!(Cli::try_parse_from([
                "opengeni-agent",
                "codemode",
                "document-id",
                "paragraph",
                namespace
            ])
            .is_err());
        }
        assert!(
            Cli::try_parse_from(["opengeni-agent", "codemode", "document-id", "unknown", "1"])
                .is_err()
        );
    }

    #[test]
    fn codemode_discovery_flags_and_errors() {
        for flag in ["--full", "--json"] {
            let cli = Cli::try_parse_from(["opengeni-agent", "codemode", "list", flag]).unwrap();
            match cli.command {
                Some(Command::Codemode(CodemodeArgs {
                    action: CodemodeAction::List(args),
                })) => {
                    assert_eq!(args.full, flag == "--full");
                    assert_eq!(args.json, flag == "--json");
                }
                other => panic!("expected list, got {other:?}"),
            }
        }
        let cli =
            Cli::try_parse_from(["opengeni-agent", "codemode", "show", "docs.search"]).unwrap();
        assert!(matches!(cli.command, Some(Command::Codemode(CodemodeArgs {
            action: CodemodeAction::Show(CodemodeShowArgs { tools })
        })) if tools == ["docs.search"]));
        for args in [
            vec!["list", "--full", "--json"],
            vec!["list", "--json", "--full"],
            vec!["list", "--full", "--full"],
            vec!["list", "--json", "--json"],
            vec!["list", "--unknown"],
            vec!["list", "extra"],
            vec!["show"],
            vec!["show", "--full"],
            vec!["show", "docs.search", "--json"],
            vec!["list", "--limit", "0"],
            vec!["list", "--limit", "101"],
            vec!["list", "--limit", "1.5"],
            vec!["list", "--limit", ""],
            vec!["list", "--offset", "-1"],
            vec!["list", "--offset", "1e2"],
            vec!["list", "--offset", "0x10"],
            vec!["list", "--offset", "+1"],
            vec!["list", "--offset", "9007199254740992"],
            vec!["list", "--offset", " 1"],
            vec!["list", "--limit", "９"],
            vec!["list", "--query"],
            vec!["list", "--offset"],
            vec!["list", "--limit"],
            vec!["list", "--query", "--json"],
            vec!["list", "--full", "--limit", "50"],
            vec!["list", "--full", "--offset=0"],
            vec!["list", "--full", "--query="],
            vec!["list", "--json=true"],
            vec!["list", "--limit=2", "--limit", "3"],
            vec!["list", "--offset=0", "--offset=1"],
            vec!["list", "--query=a", "--query=b"],
        ] {
            assert!(
                Cli::try_parse_from(["opengeni-agent", "codemode"].into_iter().chain(args))
                    .is_err()
            );
        }
        for command in ["list", "show"] {
            let error =
                Cli::try_parse_from(["opengeni-agent", "codemode", command, "--help"]).unwrap_err();
            assert_eq!(error.kind(), clap::error::ErrorKind::DisplayHelp);
        }
        let cli = Cli::try_parse_from([
            "opengeni-agent",
            "codemode",
            "list",
            "--query=--flag",
            "--limit=01",
            "--offset=0",
        ])
        .unwrap();
        match cli.command {
            Some(Command::Codemode(CodemodeArgs {
                action: CodemodeAction::List(args),
            })) => {
                assert_eq!(args.query.as_deref(), Some("--flag"));
                assert_eq!(args.limit, Some(1));
                assert_eq!(args.offset, Some(0));
            }
            other => panic!("expected list, got {other:?}"),
        }
    }

    #[test]
    fn codemode_commands_parse() {
        assert!(Cli::try_parse_from(["opengeni-agent", "codemode", "read", "../calls"]).is_err());
        let read = Cli::parse_from([
            "opengeni-agent",
            "codemode",
            "read",
            "11111111-1111-4111-8111-111111111111",
        ]);
        assert!(matches!(
            read.command,
            Some(Command::Codemode(CodemodeArgs {
                action: CodemodeAction::Read { .. }
            }))
        ));
        let list = Cli::parse_from(["opengeni-agent", "codemode", "list"]);
        assert!(matches!(
            list.command,
            Some(Command::Codemode(CodemodeArgs {
                action: CodemodeAction::List(CodemodeListArgs {
                    full: false,
                    json: false,
                    query: None,
                    limit: None,
                    offset: None
                })
            }))
        ));

        let call = Cli::parse_from([
            "opengeni-agent",
            "codemode",
            "call",
            "interaction.browser.observe",
            r#"{"browserSessionId":"browser-1"}"#,
        ]);
        match call.command {
            Some(Command::Codemode(CodemodeArgs {
                action: CodemodeAction::Call(args),
            })) => {
                assert_eq!(args.tool, "interaction.browser.observe");
                assert!(args.arguments.contains("browserSessionId"));
                assert!(!args.full);
            }
            other => panic!("expected codemode call, got {other:?}"),
        }
    }

    #[test]
    fn codemode_call_accepts_explicit_input_sources_and_keeps_default_arguments() {
        for source in ["-", "@arguments with spaces.json"] {
            let cli = Cli::parse_from([
                "opengeni-agent",
                "codemode",
                "call",
                "demo.write",
                source,
                "--full",
            ]);
            let Some(Command::Codemode(CodemodeArgs {
                action: CodemodeAction::Call(args),
            })) = cli.command
            else {
                panic!("codemode call")
            };
            assert_eq!(args.arguments, source);
            assert!(args.full);
        }
        let cli = Cli::parse_from(["opengeni-agent", "codemode", "call", "demo.write"]);
        let Some(Command::Codemode(CodemodeArgs {
            action: CodemodeAction::Call(args),
        })) = cli.command
        else {
            panic!("codemode call")
        };
        assert_eq!(args.arguments, "{}");
    }

    #[test]
    fn restart_and_an_uninstall_server_parse() {
        let cli = Cli::parse_from(["opengeni-agent", "restart"]);
        assert!(matches!(cli.command, Some(Command::Restart)));
        let cli = Cli::parse_from([
            "opengeni-agent",
            "uninstall",
            "--purge",
            "--api-url",
            "https://staging.example",
        ]);
        assert_eq!(cli.api_url.as_deref(), Some("https://staging.example"));
        assert!(matches!(cli.command, Some(Command::Uninstall(args)) if args.purge));
    }

    #[test]
    fn only_a_typed_api_url_counts_as_given() {
        let given = |args: &[&str]| api_url_on_command_line(args.iter().map(Into::into));
        assert!(given(&[
            "opengeni-agent",
            "uninstall",
            "--purge",
            "--api-url",
            "https://x"
        ]));
        assert!(given(&[
            "opengeni-agent",
            "--api-url=https://x",
            "uninstall"
        ]));
        // `$OPENGENI_API_URL` alone, or the text after `--`, is not.
        assert!(!given(&["opengeni-agent", "uninstall", "--purge"]));
        assert!(!given(&["opengeni-agent", "run", "--", "--api-url"]));
    }

    #[test]
    fn uninstall_parses_purge() {
        let cli = Cli::parse_from(["opengeni-agent", "uninstall", "--purge"]);
        match cli.command {
            Some(Command::Uninstall(args)) => assert!(args.purge),
            other => panic!("expected uninstall, got {other:?}"),
        }
    }

    #[test]
    fn permissions_reads_or_requests_one_permission() {
        let cli = Cli::parse_from(["opengeni-agent", "permissions"]);
        match cli.command {
            Some(Command::Permissions(args)) => assert_eq!(args.request, None),
            other => panic!("expected permissions, got {other:?}"),
        }
        let cli = Cli::parse_from([
            "opengeni-agent",
            "permissions",
            "--request",
            "input-monitoring",
        ]);
        match cli.command {
            Some(Command::Permissions(args)) => {
                assert_eq!(args.request, Some(PermissionRequest::InputMonitoring));
            }
            other => panic!("expected permissions, got {other:?}"),
        }
    }

    #[test]
    fn api_url_is_global() {
        let cli = Cli::parse_from(["opengeni-agent", "--api-url", "https://x", "run"]);
        assert_eq!(cli.api_url.as_deref(), Some("https://x"));
    }

    #[test]
    fn run_parses_virtual_desktop_flags() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "run",
            "--virtual-desktop",
            "--virtual-display",
            ":99",
            "--virtual-geometry",
            "1920x1080",
        ]);
        match cli.command {
            Some(Command::Run(args)) => {
                assert!(args.virtual_desktop);
                assert_eq!(args.virtual_display, ":99");
                assert_eq!(args.virtual_geometry, "1920x1080");
            }
            other => panic!("expected run, got {other:?}"),
        }
    }

    #[test]
    fn virtual_desktop_defaults_off() {
        let cli = Cli::parse_from(["opengeni-agent", "run"]);
        match cli.command {
            Some(Command::Run(args)) => {
                assert!(!args.virtual_desktop);
                assert_eq!(args.virtual_display, ":99");
            }
            other => panic!("expected run, got {other:?}"),
        }
    }

    #[test]
    fn browser_native_host_accepts_chrome_supplied_arguments() {
        let cli = Cli::parse_from([
            "opengeni-agent",
            "browser-native-host",
            "chrome-extension://imdmcebcclhibdfolbokjbiibpcnpbel/",
            "--parent-window=42",
        ]);
        match cli.command {
            Some(Command::BrowserNativeHost(args)) => assert_eq!(args.browser_arguments.len(), 2),
            other => panic!("expected browser native host, got {other:?}"),
        }
    }
}
