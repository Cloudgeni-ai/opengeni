//! Release-contained browser/computer helpers.
//!
//! A release agent embeds the exact browserd and native computer helper built
//! from the same source identity. This intentionally keeps
//! the historical one-file updater valid: after its atomic executable swap, the
//! new process materializes its own complete helper generation before use.
//!
//! The helpers are written out, or checked, when the first browser controller
//! starts, not when the agent starts: a release embeds some 230 MB of them,
//! and reading that back on every start delayed every agent by a second or
//! more on a cold disk. Windows alone gets a new version's helpers ready in the
//! background, once (`BrowserSidecarManager::spawn_first_run_preparation`).
//! Their names and digests come from `build.rs`, so the
//! agent reads its own embedded copy only to write a helper out.

use std::path::{Path, PathBuf};

#[cfg(opengeni_embedded_runtime)]
use opengeni_agent_platform::PlatformError;
use opengeni_agent_platform::PlatformResult;

#[cfg(opengeni_embedded_runtime)]
const BROWSERD: &[u8] = include_bytes!(env!("OPENGENI_EMBEDDED_BROWSERD"));
#[cfg(opengeni_embedded_runtime)]
const COMPUTER_NATIVE: &[u8] = include_bytes!(env!("OPENGENI_EMBEDDED_COMPUTER_NATIVE"));

#[cfg(opengeni_embedded_cua)]
const CUA_RUNTIME: &[(&str, &[u8])] = &include!(env!("OPENGENI_EMBEDDED_CUA_RUNTIME"));

/// Linux runtimes carry the static pasta managed browsers reach the network
/// through (`agent/vendor/pasta`), with its license notice. The names match
/// `build.rs`, which digests them under these names.
#[cfg(opengeni_embedded_pasta)]
const PASTA: &[u8] = include_bytes!(env!("OPENGENI_EMBEDDED_PASTA"));
#[cfg(opengeni_embedded_pasta)]
const PASTA_NOTICE: &[u8] = include_bytes!(env!("OPENGENI_EMBEDDED_PASTA_NOTICE"));
#[cfg(opengeni_embedded_pasta)]
const PASTA_NOTICE_FILE: &str = "pasta-NOTICE.txt";

#[cfg(opengeni_embedded_runtime)]
mod digests {
    include!(concat!(env!("OUT_DIR"), "/embedded_runtime_digests.rs"));
}

#[cfg(opengeni_embedded_cua)]
const _: () = assert!(digests::CUA_DIGESTS.len() == CUA_RUNTIME.len());

/// Whether this build embeds the runtime: then [`materialize`] provides
/// browserd, and nothing needs to be looked up beside the agent.
pub const EMBEDDED: bool = cfg!(opengeni_embedded_runtime);

/// Up to the first `len` bytes of the embedded browserd, enough to read its
/// ELF headers without writing it out. Empty for a build without an
/// embedded runtime.
#[allow(clippy::missing_const_for_fn)]
pub fn browserd_head(len: usize) -> &'static [u8] {
    #[cfg(not(opengeni_embedded_runtime))]
    {
        let _ = len;
        &[]
    }
    #[cfg(opengeni_embedded_runtime)]
    {
        &BROWSERD[..BROWSERD.len().min(len)]
    }
}

/// The directory this build's helper generation lives in under
/// `config_dir`, whether or not it was written out yet. `None` for a build
/// without an embedded runtime.
#[allow(clippy::missing_const_for_fn)]
fn generation_directory(config_dir: &Path) -> Option<PathBuf> {
    #[cfg(not(opengeni_embedded_runtime))]
    {
        let _ = config_dir;
        None
    }
    #[cfg(opengeni_embedded_runtime)]
    {
        Some(
            config_dir
                .join("interaction-runtime")
                .join(digests::GENERATION),
        )
    }
}

/// Beside this build's helpers once its browserd has run on this computer.
const HAS_RUN_FILE: &str = "browserd-has-run";

/// Whether this build's browserd has run on this computer
/// ([`record_run`]), as far as `config_dir` tells.
pub fn has_run(config_dir: &Path) -> bool {
    generation_directory(config_dir).is_some_and(|directory| directory.join(HAS_RUN_FILE).exists())
}

/// Remembers that this build's browserd has run. The record goes with the
/// build's helpers when a later version removes them.
pub fn record_run(config_dir: &Path) -> std::io::Result<()> {
    generation_directory(config_dir).map_or(Ok(()), |directory| {
        std::fs::write(directory.join(HAS_RUN_FILE), b"")
    })
}

