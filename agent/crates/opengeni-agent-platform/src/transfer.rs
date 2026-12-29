//! What every file transfer between this machine and storage shares: its
//! progress and cancellation, the client for signed addresses, and its failures.
//!
//! A signed address is a secret. Nothing here puts it in a log line or an error.

use std::collections::BTreeMap;
use std::error::Error as _;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use tokio::sync::watch;

use crate::{PlatformError, PlatformResult};

/// The request is malformed. Nothing was tried.
pub const REQUEST: &str = "TRANSFER_REQUEST";
/// The path cannot name a file on this machine.
pub const PATH: &str = "TRANSFER_PATH";
/// The folder is missing, or something in its place is not a folder.
pub const NO_FOLDER: &str = "TRANSFER_NO_FOLDER";
/// The path leads outside the folder it must stay in.
pub const OUTSIDE: &str = "TRANSFER_OUTSIDE";
/// Something other than a regular file has that name.
pub const NOT_A_FILE: &str = "TRANSFER_NOT_A_FILE";
/// There is no such file to send.
pub const NOT_FOUND: &str = "TRANSFER_NOT_FOUND";
/// The file is not the one that was read first.
pub const CHANGED: &str = "TRANSFER_CHANGED";
/// Another file has that name and may not be replaced.
pub const EXISTS: &str = "TRANSFER_EXISTS";
/// Another program holds the file open.
pub const LOCKED: &str = "TRANSFER_LOCKED";
/// The account may not do this.
pub const DENIED: &str = "TRANSFER_DENIED";
/// The disk, or the account's quota on it, is full.
pub const DISK_FULL: &str = "TRANSFER_DISK_FULL";
/// The size or SHA-256 of the content is not the expected one.
pub const CONTENT: &str = "TRANSFER_CONTENT";
/// Storage refused the address, usually because it expired.
pub const ADDRESS_REFUSED: &str = "TRANSFER_ADDRESS_REFUSED";
/// Storage could not be reached, or stopped answering, through every attempt.
pub const STORAGE_UNREACHABLE: &str = "TRANSFER_STORAGE_UNREACHABLE";
/// The transfer was cancelled.
pub const CANCELLED: &str = "TRANSFER_CANCELLED";
/// Any other filesystem failure.
pub const IO: &str = "TRANSFER_IO";

/// How long storage may take to accept a connection, or send nothing.
const SILENCE: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Phase {
    Running,
    /// The result is being given its name; cancelling is too late.
    Publishing,
    Cancelled,
}

/// One transfer's progress and cancellation, shared by the thread that runs it
/// and whoever asks about it.
#[derive(Debug)]
pub struct Transfer {
    phase: watch::Sender<Phase>,
    bytes: AtomicU64,
}

impl Default for Transfer {
    fn default() -> Self {
        Self {
            phase: watch::Sender::new(Phase::Running),
            bytes: AtomicU64::new(0),
        }
    }
}

impl Transfer {
    /// Content bytes moved so far.
    #[must_use]
    pub fn bytes(&self) -> u64 {
        self.bytes.load(Ordering::Relaxed)
    }

    pub(crate) fn set_bytes(&self, bytes: u64) {
        self.bytes.store(bytes, Ordering::Relaxed);
    }

    /// Cancels the transfer. True if it is cancelled, and will therefore publish
    /// nothing; false if it is already publishing its result.
    pub fn cancel(&self) -> bool {
        self.leave_running(Phase::Cancelled) == Phase::Cancelled
    }

    /// Claims the right to publish. False if the transfer was cancelled first.
    pub(crate) fn publish(&self) -> bool {
        self.leave_running(Phase::Publishing) == Phase::Publishing
    }

    fn leave_running(&self, next: Phase) -> Phase {
        self.phase.send_if_modified(|phase| {
            let running = *phase == Phase::Running;
            if running {
                *phase = next;
            }
            running
        });
        *self.phase.borrow()
    }

    /// Whether the transfer was cancelled.
    #[must_use]
    pub fn is_cancelled(&self) -> bool {
        *self.phase.borrow() == Phase::Cancelled
    }

    pub(crate) async fn cancelled(&self) {
        // The sender is `self`, so waiting cannot fail.
        let _ = self
            .phase
            .subscribe()
            .wait_for(|phase| *phase == Phase::Cancelled)
            .await;
    }

    pub(crate) fn check(&self) -> PlatformResult<()> {
        if self.is_cancelled() {
            return Err(cancelled());
        }
        Ok(())
    }
}

