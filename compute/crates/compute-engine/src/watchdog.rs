//! The kernel watchdog a host's guard holds: if the guard stops feeding it,
//! the machine reboots, which stops every VM for certain.
//!
//! The device is set up when the host is: `softdog` (or a hardware
//! watchdog) loaded with the lease terms' timeout and `nowayout`, so that
//! closing the device, even after the magic `V`, never disarms it. The
//! guard checks both before it relies on the device, and never writes `V`.
//!
//! Opening an armed device feeds it, and so does closing it, since the
//! kernel cannot stop it then. So the guard opens it only when it may feed
//! it, and has systemd keep it open (its file descriptor store) for as long
//! as the guard's service is loaded: a guard that ends, however it ends,
//! then does not close it, and the next guard takes it over without
//! opening it.
//!
//! A machine going down needs longer than the timeout to finish once its
//! guard has ended, so the guard, having stopped the VMs, lengthens it
//! ([`Watchdog::lengthen`]) as it ends then; a machine that hangs on its
//! way down is still reset, that much later. One that comes up again
//! without a new kernel (systemd's `soft-reboot`) finds it lengthened and
//! still armed, kept open for it or not, so [`Watchdog::adopt`] and
//! [`Watchdog::open`] shorten it back to the timeout wanted. A device not
//! armed yet is never one an earlier guard lengthened: it is refused
//! unless set up as wanted, before opening could arm it.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write as _};
use std::os::fd::{AsFd, BorrowedFd};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// An open watchdog device, armed from the moment it was opened.
#[derive(Debug)]
pub struct Watchdog {
    file: File,
}

impl Watchdog {
    /// Opens `device` (such as `/dev/watchdog0`) after checking, in its
    /// `sysfs` directory, that it fires `timeout` after the last feed and
    /// cannot be disarmed. Opening arms it: from then on the caller feeds
    /// it at least once a timeout, or the machine reboots.
    ///
    /// A device that cannot be disarmed but fires later than `timeout`,
    /// and is armed already, as one an earlier guard lengthened as the
    /// machine went down ([`Self::lengthen`]) is after a `soft-reboot`, is
    /// set to fire `timeout` after the last feed as it is opened. One that
    /// is not armed yet is refused unopened, as any other.
    pub fn open(device: &Path, timeout: Duration) -> io::Result<Self> {
        let lengthened = Self::usable(device, timeout)?;
        let file = OpenOptions::new().write(true).open(device)?;
        Self { file }.shortened(lengthened, device, timeout)
    }

