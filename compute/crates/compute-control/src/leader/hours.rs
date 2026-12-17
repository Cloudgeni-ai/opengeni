//! Project UTC into wall time, never the reverse. Both occurrences of a
//! repeated minute match; a skipped minute needs no synthetic transition.
use anyhow::{Context, ensure};
use chrono::{DateTime, Datelike, NaiveTime, Utc, Weekday};
use chrono_tz::Tz;
use std::str::FromStr;

#[derive(Clone, Debug)]
pub struct WorkingHours {
    zone: Tz,
    days: Vec<Weekday>,
    start: NaiveTime,
    end: NaiveTime,
    pub hosts: u32,
}

impl FromStr for WorkingHours {
    type Err = anyhow::Error;

    fn from_str(value: &str) -> anyhow::Result<Self> {
        let fields = value.split_whitespace().collect::<Vec<_>>();
        let [zone, days, range, hosts] = fields.as_slice() else {
            anyhow::bail!("expected zone weekdays HH:MM-HH:MM minimum");
        };
        let (start, end) = range.split_once('-').context("expected HH:MM-HH:MM")?;
        let start = NaiveTime::parse_from_str(start, "%H:%M")?;
        let end = NaiveTime::parse_from_str(end, "%H:%M")?;
        ensure!(start != end, "working hours must have a distinct end");
        let days = days
            .split(',')
            .map(|day| {
                day.parse()
                    .map_err(|_| anyhow::anyhow!("invalid weekday {day}"))
            })
            .collect::<anyhow::Result<_>>()?;
        Ok(Self {
            zone: zone.parse()?,
            days,
            start,
            end,
            hosts: hosts.parse()?,
        })
    }
}

impl WorkingHours {
    pub(super) fn minimum(&self, now: DateTime<Utc>, base: u32) -> u32 {
        let local = now.with_timezone(&self.zone);
        let day = local.weekday();
        let time = local.time();
        let active = if self.start < self.end {
            self.days.contains(&day) && (self.start..self.end).contains(&time)
        } else {
            (time >= self.start && self.days.contains(&day))
                || (time < self.end && self.days.contains(&day.pred()))
        };
        if active { self.hosts.max(base) } else { base }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overnight_across_both_clock_changes() {
        let hours: WorkingHours = "Europe/Oslo Sat 22:00-03:30 3".parse().unwrap();
        for (utc, expected) in [
            ("2026-03-28T20:59:59Z", 0),
            ("2026-03-28T21:00:00Z", 3),
            ("2026-03-29T01:00:00Z", 3),
            ("2026-03-29T01:30:00Z", 0),
            ("2026-10-25T00:15:00Z", 3),
            ("2026-10-25T01:15:00Z", 3),
            ("2026-10-26T01:15:00Z", 0),
        ] {
            assert_eq!(hours.minimum(utc.parse().unwrap(), 0), expected, "{utc}");
        }
    }

    #[test]
    fn weekday_bounds_and_invalid_settings() {
        let hours: WorkingHours = "UTC Mon,Fri 08:00-17:00 2".parse().unwrap();
        assert_eq!(hours.minimum("2026-12-14T08:00:00Z".parse().unwrap(), 1), 2);
        assert_eq!(hours.minimum("2026-12-18T17:00:00Z".parse().unwrap(), 1), 1);
        for invalid in [
            "Local Mon 08:00-17:00 1",
            "UTC Sat 10:00-10:00 1",
            "UTC Foo 10:00-11:00 1",
            "UTC Sun 00:00-25:00 1",
        ] {
            assert!(invalid.parse::<WorkingHours>().is_err());
        }
    }
}
