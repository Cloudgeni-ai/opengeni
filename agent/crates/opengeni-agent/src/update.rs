//! The `update` subcommand — check for and apply a signed self-update.
//!
//! Thin binary-side glue over [`opengeni_agent_update`]: resolve the channel +
//! base URL (from the enrolled credentials, overridable by flags/env), run the
//! verified [`check_update`](opengeni_agent_update::check_update), and on `--check`
//! just report; otherwise apply the verified bytes to the RUNNING executable
//! (atomic swap, incl. the Windows rename-self-aside) and ask for a restart.
//!
//! The actual download + minisign/sha256 verify + version gating + atomic swap +
//! rollback all live in `opengeni-agent-update` (cargo-unit-tested there); this
//! module only wires the config and prints the outcome.

use std::collections::BTreeSet;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use opengeni_agent_update::{
    check_update_manifest, finalize_update, HttpSource, ManifestCheckOutcome, UpdateConfig,
    UpdateError, UpdateResult,
};
use semver::Version;
use tracing::{info, warn};

use crate::cli::UpdateArgs;
use crate::config::{self, StoredConnection};
use crate::enrollment::InstallIdentity;
use crate::DEFAULT_API_URL;

/// Public fallback used only before the machine has any enrolled deployment.
const DEFAULT_BASE_URL: &str = DEFAULT_API_URL;
// Linux current_exe follows the running inode. After replacement it can return
// a deleted path; retain the install identity for retries and successor exec.
static INSTALLED_EXECUTABLE: OnceLock<Result<PathBuf, String>> = OnceLock::new();

/// Serialises this process's app-update cleanup with its own app updates. Both
/// take the app's update lock, which refuses a second holder rather than
/// waiting, so without this an update arriving while the start-up cleanup
/// runs would fail as "already running".
#[cfg(target_os = "macos")]
static APP_UPDATE_HOUSEKEEPING: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Removes the copies earlier app updates left beside the installed app, in
/// the background, when this agent runs from an app bundle (macOS). Only the
/// agent holding the instance lock calls this. It takes the app's update lock,
/// so it never touches a copy an update in progress could still need, and it
/// never removes the only good copy (see `opengeni_agent_update`).
pub fn clean_app_update_leftovers_in_background() -> Option<std::thread::JoinHandle<()>> {
    #[cfg(target_os = "macos")]
    {
        let install_path = installed_executable().ok()?;
        opengeni_agent_update::app_bundle_root(install_path)?;
        Some(std::thread::spawn(move || {
            let _serial = APP_UPDATE_HOUSEKEEPING
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            match opengeni_agent_update::clean_app_update_leftovers(install_path) {
                Ok(Some(_)) => {}
                Ok(None) => info!("an app update is running; it removes earlier copies itself"),
                Err(error) => warn!(%error, "could not check for copies earlier app updates left"),
            }
        }))
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// Stable install pathname captured before any running-inode replacement.
pub fn installed_executable() -> Result<&'static Path, String> {
    INSTALLED_EXECUTABLE
        .get_or_init(|| {
            let path =
                std::env::current_exe().map_err(|_| "installed_binary_unavailable".to_string())?;
            // _NSGetExecutablePath can return the launch symlink on macOS.
            // Resolve it BEFORE selecting an artifact or replacing anything;
            // otherwise a bundle alias becomes a standalone executable.
            #[cfg(target_os = "macos")]
            let path = resolve_macos_install_path(&path)
                .map_err(|_| "installed_binary_unavailable".to_string())?;
            Ok(path)
        })
        .as_deref()
        .map_err(Clone::clone)
}

/// An MSIX package owns its installed files. A process can inherit package
/// identity while running a standalone executable outside that directory.
#[cfg(any(windows, test))]
fn package_owns_binary(root: Option<&Path>, binary: &Path) -> bool {
    root.is_some_and(|root| crate::packaged_native_host::package_relative(root, binary).is_some())
}

pub(crate) fn app_manages_update() -> bool {
    #[cfg(windows)]
    {
        installed_executable().is_ok_and(|binary| {
            package_owns_binary(
                opengeni_agent_windows_ffi::current_package_path().as_deref(),
                binary,
            )
        })
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn resolve_macos_install_path(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize()
}

fn apply_verified_update(
    pending: &opengeni_agent_update::PendingUpdate,
    install_path: &Path,
) -> UpdateResult<PathBuf> {
    // Unix permits replacing the running file using the captured pathname.
    // Windows still needs self-replace's running-image lock handling.
    // On every platform the candidate passes its startup check, staged beside
    // the install, before it replaces it, and again once installed: a binary
    // this machine cannot start (a missing DLL on Windows) is never swapped in.
    let preflight = |staged: &Path| verify_installed_binary(staged, &pending.version);
    #[cfg(unix)]
    {
        pending.apply_running_at(install_path, preflight)
    }
    #[cfg(not(unix))]
    {
        let _ = install_path;
        pending.apply_running(preflight)
    }
}

fn select_install_target(config: &mut UpdateConfig, install_path: &Path) {
    #[cfg(target_os = "macos")]
    if opengeni_agent_update::app_bundle_root(install_path).is_some() {
        config.target = opengeni_agent_update::APP_BUNDLE_TARGET.to_string();
    }
    let _ = (config, install_path);
}

const COMPLETED_UPDATE_RECEIPT_FILE: &str = "completed-update.json";

/// Non-secret durable proof that the exact control-plane operation installed a
/// signed artifact and passed its startup preflight. The successor repeats this
/// in Hello until a later successful update atomically replaces the receipt.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct CompletedUpdateReceipt {
    pub operation_id: String,
    pub target_version: String,
    pub binary_sha256: String,
}

/// Read and validate the most recent completed managed-update proof.
pub fn load_completed_update_receipt() -> Result<Option<CompletedUpdateReceipt>, String> {
    let dir = config::config_dir().map_err(|_| "config_dir_unavailable".to_string())?;
    load_completed_update_receipt_at(&dir)
}

fn load_completed_update_receipt_at(
    dir: &std::path::Path,
) -> Result<Option<CompletedUpdateReceipt>, String> {
    let path = dir.join(COMPLETED_UPDATE_RECEIPT_FILE);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("update_receipt_read_failed".to_string()),
    };
    let receipt: CompletedUpdateReceipt =
        serde_json::from_slice(&bytes).map_err(|_| "update_receipt_invalid".to_string())?;
    validate_completed_update_receipt(&receipt)?;
    Ok(Some(receipt))
}

fn validate_completed_update_receipt(receipt: &CompletedUpdateReceipt) -> Result<(), String> {
    if uuid::Uuid::parse_str(&receipt.operation_id).is_err()
        || Version::parse(&receipt.target_version).is_err()
        || receipt.binary_sha256.len() != 64
        || !receipt
            .binary_sha256
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err("update_receipt_invalid".to_string());
    }
    Ok(())
}

