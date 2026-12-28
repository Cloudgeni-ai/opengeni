//! Running inside the desktop app: what the app turns on, and the browser host it registers.

use std::path::Path;
use tracing::{info, warn};

use super::{browser_bridge, cli, update};

/// Set by a desktop app that runs this agent as its own helper process. The app
/// owns the operating-system permission prompts and restarts the agent itself.
pub(super) const DESKTOP_HOST_ENV: &str = "OPENGENI_AGENT_HOST";

/// Set to `off` by a desktop app whose people don't use the attached-browser
/// Chrome extension.
pub(super) const DESKTOP_BROWSER_EXTENSION_ENV: &str = "OPENGENI_AGENT_BROWSER_EXTENSION";

/// Set to `off` by a desktop app whose person turned screen control off there.
/// The agent then never sees or controls the screen, whatever the connection's
/// consent says, until the app starts it without the setting.
pub(super) const DESKTOP_SCREEN_CONTROL_ENV: &str = "OPENGENI_AGENT_SCREEN_CONTROL";

/// What agents and the person see instead of this computer's screen.
pub(super) const SCREEN_CONTROL_OFF_REASON: &str =
    "Screen control is turned off on this computer. Its owner can turn it on in the Opengeni app's settings, under Computer use.";

#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
pub(super) fn request_permission(permission: cli::PermissionRequest) {
    use opengeni_agent_platform::DesktopPermission;
    opengeni_agent_platform::request_desktop_permission(match permission {
        cli::PermissionRequest::ScreenRecording => DesktopPermission::ScreenRecording,
        cli::PermissionRequest::Accessibility => DesktopPermission::Accessibility,
        cli::PermissionRequest::InputMonitoring => DesktopPermission::InputMonitoring,
    });
}

#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
pub(super) fn request_permission(_permission: cli::PermissionRequest) {}

/// The exit status that asks a desktop host to start the (updated) agent again.
#[cfg(windows)]
pub(super) const HOSTED_RESTART_EXIT_CODE: i32 = 75;

pub(super) fn hosted_by_desktop_app() -> bool {
    hosted_by_desktop_app_value(std::env::var_os(DESKTOP_HOST_ENV).as_deref())
}

pub(super) fn hosted_by_desktop_app_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| value == "desktop-app")
}

pub(super) fn hosted_browser_extension_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_none_or(|value| value != "off")
}

pub(super) fn screen_control_turned_off() -> bool {
    screen_control_turned_off_value(std::env::var_os(DESKTOP_SCREEN_CONTROL_ENV).as_deref())
}

pub(super) fn screen_control_turned_off_value(value: Option<&std::ffi::OsStr>) -> bool {
    value.is_some_and(|value| value == "off")
}

/// Removes a bridge registration an earlier run of this agent wrote, so the
/// extension reaches the computer's other agent again.
pub(super) fn release_hosted_native_host() {
    let (Ok(binary), Some(home)) = (
        update::installed_executable(),
        browser_bridge::native_host_home(),
    ) else {
        return;
    };
    match browser_bridge::remove_native_host_manifests_for(binary, &home) {
        Ok(removed) => {
            for manifest in removed {
                info!(path = %manifest.display(), "removed this agent's Chrome Native Messaging host");
            }
        }
        Err(error) => warn!(%error, "could not remove this agent's attached-browser bridge"),
    }
}

pub(super) fn register_hosted_native_host(config_dir: &Path) {
    let binary = match update::installed_executable() {
        Ok(binary) => binary,
        Err(error) => {
            warn!(%error, "could not resolve this agent's path for the attached-browser bridge");
            return;
        }
    };
    let Some(home) = browser_bridge::native_host_home() else {
        warn!("no home directory; the attached-browser bridge is not registered");
        return;
    };
    match browser_bridge::install_native_host_manifests(
        binary,
        &home,
        &browser_bridge::extension_ids_from_env(),
        Some(config_dir),
    ) {
        Ok(manifests) => {
            for manifest in manifests {
                info!(path = %manifest.display(), "registered Chrome Native Messaging host");
            }
        }
        Err(error) => warn!(%error, "could not register the attached-browser bridge"),
    }
}

#[cfg(test)]
mod desktop_host_tests {
    use super::{
        hosted_browser_extension_value, hosted_by_desktop_app_value,
        screen_control_turned_off_value,
    };
    use std::ffi::OsStr;

    #[test]
    fn only_the_exact_desktop_app_value_marks_a_hosted_agent() {
        assert!(hosted_by_desktop_app_value(Some(OsStr::new("desktop-app"))));
        assert!(!hosted_by_desktop_app_value(None));
        assert!(!hosted_by_desktop_app_value(Some(OsStr::new(""))));
        assert!(!hosted_by_desktop_app_value(Some(OsStr::new("1"))));
    }

    #[test]
    fn a_desktop_app_turns_the_browser_extension_bridge_off_explicitly() {
        assert!(hosted_browser_extension_value(None));
        assert!(hosted_browser_extension_value(Some(OsStr::new("on"))));
        assert!(!hosted_browser_extension_value(Some(OsStr::new("off"))));
    }

    #[test]
    fn only_an_explicit_off_turns_screen_control_off() {
        assert!(!screen_control_turned_off_value(None));
        assert!(!screen_control_turned_off_value(Some(OsStr::new(""))));
        assert!(!screen_control_turned_off_value(Some(OsStr::new("on"))));
        assert!(screen_control_turned_off_value(Some(OsStr::new("off"))));
    }
}
