//! What the agent read at its last sample, and how the exporter reads it.

use std::time::Duration;

use compute_core::{Level, MemoryLevels, Step};
use compute_protocol::host_metrics::{ACTIVITIES, HEALTH, PRESSURE_RESOURCES, PRESSURES, STALLS};

use super::{Visitor, index_of};

/// What the agent read at its last sample, written whole each time.
/// Absent readings are `None`, never zero.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Gauges {
    /// When the agent last sampled, in milliseconds since the Unix epoch;
    /// 0 before its first sample.
    pub sampled_unix_ms: u64,
    /// Sandboxes per level, in [`Level`] order.
    pub sandboxes: [u64; 6],
    /// Host memory their VMs held per level, in bytes.
    pub memory: [u64; 6],
    /// Steps running per kind, in [`Step::ALL`] order.
    pub in_flight: [u64; Step::COUNT],
    /// Milliseconds the oldest unfinished step of each kind has run; 0
    /// when none runs.
    pub oldest_ms: [u64; Step::COUNT],
    /// Milliseconds the longest due checkpoint of a sandbox in use has
    /// been due and not done; 0 when none is due.
    pub checkpoint_overdue_ms: u64,
    /// Sandboxes broken on this host.
    pub broken: u64,
    /// Sandboxes the host does not manage until someone resolves why.
    pub blocked: u64,
    /// Sandboxes whose VM process cannot be saved.
    pub unsavable: u64,
    /// Host memory available for guests, in bytes.
    pub available: Option<u64>,
    /// Bytes zswap holds, compressed.
    pub zswap_stored: Option<u64>,
    /// Bytes of memory zswap holds, before compression.
    pub zswap_original: Option<u64>,
    /// Bytes of swap: zswap's slots, one per page it holds at its
    /// original size.
    pub swap_total: Option<u64>,
    /// Bytes of those slots free.
    pub swap_free: Option<u64>,
    /// Free pages in the huge-page pool.
    pub huge_pages_free: Option<u64>,
    /// Total stall time in microseconds, `some` and `full`, for memory,
    /// I/O and processors (as [`PRESSURE_RESOURCES`] lists them): the
    /// host's pressure stall information.
    pub pressure: [[Option<u64>; 2]; 3],
    /// Object-storage transfers a wake waits on now.
    pub transfers_foreground: Option<u64>,
    /// Background object-storage transfers running now.
    pub transfers_background: Option<u64>,
    /// Memory running sandboxes requested together, in bytes.
    pub memory_requested: u64,
    /// Host memory running sandboxes hold uncompressed above their
    /// requests, in bytes: what they borrowed.
    pub memory_borrowed: u64,
    /// Host memory running sandboxes' compressed pages take, in bytes.
    pub memory_compressed: u64,
    /// Memory of running sandboxes out of RAM, at its original size, in
    /// bytes: compressed or on swap.
    pub memory_swapped: u64,
    /// Running sandboxes by how much of the last ten seconds all their
    /// threads stalled on memory, in [`STALLS`] order.
    pub memory_stalled: [u64; 4],
    /// The borrowed memory running sandboxes may keep, where the host
    /// bounds it (ADR 24).
    pub memory_levels: Option<MemoryLevels>,
}

/// The index in [`Gauges::memory_stalled`] of a sandbox that stalled on
/// memory `stall` thousandths of the last ten seconds.
#[must_use]
pub fn stall_index(stall: u16) -> usize {
    match stall {
        0..10 => 0,
        10..100 => 1,
        100..400 => 2,
        _ => 3,
    }
}

/// Every level's name, in [`Gauges::sandboxes`] order.
pub(super) const LEVELS: [Level; 6] = [
    Level::Running,
    Level::Paused,
    Level::Compressed,
    Level::Saved,
    Level::Archived,
    Level::Remote,
];

/// A level's name on events and metrics, as on the wire.
#[must_use]
pub fn level_name(level: Level) -> &'static str {
    match level {
        Level::Running => "running",
        Level::Paused => "paused",
        Level::Compressed => "compressed",
        Level::Saved => "saved",
        Level::Archived => "archived",
        Level::Remote => "remote",
    }
}

