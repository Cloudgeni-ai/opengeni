//! The `restart` subcommand: restart a running agent onto the installed binary.
//!
//! `install.sh` runs it after replacing the binary, so an agent that was
//! already running does not keep serving from the replaced file. It never
//! starts an agent that is not running.
//!
//! The running agent is the one holding the single-instance lock in this config
//! dir, and is checked to be a live `opengeni-agent` of this user before
//! anything is sent to it. When the service manager runs it (systemd or
//! launchd), the manager restarts the service. An agent started by hand (`run`, or a
//! bare `opengeni-agent`) is asked with a signal to replace its own process
//! image with the installed binary: it keeps its pid, terminal and arguments,
//! as after a verified self-update, and announces the new image in the lock
//! file. Agents from before this command cannot do that; they are left running
//! and named so the person can restart them.

use std::time::Duration;

use thiserror::Error;

/// No agent is running from this config dir, so nothing was restarted. `main`
/// exits with status 3 for it, as `systemctl is-active` and LSB status
/// commands do for a stopped service, so scripts can tell it from a failure.
#[derive(Debug, Error)]
#[error("opengeni-agent is not running")]
pub struct NotRunning;

/// The exit status for [`NotRunning`].
pub const NOT_RUNNING_EXIT_CODE: u8 = 3;

/// How long a hand-started agent may take to stop serving and come back.
#[cfg(unix)]
const COME_BACK_TIMEOUT: Duration = Duration::from_secs(60);

/// Runs the `restart` subcommand.
///
/// # Errors
///
/// [`NotRunning`] when no agent runs; otherwise a human-facing message when the
/// running agent could not be restarted.
#[cfg(unix)]
pub async fn run() -> crate::anyhow_lite::Result {
    use opengeni_agent_platform::service::ServiceScope;

    let dir = crate::config::config_dir().map_err(|e| message(format!("{e}")))?;
    let Some(holder) =
        crate::instance_lock::running_in(&dir).map_err(|e| message(e.to_string()))?
    else {
        return Err(Box::new(NotRunning));
    };
    let Some(pid) = holder.pid else {
        return Err(message(
            "opengeni-agent is running but did not record its pid; stop it and start it again to use the installed version."
                .into(),
        ));
    };
    crate::instance_lock::verify_holder(&dir, pid)
        .map_err(|reason| message(format!("did not restart opengeni-agent: {reason}")))?;
    for scope in [ServiceScope::User, ServiceScope::System] {
        if crate::service::running_pid(scope) == Some(pid) {
            let system = scope == ServiceScope::System;
            crate::service::restart(scope).map_err(|error| {
                message(if system {
                    format!("could not restart the system service ({error}); run `sudo opengeni-agent restart`.")
                } else {
                    format!("could not restart the service: {error}")
                })
            })?;
            println!("restarted the opengeni-agent service on the installed binary.");
            return Ok(());
        }
    }
    if holder.app {
        return Err(message(format!(
            "the Opengeni app runs opengeni-agent (pid {pid}); quit and reopen the app to use the installed version."
        )));
    }
    if !holder.restarts {
        return Err(message(format!(
            "opengeni-agent (pid {pid}) can't restart itself; stop it and start it again to use the installed version."
        )));
    }
    let before = holder.image;
    let target =
        nix::unistd::Pid::from_raw(i32::try_from(pid).map_err(|e| message(e.to_string()))?);
    nix::sys::signal::kill(target, crate::instance_lock::RESTART_SIGNAL).map_err(|error| {
        message(format!(
            "could not ask opengeni-agent (pid {pid}) to restart ({error}); stop it and start it again."
        ))
    })?;
    let deadline = tokio::time::Instant::now() + COME_BACK_TIMEOUT;
    while tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(250)).await;
        if let Ok(Some(now)) = crate::instance_lock::running_in(&dir) {
            if came_back(pid, before.as_deref(), &now) {
                let version = now.version.map(|v| format!(" {v}")).unwrap_or_default();
                println!("restarted opengeni-agent{version} (pid {pid}) on the installed binary.");
                return Ok(());
            }
        }
    }
    Err(message(format!(
        "asked opengeni-agent (pid {pid}) to restart, but it has not come back; check it and start it again if needed."
    )))
}

/// Windows has no signal to ask a hand-started agent with.
#[cfg(not(unix))]
pub async fn run() -> crate::anyhow_lite::Result {
    Err(message(
        "`restart` is not available on Windows; use `opengeni-agent stop` and `opengeni-agent start`.".into(),
    ))
}

/// Whether the lock now names a new image of the same process that handles the
/// restart signal again.
#[cfg(unix)]
fn came_back(pid: u32, before: Option<&str>, now: &crate::instance_lock::Holder) -> bool {
    now.pid == Some(pid) && now.restarts && now.image.is_some() && now.image.as_deref() != before
}

fn message(text: String) -> crate::anyhow_lite::BoxError {
    Box::<dyn std::error::Error + Send + Sync>::from(text)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::instance_lock::Holder;

    fn holder(pid: u32, image: Option<&str>) -> Holder {
        Holder {
            pid: Some(pid),
            restarts: true,
            image: image.map(str::to_owned),
            version: None,
            app: false,
        }
    }

    #[test]
    fn only_a_new_image_of_the_same_process_counts_as_restarted() {
        assert!(came_back(7, Some("a"), &holder(7, Some("b"))));
        // Still the old image, or one that has not handled the signal yet.
        assert!(!came_back(7, Some("a"), &holder(7, Some("a"))));
        assert!(!came_back(
            7,
            Some("a"),
            &Holder {
                pid: Some(7),
                restarts: false,
                image: None,
                version: None,
                app: false,
            }
        ));
        // Another agent took over the lock.
        assert!(!came_back(7, Some("a"), &holder(8, Some("b"))));
    }
}