/// A transfer failure with its stable code.
pub(crate) fn failure(code: &str, message: impl Into<String>) -> PlatformError {
    with_detail(code, message, BTreeMap::new())
}

fn with_detail(
    code: &str,
    message: impl Into<String>,
    mut detail: BTreeMap<String, String>,
) -> PlatformError {
    detail.insert("failure_code".into(), code.into());
    PlatformError::Os {
        message: message.into(),
        detail,
    }
}

pub(crate) fn cancelled() -> PlatformError {
    failure(CANCELLED, "the transfer was cancelled")
}

/// A filesystem failure, told apart by what the person can do about it.
pub(crate) fn io_failure(context: &str, error: &std::io::Error) -> PlatformError {
    let code = match error.raw_os_error() {
        Some(raw) if is_disk_full(raw) => DISK_FULL,
        Some(raw) if is_locked(raw) => LOCKED,
        _ if error.kind() == std::io::ErrorKind::PermissionDenied => DENIED,
        _ => IO,
    };
    let detail = error
        .raw_os_error()
        .map(|raw| ("errno".to_string(), raw.to_string()))
        .into_iter()
        .collect();
    with_detail(code, format!("{context}: {error}"), detail)
}

#[cfg(unix)]
fn is_disk_full(raw: i32) -> bool {
    use nix::errno::Errno;
    matches!(Errno::from_raw(raw), Errno::ENOSPC | Errno::EDQUOT)
}

#[cfg(windows)]
fn is_disk_full(raw: i32) -> bool {
    // ERROR_HANDLE_DISK_FULL, ERROR_DISK_FULL, ERROR_DISK_QUOTA_EXCEEDED
    matches!(raw, 39 | 112 | 1295)
}

/// Only Windows keeps one program from replacing a file another one has open.
pub(crate) fn is_locked(raw: i32) -> bool {
    // ERROR_SHARING_VIOLATION, ERROR_LOCK_VIOLATION
    cfg!(windows) && matches!(raw, 32 | 33)
}

/// How a transfer deals with storage that does not answer.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Patience {
    /// Attempts in a row that may end without any new content.
    pub(crate) attempts: u32,
    /// The wait after the first of them; each further one doubles it.
    pub(crate) first_wait: Duration,
    /// How long storage may be silent within an attempt.
    pub(crate) silence: Duration,
}

impl Patience {
    /// Waits a minute and a half in all, so a laptop that changes network
    /// carries on.
    pub(crate) const STORAGE: Self = Self {
        attempts: 8,
        first_wait: Duration::from_secs(1),
        silence: SILENCE,
    };

    /// The wait after `failed` attempts in a row, or `None` to give up.
    pub(crate) fn wait_after(&self, failed: u32) -> Option<Duration> {
        (failed < self.attempts).then(|| self.first_wait * 2_u32.pow((failed - 1).min(5)))
    }
}

/// The client for signed addresses. It has no limit for a whole transfer, only
/// for silence, and never passes an address on to the server a redirect names.
pub(crate) fn client(patience: &Patience) -> PlatformResult<reqwest::Client> {
    build(builder(patience).read_timeout(patience.silence))
}

/// [`client`] for uploads. The read timeout would count from the start of a
/// request, however much of its body still moves, so the upload keeps watch. It
/// follows no redirect: the answer from another page says nothing about the
/// upload, and the signed headers are for this address only.
pub(crate) fn upload_client(patience: &Patience) -> PlatformResult<reqwest::Client> {
    build(builder(patience).redirect(reqwest::redirect::Policy::none()))
}

