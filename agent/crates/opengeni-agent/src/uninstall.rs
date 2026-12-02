//! The `uninstall` subcommand — stop any service and, with `--purge`, remove
//! this machine from every deployment it is connected to and delete its
//! credentials.
//!
//! The binary-level uninstall complements the `uninstall.sh` script: the script
//! calls `opengeni-agent service uninstall` + `opengeni-agent uninstall --purge`.
//! Here we tear down the service (best-effort) and, only with `--purge`, ask each
//! saved connection's deployment to remove the machine, then delete the persisted
//! connections so a re-install starts fresh. Each connection is removed only at
//! the deployment it was made with: its credentials are never sent anywhere
//! else, and `--api-url` only narrows which deployments are asked. A
//! hand-started agent is stopped first. A deployment that cannot be reached or
//! keeps the machine never stops the local uninstall; the machine is then
//! named so the person can remove it in the app.

use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tracing::info;

use crate::cli::{ServiceAction, ServiceArgs, ServiceScopeArgs, UninstallArgs};
use crate::config::{self, StoredConnection};
use crate::enrollment::{self, InstallIdentity, OwnRemoval};

/// Runs the `uninstall` subcommand. `only_api_url` is a `--api-url` given on
/// the command line: only connections to that deployment are removed there.
///
/// # Errors
///
/// Returns a human-facing error string if a filesystem op fails.
pub async fn run(args: &UninstallArgs, only_api_url: Option<&str>) -> Result<(), String> {
    // Best-effort: stop + remove the background service first.
    let service_args = ServiceArgs {
        action: ServiceAction::Uninstall(ServiceScopeArgs { system: false }),
    };
    if let Err(e) = crate::service::run(&service_args) {
        info!(error = %e, "no service to uninstall (or already removed)");
    }

    if !args.purge {
        println!(
            "opengeni-agent service removed. Credentials kept (re-install to reconnect); \n\
             pass --purge to remove them and remove this machine from Opengeni."
        );
        return Ok(());
    }
    let dir = config::config_dir().map_err(|e| format!("could not resolve the config dir: {e}"))?;
    if dir.exists() {
        stop_running_agent(&dir).await;
        remove_idle_system_service();
        remove_from_deployments(&dir, only_api_url).await;
        std::fs::remove_dir_all(&dir)
            .map_err(|e| format!("could not remove {}: {e}", dir.display()))?;
        println!("removed credentials at {}.", dir.display());
    }
    println!("opengeni-agent fully uninstalled (credentials purged).");
    Ok(())
}

/// How long a stopped agent may take to go offline and exit.
#[cfg(unix)]
const STOP_TIMEOUT: Duration = Duration::from_secs(20);