fn persist_completed_update_receipt(receipt: &CompletedUpdateReceipt) -> Result<(), String> {
    let dir = config::config_dir().map_err(|_| "config_dir_unavailable".to_string())?;
    persist_completed_update_receipt_at(&dir, receipt)
}

fn persist_completed_update_receipt_at(
    dir: &std::path::Path,
    receipt: &CompletedUpdateReceipt,
) -> Result<(), String> {
    validate_completed_update_receipt(receipt)?;
    std::fs::create_dir_all(dir).map_err(|_| "update_receipt_persist_failed".to_string())?;
    let path = dir.join(COMPLETED_UPDATE_RECEIPT_FILE);
    let temporary = dir.join(format!(
        ".{COMPLETED_UPDATE_RECEIPT_FILE}.{}.{}",
        std::process::id(),
        uuid::Uuid::new_v4()
    ));
    let body = serde_json::to_vec(receipt).map_err(|_| "update_receipt_invalid".to_string())?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|_| "update_receipt_persist_failed".to_string())?;
    if file
        .write_all(&body)
        .and_then(|()| file.sync_all())
        .is_err()
    {
        drop(file);
        let _ = std::fs::remove_file(&temporary);
        return Err("update_receipt_persist_failed".to_string());
    }
    drop(file);
    if let Err(error) = std::fs::rename(&temporary, &path) {
        #[cfg(windows)]
        if matches!(
            error.kind(),
            std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::PermissionDenied
        ) && path.exists()
        {
            std::fs::remove_file(&path)
                .and_then(|()| std::fs::rename(&temporary, &path))
                .map_err(|_| "update_receipt_persist_failed".to_string())?;
            return Ok(());
        }
        let _ = error;
        let _ = std::fs::remove_file(&temporary);
        return Err("update_receipt_persist_failed".to_string());
    }
    Ok(())
}

/// Runs the `update` subcommand.
///
/// # Errors
///
/// Returns a human-facing error string on any fetch/verify/apply failure.
pub fn run(args: &UpdateArgs) -> Result<(), String> {
    if app_manages_update() {
        let reason = "This agent is part of a Windows app. Update the app to update the agent.";
        if args.check {
            println!("{reason}");
            return Ok(());
        }
        return Err(reason.to_string());
    }
    run_standalone_update(args)
}

