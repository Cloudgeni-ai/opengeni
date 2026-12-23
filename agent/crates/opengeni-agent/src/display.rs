//! Which display the agent offers, and the permissions macOS needs for it.

use super::cli::RunArgs;
#[cfg(unix)]
use tracing::{info, warn};

#[cfg(target_os = "macos")]
use super::desktop_host::hosted_by_desktop_app;
use super::desktop_host::screen_control_turned_off;

/// Spawns an Xvfb virtual framebuffer when `--virtual-desktop` is set on Linux,
/// returning the handle (held for the run lifetime). A spawn failure is logged but
/// non-fatal — the agent still runs, just headless (`display_unavailable`). On
/// non-Linux the flag is ignored.
#[cfg(target_os = "linux")]
pub(super) fn maybe_spawn_virtual_desktop(
    args: &RunArgs,
) -> Option<opengeni_agent_platform::virtual_desktop::VirtualXvfb> {
    if !args.virtual_desktop {
        return None;
    }
    let (w, h) = parse_geometry(&args.virtual_geometry);
    match opengeni_agent_platform::virtual_desktop::VirtualXvfb::spawn(&args.virtual_display, w, h)
    {
        Ok(xvfb) => {
            info!(display = xvfb.display(), "spawned Xvfb virtual desktop");
            Some(xvfb)
        }
        Err(e) => {
            warn!(error = %e, "failed to spawn Xvfb; running headless (desktop unavailable)");
            None
        }
    }
}

/// Non-Linux stub: a virtual framebuffer is not the macOS/Windows model (the user's
/// real GUI session is the desktop), so the flag is a no-op.
#[cfg(not(target_os = "linux"))]
pub(super) fn maybe_spawn_virtual_desktop(_args: &RunArgs) -> Option<()> {
    None
}

/// Parses a `WIDTHxHEIGHT` geometry string, defaulting to 1280x800 on a malformed
/// value.
#[cfg(target_os = "linux")]
pub(super) fn parse_geometry(geometry: &str) -> (u32, u32) {
    let mut parts = geometry.split(['x', 'X']);
    let w = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1280);
    let h = parts.next().and_then(|s| s.parse().ok()).unwrap_or(800);
    (w, h)
}

/// Probe the display offer independently of capture permission. A Mac awaiting
/// Screen Recording must still offer the user explicit screen-control consent.
pub(super) async fn probe_offers_display() -> bool {
    // Turned off in the desktop app: nothing to offer, and no grant request.
    if screen_control_turned_off() {
        return false;
    }
    ensure_macos_desktop_grants();
    probe_offers_display_with_backend(opengeni_agent_platform::resolve_desktop()).await
}

pub(super) async fn probe_offers_display_with_backend(
    desktop: Box<dyn opengeni_agent_platform::DesktopBackend>,
) -> bool {
    // X11 discovery can block; keep all platform probes off the async loop.
    tokio::task::spawn_blocking(move || desktop.can_offer_display())
        .await
        .unwrap_or(false)
}

/// macOS consent flow (feature `macos-desktop`): ensure the OS TCC grants the
/// desktop backend needs — Screen Recording (probe + capture) and Accessibility
/// (CGEvent input) — have been requested, so a display-capable Mac can actually
/// probe and advertise its display.
///
/// If either grant is missing it logs a clear human message and fires the OS
/// prompts ONCE per process (a [`std::sync::Once`] guard), then re-reads the state
/// for an informative log. A still-denied grant degrades cleanly: `probe()` keeps
/// returning `None`, so the capability stays `display_unavailable` — this NEVER
/// blocks enroll or the serve loop, and exec/fs/git remain fully available.
///
/// The grant reads + request are non-blocking, non-prompting-preflight + a single
/// prompt fire (the OS shows the dialog / the user toggles System Settings).
#[cfg(all(target_os = "macos", feature = "macos-desktop"))]
pub(super) fn ensure_macos_desktop_grants() {
    use std::sync::Once;
    static REQUESTED: Once = Once::new();

    let grants = opengeni_agent_platform::desktop_grants();
    if grants.all_granted() {
        return;
    }
    // A desktop host asks for these itself, one at a time with an explanation,
    // under its own name. Prompts from its helper would arrive unexplained.
    if hosted_by_desktop_app() {
        return;
    }
    REQUESTED.call_once(|| {
        warn!(
            screen_recording = grants.screen_recording,
            accessibility = grants.accessibility,
            input_monitoring = grants.input_monitoring,
            "this Mac needs OS permission to expose its display to Opengeni — requesting \
             Screen Recording + Accessibility + Input Monitoring. Approve the system prompt(s), \
             or open System Settings > Privacy & Security and enable all three for \
             opengeni-agent, then let it reconnect. Capture and input capabilities appear as \
             their grants become available; exec/fs/git remain available."
        );
        opengeni_agent_platform::request_desktop_grants();
    });
    let after = opengeni_agent_platform::desktop_grants();
    if !after.all_granted() {
        info!(
            screen_recording = after.screen_recording,
            accessibility = after.accessibility,
            input_monitoring = after.input_monitoring,
            "macOS desktop grants still pending; capture/input stay capability-gated until \
             enabled in System Settings (does not block exec/fs/git or enroll)"
        );
    }
}

/// No-op on every build except macOS-with-`macos-desktop`, keeping the default and
/// non-macOS binaries byte-identical (mirrors the [`maybe_spawn_virtual_desktop`]
/// cfg-stub pattern).
#[cfg(not(all(target_os = "macos", feature = "macos-desktop")))]
pub(super) fn ensure_macos_desktop_grants() {}

#[cfg(test)]
mod display_offer_tests {
    use super::probe_offers_display_with_backend;
    use opengeni_agent_platform::{CapturedFrame, DesktopBackend, NoDesktop, PlatformResult};
    use opengeni_agent_proto::v1;

    struct DisplayAwaitingPermission;

    #[async_trait::async_trait]
    impl DesktopBackend for DisplayAwaitingPermission {
        fn probe(&self) -> Option<v1::Display> {
            None
        }

        fn can_offer_display(&self) -> bool {
            true
        }

        async fn capture(&self) -> PlatformResult<CapturedFrame> {
            panic!("enrollment must not capture the screen")
        }

        async fn inject(&self, _: &v1::DesktopInput) -> PlatformResult<()> {
            panic!("enrollment must not inject input")
        }
    }

    #[tokio::test]
    async fn pending_capture_permission_does_not_hide_control_consent() {
        let desktop = Box::new(DisplayAwaitingPermission);
        assert!(desktop.probe().is_none());
        assert!(probe_offers_display_with_backend(desktop).await);
    }

    #[tokio::test]
    async fn headless_enrollment_still_does_not_offer_screen_control() {
        assert!(!probe_offers_display_with_backend(Box::new(NoDesktop)).await);
    }
}