/// Materializes the release-contained runtime and returns its browserd path.
/// Development builds carry no payload and return `None`, preserving explicit
/// local/operator sidecar discovery. Reads every helper already written out
/// (some 230 MB in a release), so it runs once, before the first browser
/// controller starts.
#[allow(clippy::unnecessary_wraps)]
pub fn materialize(config_dir: &Path) -> PlatformResult<Option<PathBuf>> {
    #[cfg(not(opengeni_embedded_runtime))]
    {
        let _ = config_dir;
        Ok(None)
    }
    #[cfg(opengeni_embedded_runtime)]
    {
        let Some(directory) = generation_directory(config_dir) else {
            return Ok(None);
        };
        create_private_directory(&directory)?;
        for (name, bytes, digest) in [
            (
                companion_name(crate::browser_sidecar::BROWSERD_FILE),
                BROWSERD,
                &digests::BROWSERD_DIGEST,
            ),
            (
                companion_name(crate::browser_sidecar::COMPUTER_NATIVE_FILE),
                COMPUTER_NATIVE,
                &digests::COMPUTER_NATIVE_DIGEST,
            ),
        ] {
            materialize_executable(&directory.join(name), bytes, digest)?;
        }
        #[cfg(opengeni_embedded_pasta)]
        for (name, bytes, digest) in [
            (
                crate::browser_sidecar::PASTA_FILE,
                PASTA,
                &digests::PASTA_DIGEST,
            ),
            (
                PASTA_NOTICE_FILE,
                PASTA_NOTICE,
                &digests::PASTA_NOTICE_DIGEST,
            ),
        ] {
            materialize_executable(&directory.join(name), bytes, digest)?;
        }
        #[cfg(opengeni_embedded_cua)]
        for ((name, bytes), (digested, digest)) in CUA_RUNTIME.iter().zip(digests::CUA_DIGESTS) {
            if name != digested {
                return Err(PlatformError::os(
                    "embedded interaction runtime digests do not name its assets",
                ));
            }
            let path = directory.join(name);
            create_private_directory(path.parent().expect("CUA asset parent"))?;
            materialize_executable(&path, bytes, digest)?;
        }
        Ok(Some(directory.join(companion_name(
            crate::browser_sidecar::BROWSERD_FILE,
        ))))
    }
}

/// Removes the helper generations earlier agent releases materialized beside
/// this build's own under `config_dir`, written out yet or not. Each release
/// adds one (about 100-230 MB) and nothing else ever removes them.
///
/// Only the single running agent calls this, while it holds the instance lock,
/// so no agent uses the others. Processes an earlier agent left behind keep
/// their already-open executables on Unix. Windows refuses to delete a running
/// executable; that generation stays partly removed, and the next start
/// retries it. Returns the number of generations removed.
pub fn prune_stale_generations(config_dir: &Path) -> usize {
    let Some(current) = generation_directory(config_dir) else {
        return 0;
    };
    prune_generations_except(&current)
}

fn prune_generations_except(current: &Path) -> usize {
    let (Some(root), Some(current_name)) = (current.parent(), current.file_name()) else {
        return 0;
    };
    let Ok(entries) = std::fs::read_dir(root) else {
        return 0;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == current_name || !is_generation_name(&name) {
            continue;
        }
        // Never follow a link out of the runtime directory.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        match std::fs::remove_dir_all(entry.path()) {
            Ok(()) => removed += 1,
            Err(error) => tracing::warn!(
                %error,
                generation = %name.to_string_lossy(),
                "could not remove an earlier interaction runtime generation"
            ),
        }
    }
    removed
}

