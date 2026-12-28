//! How soon sandboxes together reach the most memory they may hold, past
//! which the kernel ends one of them (ADR 24).
//!
//! The kernel's choice there is not the host's: it takes the largest
//! process, whoever borrowed, and while that one's memory is still coming
//! back it may take the next. So a sandbox within its request is only safe
//! while the wall is never reached. The host therefore keeps the room left
//! below it at the last few readings, and acts early when at the rate it
//! has been going lately it will not last: whoever grows, a borrower the
//! kernel cannot hold is the one that pays.
//!
//! The rate is that of the last two seconds: long enough that one burst
//! between two readings does not count as if it went on, short enough that
//! a sandbox that stops growing soon counts for nothing. The later the host
//! may look again, the earlier it would have to act, and the more often for
//! growth that stops by itself; so the agent reads the wall more often than
//! the rest while a host is short ([`crate::Input::MemoryWall`]).

use std::time::Duration;

use crate::policy::Outgrowth;
use crate::time::At;

/// Readings kept to tell a rate from: more than [`WINDOW`] has at four a
/// second and the ones taken with the rest.
const KEPT: usize = 16;

/// How far back the rate goes: two seconds, and a late reading.
const WINDOW: Duration = Duration::from_millis(2250);

/// Readings closer together than this say nothing of a rate.
const APART: Duration = Duration::from_millis(500);

/// How long before ending a VM its guest is asked at the latest, so that
/// the last call finds one that was: one reading.
const BEFORE_LAST: Duration = Duration::from_millis(250);

/// How little time is left before the wall.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Rush {
    /// Enough for the kernel to be given its time, or nobody knows.
    #[default]
    None,
    /// Less than a guest asked now needs to answer and free memory
    /// ([`Outgrowth::soon`]).
    Soon,
    /// The last call is next: whoever is to be ended then has to be asked
    /// now.
    Close,
    /// Less than ending a VM needs for its memory to come back
    /// ([`Outgrowth::last_call`]).
    Last,
}

/// One reading.
#[derive(Clone, Copy, Debug)]
struct Reading {
    at: At,
    /// The room left below the wall.
    room: u64,
}

/// The room below the wall, at the last few readings.
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Wall {
    /// The newest first.
    readings: [Option<Reading>; KEPT],
}

impl Wall {
    /// Takes in a reading of the room left at `now`; `None` where nothing
    /// limits the sandboxes together, or it could not be read, which
    /// forgets those before it.
    pub fn read(&mut self, now: At, room: Option<u64>) {
        let Some(room) = room else {
            *self = Self::default();
            return;
        };
        self.readings.rotate_right(1);
        self.readings[0] = Some(Reading { at: now, room });
    }

    /// When the latest reading was taken.
    pub fn read_at(&self) -> Option<At> {
        self.readings[0].map(|reading| reading.at)
    }

    /// Whether the room left, with `more` bytes, lasts `time` from the
    /// latest reading at the rate of the last ones. Also when there are too
    /// few to tell.
    pub fn lasts(&self, time: Duration, more: u64) -> bool {
        let Some(newest) = self.readings[0] else {
            return true;
        };
        let oldest = self
            .readings
            .iter()
            .flatten()
            .take_while(|reading| newest.at.saturating_since(reading.at) <= WINDOW)
            .last()
            .unwrap_or(&newest);
        let over = newest.at.saturating_since(oldest.at);
        let went = oldest.room.saturating_sub(newest.room);
        // `room / (went / over) >= time`, without dividing.
        over < APART
            || u128::from(newest.room.saturating_add(more)) * over.as_millis()
                >= u128::from(went) * time.as_millis()
    }

    /// The room left at the latest reading.
    pub fn room(&self) -> u64 {
        self.readings[0].map_or(u64::MAX, |reading| reading.room)
    }

