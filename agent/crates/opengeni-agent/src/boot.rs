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
//! that predecessor found. A start whose predecessor ran in the same boot (a
//! crash or a service restart) is an agent restart, as is any start where the
//! boot identity is unknown: the answer then stays what it was before.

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
        return found.is_some_and(|record| record.boot_id == boot_id && record.machine_restarted);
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
    std::fs::create_dir_all(dir)?;
    let scratch = dir.join(format!("{BOOT_FILE}.next"));
    std::fs::write(
        &scratch,
        serde_json::to_vec(record).map_err(std::io::Error::other)?,
    )?;
    std::fs::rename(&scratch, dir.join(BOOT_FILE))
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
}