/// Generation directories are the first 24 hex digits of the runtime digest.
fn is_generation_name(name: &std::ffi::OsStr) -> bool {
    name.to_str()
        .is_some_and(|name| name.len() == 24 && name.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

/// The generation the embedded bytes name, as `build.rs` computes it.
#[cfg(all(test, opengeni_embedded_runtime))]
fn runtime_digest() -> String {
    #[allow(dead_code)]
    fn named(hasher: &mut blake3::Hasher, name: &str, bytes: &[u8]) {
        hasher.update(&(name.len() as u64).to_le_bytes());
        hasher.update(name.as_bytes());
        hasher.update(&(bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    let mut hasher = blake3::Hasher::new();
    for bytes in [BROWSERD, COMPUTER_NATIVE] {
        hasher.update(&(bytes.len() as u64).to_le_bytes());
        hasher.update(bytes);
    }
    #[cfg(opengeni_embedded_pasta)]
    for (name, bytes) in [
        (crate::browser_sidecar::PASTA_FILE, PASTA),
        (PASTA_NOTICE_FILE, PASTA_NOTICE),
    ] {
        named(&mut hasher, name, bytes);
    }
    #[cfg(opengeni_embedded_cua)]
    for (name, bytes) in CUA_RUNTIME {
        named(&mut hasher, name, bytes);
    }
    hasher.finalize().to_hex().to_string()
}

#[cfg(opengeni_embedded_runtime)]
fn create_private_directory(path: &Path) -> PlatformResult<()> {
    std::fs::create_dir_all(path)
        .map_err(|error| PlatformError::from_io("create embedded runtime directory", &error))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
            .map_err(|error| PlatformError::from_io("secure embedded runtime directory", &error))?;
    }
    Ok(())
}

#[cfg(opengeni_embedded_runtime)]
fn materialize_executable(path: &Path, expected: &[u8], digest: &[u8; 32]) -> PlatformResult<()> {
    let digest = blake3::Hash::from_bytes(*digest);
    match file_digest(path) {
        Ok(found) if found == digest => return Ok(()),
        Ok(_) => {
            return Err(PlatformError::os(
                "embedded interaction runtime helper failed its immutable digest",
            ));
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(PlatformError::from_io(
                "inspect embedded runtime helper",
                &error,
            ));
        }
    }
    // Writing reads the embedded copy anyway: it must be what was digested.
    if blake3::hash(expected) != digest {
        return Err(PlatformError::os(
            "embedded interaction runtime helper does not match its build digest",
        ));
    }
    let mut temporary = path.as_os_str().to_os_string();
    temporary.push(format!(".new.{}", std::process::id()));
    let temporary = PathBuf::from(temporary);
    // Flushed before the rename: a power loss must not leave a damaged helper
    // under the final name, where the digest check refuses it for good.
    let staged = std::fs::File::create(&temporary).and_then(|mut file| {
        std::io::Write::write_all(&mut file, expected)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            file.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
        file.sync_all()
    });
    if let Err(error) = staged {
        let _ = std::fs::remove_file(&temporary);
        return Err(PlatformError::from_io(
            "write embedded runtime helper",
            &error,
        ));
    }
    if let Err(error) = std::fs::rename(&temporary, path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(PlatformError::from_io(
            "install embedded runtime helper",
            &error,
        ));
    }
    Ok(())
}

/// The digest of the file at `path`, read in pieces rather than whole: the
/// largest helper is over 100 MB.
#[cfg(opengeni_embedded_runtime)]
fn file_digest(path: &Path) -> std::io::Result<blake3::Hash> {
    let mut hasher = blake3::Hasher::new();
    hasher.update_reader(std::fs::File::open(path)?)?;
    Ok(hasher.finalize())
}

#[cfg(test)]
mod prune_tests {
    use super::*;

    #[test]
    fn removes_only_earlier_generation_directories() {
        let root = tempfile::tempdir().expect("runtime root");
        let current = root.path().join("aaaaaaaaaaaaaaaaaaaaaaaa");
        let earlier = root.path().join("0123456789abcdef01234567");
        let older = root.path().join("fedcba9876543210fedcba98");
        let unrelated = root.path().join("notes");
        let hex_file = root.path().join("bbbbbbbbbbbbbbbbbbbbbbbb");
        for directory in [&current, &earlier, &older, &unrelated] {
            std::fs::create_dir_all(directory.join("node_modules")).expect("directory");
            std::fs::write(directory.join("opengeni-browserd"), b"helper").expect("helper");
        }
        std::fs::write(&hex_file, b"file").expect("file");

        assert_eq!(prune_generations_except(&current), 2);
        assert!(current.join("opengeni-browserd").is_file());
        assert!(!earlier.exists());
        assert!(!older.exists());
        assert!(unrelated.join("opengeni-browserd").is_file());
        assert!(hex_file.is_file());
        assert_eq!(prune_generations_except(&current), 0);
    }
}

#[cfg(all(test, opengeni_embedded_runtime))]
mod tests {
    use super::*;

    #[test]
    fn materializes_the_exact_complete_runtime_idempotently() {
        let root = tempfile::tempdir().expect("runtime root");
        let browserd = materialize(root.path())
            .expect("materialize runtime")
            .expect("embedded runtime");
        let directory = browserd.parent().expect("runtime directory");
        assert_eq!(std::fs::read(&browserd).expect("browserd"), BROWSERD);
        assert_eq!(
            std::fs::read(
                directory.join(companion_name(crate::browser_sidecar::COMPUTER_NATIVE_FILE,))
            )
            .expect("computer-native"),
            COMPUTER_NATIVE
        );
        assert_eq!(materialize(root.path()).expect("replay"), Some(browserd));
    }

    /// A Linux runtime writes out its own pasta beside browserd, where the
    /// browser controller finds it, with the license notice beside it.
    #[cfg(opengeni_embedded_pasta)]
    #[test]
    fn materializes_pasta_and_its_notice_beside_browserd() {
        let root = tempfile::tempdir().expect("runtime root");
        let browserd = materialize(root.path())
            .expect("materialize runtime")
            .expect("embedded runtime");
        let directory = browserd.parent().expect("runtime directory");
        let pasta = directory.join(crate::browser_sidecar::PASTA_FILE);
        assert_eq!(std::fs::read(&pasta).expect("pasta"), PASTA);
        assert_eq!(
            std::fs::read(directory.join(PASTA_NOTICE_FILE)).expect("notice"),
            PASTA_NOTICE
        );
        assert_eq!(&digests::PASTA_DIGEST, blake3::hash(PASTA).as_bytes());
        assert_eq!(&PASTA[..4], b"\x7fELF");
        std::fs::write(&pasta, b"changed pasta").expect("modify pasta");
        assert!(materialize(root.path()).is_err());
    }

    /// What `build.rs` digested is what the agent embeds: the generation is
    /// the one the embedded bytes name, and each helper's digest is theirs.
    /// The runtime trusts these without hashing its embedded copy again.
    #[test]
    fn build_digests_name_and_check_the_embedded_bytes() {
        assert_eq!(digests::GENERATION, &runtime_digest()[..24]);
        assert_eq!(&digests::BROWSERD_DIGEST, blake3::hash(BROWSERD).as_bytes());
        assert_eq!(
            &digests::COMPUTER_NATIVE_DIGEST,
            blake3::hash(COMPUTER_NATIVE).as_bytes()
        );
        #[cfg(opengeni_embedded_cua)]
        for ((name, bytes), (digested, digest)) in CUA_RUNTIME.iter().zip(digests::CUA_DIGESTS) {
            assert_eq!(name, digested);
            assert_eq!(digest, blake3::hash(bytes).as_bytes());
        }
        let root = tempfile::tempdir().expect("runtime root");
        assert_eq!(
            materialize(root.path())
                .expect("materialize")
                .expect("embedded"),
            generation_directory(root.path())
                .expect("generation")
                .join(companion_name(crate::browser_sidecar::BROWSERD_FILE))
        );
    }

    /// Pruning needs no helper written out: it keeps this build's generation
    /// by name and removes the others.
    #[test]
    fn prunes_earlier_generations_before_this_one_is_written() {
        let root = tempfile::tempdir().expect("config root");
        let earlier = root
            .path()
            .join("interaction-runtime")
            .join("0123456789abcdef01234567");
        std::fs::create_dir_all(&earlier).expect("earlier generation");
        assert_eq!(prune_stale_generations(root.path()), 1);
        assert!(!earlier.exists());
        let browserd = materialize(root.path())
            .expect("materialize")
            .expect("embedded");
        assert_eq!(prune_stale_generations(root.path()), 0);
        assert!(browserd.is_file());
    }

    #[cfg(opengeni_embedded_cua)]
    #[test]
    fn embeds_cua_assets_and_refuses_modified_materialized_code() {
        let root = tempfile::tempdir().expect("runtime root");
        let browserd = materialize(root.path())
            .expect("materialize")
            .expect("embedded");
        let directory = browserd.parent().expect("runtime directory");
        for (name, bytes) in CUA_RUNTIME {
            assert_eq!(
                std::fs::read(directory.join(name)).expect("CUA asset"),
                *bytes
            );
        }
        let (name, _) = CUA_RUNTIME.first().expect("CUA SDK asset");
        std::fs::write(directory.join(name), b"changed SDK").expect("modify SDK");
        assert!(materialize(root.path()).is_err());
    }
}

#[cfg(all(opengeni_embedded_runtime, windows))]
fn companion_name(stem: &str) -> String {
    format!("{stem}.exe")
}

#[cfg(all(opengeni_embedded_runtime, not(windows)))]
fn companion_name(stem: &str) -> String {
    stem.to_string()
}