/// Stops an agent still running from `dir`, so it neither keeps serving nor
/// recreates what is about to be deleted. A service is stopped and removed
/// through its manager, which would otherwise start it again; an agent the
/// Opengeni app runs is left to the app, for the same reason. Only a verified
/// agent of this user is signalled.
#[cfg(unix)]
async fn stop_running_agent(dir: &Path) {
    use opengeni_agent_platform::service::ServiceScope;

    let Ok(Some(holder)) = crate::instance_lock::running_in(dir) else {
        return;
    };
    let Some(pid) = holder.pid else {
        println!(
            "an opengeni-agent is still running from {}; stop it.",
            dir.display()
        );
        return;
    };
    if let Err(reason) = crate::instance_lock::verify_holder(dir, pid) {
        println!("did not stop the running opengeni-agent: {reason}");
        return;
    }
    if holder.app {
        println!("the Opengeni app runs this agent (pid {pid}); quit the app first.");
        return;
    }
    for scope in [ServiceScope::User, ServiceScope::System] {
        if crate::service::running_pid(scope) == Some(pid) {
            let system = scope == ServiceScope::System;
            let service = ServiceArgs {
                action: ServiceAction::Uninstall(ServiceScopeArgs { system }),
            };
            if let Err(error) = crate::service::run(&service) {
                println!(
                    "could not remove the {} service ({error}); run `{}opengeni-agent service uninstall{}`.",
                    if system { "system" } else { "user" },
                    if system { "sudo " } else { "" },
                    if system { " --system" } else { "" },
                );
            }
            return;
        }
    }
    let target = i32::try_from(pid).map(nix::unistd::Pid::from_raw);
    let sent = target.map_err(|e| e.to_string()).and_then(|target| {
        nix::sys::signal::kill(target, nix::sys::signal::Signal::SIGTERM).map_err(|e| e.to_string())
    });
    if let Err(error) = sent {
        println!("could not stop opengeni-agent (pid {pid}): {error}");
        return;
    }
    let deadline = tokio::time::Instant::now() + STOP_TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        if matches!(crate::instance_lock::running_in(dir), Ok(None)) {
            println!("stopped opengeni-agent (pid {pid}).");
            return;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    println!("opengeni-agent (pid {pid}) has not stopped yet; stop it.");
}

#[cfg(not(unix))]
async fn stop_running_agent(_dir: &Path) {}

/// Removes an installed system service that is not running, when the folder
/// being purged is the one it uses: root's default config folder.
#[cfg(unix)]
fn remove_idle_system_service() {
    if !nix::unistd::geteuid().is_root()
        || std::env::var_os("OPENGENI_CONFIG_DIR").is_some()
        || !crate::service::system_service_installed()
    {
        return;
    }
    let system = ServiceArgs {
        action: ServiceAction::Uninstall(ServiceScopeArgs { system: true }),
    };
    if let Err(error) = crate::service::run(&system) {
        println!("could not remove the system service ({error}); run `opengeni-agent service uninstall --system`.");
    }
}

#[cfg(not(unix))]
fn remove_idle_system_service() {}

/// Asks the deployment behind each saved connection to remove this machine,
/// printing one line per connection. With `only_api_url`, connections to other
/// deployments are skipped and named.
async fn remove_from_deployments(dir: &Path, only_api_url: Option<&str>) {
    let connections = match config::load_connections() {
        Ok(connections) => connections,
        Err(error) => {
            println!(
                "could not read this machine's connections ({error}). Remove it on the Machines page in Opengeni."
            );
            return;
        }
    };
    if connections.is_empty() {
        return;
    }
    let identity = InstallIdentity::load_existing(dir);
    for connection in &connections {
        let target = connection.api_url.as_str();
        if only_api_url.is_some_and(|only| !same_deployment(only, target)) {
            println!("{}", skipped_line(target));
            continue;
        }
        let outcome = match &identity {
            Ok(identity) => {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                enrollment::remove_own_enrollment(connection, identity, now)
                    .await
                    .map_err(|error| match error {
                        enrollment::EnrollmentError::Status { body, .. } => body,
                        other => format!("could not reach it: {other}"),
                    })
            }
            Err(error) => Err(error.to_string()),
        };
        println!("{}", removal_line(target, connection, &outcome));
    }
}

/// The line printed for a connection `--api-url` excluded.
fn skipped_line(api_url: &str) -> String {
    format!(
        "skipped {} (not the --api-url deployment).",
        config::normalize_api_url(api_url)
    )
}

/// Whether two API URLs name the same deployment, as saved connections
/// compare them.
fn same_deployment(a: &str, b: &str) -> bool {
    config::normalize_api_url(a) == config::normalize_api_url(b)
}

/// The line printed for one connection's removal.
fn removal_line(
    api_url: &str,
    connection: &StoredConnection,
    outcome: &Result<OwnRemoval, String>,
) -> String {
    let machine = format!(
        "{} (workspace {})",
        api_url.trim_end_matches('/'),
        connection.credentials.workspace_id
    );
    match outcome {
        Ok(OwnRemoval::Removed) => format!("removed this machine from {machine}."),
        Ok(OwnRemoval::AlreadyRemoved) => {
            format!("this machine was already removed from {machine}.")
        }
        Ok(OwnRemoval::Kept(reason)) => format!(
            "could not remove this machine from {machine}: {reason}"
        ),
        Err(error) => format!(
            "could not remove this machine from {machine} ({error}). Remove it on the Machines page in Opengeni."
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection() -> StoredConnection {
        StoredConnection::new(
            "https://staging.example/",
            config::StoredCredentials::from_proto(
                opengeni_agent_proto::v1::EnrollmentCredentials {
                    workspace_id: "ws-1".into(),
                    ..Default::default()
                },
                "stable",
            ),
        )
    }

    #[test]
    fn every_outcome_names_the_deployment_and_failures_point_to_the_app() {
        let connection = connection();
        let url = "https://staging.example/";
        assert_eq!(
            removal_line(url, &connection, &Ok(OwnRemoval::Removed)),
            "removed this machine from https://staging.example (workspace ws-1)."
        );
        assert!(
            removal_line(url, &connection, &Ok(OwnRemoval::AlreadyRemoved))
                .starts_with("this machine was already removed")
        );
        // Kept: the deployment's own reason and action.
        assert_eq!(
            removal_line(
                url,
                &connection,
                &Ok(OwnRemoval::Kept("Work is still running. Stop it, then retry.".into()))
            ),
            "could not remove this machine from https://staging.example (workspace ws-1): Work is still running. Stop it, then retry."
        );
        let line = removal_line(url, &connection, &Err("machine removal unavailable".into()));
        assert!(line.starts_with("could not remove this machine from https://staging.example"));
        assert!(line.ends_with("Remove it on the Machines page in Opengeni."));
    }

    #[test]
    fn a_connection_the_api_url_excludes_is_named_as_skipped() {
        assert_eq!(
            skipped_line("https://app.example/"),
            "skipped https://app.example (not the --api-url deployment)."
        );
    }

    #[test]
    fn an_api_url_matches_its_own_deployment_only() {
        assert!(same_deployment(
            "https://Staging.example/",
            "https://staging.example"
        ));
        assert!(same_deployment(
            " https://staging.example/?x=1#y",
            "https://staging.example"
        ));
        assert!(!same_deployment(
            "https://app.example",
            "https://staging.example"
        ));
    }
}
