//! What a pager may still reach of the host once it serves a VM.
//!
//! Becoming the VM's user ([`super::user`]) leaves a pager what that user
//! may do: read whatever on the host is readable by anyone, or connect
//! out over TCP. Once it has opened everything it names files by
//! ([`super::dir`]), a pager needs none of that, so it then shuts itself
//! out of the filesystem and the network with Landlock: it may only make,
//! write and remove files beneath the directories it writes its own files
//! in, use no TCP at all, and (where the kernel can scope them) signal
//! nothing and reach no abstract socket outside itself. What it holds
//! open stays usable: the memory file it maps, the sockets it listens
//! on, the VMM's userfaultfd, and the VMM's API socket, which it reaches
//! through a descriptor it opened beforehand.
//!
//! Landlock is best effort here as everywhere: a kernel without it (or
//! with it turned off) leaves the pager as confined as its user, and says
//! so. Rights a kernel newer than this file knows are not handled, so
//! they stay allowed.

use std::io;
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

const CREATE_RULESET_VERSION: u32 = 1;
const RULE_PATH_BENEATH: libc::c_int = 1;

const FS_EXECUTE: u64 = 1 << 0;
const FS_WRITE_FILE: u64 = 1 << 1;
const FS_READ_FILE: u64 = 1 << 2;
const FS_READ_DIR: u64 = 1 << 3;
const FS_REMOVE_DIR: u64 = 1 << 4;
const FS_REMOVE_FILE: u64 = 1 << 5;
const FS_MAKE_CHAR: u64 = 1 << 6;
const FS_MAKE_DIR: u64 = 1 << 7;
const FS_MAKE_REG: u64 = 1 << 8;
const FS_MAKE_SOCK: u64 = 1 << 9;
const FS_MAKE_FIFO: u64 = 1 << 10;
const FS_MAKE_BLOCK: u64 = 1 << 11;
const FS_MAKE_SYM: u64 = 1 << 12;
/// ABI 2.
const FS_REFER: u64 = 1 << 13;
/// ABI 3.
const FS_TRUNCATE: u64 = 1 << 14;
/// ABI 5.
const FS_IOCTL_DEV: u64 = 1 << 15;
/// ABI 4.
const NET_BIND_TCP: u64 = 1 << 0;
const NET_CONNECT_TCP: u64 = 1 << 1;
/// ABI 6.
const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1 << 0;
const SCOPE_SIGNAL: u64 = 1 << 1;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

/// What a pager may do beneath one directory it opened.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Beneath {
    /// Make, replace, write and remove ordinary files: where it writes
    /// its done file and the order it learned.
    Write,
    /// Only remove files: where its sockets are, which it removes as it
    /// exits.
    Remove,
}

impl Beneath {
    fn access(self, abi: i64) -> u64 {
        let truncate = if abi >= 3 { FS_TRUNCATE } else { 0 };
        match self {
            Self::Write => FS_WRITE_FILE | FS_REMOVE_FILE | FS_MAKE_REG | truncate,
            Self::Remove => FS_REMOVE_FILE,
        }
    }
}

/// How far a pager could confine itself.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Confined {
    /// With this Landlock ABI version.
    Abi(i64),
    /// Not at all: the kernel has no Landlock, or it is turned off.
    Unsupported,
}

/// The Landlock ABI version the kernel offers, or `None` without one.
fn abi() -> Option<i64> {
    // SAFETY: asking for the version passes no attributes.
    let version = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<RulesetAttr>(),
            0_usize,
            CREATE_RULESET_VERSION,
        )
    };
    (version > 0).then_some(version)
}

