//! Whether the machine restarted since the agent before this one ran.
//!
//! A command lives in the memory of the agent process that started it, so a
//! command this agent does not know of was lost to a restart. When the machine
//! itself restarted (for a compute sandbox: its VM started again from its disk,
//! without its memory), the command's process ended with it, whichever agent
//! ran it. The agent tells the two apart by the machine's boot identity, kept
//! in [`BOOT_FILE`] in its config dir: a fresh start that finds another boot
//! there follows a machine restart. An image that took running commands over
//! from its predecessor in the same process (an in-place update) keeps what
//! that predecessor found, and records this boot when the predecessor (an
//! earlier release) did not. A start whose predecessor ran in the same boot (a
//! crash or a service restart) is an agent restart, as is any start where the
//! boot identity is unknown: the answer then stays what it was before.
//!
//! The answer is one per agent process, not per op: the agent does not know
//! which boot an unknown op was accepted in. So an agent that started after a
//! machine restart answers every op it does not know of as lost to that
//! restart for as long as it runs (including one it was never sent), and an
//! agent restart soon after a machine restart hides it from the ops accepted
//! before it. A sandbox made from a disk that already holds a record (a
//! template captured from a running sandbox) starts as after a restart; it has
//! no earlier ops to answer for. Agents of earlier releases never update the
//! record, so after a downgrade, a machine restart and an upgrade again, the
//! upgraded agent answers the downgraded one's lost ops as lost to the machine
//! restart, though only that agent restarted.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// Name of the record inside the agent's config dir.
pub const BOOT_FILE: &str = "boot.json";

/// The longest boot identity read or kept.
const MAX_BOOT_ID: usize = 128;

/// What [`BOOT_FILE`] holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct BootRecord {
    /// The boot the agent that wrote it started in.
    boot_id: String,
    /// Whether that agent's start followed a machine restart.
    machine_restarted: bool,
}

/// This boot's identity, unique per boot of the machine; `None` where the
/// platform does not tell one.
#[must_use]
pub fn current_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .and_then(|text| valid_boot_id(&text))
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

fn valid_boot_id(text: &str) -> Option<String> {
    let id = text.trim();
    (!id.is_empty() && id.len() <= MAX_BOOT_ID && id.bytes().all(|byte| byte.is_ascii_graphic()))
        .then(|| id.to_string())
}

/// Whether this agent's start follows a machine restart, for an agent whose
/// config dir is `dir` in boot `boot_id`. A fresh start (`successor` false)
/// records its boot for the next one; an image taking over from its
/// predecessor in the same process keeps the record as it is.
#[must_use]
pub fn machine_restarted(dir: &Path, boot_id: Option<&str>, successor: bool) -> bool {
    let Some(boot_id) = boot_id else {
        return false;
    };
    let path = dir.join(BOOT_FILE);
    let found = std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<BootRecord>(&bytes).ok());
    if successor {
        if let Some(record) = found.filter(|record| record.boot_id == boot_id) {
            return record.machine_restarted;
        }
        // The predecessor predates the record, or failed to write it: record
        // this boot, so that the machine's next restart is told apart.
        let record = BootRecord {
            boot_id: boot_id.to_string(),
            machine_restarted: false,
        };
        if let Err(error) = write(dir, &record) {
            tracing::warn!(%error, path = %path.display(), "could not record this boot; the next agent start counts as an agent restart");
        }
        return false;
    }
    let machine_restarted = found.is_some_and(|record| record.boot_id != boot_id);
    let record = BootRecord {
        boot_id: boot_id.to_string(),
        machine_restarted,
    };
    if let Err(error) = write(dir, &record) {
        tracing::warn!(%error, path = %path.display(), "could not record this boot; the next agent start counts as an agent restart");
    }
    machine_restarted
}