/// The index of `level` in [`Gauges::sandboxes`].
#[must_use]
pub fn level_index(level: Level) -> usize {
    index_of(&LEVELS, &level)
}

/// Shows `each` every gauge.
pub(super) fn visit_gauges(gauges: &Gauges, each: &mut impl Visitor) {
    if gauges.sampled_unix_ms > 0 {
        each.gauge_seconds(
            "compute.sample.time",
            &[],
            Duration::from_millis(gauges.sampled_unix_ms).as_secs_f64(),
        );
    }
    for (index, level) in LEVELS.iter().enumerate() {
        let labels = [("compute.level", level_name(*level))];
        each.gauge("compute.sandbox.count", &labels, gauges.sandboxes[index]);
        each.gauge("compute.sandbox.memory", &labels, gauges.memory[index]);
    }
    for step in Step::ALL {
        let labels = [("compute.step", crate::protocol::step_name(step))];
        each.gauge(
            "compute.step.in_flight",
            &labels,
            gauges.in_flight[step.index()],
        );
        each.gauge_seconds(
            "compute.step.oldest_age",
            &labels,
            Duration::from_millis(gauges.oldest_ms[step.index()]).as_secs_f64(),
        );
    }
    each.gauge_seconds(
        "compute.checkpoint.overdue",
        &[],
        Duration::from_millis(gauges.checkpoint_overdue_ms).as_secs_f64(),
    );
    for (health, count) in HEALTH
        .iter()
        .zip([gauges.broken, gauges.blocked, gauges.unsavable])
    {
        each.gauge(
            "compute.sandbox.unhealthy",
            &[("compute.health", health)],
            count,
        );
    }
    let optional = [
        ("compute.host.memory.available", gauges.available),
        ("compute.host.zswap.stored", gauges.zswap_stored),
        ("compute.host.zswap.original", gauges.zswap_original),
        ("compute.host.swap.total", gauges.swap_total),
        ("compute.host.swap.free", gauges.swap_free),
        ("compute.host.hugepages.free", gauges.huge_pages_free),
        ("compute.transfer.foreground", gauges.transfers_foreground),
        ("compute.transfer.background", gauges.transfers_background),
    ];
    for (name, value) in optional {
        if let Some(value) = value {
            each.gauge(name, &[], value);
        }
    }
    let memory = [
        ("compute.memory.requested", gauges.memory_requested),
        ("compute.memory.borrowed", gauges.memory_borrowed),
        ("compute.memory.compressed", gauges.memory_compressed),
        ("compute.memory.swapped", gauges.memory_swapped),
    ];
    for (name, value) in memory {
        each.gauge(name, &[], value);
    }
    for (stall, count) in STALLS.iter().zip(gauges.memory_stalled) {
        each.gauge("compute.memory.stalled", &[("compute.stall", stall)], count);
    }
    if let Some(levels) = gauges.memory_levels {
        let [idle, busy] = ACTIVITIES;
        for (activity, level, held_back) in [
            (idle, levels.idle, levels.idle_held_back),
            (busy, levels.busy, levels.held_back),
        ] {
            let labels = [("compute.activity", activity)];
            each.gauge("compute.memory.level", &labels, level);
            each.gauge("compute.memory.held_back", &labels, held_back);
        }
        each.gauge("compute.memory.shortfall", &[], levels.shortfall);
        each.gauge("compute.memory.relief", &[], levels.relief);
        each.gauge("compute.memory.over_bound", &[], levels.over_bound);
        each.gauge("compute.memory.bringing_down", &[], levels.bringing_down);
    }
    for (resource, kinds) in PRESSURE_RESOURCES.iter().zip(&gauges.pressure) {
        for (kind, total) in PRESSURES.iter().zip(kinds) {
            if let Some(total) = total {
                each.sum_since_boot(
                    "compute.host.pressure.stall",
                    &[("compute.resource", resource), ("compute.pressure", kind)],
                    *total,
                );
            }
        }
    }
}