fn run_standalone_update(args: &UpdateArgs) -> Result<(), String> {
    let install_path = installed_executable()?;
    let connections =
        config::load_connections().map_err(|e| format!("could not load connections: {e}"))?;

    // The binary is process-global, so update policy is process-global too. Never
    // silently let whichever connection sorts first choose the channel for every
    // deployment. Matching channels compose naturally; a mixed setup requires an
    // explicit operator choice.
    let channel = resolve_channel(args.channel.as_deref(), &connections)?;
    // Staged rollout cohorting must be stable for the physical install, not tied
    // to an arbitrary workspace agent id. Every enrollment already shares this
    // durable keypair, including across independent Opengeni deployments.
    let install_identity = InstallIdentity::load_or_generate(
        &config::config_dir().map_err(|e| format!("could not resolve config dir: {e}"))?,
    )
    .map_err(|e| format!("could not load install identity: {e}"))?;
    let agent_id = install_identity.public_key_base64();
    let current_version = env!("CARGO_PKG_VERSION");
    let bases = resolve_update_bases(args.base_url.as_deref(), &connections);
    let source = HttpSource::new().map_err(|e| format!("update http source: {e}"))?;
    let mut best: Option<(String, opengeni_agent_update::PendingUpdatePlan)> = None;
    let mut current_reasons = Vec::new();
    let mut failures = Vec::new();

    for base_url in &bases {
        let mut config = UpdateConfig::new(base_url, &channel, &agent_id, current_version);
        select_install_target(&mut config, install_path);
        info!(
            version = current_version,
            channel = %config.channel,
            update_origin = %base_url,
            "checking a deployment for a self-update"
        );
        match check_update_manifest(&source, &config) {
            Ok(ManifestCheckOutcome::Available(plan)) => {
                let candidate = Version::parse(&plan.version)
                    .map_err(|error| format!("verified update has invalid version: {error}"))?;
                let replace = best.as_ref().is_none_or(|(_, current)| {
                    Version::parse(&current.version).is_ok_and(|version| candidate > version)
                });
                if replace {
                    best = Some((base_url.clone(), plan));
                }
            }
            Ok(ManifestCheckOutcome::UpToDate(reason)) => {
                current_reasons.push(format!("{base_url}: {reason}"));
            }
            Err(error) => failures.push(format!("{base_url}: {error}")),
        }
    }

    let Some((selected_origin, plan)) = best else {
        if !current_reasons.is_empty() {
            println!("opengeni-agent is up to date ({current_version}).");
            if !failures.is_empty() {
                warn!(failures = ?failures, "some enrolled deployments could not serve an update manifest");
            }
            return Ok(());
        }
        return Err(format!(
            "update check failed for every configured deployment: {}",
            failures.join("; ")
        ));
    };

    if !failures.is_empty() {
        eprintln!(
            "warning: could not check every enrolled deployment: {}",
            failures.join("; ")
        );
    }

    println!(
        "a verified update is available from {selected_origin}: {current_version} -> {} ({} bytes).",
        plan.version,
        plan.expected_size()
    );
    if args.check {
        println!("(--check) not applying. Run `opengeni-agent update` to install it.");
        return Ok(());
    }
    let pending = plan
        .download(&source)
        .map_err(|error| format!("failed to download the selected update: {error}"))?;
    #[cfg(target_os = "macos")]
    if opengeni_agent_update::app_bundle_root(install_path).is_some() {
        pending
            .apply_app_bundle(install_path, |_| Ok(()))
            .map_err(|error| format!("signed application update failed: {error}"))?;
        println!(
            "complete signed application updated to v{}; restart Opengeni Runner to activate it",
            pending.version
        );
        return Ok(());
    }
    apply_verified_update(&pending, install_path)
        .map_err(|e| format!("failed to apply the update: {e}"))?;
    finalize_update(
        install_path,
        verify_installed_binary(install_path, &pending.version),
    )
    .map_err(|error| {
        format!("new binary failed its startup preflight and was rolled back: {error}")
    })?;
    info!(version = %pending.version, "update applied and startup preflight passed; prior binary removed");
    println!(
        "update applied and verified (v{}). Restart Opengeni Runner to activate it.",
        pending.version
    );
    Ok(())
}

/// Result of an explicitly requested control-plane update. The digest is the
/// installed executable sha256 and is echoed in progress (for a macOS app this
/// differs from the signed manifest's ZIP digest);
/// the control plane requires the successor Hello to report it before success.
#[derive(Debug, Clone)]
pub struct ManagedUpdateResult {
    /// Lowercase executable sha256 authenticated by the signed release artifact.
    pub expected_sha256: String,
}

