//! Replacing this process with the updated agent, and carrying running work into it.

use super::supervisor::Supervisor;
use opengeni_agent_platform::Platform;
use std::path::Path;
use tracing::info;

#[cfg(windows)]
use super::desktop_host::hosted_by_desktop_app;
#[cfg(windows)]
use super::desktop_host::HOSTED_RESTART_EXIT_CODE;
#[cfg(unix)]
use super::handover;
#[cfg(target_os = "linux")]
use super::keeper;
#[cfg(unix)]
use super::stop_requests::reconnect_signal;
#[cfg(unix)]
use super::supervisor;
use super::{anyhow_lite, boot, instance_lock, string_err, to_boxed, update};

/// Releases the single-process lock, then starts the verified successor with
/// whatever this image hands over. The guest init signals this process with
/// `SIGUSR1` whenever the host loses its connections, and an exec resets a
/// handled signal to its default, which ends the process: so the successor
/// starts with it blocked, and catches it from the start of its `main` until
/// it handles it (see [`reconnect_signal::catch_until_handled`]).
pub(super) fn exec_verified_successor<P: Platform + 'static>(
    supervisor: &Supervisor<P>,
    instance_lock: Option<instance_lock::InstanceLock>,
) -> anyhow_lite::Result {
    drop(instance_lock);
    #[cfg(unix)]
    let handover = supervisor.take_pending_handover();
    #[cfg(not(unix))]
    let handover = {
        let _ = supervisor;
        None::<()>
    };
    exec_successor_holding_reconnect(&handover)
}

/// [`restart_after_verified_update`] with `SIGUSR1` blocked across the exec
/// (see [`exec_verified_successor`]). Returns only if the exec failed, and
/// this image handles the signal again then.
pub(super) fn exec_successor_holding_reconnect(handover: &CarriedHandover) -> anyhow_lite::Result {
    #[cfg(unix)]
    let _held = reconnect_signal::Held::new().map_err(to_boxed)?;
    restart_after_verified_update(handover)
}

/// Tells the supervisor, before it serves anything, whether this start
/// followed a restart of the machine (see [`boot`]); `successor` when this
/// image continues its predecessor's commands after an in-place update.
pub(super) fn note_machine_restart<P: Platform + 'static>(
    supervisor: &Supervisor<P>,
    config_dir: Option<&Path>,
    successor: bool,
) {
    if let Some(dir) = config_dir {
        let restarted = boot::machine_restarted(dir, boot::current_boot_id().as_deref(), successor);
        if restarted {
            info!("the machine restarted since the agent before this one ran; commands this agent does not know of ended with it");
        }
        supervisor.set_machine_restarted(restarted);
    }
}

/// Continues the commands a previous agent image handed over, and readies
/// this one to hand its own over when a verified update replaces it. The
/// handover manifest lives in the config dir, so without one this image can
/// still continue what it was given but hands nothing over itself.
#[cfg(unix)]
pub(super) fn carry_on_handed_over<P: Platform + 'static>(
    mut supervisor: Supervisor<P>,
    config_dir: Option<&Path>,
    platform: &P,
    connection_instance_id: String,
) -> Supervisor<P> {
    let inherited = handover::take_inherited();
    if let Some(dir) = config_dir {
        handover::remove_stray_frames(&dir.join("spool"), inherited.as_ref());
        supervisor = supervisor
            .with_update_handover(dir.join(handover::MANIFEST_FILE), connection_instance_id);
    }
    if let Some(inherited) = inherited {
        supervisor.restore_lost_markers(inherited.lost_markers);
        supervisor.restore_reply_leases(inherited.reply_leases);
        supervisor.adopt_handed_over(platform, inherited.ops);
    }
    supervisor
}

#[cfg(unix)]
pub(super) type CarriedHandover = Option<supervisor::PendingHandover>;

#[cfg(not(unix))]
pub(super) type CarriedHandover = Option<()>;

pub(super) fn restart_after_verified_update(handover: &CarriedHandover) -> anyhow_lite::Result {
    let executable = update::installed_executable().map_err(string_err)?;
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    info!(path = %executable.display(), "starting the installed binary in this process");
    #[cfg(unix)]
    {
        use std::ffi::{CString, OsStr, OsString};
        use std::os::unix::ffi::{OsStrExt as _, OsStringExt as _};
        let c_string = |bytes: Vec<u8>| CString::new(bytes).map_err(to_boxed);
        let program = c_string(executable.as_os_str().as_bytes().to_vec())?;
        let mut command_line = vec![program.clone()];
        for arg in args {
            command_line.push(c_string(arg.into_vec())?);
        }
        let carried = handover
            .as_ref()
            .map(|handover| (OsStr::new(handover::HANDOVER_ENV), &handover.env_value));
        let mut envp = Vec::new();
        for (key, value) in std::env::vars_os() {
            if carried.is_some_and(|(name, _)| key.as_os_str() == name) {
                continue;
            }
            let mut entry = key.into_vec();
            entry.push(b'=');
            entry.extend(value.into_vec());
            envp.push(c_string(entry)?);
        }
        if let Some((name, value)) = carried {
            let mut entry = OsString::from(name).into_vec();
            entry.push(b'=');
            entry.extend(value.as_bytes());
            envp.push(c_string(entry)?);
        }
        // The successor replaces this process, so it is still the child of
        // this agent's keeper, which `main` removed from the environment.
        #[cfg(target_os = "linux")]
        if let Some((name, value)) = keeper::successor_env() {
            envp.push(c_string(format!("{name}={value}").into_bytes())?);
        }
        if let Some(handover) = handover {
            // Last step before exec: nothing else spawns from here, so only
            // the successor image inherits the carried descriptors.
            for exec in &handover.execs {
                exec.prepare_exec().map_err(to_boxed)?;
            }
        }
        // Not `std::process::Command::exec`, which clears the signal mask:
        // the successor keeps this thread's (see `exec_verified_successor`).
        let error = match nix::unistd::execve(&program, &command_line, &envp) {
            Ok(never) => match never {},
            Err(error) => error,
        };
        return Err(to_boxed(std::io::Error::from(error)));
    }
    #[cfg(windows)]
    {
        let _ = handover;
        // The desktop app supervises this process and starts the replaced file
        // itself. A detached successor would hold the instance lock outside it.
        if hosted_by_desktop_app() {
            info!("verified self-update installed; asking the desktop app to restart the agent");
            std::process::exit(HOSTED_RESTART_EXIT_CODE);
        }
        std::process::Command::new(executable)
            .args(&args)
            .spawn()
            .map_err(to_boxed)?;
        return Ok(());
    }
    #[allow(unreachable_code)]
    Err(string_err(
        "self-update restart is unsupported on this platform".to_string(),
    ))
}
