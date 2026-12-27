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
//! That rate is what the room shrank by, or what sandboxes took within
//! their requests if that is more: what the kernel still squeezes out of a
//! borrower hides for a while how fast its neighbours grow, and ends the
//! sooner the less of it compresses.

use std::time::Duration;

use crate::policy::Outgrowth;
use crate::time::At;

/// Readings kept to tell a rate from. With a reading a second it is that
/// of the last three seconds: one burst between two readings counts by a
/// third.
const KEPT: usize = 4;

/// Readings closer together than this say nothing of a rate.
const APART: Duration = Duration::from_millis(500);

/// About how far apart readings are.
pub(crate) const READING: Duration = Duration::from_secs(1);

/// How little time is left before the wall.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) enum Rush {
    /// Enough for the kernel to be given its time, or nobody knows.
    #[default]
    None,
    /// Less than a guest asked now needs to answer and free memory
    /// ([`Outgrowth::soon`]).
    Soon,
    /// The next reading may be the last at which ending a VM still helps:
    /// a guest not asked now has no time to answer.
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
    /// What sandboxes took within their requests since the reading before.
    grown: u64,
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
    /// forgets those before it. Since the reading before, sandboxes took
    /// `grown` bytes more within their requests.
    pub fn read(&mut self, now: At, room: Option<u64>, grown: u64) {
        let Some(room) = room else {
            *self = Self::default();
            return;
        };
        self.readings.rotate_right(1);
        self.readings[0] = Some(Reading {
            at: now,
            room,
            grown,
        });
    }

    /// The room left and how fast it goes: the bytes it shrank by lately,
    /// or that sandboxes took within their requests if that is more, and
    /// over how long. `None` with too few readings, or when it does not
    /// shrink.
    fn shrinking(&self) -> Option<(u64, u64, Duration)> {
        let mut readings = self.readings.iter().flatten();
        let newest = readings.next()?;
        let (mut oldest, mut grown) = (newest, 0_u64);
        for reading in readings {
            // What one says was grown came before it.
            grown = grown.saturating_add(oldest.grown);
            oldest = reading;
        }
        let over = newest.at.saturating_since(oldest.at);
        let went = oldest.room.saturating_sub(newest.room).max(grown);
        (went > 0 && over >= APART).then_some((newest.room, went, over))
    }

    /// How little time is left before the wall at the rate of the last
    /// readings.
    pub fn rush(&self, rule: Outgrowth) -> Rush {
        let Some((room, shrank, over)) = self.shrinking() else {
            return Rush::None;
        };
        // `room / (shrank / over) < limit`, without dividing.
        let within = |limit: Duration| {
            u128::from(room) * over.as_millis() < u128::from(shrank) * limit.as_millis()
        };
        if within(rule.last_call) {
            Rush::Last
        } else if within(rule.last_call + READING) {
            Rush::Close
        } else if within(rule.soon) {
            Rush::Soon
        } else {
            Rush::None
        }
    }

    /// Whether the room would last with `bytes` more until the next reading,
    /// about a second from now, and a second more to still act on it.
    pub fn lasts_a_reading_with(&self, bytes: u64) -> bool {
        self.shrinking().is_none_or(|(room, shrank, over)| {
            u128::from(room.saturating_add(bytes)) * over.as_millis()
                > u128::from(shrank) * 2 * READING.as_millis()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1 << 20;

    /// The rush after a reading a second of `rooms`, in MiB.
    fn rush(rooms: &[u64]) -> Rush {
        let mut wall = Wall::default();
        for (second, room) in (0..).zip(rooms) {
            wall.read(
                At::from_duration(Duration::from_secs(second)),
                Some(room * MIB),
                0,
            );
        }
        wall.rush(Outgrowth::default())
    }

    #[test]
    fn room_that_lasts_is_no_rush() {
        assert_eq!(rush(&[]), Rush::None);
        assert_eq!(rush(&[100]), Rush::None, "one reading has no rate");
        assert_eq!(rush(&[100, 100]), Rush::None);
        assert_eq!(rush(&[100, 900]), Rush::None, "it grows");
        // 100 MiB/s with 600 left: six seconds.
        assert_eq!(rush(&[900, 800, 700, 600]), Rush::None);
    }

    #[test]
    fn room_that_does_not_last_is_a_rush_by_how_long_it_lasts() {
        // 100 MiB/s with 400 left, then with 300 and 200.
        assert_eq!(rush(&[700, 600, 500, 400]), Rush::Soon);
        assert_eq!(rush(&[600, 500, 400, 300]), Rush::Close);
        assert_eq!(rush(&[500, 400, 300, 200]), Rush::Last);
        assert_eq!(rush(&[300, 0]), Rush::Last);
    }

    #[test]
    fn a_burst_counts_by_its_share_of_the_last_readings() {
        // 300 MiB in one second alone would last under three; over three
        // seconds it lasts nine.
        assert_eq!(rush(&[1200, 1200, 1200, 900]), Rush::None);
        // What came before the last four readings is forgotten.
        assert_eq!(rush(&[9000, 600, 600, 600, 600]), Rush::None);
    }

    #[test]
    fn what_sandboxes_take_within_their_requests_counts_where_it_is_more() {
        // The room stays as it is, since a borrower gives back as much.
        let mut wall = Wall::default();
        let mut rushes = Vec::new();
        for second in 0..4 {
            let at = At::from_duration(Duration::from_secs(second));
            wall.read(at, Some(400 * MIB), 100 * MIB);
            rushes.push(wall.rush(Outgrowth::default()));
        }
        // The first says what was taken before it, over a time not known.
        assert_eq!(rushes, [Rush::None, Rush::Soon, Rush::Soon, Rush::Soon]);
    }

    #[test]
    fn a_reading_that_is_missing_forgets_the_rate() {
        let mut wall = Wall::default();
        let at = |secs| At::from_duration(Duration::from_secs(secs));
        wall.read(at(0), Some(900 * MIB), 0);
        wall.read(at(1), None, 0);
        wall.read(at(2), Some(100 * MIB), 900 * MIB);
        assert_eq!(wall.rush(Outgrowth::default()), Rush::None);
    }
}