/// The update check for one control-plane request. This path exists only after
/// an authorized human/control-plane request. Manual opt-in may cross a staged
/// rollout boundary and may re-pin the same version after a failed/rolled-back
/// attempt; signature, digest, target, monotonic-version, atomic-apply,
/// health-gate, and rollback checks remain.
fn managed_update_config(
    base_url: &str,
    channel: &str,
    agent_id: String,
    target_version: &str,
    install_path: &Path,
) -> UpdateConfig {
    let mut config = UpdateConfig::new(
        base_url.trim_end_matches('/'),
        channel,
        agent_id,
        env!("CARGO_PKG_VERSION"),
    );
    select_install_target(&mut config, install_path);
    config.allow_staged_rollout_opt_in = true;
    config.allow_same_version = true;
    // The request names its exact release. The channel pointer can still name
    // the previous release while the control plane rolls out, so read that
    // release's own signed manifest.
    config.pinned_version = Some(target_version.to_string());
    config
}

#[derive(Debug, Clone, Copy)]
pub enum ManagedUpdatePhase {
    Downloading,
    Verifying,
    Applying,
}

/// One exact signed release, downloaded and verified but not yet installed.
/// Preparing touches nothing on the machine, so it runs while the agent keeps
/// accepting work; only [`apply_prepared`] needs the host quiet.
#[derive(Debug)]
pub struct PreparedManagedUpdate {
    operation_id: String,
    install_path: &'static Path,
    expected_sha256: String,
    pending: opengeni_agent_update::PendingUpdate,
}

/// Fetches one exact signed release from one deployment origin and verifies it.
/// This is the same updater as the local CLI, narrowed by the control-plane
/// request: the signed manifest must offer exactly `target_version`, and the
/// artifact must pass minisign + sha256 before it is returned.
pub fn prepare_managed(
    operation_id: &str,
    base_url: &str,
    channel: &str,
    target_version: &str,
    mut progress: impl FnMut(ManagedUpdatePhase),
) -> Result<PreparedManagedUpdate, String> {
    let install_path = installed_executable()?;
    if uuid::Uuid::parse_str(operation_id).is_err() {
        return Err("invalid_update_operation".to_string());
    }
    if !matches!(channel, "stable" | "beta") {
        return Err("unsupported_update_channel".to_string());
    }
    Version::parse(target_version).map_err(|_| "invalid_target_version".to_string())?;
    let install_identity = InstallIdentity::load_or_generate(
        &config::config_dir().map_err(|_| "config_dir_unavailable".to_string())?,
    )
    .map_err(|_| "install_identity_unavailable".to_string())?;
    let source = HttpSource::new().map_err(|_| "update_transport_unavailable".to_string())?;
    let config = managed_update_config(
        base_url,
        channel,
        install_identity.public_key_base64(),
        target_version,
        install_path,
    );
    let plan = match check_update_manifest(&source, &config) {
        Ok(ManifestCheckOutcome::Available(plan)) => plan,
        Ok(ManifestCheckOutcome::UpToDate(_)) => return Err("target_not_offered".to_string()),
        Err(error) => {
            return Err(managed_fetch_failure(
                operation_id,
                target_version,
                "manifest",
                &error,
            ));
        }
    };
    if plan.version != target_version {
        return Err("target_manifest_mismatch".to_string());
    }
    let expected_sha256 = plan.expected_sha256().to_string();
    progress(ManagedUpdatePhase::Downloading);
    let pending = plan
        .download(&source)
        .map_err(|error| managed_fetch_failure(operation_id, target_version, "artifact", &error))?;
    progress(ManagedUpdatePhase::Verifying);
    Ok(PreparedManagedUpdate {
        operation_id: operation_id.to_string(),
        install_path,
        expected_sha256,
        pending,
    })
}