fn write(dir: &Path, record: &BootRecord) -> std::io::Result<()> {
    use std::io::Write as _;

    std::fs::create_dir_all(dir)?;
    let bytes = serde_json::to_vec(record).map_err(std::io::Error::other)?;
    // Made anew, never through what a scratch file left there points at.
    let scratch = dir.join(format!("{BOOT_FILE}.next"));
    let _ = std::fs::remove_file(&scratch);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(&scratch)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&scratch, dir.join(BOOT_FILE))?;
    // The rename itself survives a power cut too. The record is in place
    // whether or not this filesystem syncs directories.
    #[cfg(unix)]
    if let Err(error) = std::fs::File::open(dir).and_then(|dir| dir.sync_all()) {
        tracing::debug!(%error, dir = %dir.display(), "could not sync the config dir after recording this boot");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_start_in_a_new_boot_follows_a_machine_restart() {
        let dir = tempfile::tempdir().unwrap();
        // The first start ever knows of no earlier boot.
        assert!(!machine_restarted(dir.path(), Some("boot-a"), false));
        // An agent restart in the same boot.
        assert!(!machine_restarted(dir.path(), Some("boot-a"), false));
        // The machine restarted.
        assert!(machine_restarted(dir.path(), Some("boot-b"), false));
        // The image an in-place update starts keeps what its predecessor found.
        assert!(machine_restarted(dir.path(), Some("boot-b"), true));
        assert!(machine_restarted(dir.path(), Some("boot-b"), true));
        // A crash or service restart afterwards is an agent restart.
        assert!(!machine_restarted(dir.path(), Some("boot-b"), false));
        assert!(!machine_restarted(dir.path(), Some("boot-b"), true));
    }

    #[test]
    fn an_unknown_boot_or_record_is_an_agent_restart() {
        let dir = tempfile::tempdir().unwrap();
        assert!(!machine_restarted(dir.path(), None, false));
        assert!(!dir.path().join(BOOT_FILE).exists());
        std::fs::write(dir.path().join(BOOT_FILE), b"not json").unwrap();
        assert!(!machine_restarted(dir.path(), Some("boot-a"), false));
        // The unreadable record was replaced.
        assert!(machine_restarted(dir.path(), Some("boot-b"), false));
        // A successor never trusts a record of another boot.
        assert!(!machine_restarted(dir.path(), Some("boot-c"), true));
    }

    #[test]
    fn a_successor_of_an_agent_that_kept_no_record_records_its_boot() {
        let dir = tempfile::tempdir().unwrap();
        // An earlier release ran in boot a and wrote nothing; the image it
        // updated into in place takes over.
        assert!(!machine_restarted(dir.path(), Some("boot-a"), true));
        // So the machine's next restart is told apart.
        assert!(machine_restarted(dir.path(), Some("boot-b"), false));
        // A successor that finds a record of another boot replaces it too.
        assert!(!machine_restarted(dir.path(), Some("boot-c"), true));
        assert!(!machine_restarted(dir.path(), Some("boot-c"), false));
        assert!(machine_restarted(dir.path(), Some("boot-d"), false));
    }

    #[test]
    fn boot_ids_are_short_printable_text() {
        assert_eq!(
            valid_boot_id("6f1c0b5e-58a4-4a5e-9d0b-3c7f2a9e1d44\n").as_deref(),
            Some("6f1c0b5e-58a4-4a5e-9d0b-3c7f2a9e1d44")
        );
        assert_eq!(valid_boot_id(""), None);
        assert_eq!(valid_boot_id("a b"), None);
        assert_eq!(valid_boot_id(&"x".repeat(MAX_BOOT_ID + 1)), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_tells_this_boot() {
        let id = current_boot_id().expect("boot id");
        assert_eq!(current_boot_id().as_deref(), Some(id.as_str()));
    }

    #[cfg(unix)]
    #[test]
    fn a_scratch_file_left_as_a_link_is_never_written_through() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("elsewhere");
        std::fs::write(&target, b"keep").unwrap();
        std::os::unix::fs::symlink(&target, dir.path().join(format!("{BOOT_FILE}.next"))).unwrap();
        assert!(!machine_restarted(dir.path(), Some("boot-a"), false));
        assert_eq!(std::fs::read(&target).unwrap(), b"keep");
        assert!(machine_restarted(dir.path(), Some("boot-b"), false));
    }
}