    /// Takes over `file`, `device` opened by an earlier guard (and kept open
    /// since), after the same checks as [`Self::open`] and that `file` is
    /// that device, which it shortens as [`Self::open`] does if an earlier
    /// guard lengthened it (a `soft-reboot` keeps the descriptor). It is
    /// armed already, and nothing feeds it until the caller does but that
    /// shortening.
    pub fn adopt(file: File, device: &Path, timeout: Duration) -> io::Result<Self> {
        let lengthened = Self::usable(device, timeout)?;
        let kept = rustix::fs::fstat(&file)?;
        let wanted = rustix::fs::stat(device)?;
        let character = |stat: &rustix::fs::Stat| {
            rustix::fs::FileType::from_raw_mode(stat.st_mode)
                == rustix::fs::FileType::CharacterDevice
        };
        if !character(&kept) || !character(&wanted) || kept.st_rdev != wanted.st_rdev {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("the kept file is not the watchdog {}", device.display()),
            ));
        }
        Self { file }.shortened(lengthened, device, timeout)
    }

    /// Checks `device` before it is opened or taken over: `Ok(false)` if
    /// it is set up as `timeout` wants, `Ok(true)` if it is armed and
    /// lengthened by an earlier guard ([`fires_later`]), else the reason it
    /// cannot be used.
    fn usable(device: &Path, timeout: Duration) -> io::Result<bool> {
        match checked(device, timeout) {
            Ok(()) => Ok(false),
            Err(_) if lengthened(device, timeout) => Ok(true),
            Err(error) => Err(error),
        }
    }

    /// This watchdog, set back to fire `timeout` after the last feed if
    /// it was `lengthened`, which feeds it.
    fn shortened(mut self, lengthened: bool, device: &Path, timeout: Duration) -> io::Result<Self> {
        if lengthened {
            let seconds = i32::try_from(timeout.as_secs()).unwrap_or(i32::MAX);
            self.set_timeout(seconds)?;
            checked(device, timeout)?;
        }
        Ok(self)
    }

    /// Restarts the watchdog's countdown.
    pub fn feed(&mut self) -> io::Result<()> {
        // Any byte but `V` feeds it.
        self.file.write_all(b"k")
    }

    /// Makes the watchdog `device` (the one this is open on) fire
    /// `wanted` after the last feed from now on, or as long as the device
    /// counts (its `sysfs` `max_timeout`) if less, which feeds it
    /// (`WDIOC_SETTIMEOUT`), and returns the timeout the device took.
    /// `nowayout` still holds: it stays armed.
    ///
    /// # Errors
    ///
    /// When the device refuses the timeout.
    pub fn lengthen(&mut self, device: &Path, wanted: Duration) -> io::Result<Duration> {
        let most = sysfs_dir(device)
            .and_then(|sysfs| fs::read_to_string(sysfs.join("max_timeout")))
            .ok()
            .and_then(|most| most.trim().parse::<u64>().ok())
            .filter(|most| *most > 0);
        let took = self.set_timeout(longest(wanted, most))?;
        Ok(Duration::from_secs(u64::try_from(took).unwrap_or(0)))
    }

    /// Sets the timeout to `seconds` (`WDIOC_SETTIMEOUT`), which feeds the
    /// watchdog, and returns the one the device took.
    fn set_timeout(&mut self, mut seconds: i32) -> io::Result<i32> {
        use rustix::ioctl::{Updater, ioctl};

        // SAFETY: `SET_TIMEOUT` is `WDIOC_SETTIMEOUT`, `_IOWR('W', 6, int)`,
        // whose argument is an `int` the kernel reads the timeout from and
        // writes the one it took to.
        unsafe { ioctl(&self.file, Updater::<SET_TIMEOUT, i32>::new(&mut seconds)) }?;
        Ok(seconds)
    }
}

/// `WDIOC_SETTIMEOUT` of `linux/watchdog.h`.
const SET_TIMEOUT: rustix::ioctl::Opcode = rustix::ioctl::opcode::read_write::<i32>(b'W', 6);

/// The whole seconds of `wanted`, or `most` if less, as an `int`.
fn longest(wanted: Duration, most: Option<u64>) -> i32 {
    let seconds = most.map_or(wanted.as_secs(), |most| wanted.as_secs().min(most));
    i32::try_from(seconds).unwrap_or(i32::MAX)
}

impl AsFd for Watchdog {
    fn as_fd(&self) -> BorrowedFd<'_> {
        self.file.as_fd()
    }
}

/// Checks `device`'s timeout and `nowayout` as `sysfs` shows them.
fn checked(device: &Path, timeout: Duration) -> io::Result<()> {
    let sysfs = sysfs_dir(device)?;
    let read = |name: &str| -> io::Result<String> {
        fs::read_to_string(sysfs.join(name)).map(|value| value.trim().to_owned())
    };
    check(&read("timeout")?, &read("nowayout")?, timeout)
}

/// Whether `device`, as `sysfs` shows it, is armed, cannot be disarmed and
/// fires later than `timeout`, as one lengthened as its machine went down
/// does.
fn lengthened(device: &Path, timeout: Duration) -> bool {
    sysfs_dir(device).is_ok_and(|sysfs| {
        let read = |name: &str| fs::read_to_string(sysfs.join(name)).unwrap_or_default();
        fires_later(&read("state"), &read("timeout"), &read("nowayout"), timeout)
    })
}