/// Confines the calling thread, and every thread and process it starts
/// from now on, to `rules`: see the module comment. Call it while the
/// process has a single thread, so that none escapes. It sets
/// `no_new_privs` too, which a pager that never executes anything does not
/// miss.
///
/// # Errors
///
/// Landlock is there but refuses the rules or the restriction.
pub fn confine(rules: &[(BorrowedFd<'_>, Beneath)]) -> io::Result<Confined> {
    let Some(abi) = abi() else {
        return Ok(Confined::Unsupported);
    };
    let mut handled_access_fs = FS_EXECUTE
        | FS_WRITE_FILE
        | FS_READ_FILE
        | FS_READ_DIR
        | FS_REMOVE_DIR
        | FS_REMOVE_FILE
        | FS_MAKE_CHAR
        | FS_MAKE_DIR
        | FS_MAKE_REG
        | FS_MAKE_SOCK
        | FS_MAKE_FIFO
        | FS_MAKE_BLOCK
        | FS_MAKE_SYM;
    if abi >= 2 {
        handled_access_fs |= FS_REFER;
    }
    if abi >= 3 {
        handled_access_fs |= FS_TRUNCATE;
    }
    if abi >= 5 {
        handled_access_fs |= FS_IOCTL_DEV;
    }
    let attr = RulesetAttr {
        handled_access_fs,
        handled_access_net: if abi >= 4 {
            NET_BIND_TCP | NET_CONNECT_TCP
        } else {
            0
        },
        scoped: if abi >= 6 {
            SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL
        } else {
            0
        },
    };
    // Older kernels take a shorter attribute, and refuse a longer one
    // unless what they do not know is zero, which it is above.
    let size = match abi {
        1..=3 => std::mem::size_of::<u64>(),
        4 | 5 => 2 * std::mem::size_of::<u64>(),
        _ => std::mem::size_of::<RulesetAttr>(),
    };
    // SAFETY: `attr` is a valid ruleset attribute at least `size` long.
    let raw = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &raw const attr,
            size,
            0_u32,
        )
    };
    if raw < 0 {
        return Err(io::Error::last_os_error());
    }
    let fd = i32::try_from(raw).map_err(io::Error::other)?;
    // SAFETY: the syscall returned a new descriptor this function owns.
    let ruleset = unsafe { OwnedFd::from_raw_fd(fd) };
    for (dir, beneath) in rules {
        let rule = PathBeneathAttr {
            allowed_access: beneath.access(abi),
            parent_fd: dir.as_raw_fd(),
        };
        // SAFETY: `rule` is a valid path-beneath attribute and both
        // descriptors are open.
        let added = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                ruleset.as_raw_fd(),
                RULE_PATH_BENEATH,
                &raw const rule,
                0_u32,
            )
        };
        if added < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    nix::sys::prctl::set_no_new_privs()?;
    // SAFETY: restricts this thread with an open ruleset.
    let restricted =
        unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset.as_raw_fd(), 0_u32) };
    if restricted < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(Confined::Abi(abi))
}

#[cfg(test)]
mod tests {
    use std::os::fd::AsFd;
    use std::os::unix::net::UnixListener;

    use super::*;

    /// Required where the kernel lists Landlock among its security
    /// modules; elsewhere the pager says it is unconfined, and so does
    /// this test.
    #[test]
    fn a_confined_pager_writes_only_where_it_was_given() {
        let required = std::fs::read_to_string("/sys/kernel/security/lsm")
            .is_ok_and(|modules| modules.split(',').any(|name| name.trim() == "landlock"));
        let root = tempfile::tempdir().unwrap();
        let (write, remove) = (root.path().join("write"), root.path().join("remove"));
        std::fs::create_dir(&write).unwrap();
        std::fs::create_dir(&remove).unwrap();
        std::fs::write(remove.join("old.sock"), b"").unwrap();
        let elsewhere = root.path().join("elsewhere");
        std::fs::write(&elsewhere, b"secret").unwrap();
        let outcome = std::thread::spawn(move || {
            let (w, r) = (
                std::fs::File::open(&write).unwrap(),
                std::fs::File::open(&remove).unwrap(),
            );
            let confined =
                confine(&[(w.as_fd(), Beneath::Write), (r.as_fd(), Beneath::Remove)]).unwrap();
            let tcp = std::net::TcpListener::bind("127.0.0.1:0");
            (
                confined,
                std::fs::write(write.join("done"), b"done").is_ok(),
                std::fs::remove_file(remove.join("old.sock")).is_ok(),
                std::fs::read(&elsewhere).is_ok(),
                std::fs::read("/etc/hostname").is_ok() || std::fs::read("/etc/passwd").is_ok(),
                std::fs::write(remove.join("new"), b"").is_ok(),
                UnixListener::bind(root.path().join("x.sock")).is_ok(),
                tcp,
            )
        })
        .join()
        .unwrap();
        let (confined, done_written, socket_removed, read_elsewhere, read_etc, made, bound, tcp) =
            outcome;
        match confined {
            Confined::Unsupported => {
                assert!(!required, "the kernel lists Landlock but has none");
                eprintln!("no Landlock here: the pager would run unconfined");
            }
            Confined::Abi(abi) => {
                assert!(done_written, "it may write where it was given");
                assert!(socket_removed, "it may remove its sockets");
                assert!(!read_elsewhere, "it read a file it was not given");
                assert!(!read_etc, "it read the host's /etc");
                assert!(!made, "it made a file where it may only remove");
                assert!(!bound, "it made a socket outside what it was given");
                if abi >= 4 {
                    assert!(tcp.is_err(), "it may use no TCP");
                }
            }
        }
    }
}
