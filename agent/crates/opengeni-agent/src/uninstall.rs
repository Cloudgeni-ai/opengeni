//! The `uninstall` subcommand — stop any service and, with `--purge`, remove
//! this machine from every deployment it is connected to and delete its
//! credentials.
//!
//! The binary-level uninstall complements the `uninstall.sh` script: the script
//! calls `opengeni-agent service uninstall` + `opengeni-agent uninstall --purge`.
//! Here we tear down the service (best-effort) and, only with `--purge`, ask each
//! saved connection's deployment to remove the machine, then delete the persisted
//! connections so a re-install starts fresh. A deployment that cannot be reached
//! or keeps the machine never stops the local uninstall; the machine is then
//! named so the person can remove it in the app.

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use tracing::info;

use crate::cli::{ServiceAction, ServiceArgs, ServiceScopeArgs, UninstallArgs};
use crate::config::{self, StoredConnection};
use crate::enrollment::{self, InstallIdentity, OwnRemoval};

/// Runs the `uninstall` subcommand. `api_url` is an explicit `--api-url` (or
/// `$OPENGENI_API_URL`); without one each connection uses the deployment it was
/// made with.
///
/// # Errors
///
/// Returns a human-facing error string if a filesystem op fails.
pub async fn run(args: &UninstallArgs, api_url: Option<&str>) -> Result<(), String> {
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
        remove_from_deployments(&dir, api_url).await;
        std::fs::remove_dir_all(&dir)
            .map_err(|e| format!("could not remove {}: {e}", dir.display()))?;
        println!("removed credentials at {}.", dir.display());
    }
    println!("opengeni-agent fully uninstalled (credentials purged).");
    Ok(())
}

/// Asks the deployment behind each saved connection to remove this machine,
/// printing one line per connection.
async fn remove_from_deployments(dir: &Path, api_url: Option<&str>) {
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
        let target = api_url.unwrap_or(&connection.api_url);
        let outcome = match &identity {
            Ok(identity) => {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_secs();
                enrollment::remove_own_enrollment(target, connection, identity, now)
                    .await
                    .map_err(|error| error.to_string())
            }
            Err(error) => Err(error.to_string()),
        };
        println!("{}", removal_line(target, connection, &outcome));
    }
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
            "could not remove this machine from {machine}: {reason} Remove it on the Machines page in Opengeni."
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
        for failure in [
            Ok(OwnRemoval::Kept("Work is still running.".into())),
            Err("HTTP 503".into()),
        ] {
            let line = removal_line(url, &connection, &failure);
            assert!(line.starts_with("could not remove this machine from https://staging.example"));
            assert!(line.ends_with("Remove it on the Machines page in Opengeni."));
        }
    }
}