/// Installs a prepared release: atomic swap, startup health gate, durable
/// receipt and rollback, unchanged from the local CLI.
pub fn apply_prepared(
    prepared: PreparedManagedUpdate,
    mut progress: impl FnMut(ManagedUpdatePhase),
) -> Result<ManagedUpdateResult, String> {
    let PreparedManagedUpdate {
        operation_id,
        install_path,
        expected_sha256,
        pending,
    } = prepared;
    let operation_id = operation_id.as_str();
    progress(ManagedUpdatePhase::Applying);
    #[cfg(target_os = "macos")]
    if opengeni_agent_update::app_bundle_root(install_path).is_some() {
        let _serial = APP_UPDATE_HOUSEKEEPING
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let expected_sha256 = pending
            .apply_app_bundle(install_path, |binary_sha256| {
                persist_completed_update_receipt(&CompletedUpdateReceipt {
                    operation_id: operation_id.to_string(),
                    target_version: pending.version.clone(),
                    binary_sha256: binary_sha256.to_string(),
                })
                .map_err(UpdateError::HealthCheck)
            })
            .map_err(|error| {
                warn!(%error, "complete signed application update failed");
                match error {
                    UpdateError::AppRolledBack(_) => "signed_app_update_failed_rolled_back",
                    // Earlier copies could not be removed, so this attempt did
                    // not stage another one. Nothing was changed.
                    UpdateError::AppCleanup(_) => "signed_app_cleanup_failed",
                    _ => "signed_app_update_failed",
                }
                .to_string()
            })?;
        return Ok(ManagedUpdateResult { expected_sha256 });
    }
    apply_verified_update(&pending, install_path).map_err(|_| "atomic_apply_failed".to_string())?;
    let health = verify_installed_binary(install_path, &pending.version);
    if let Err(error) = health {
        finalize_update(install_path, Err(error))
            .map_err(|_| "startup_preflight_failed_rolled_back".to_string())?;
    }
    let receipt = CompletedUpdateReceipt {
        operation_id: operation_id.to_string(),
        target_version: pending.version.clone(),
        binary_sha256: expected_sha256.clone(),
    };
    if let Err(error_code) = persist_completed_update_receipt(&receipt) {
        finalize_update(
            install_path,
            Err(UpdateError::HealthCheck(error_code.clone())),
        )
        .map_err(|_| "update_receipt_persist_failed_rolled_back".to_string())?;
    }
    // Once the new binary and its durable receipt are verified, failure to
    // delete the rollback backup is cleanup debt—not a failed installation.
    if let Err(error) = finalize_update(install_path, Ok(())) {
        warn!(%error, "verified update is live; stale rollback backup cleanup failed");
    }
    Ok(ManagedUpdateResult { expected_sha256 })
}

fn managed_fetch_failure(
    operation_id: &str,
    target_version: &str,
    stage: &str,
    error: &UpdateError,
) -> String {
    let (suffix, failure_kind) = match error {
        UpdateError::Download { .. } if error.is_download_timeout() => {
            ("download_timeout", "timeout")
        }
        UpdateError::Download { .. } => ("download_failed", "transport"),
        UpdateError::Signature(_) => ("verification_failed", "signature"),
        UpdateError::Checksum { .. } => ("verification_failed", "checksum"),
        _ => ("verification_failed", "manifest_or_target"),
    };
    let error_code = format!("{stage}_{suffix}");
    // Progress error_code is an open string on the existing wire contract. Keep
    // verification codes stable, and never log release URLs that may be signed.
    warn!(operation_id, target_version, stage, %error_code, failure_kind,
        "managed update fetch or verification failed; installed agent unchanged");
    error_code
}

/// Executes the binary at `install_path` through the smallest stable startup
/// surface: the candidate staged beside the install before it replaces it,
/// then the newly-swapped binary. If the loader, executable bit, CLI
/// wiring, or embedded version is wrong, the updater leaves or rolls back the
/// install before reporting success.
fn verify_installed_binary(install_path: &std::path::Path, version: &str) -> UpdateResult<()> {
    let output = std::process::Command::new(install_path)
        .arg("--version")
        .stdin(opengeni_agent_platform::discarded_stdio())
        .output()
        .map_err(|source| UpdateError::Io {
            path: install_path.display().to_string(),
            source,
        })?;
    let actual = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let expected = format!("opengeni-agent {version}");
    if output.status.success() && actual == expected {
        Ok(())
    } else {
        Err(UpdateError::HealthCheck(format!(
            "expected {expected:?}, got status {} and stdout {actual:?}",
            output.status
        )))
    }
}

/// Explicit overrides are singular. Otherwise every distinct enrolled deployment
/// is a candidate source; the pinned signing key, not the deployment, decides
/// which manifest/artifact is trusted.
fn resolve_update_bases(explicit: Option<&str>, connections: &[StoredConnection]) -> Vec<String> {
    if let Some(base) = explicit {
        return vec![base.trim_end_matches('/').to_string()];
    }
    let bases: BTreeSet<_> = connections
        .iter()
        .map(|connection| connection.api_url.trim_end_matches('/').to_string())
        .collect();
    if bases.is_empty() {
        vec![DEFAULT_BASE_URL.to_string()]
    } else {
        bases.into_iter().collect()
    }
}