/// Whether a device whose `sysfs` shows `state`, `seconds` and `nowayout`
/// is armed (`active`), cannot be disarmed and fires later than `timeout`:
/// only an earlier guard, having opened it, can have lengthened it. One
/// not armed yet that fires later is set up otherwise (a hardware
/// watchdog whose shortest timeout is longer, say), and opening it would
/// arm what may not take `timeout`.
fn fires_later(state: &str, seconds: &str, nowayout: &str, timeout: Duration) -> bool {
    state.trim() == "active"
        && nowayout.trim() == "1"
        && seconds
            .trim()
            .parse::<u64>()
            .is_ok_and(|seconds| Duration::from_secs(seconds) > timeout)
}

/// The `sysfs` directory of watchdog `device`: `/dev/watchdogN` is
/// `/sys/class/watchdog/watchdogN`, and `/dev/watchdog` is the first one.
fn sysfs_dir(device: &Path) -> io::Result<PathBuf> {
    let name = device
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "no watchdog device name"))?;
    let name = if name == "watchdog" {
        "watchdog0"
    } else {
        name
    };
    Ok(Path::new("/sys/class/watchdog").join(name))
}

/// Checks a device's `timeout` (whole seconds) and `nowayout` as `sysfs`
/// shows them against the `timeout` wanted.
fn check(seconds: &str, nowayout: &str, timeout: Duration) -> io::Result<()> {
    let invalid = |message: String| io::Error::new(io::ErrorKind::InvalidData, message);
    let seconds: u64 = seconds
        .parse()
        .map_err(|_| invalid(format!("watchdog timeout {seconds:?} is not whole seconds")))?;
    if Duration::from_secs(seconds) != timeout {
        return Err(invalid(format!(
            "the watchdog fires {seconds} s after the last feed, the lease needs {} s",
            timeout.as_secs_f64()
        )));
    }
    if nowayout != "1" {
        return Err(invalid(
            "the watchdog can be disarmed (load it with nowayout=1)".to_owned(),
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_timeout_is_set_as_linux_watchdog_h_says() {
        assert_eq!(u64::from(SET_TIMEOUT), 0xC004_5706);
        let ten_minutes = Duration::from_secs(600);
        assert_eq!(longest(ten_minutes, None), 600);
        assert_eq!(longest(ten_minutes, Some(65_535)), 600);
        assert_eq!(longest(ten_minutes, Some(300)), 300, "as long as it counts");
    }

    #[test]
    fn only_a_lengthened_watchdog_that_stays_armed_is_shortened_as_it_opens() {
        let three = Duration::from_secs(3);
        let active = "active\n";
        assert!(
            fires_later(active, "600\n", "1\n", three),
            "lengthened going down"
        );
        assert!(!fires_later(active, "3", "1", three), "as wanted");
        assert!(
            !fires_later(active, "1", "1", three),
            "shorter: refused as before"
        );
        assert!(!fires_later(active, "600", "0", three), "can be disarmed");
        assert!(!fires_later("", "", "", three), "unreadable");
    }

    /// A watchdog not armed yet that fires later than wanted, such as a
    /// hardware one whose shortest timeout is longer, is refused before
    /// it is opened, as it was before lengthening existed: opening would
    /// arm a device that may not take the timeout, and a guard that then
    /// fails would leave it to reset the machine at every boot.
    #[test]
    fn a_watchdog_not_armed_yet_is_never_taken_for_a_lengthened_one() {
        let three = Duration::from_secs(3);
        assert!(!fires_later("inactive\n", "30\n", "1\n", three));
        assert!(!fires_later("inactive", "600", "1", three));
    }

    #[test]
    fn devices_map_to_their_sysfs_directory() {
        assert_eq!(
            sysfs_dir(Path::new("/dev/watchdog")).unwrap(),
            Path::new("/sys/class/watchdog/watchdog0")
        );
        assert_eq!(
            sysfs_dir(Path::new("/dev/watchdog1")).unwrap(),
            Path::new("/sys/class/watchdog/watchdog1")
        );
    }

    #[test]
    fn only_the_lease_timeout_and_nowayout_are_taken() {
        let three = Duration::from_secs(3);
        assert!(check("3", "1", three).is_ok());
        assert!(check("60", "1", three).is_err(), "too long");
        assert!(check("3", "0", three).is_err(), "can be disarmed");
        assert!(check("three", "1", three).is_err());
    }
}
