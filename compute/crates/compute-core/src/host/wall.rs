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

/// Readings kept to tell a rate from: more than [`WINDOW`] has at twelve a
/// second and the ones taken with the rest.
const KEPT: usize = 32;

/// How far back the rate goes: two seconds, and a late reading.
const WINDOW: Duration = Duration::from_millis(2250);

/// Readings closer together than this say nothing of a rate.
const APART: Duration = Duration::from_millis(500);

/// How little is left before the wall.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Rush {
    /// Enough for the kernel to be given its time, or nobody knows.
    #[default]
    None,
    /// At the rate it goes, less than a guest asked now needs to answer and
    /// free memory ([`Outgrowth::soon`]).
    Soon,
    /// Hardly any, at whatever rate ([`Outgrowth::last_room`]).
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

    /// Whether the room left lasts `time` from the latest reading at the
    /// rate of the last ones. Also when there are too few to tell.
    fn lasts(&self, time: Duration) -> bool {
        let (over, oldest, newest) = self.lately();
        let went = oldest.saturating_sub(newest);
        // `room / (went / over) >= time`, without dividing.
        over < APART || u128::from(newest) * over.as_millis() >= u128::from(went) * time.as_millis()
    }

    /// Bytes that go in `time` at the rate of the last readings; none when
    /// there are too few to tell, or more room comes than goes.
    pub fn goes(&self, time: Duration) -> u64 {
        let (over, oldest, newest) = self.lately();
        if over < APART {
            return 0;
        }
        let went = u128::from(oldest.saturating_sub(newest));
        u64::try_from(went * time.as_millis() / over.as_millis()).unwrap_or(u64::MAX)
    }

    /// The room left at the latest reading.
    pub fn room(&self) -> u64 {
        self.readings[0].map_or(u64::MAX, |reading| reading.room)
    }

    /// How little is left before the wall.
    ///
    /// With hardly any left the rate says nothing more: past their
    /// `memory.high` the kernel holds all sandboxes back, so what they
    /// still ask for no longer shows, and it is taken at once when one of
    /// them is let go. Only room that comes back counts for them, and only
    /// while it does: what came back a second ago may be going again.
    pub fn rush(&self, rule: Outgrowth) -> Rush {
        let before = self.before();
        let newest = self.room();
        let returns = before.is_some_and(|before| newest > before + rule.last_room / 8);
        if newest < rule.last_room && before.is_some() && !returns {
            Rush::Last
        } else if !self.lasts(rule.soon) {
            Rush::Soon
        } else {
            Rush::None
        }
    }

    /// The room at the last reading at least [`APART`] before the latest,
    /// within the window.
    fn before(&self) -> Option<u64> {
        let newest = self.readings[0]?;
        self.readings
            .iter()
            .flatten()
            .map(|reading| (newest.at.saturating_since(reading.at), reading.room))
            .find(|(since, _)| *since >= APART)
            .filter(|(since, _)| *since <= WINDOW)
            .map(|(_, room)| room)
    }

    /// The room at the first and the last reading of the window, and the
    /// time between them.
    fn lately(&self) -> (Duration, u64, u64) {
        let Some(newest) = self.readings[0] else {
            return (Duration::ZERO, u64::MAX, u64::MAX);
        };
        let oldest = self
            .readings
            .iter()
            .flatten()
            .take_while(|reading| newest.at.saturating_since(reading.at) <= WINDOW)
            .last()
            .unwrap_or(&newest);
        let over = newest.at.saturating_since(oldest.at);
        (over, oldest.room, newest.room)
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
        assert_eq!(rush(1000, &[200, 200]), Rush::None);
        assert_eq!(rush(1000, &[100, 900]), Rush::None, "it grows");
        // 100 MiB/s with 600 left: six seconds.
        assert_eq!(rush(1000, &[800, 700, 600]), Rush::None);
    }

    #[test]
    fn room_that_does_not_last_is_a_rush_by_how_long_it_lasts() {
        // 100 MiB/s with 600 left lasts six seconds, with 400 four.
        assert_eq!(rush(1000, &[700, 600, 500, 400]), Rush::Soon);
        assert_eq!(rush(1000, &[2300, 1300, 300]), Rush::Soon);
        // The same, read four times a second.
        assert_eq!(rush(250, &[475, 450, 425, 400]), Rush::Soon);
    }

    #[test]
    fn hardly_any_room_is_a_rush_at_any_rate_unless_it_comes_back() {
        assert_eq!(rush(250, &[400, 300, 200]), Rush::Soon);
        assert_eq!(rush(250, &[400, 300, 127]), Rush::Last);
        // Held back by the kernel: the rate says it would last for ever.
        assert_eq!(rush(250, &[66; 12]), Rush::Last);
        assert_eq!(rush(250, &[66, 65, 67, 66, 67]), Rush::Last);
        assert_eq!(rush(250, &[40, 60, 80]), Rush::None);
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
    fn room_that_came_back_and_goes_again_is_no_room_that_comes_back() {
        let rose = [20, 20, 20, 120, 120];
        assert_eq!(rush(250, &rose), Rush::None, "it has just come");
        let goes = [&rose[..], &[110, 100, 90]].concat();
        assert_eq!(rush(250, &goes), Rush::Last);
    }

    #[test]
    fn what_goes_in_a_while_follows_the_rate() {
        let mut wall = Wall::default();
        let mut goes = |second, room: u64| {
            let at = At::from_duration(Duration::from_secs(second));
            wall.read(at, Some(room * MIB));
            wall.goes(Duration::from_secs(10)) / MIB
        };
        assert_eq!(goes(0, 900), 0, "one reading has no rate");
        assert_eq!(goes(1, 700), 2000);
        assert_eq!(goes(2, 600), 1500);
        assert_eq!(goes(3, 2000), 0, "more comes than goes");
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