fn builder(patience: &Patience) -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .user_agent(concat!("opengeni-agent/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(patience.silence)
        .referer(false)
        .use_preconfigured_tls(opengeni_agent_tls::http_client_config())
}

fn build(builder: reqwest::ClientBuilder) -> PlatformResult<reqwest::Client> {
    builder
        .build()
        .map_err(|error| failure(IO, format!("prepare the storage client: {error}")))
}

/// Parses the SHA-256 a request expects.
pub(crate) fn sha256(digest: &str) -> PlatformResult<[u8; 32]> {
    let mut sha256 = [0; 32];
    hex::decode_to_slice(digest, &mut sha256).map_err(|_| {
        failure(
            REQUEST,
            "the SHA-256 of the content is not 64 hex characters",
        )
    })?;
    Ok(sha256)
}

/// Fails unless `resolved`, where every symlink is resolved already, is inside
/// `within`. `shown` is the path as it was asked for.
pub(crate) fn check_within(
    resolved: &Path,
    within: Option<&Path>,
    shown: &Path,
) -> PlatformResult<()> {
    let Some(within) = within else {
        return Ok(());
    };
    let within = std::fs::canonicalize(within)
        .map_err(|error| failure(NO_FOLDER, format!("open {}: {error}", within.display())))?;
    if resolved.starts_with(&within) {
        return Ok(());
    }
    Err(failure(
        OUTSIDE,
        format!("{} is outside the folder it must stay in", shown.display()),
    ))
}

/// Parses a signed address without repeating it in the error.
pub(crate) fn address(url: &str) -> PlatformResult<reqwest::Url> {
    reqwest::Url::parse(url)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https") && url.has_host())
        .ok_or_else(|| failure(REQUEST, "the storage address is not an http(s) address"))
}

/// Whether the system takes `name` as it is written. Windows would otherwise
/// drop a trailing dot, or write to a device or a hidden stream.
pub(crate) fn valid_name(name: &std::ffi::OsStr) -> bool {
    !cfg!(windows) || valid_windows_name(&name.to_string_lossy())
}

fn valid_windows_name(name: &str) -> bool {
    const DEVICES: [&str; 4] = ["CON", "PRN", "AUX", "NUL"];
    let stem = name.split('.').next().unwrap_or_default().trim_end();
    let stem = stem.to_ascii_uppercase();
    let numbered_device = ["COM", "LPT"].iter().any(|device| {
        stem.strip_prefix(device)
            .is_some_and(|number| matches!(number.as_bytes(), [b'1'..=b'9']))
    });
    !name.ends_with(['.', ' '])
        && !name.contains(|c: char| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        && !DEVICES.contains(&stem.as_str())
        && !numbered_device
}

/// Whether another attempt at the same address can help.
pub(crate) enum Attempt {
    Retry(PlatformError),
    Final(PlatformError),
}

impl From<PlatformError> for Attempt {
    fn from(error: PlatformError) -> Self {
        Self::Final(error)
    }
}

/// A connection that failed or broke, without its address.
pub(crate) fn unreachable(error: reqwest::Error) -> Attempt {
    let error = error.without_url();
    let mut message = format!("storage did not answer: {error}");
    let mut source = error.source();
    while let Some(cause) = source {
        message.push_str(": ");
        message.push_str(&cause.to_string());
        source = cause.source();
    }
    Attempt::Retry(failure(STORAGE_UNREACHABLE, message))
}

/// The failure an unsuccessful answer from storage means.
pub(crate) fn refused(status: reqwest::StatusCode) -> Attempt {
    let detail = BTreeMap::from([("http_status".to_string(), status.as_u16().to_string())]);
    let message = format!("storage answered with status {}", status.as_u16());
    if status.is_server_error() || matches!(status.as_u16(), 408 | 425 | 429) {
        Attempt::Retry(with_detail(STORAGE_UNREACHABLE, message, detail))
    } else {
        Attempt::Final(with_detail(
            ADDRESS_REFUSED,
            format!("{message}; the address may have expired"),
            detail,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_and_publishing_exclude_each_other() {
        let transfer = Transfer::default();
        assert!(transfer.cancel());
        assert!(transfer.cancel(), "cancelling again changes nothing");
        assert!(!transfer.publish());
        assert!(transfer.check().is_err());

        let transfer = Transfer::default();
        assert!(transfer.publish());
        assert!(!transfer.cancel());
        assert!(!transfer.is_cancelled());
    }

    #[test]
    fn patience_doubles_its_waits_and_ends() {
        let waits: Vec<u64> = (1..=9)
            .map_while(|failed| Patience::STORAGE.wait_after(failed))
            .map(|wait| wait.as_secs())
            .collect();
        assert_eq!(waits, [1, 2, 4, 8, 16, 32, 32]);
    }

    #[test]
    fn a_malformed_address_is_not_repeated_in_the_error() {
        for url in ["", "secret-token", "file:///secret-token", "http://"] {
            let error = address(url).unwrap_err().to_string();
            assert!(!error.contains("secret-token"), "{error}");
        }
    }

    #[test]
    fn windows_file_names_are_checked() {
        for name in ["Tegning æøå 1.pdf", ".env", "COM", "COM10", "console.txt"] {
            assert!(valid_windows_name(name), "{name}");
        }
        for name in [
            "a.", "a ", "a:b", "a?", "a\u{1}", "con", "Nul.txt", "COM1", "lpt9.log", "aux .txt",
        ] {
            assert!(!valid_windows_name(name), "{name}");
        }
    }
}