    /// How little time is left before the wall.
    pub fn rush(&self, rule: Outgrowth) -> Rush {
        let little = self.room() < rule.last_room;
        if little && !self.lasts(rule.last_call, 0) {
            Rush::Last
        } else if little && !self.lasts(rule.last_call + BEFORE_LAST, 0) {
            Rush::Close
        } else if !self.lasts(rule.soon, 0) {
            Rush::Soon
        } else {
            Rush::None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1 << 20;

    /// The rush after readings of `rooms`, in MiB, `apart` milliseconds
    /// apart.
    fn rush(apart: u64, rooms: &[u64]) -> Rush {
        let mut wall = Wall::default();
        for (n, room) in (0..).zip(rooms) {
            wall.read(
                At::from_duration(Duration::from_millis(n * apart)),
                Some(room * MIB),
            );
        }
        wall.rush(Outgrowth::default())
    }

    #[test]
    fn room_that_lasts_is_no_rush() {
        assert_eq!(rush(1000, &[]), Rush::None);
        assert_eq!(rush(1000, &[100]), Rush::None, "one reading has no rate");
        assert_eq!(rush(1000, &[100, 100]), Rush::None);
        assert_eq!(rush(1000, &[100, 900]), Rush::None, "it grows");
        // 100 MiB/s with 600 left: six seconds.
        assert_eq!(rush(1000, &[800, 700, 600]), Rush::None);
    }

    #[test]
    fn room_that_does_not_last_is_a_rush_by_how_long_it_lasts() {
        // 100 MiB/s with 200 left, then with 70 and 50.
        assert_eq!(rush(1000, &[400, 300, 200]), Rush::Soon);
        assert_eq!(rush(1000, &[270, 170, 70]), Rush::Close);
        assert_eq!(rush(1000, &[250, 150, 50]), Rush::Last);
        assert_eq!(rush(1000, &[300, 0]), Rush::Last);
        // The same, read four times a second.
        assert_eq!(rush(250, &[475, 450, 425, 400]), Rush::Soon);
        assert_eq!(rush(250, &[125, 100, 75, 50]), Rush::Last);
    }

    #[test]
    fn a_burst_counts_by_its_share_of_the_last_two_seconds() {
        // 400 MiB in one second alone would last three; over two seconds it
        // lasts six.
        assert_eq!(rush(1000, &[1600, 1600, 1200]), Rush::None);
        assert_eq!(rush(1000, &[1600, 1200]), Rush::Soon);
        // What came before is forgotten.
        assert_eq!(rush(1000, &[9000, 600, 600, 600]), Rush::None);
        let still = [&[2000, 1500, 1000, 500][..], &[400; 9]].concat();
        assert_eq!(rush(250, &still), Rush::None);
    }

    #[test]
    fn readings_too_close_together_say_nothing() {
        assert_eq!(rush(100, &[400, 300, 200, 100]), Rush::None);
        assert_eq!(rush(100, &[600, 500, 400, 300, 200, 100]), Rush::Last);
    }

    #[test]
    fn however_fast_it_goes_there_is_no_last_call_while_enough_is_left() {
        assert_eq!(rush(250, &[2300, 1300, 300]), Rush::Soon);
        assert_eq!(rush(250, &[2300, 1300, 255]), Rush::Last);
    }

    #[test]
    fn more_room_makes_it_last_longer() {
        let mut wall = Wall::default();
        for (second, room) in [(0, 300), (1, 200), (2, 100)] {
            let at = At::from_duration(Duration::from_secs(second));
            wall.read(at, Some(room * MIB));
        }
        assert!(!wall.lasts(Duration::from_secs(2), 0));
        assert!(wall.lasts(Duration::from_secs(2), 100 * MIB));
    }

    #[test]
    fn a_reading_that_is_missing_forgets_the_rate() {
        let mut wall = Wall::default();
        let at = |secs| At::from_duration(Duration::from_secs(secs));
        wall.read(at(0), Some(900 * MIB));
        wall.read(at(1), None);
        wall.read(at(2), Some(100 * MIB));
        assert_eq!(wall.rush(Outgrowth::default()), Rush::None);
        assert_eq!(wall.read_at(), Some(at(2)));
    }
}