fn resolve_channel(
    explicit: Option<&str>,
    connections: &[StoredConnection],
) -> Result<String, String> {
    if let Some(channel) = explicit {
        return Ok(channel.to_string());
    }
    let channels: BTreeSet<_> = connections
        .iter()
        .map(|connection| connection.credentials.update_channel.as_str())
        .collect();
    match channels.len() {
        0 => Ok("stable".to_string()),
        1 => Ok(channels.into_iter().next().expect("one channel").to_string()),
        _ => Err(format!(
            "configured connections use multiple update channels ({}); pass --channel stable or --channel beta explicitly",
            channels.into_iter().collect::<Vec<_>>().join(", ")
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::StoredCredentials;

    #[test]
    fn only_an_executable_inside_its_windows_package_updates_with_the_app() {
        let root = Path::new(r"C:\Apps\Example_1");
        let bundled = Path::new(r"\\?\C:\APPS\Example_1\resources\agent.exe");
        assert!(package_owns_binary(Some(root), bundled));
        assert!(!package_owns_binary(None, bundled));
        for outside in [r"C:\Apps\Example_10\agent.exe", r"C:\Tools\agent.exe"] {
            assert!(!package_owns_binary(Some(root), Path::new(outside)));
        }
    }

    #[test]
    fn managed_fetch_failures_distinguish_transport_timeout_and_verification() {
        for stage in ["manifest", "artifact"] {
            for (error, suffix) in [
                (
                    UpdateError::Download {
                        url: "https://example.test/artifact?token=not-for-logs".to_string(),
                        source: Box::new(std::io::Error::from(std::io::ErrorKind::TimedOut)),
                    },
                    "download_timeout",
                ),
                (
                    UpdateError::Download {
                        url: "https://example.test/artifact".to_string(),
                        source: Box::new(std::io::Error::from(std::io::ErrorKind::ConnectionReset)),
                    },
                    "download_failed",
                ),
                (
                    UpdateError::Signature("bad signature".to_string()),
                    "verification_failed",
                ),
                (
                    UpdateError::Checksum {
                        expected: "a".to_string(),
                        actual: "b".to_string(),
                    },
                    "verification_failed",
                ),
            ] {
                assert_eq!(
                    managed_fetch_failure("operation", "1.0.0", stage, &error),
                    format!("{stage}_{suffix}")
                );
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn macos_install_alias_resolves_before_artifact_selection_and_replacement() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir().unwrap();
        let executable = dir
            .path()
            .join("OpenGeni Agent.app/Contents/MacOS/opengeni-agent");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::write(&executable, "sealed original").unwrap();
        let alias = dir.path().join("agent");
        symlink(&executable, &alias).unwrap();
        let resolved = resolve_macos_install_path(&alias).unwrap();
        assert_eq!(resolved, executable.canonicalize().unwrap());
        assert!(std::fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink());
        #[cfg(target_os = "macos")]
        {
            let mut config = UpdateConfig::new("https://example.com", "stable", "agent", "0.1.0");
            select_install_target(&mut config, &resolved);
            assert_eq!(config.target, opengeni_agent_update::APP_BUNDLE_TARGET);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn running_through_an_app_symlink_captures_the_bundle_executable() {
        const PROBE: &str = "OPENGENI_TEST_APP_ALIAS";
        if let Some(expected) = std::env::var_os(PROBE) {
            let installed = installed_executable().unwrap();
            assert_eq!(installed, Path::new(&expected));
            let mut config = UpdateConfig::new("https://example.com", "stable", "agent", "0.1.0");
            select_install_target(&mut config, installed);
            assert_eq!(config.target, opengeni_agent_update::APP_BUNDLE_TARGET);
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let executable = dir
            .path()
            .join("OpenGeni Agent.app/Contents/MacOS/opengeni-agent");
        std::fs::create_dir_all(executable.parent().unwrap()).unwrap();
        std::fs::copy(std::env::current_exe().unwrap(), &executable).unwrap();
        let alias = dir.path().join("agent");
        std::os::unix::fs::symlink(&executable, &alias).unwrap();
        let output = std::process::Command::new(&alias)
            .args([
                "--exact",
                "update::tests::running_through_an_app_symlink_captures_the_bundle_executable",
                "--nocapture",
            ])
            .env(PROBE, executable.canonicalize().unwrap())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(std::fs::symlink_metadata(&alias)
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn app_and_standalone_installations_select_distinct_signed_artifacts() {
        let mut config = UpdateConfig::new("https://example.com", "stable", "agent", "0.1.28");
        select_install_target(
            &mut config,
            Path::new("/Applications/OpenGeni Agent.app/Contents/MacOS/opengeni-agent"),
        );
        assert_eq!(config.target, "universal-apple-darwin-app");
        let mut standalone = UpdateConfig::new("https://example.com", "stable", "agent", "0.1.28");
        select_install_target(&mut standalone, Path::new("/usr/local/bin/opengeni-agent"));
        assert_eq!(standalone.target, "universal-apple-darwin");
    }

    #[test]
    fn a_managed_update_reads_the_requested_release_manifest() {
        let config = managed_update_config(
            "https://example.com/",
            "stable",
            "agent".to_string(),
            "0.1.110",
            Path::new("/usr/local/bin/opengeni-agent"),
        );
        assert_eq!(config.pinned_version.as_deref(), Some("0.1.110"));
        assert_eq!(config.base_url, "https://example.com");
        assert!(config.allow_staged_rollout_opt_in);
        assert!(config.allow_same_version);
    }

    fn connection(channel: &str) -> StoredConnection {
        StoredConnection::new(
            "https://example.com",
            StoredCredentials {
                agent_id: "agent".to_string(),
                workspace_id: channel.to_string(),
                nats_bearer: "secret".to_string(),
                nats_urls: Vec::new(),
                relay_url: String::new(),
                relay_token: String::new(),
                update_pubkey: String::new(),
                control_verification_keys: Vec::new(),
                consented_whole_machine: true,
                consented_screen_control: false,
                update_channel: channel.to_string(),
                resume_token: String::new(),
                last_known_epoch: 0,
            },
        )
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn successor_exec_uses_install_path_after_replacement_and_rollback() {
        const CHILD_DIR: &str = "OPENGENI_TEST_UPDATE_SUCCESSOR_DIR";
        if let Some(directory) = std::env::var_os(CHILD_DIR) {
            let directory = PathBuf::from(directory);
            let installed = directory.join("agent");
            let marker = directory.join("ready-for-successor");
            if marker.exists() {
                assert_eq!(std::env::current_exe().unwrap(), installed);
                assert_eq!(installed_executable().unwrap(), installed);
                return;
            }
            let captured = installed_executable().unwrap();
            assert_eq!(captured, installed);
            let bytes = std::fs::read(captured).unwrap();
            opengeni_agent_update::replace_running_exe_at(captured, &bytes, |_| Ok(())).unwrap();
            assert_ne!(std::env::current_exe().unwrap(), captured);
            opengeni_agent_update::rollback(captured).unwrap();
            // Rollback restores a copied binary; our running inode remains deleted.
            assert_ne!(std::env::current_exe().unwrap(), captured);
            // Retry must continue using the same canonical install identity.
            assert_eq!(installed_executable().unwrap(), installed);
            opengeni_agent_update::replace_running_exe_at(
                installed_executable().unwrap(),
                &bytes,
                |_| Ok(()),
            )
            .unwrap();
            opengeni_agent_update::finalize_update(captured, Ok(())).unwrap();
            assert_ne!(std::env::current_exe().unwrap(), captured);
            assert_eq!(installed_executable().unwrap(), installed);
            std::fs::write(&marker, b"ready").unwrap();
            crate::restart_after_verified_update(&None).expect("successor exec");
            panic!("successful Unix exec never returns");
        }
        let directory = tempfile::tempdir().unwrap();
        let installed = directory.path().join("agent");
        std::fs::copy(std::env::current_exe().unwrap(), &installed).unwrap();
        let output = std::process::Command::new(&installed)
            .args([
                "--exact",
                "update::tests::successor_exec_uses_install_path_after_replacement_and_rollback",
                "--nocapture",
            ])
            .env(CHILD_DIR, directory.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(directory.path().join("ready-for-successor").exists());
    }

    /// The guest init signals the agent's process to reconnect whenever its
    /// host loses the link, and may do so while a verified successor image is
    /// still starting, before it handles the signal: the successor reconnects
    /// at once then, rather than ending, with every command it carries. Nor
    /// do the threads it starts, or the commands they run, keep the signal
    /// blocked as it was across the exec: a program the user runs that waits
    /// for it receives it.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_reconnect_signal_during_the_exec_reconnects_the_successor() {
        use nix::sys::signal::{kill, Signal};
        const CHILD_DIR: &str = "OPENGENI_TEST_RECONNECT_SUCCESSOR_DIR";
        /// Whether a process that ran `cat /proc/self/status`, in `status`,
        /// had `SIGUSR1` blocked.
        fn blocks_usr1(status: &[u8]) -> bool {
            let status = String::from_utf8_lossy(status);
            let mask = status
                .lines()
                .find_map(|line| line.strip_prefix("SigBlk:"))
                .expect("a signal mask");
            let mask = u64::from_str_radix(mask.trim(), 16).unwrap();
            mask & (1 << (Signal::SIGUSR1 as u64 - 1)) != 0
        }
        if let Some(directory) = std::env::var_os(CHILD_DIR) {
            let directory = PathBuf::from(directory);
            let execed = directory.join("execed");
            if !execed.exists() {
                std::fs::write(&execed, b"").unwrap();
                crate::successor::exec_successor_holding_reconnect(&None).expect("successor exec");
                panic!("successful Unix exec never returns");
            }
            // The successor, as its `main` starts, and not yet handling it.
            crate::stop_requests::reconnect_signal::catch_until_handled().unwrap();
            kill(nix::unistd::Pid::this(), Signal::SIGUSR1).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async {
                let worker = tokio::spawn(async {
                    tokio::process::Command::new("cat")
                        .arg("/proc/self/status")
                        .output()
                        .await
                        .unwrap()
                });
                let blocking = tokio::task::spawn_blocking(|| {
                    std::process::Command::new("cat")
                        .arg("/proc/self/status")
                        .output()
                        .unwrap()
                });
                assert!(
                    !blocks_usr1(&worker.await.unwrap().stdout),
                    "a worker's command"
                );
                assert!(
                    !blocks_usr1(&blocking.await.unwrap().stdout),
                    "a blocking thread's command"
                );
                let reconnect = crate::supervisor::ReconnectSignal::default();
                let mut requests = reconnect.subscribe();
                crate::spawn_reconnect_handler(reconnect);
                tokio::time::timeout(std::time::Duration::from_secs(5), requests.changed())
                    .await
                    .expect("the signal sent during the exec reconnects")
                    .unwrap();
            });
            std::fs::write(directory.join("reconnected"), b"").unwrap();
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "update::tests::a_reconnect_signal_during_the_exec_reconnects_the_successor",
                "--nocapture",
            ])
            .env(CHILD_DIR, directory.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{:?}\n{}\n{}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(directory.path().join("reconnected").exists());
    }

    #[test]
    fn completed_update_receipt_is_atomic_replaceable_and_validated() {
        let dir = tempfile::tempdir().expect("tempdir");
        let first = CompletedUpdateReceipt {
            operation_id: "00000000-0000-4000-8000-000000000001".to_string(),
            target_version: "1.2.3".to_string(),
            binary_sha256: "ab".repeat(32),
        };
        persist_completed_update_receipt_at(dir.path(), &first).expect("persist first");
        assert_eq!(
            load_completed_update_receipt_at(dir.path()).expect("load first"),
            Some(first)
        );

        let second = CompletedUpdateReceipt {
            operation_id: "00000000-0000-4000-8000-000000000002".to_string(),
            target_version: "1.2.4-beta.1".to_string(),
            binary_sha256: "cd".repeat(32),
        };
        persist_completed_update_receipt_at(dir.path(), &second).expect("replace");
        assert_eq!(
            load_completed_update_receipt_at(dir.path()).expect("load replacement"),
            Some(second)
        );

        std::fs::write(dir.path().join(COMPLETED_UPDATE_RECEIPT_FILE), b"{}").expect("corrupt");
        assert_eq!(
            load_completed_update_receipt_at(dir.path()).expect_err("invalid receipt"),
            "update_receipt_invalid"
        );
    }

    #[test]
    fn matching_connection_channels_compose() {
        assert_eq!(
            resolve_channel(None, &[connection("stable"), connection("stable")]),
            Ok("stable".to_string())
        );
    }

    #[test]
    fn mixed_channels_require_an_explicit_global_choice() {
        let connections = [connection("stable"), connection("beta")];
        assert!(resolve_channel(None, &connections).is_err());
        assert_eq!(
            resolve_channel(Some("beta"), &connections),
            Ok("beta".to_string())
        );
    }

    #[test]
    fn update_sources_are_all_enrolled_deployments_and_deduplicated() {
        let mut a = connection("stable");
        a.api_url = "https://one.example/".to_string();
        let mut duplicate = connection("stable");
        duplicate.api_url = "https://one.example".to_string();
        let mut b = connection("stable");
        b.api_url = "https://two.example".to_string();
        assert_eq!(
            resolve_update_bases(None, &[a, duplicate, b]),
            vec![
                "https://one.example".to_string(),
                "https://two.example".to_string()
            ]
        );
    }

    #[test]
    fn explicit_update_source_wins_and_empty_store_uses_public_fallback() {
        assert_eq!(
            resolve_update_bases(Some("https://mirror.example/"), &[connection("stable")]),
            vec!["https://mirror.example".to_string()]
        );
        assert_eq!(
            resolve_update_bases(None, &[]),
            vec![DEFAULT_BASE_URL.to_string()]
        );
    }
}
