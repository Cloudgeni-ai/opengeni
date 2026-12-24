//! The metrics a host sends the control service
//! ([`crate::fleet::METRICS_PATH`]), named once for both ends: each
//! metric's name, kind, unit, description and labels, and each label's
//! values. The host exports exactly these. The service passes on only data
//! points that keep to them, under the sending host's own name, so a host
//! speaks only for itself and cannot add series beyond what is listed here.
//! [`check`] is that test: it rebuilds an export from what keeps to this
//! list, and nothing else of what the host sent goes on.
//!
//! A host may run a newer release than the service, whose list then lacks
//! some of what it sends. That is no fault of the export: a value the
//! service does not know goes on as [`OTHER`], a label it does not know is
//! taken off, and a metric it does not know is left out. Data points that
//! are alike after that are joined into one, as [`Joined`] says.

mod check;

pub use check::{Checked, Refused, UNKNOWN_NAMED, check};

mod values;

pub use values::*;

/// How a metric aggregates, as OTLP names it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// A cumulative, monotonic count.
    Sum,
    /// A reading.
    Gauge,
    /// A cumulative histogram over [`BOUNDS`].
    Histogram,
}

/// How data points of one metric become one when the labels that told them
/// apart are not known here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Joined {
    /// Added up: counts, histograms, and readings of an amount.
    Added,
    /// The largest of them: ages, times and limits, which mean nothing
    /// added up.
    Largest,
}

/// The value a label goes on with when a host sent one that is not listed.
/// No label lists it. What the host sent is never passed on, so a host
/// adds at most this one value to a label.
pub const OTHER: &str = "other";

/// A label and every value it takes, but for [`OTHER`].
#[derive(Clone, Copy, Debug)]
pub struct Label {
    /// Its name, an OTLP attribute key.
    pub name: &'static str,
    /// Its values.
    pub values: &'static [&'static str],
}

/// One metric.
#[derive(Clone, Copy, Debug)]
pub struct Metric {
    /// Its OTLP name.
    pub name: &'static str,
    /// How it aggregates.
    pub kind: Kind,
    /// Its unit, in UCUM as OTLP writes it.
    pub unit: &'static str,
    /// What it measures.
    pub description: &'static str,
    /// Its labels: every data point carries each of them and no other.
    pub labels: &'static [Label],
    /// How data points that differ only in what is not listed are joined.
    pub joined: Joined,
}

/// Every duration histogram's bucket bounds, in seconds.
pub const BOUNDS: [f64; 16] = [
    0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0, 300.0,
];

const STEP: Label = Label {
    name: "compute.step",
    values: &STEPS,
};
const CANARY_PATH: Label = Label {
    name: "compute.canary.path",
    values: &CANARY_PATHS,
};
const LEVEL: Label = Label {
    name: "compute.level",
    values: &LEVELS,
};
const ACTIVITY: Label = Label {
    name: "compute.activity",
    values: &ACTIVITIES,
};

const fn sum(name: &'static str, unit: &'static str, description: &'static str) -> Metric {
    Metric {
        name,
        kind: Kind::Sum,
        unit,
        description,
        labels: &[],
        joined: Joined::Added,
    }
}

const fn gauge(name: &'static str, unit: &'static str, description: &'static str) -> Metric {
    Metric {
        name,
        kind: Kind::Gauge,
        unit,
        description,
        labels: &[],
        joined: Joined::Added,
    }
}

const fn histogram(name: &'static str, description: &'static str) -> Metric {
    Metric {
        name,
        kind: Kind::Histogram,
        unit: "s",
        description,
        labels: &[],
        joined: Joined::Added,
    }
}

const fn by(metric: Metric, labels: &'static [Label]) -> Metric {
    Metric { labels, ..metric }
}

const fn largest(metric: Metric) -> Metric {
    Metric {
        joined: Joined::Largest,
        ..metric
    }
}

/// Every metric a host exports: its own, and its process's as
/// OpenTelemetry's semantic conventions name them.
pub const METRICS: [Metric; 49] = [
    by(
        sum(
            "compute.step.count",
            "{step}",
            "Steps finished, by kind, cause and outcome.",
        ),
        &[
            STEP,
            Label {
                name: "compute.cause",
                values: &CAUSES,
            },
            Label {
                name: "compute.outcome",
                values: &STEP_OUTCOMES,
            },
        ],
    ),
    by(
        histogram("compute.step.duration", "How long finished steps took."),
        &[
            STEP,
            Label {
                name: "compute.outcome",
                values: &OUTCOME_CLASSES,
            },
        ],
    ),
    by(
        sum(
            "compute.step.moved",
            "By",
            "Bytes finished steps uploaded, copied, fetched or freed, by kind and cause.",
        ),
        &[
            STEP,
            Label {
                name: "compute.cause",
                values: &CAUSES,
            },
            Label {
                name: "compute.bytes.kind",
                values: &BYTE_KINDS,
            },
        ],
    ),
    by(
        gauge("compute.step.in_flight", "{step}", "Steps running now."),
        &[STEP],
    ),
    by(
        largest(gauge(
            "compute.step.oldest_age",
            "s",
            "How long the oldest unfinished step has run.",
        )),
        &[STEP],
    ),
    gauge(
        "compute.checkpoint.overdue",
        "s",
        "How long the longest due checkpoint of a sandbox in use has been due and not done.",
    ),
    by(
        sum(
            "compute.request.count",
            "{request}",
            "Requests answered, by kind and result.",
        ),
        &[
            Label {
                name: "compute.request",
                values: &REQUESTS,
            },
            Label {
                name: "compute.result",
                values: &RESULTS,
            },
        ],
    ),
    by(
        histogram(
            "compute.request.duration",
            "Time from a request to its reply.",
        ),
        &[Label {
            name: "compute.request",
            values: &REQUESTS,
        }],
    ),
    by(
        sum(
            "compute.wake.refused",
            "{wake}",
            "Wakes refused because the host was full, of its own sandboxes and of ones to bring here, by what was short.",
        ),
        &[Label {
            name: "compute.reason",
            values: &SHORTAGES,
        }],
    ),
    sum(
        "compute.stream.opened",
        "{stream}",
        "Streams into sandboxes established.",
    ),
    sum(
        "compute.stream.closed",
        "{stream}",
        "Streams into sandboxes closed.",
    ),
    gauge(
        "compute.stream.open",
        "{stream}",
        "Streams into sandboxes open now.",
    ),
    by(
        sum("compute.stream.bytes", "By", "Bytes streams carried."),
        &[Label {
            name: "compute.direction",
            values: &DIRECTIONS,
        }],
    ),
    by(
        sum(
            "compute.alarm.count",
            "{occurrence}",
            "Things that must never happen.",
        ),
        &[Label {
            name: "compute.alarm",
            values: &ALARMS,
        }],
    ),
    by(
        sum(
            "compute.canary.count",
            "{run}",
            "Canary runs, by path and outcome.",
        ),
        &[
            CANARY_PATH,
            Label {
                name: "compute.outcome",
                values: &CANARY_OUTCOMES,
            },
        ],
    ),
    by(
        histogram("compute.canary.duration", "How long canary runs took."),
        &[CANARY_PATH],
    ),
    by(
        largest(gauge(
            "compute.canary.last_run",
            "s",
            "When each canary path last ran, in Unix time.",
        )),
        &[CANARY_PATH],
    ),
    by(
        sum(
            "compute.export.dropped",
            "{record}",
            "Records and data points never exported.",
        ),
        &[
            Label {
                name: "compute.signal",
                values: &SIGNALS,
            },
            Label {
                name: "compute.reason",
                values: &DROP_REASONS,
            },
        ],
    ),
    largest(gauge(
        "compute.sample.time",
        "s",
        "When the agent last sampled, in Unix time.",
    )),
    largest(gauge(
        "compute.sample.age",
        "s",
        "Time since the agent last sampled.",
    )),
    by(
        gauge("compute.sandbox.count", "{sandbox}", "Sandboxes per level."),
        &[LEVEL],
    ),
    by(
        gauge(
            "compute.sandbox.memory",
            "By",
            "Host memory sandboxes hold, per level.",
        ),
        &[LEVEL],
    ),
    by(
        gauge(
            "compute.sandbox.unhealthy",
            "{sandbox}",
            "Sandboxes broken, blocked or unsavable.",
        ),
        &[Label {
            name: "compute.health",
            values: &HEALTH,
        }],
    ),
    gauge(
        "compute.host.memory.available",
        "By",
        "Host memory available for guests.",
    ),
    gauge(
        "compute.host.zswap.stored",
        "By",
        "Compressed bytes zswap holds.",
    ),
    gauge(
        "compute.host.zswap.original",
        "By",
        "Memory zswap holds, before compression.",
    ),
    gauge(
        "compute.host.swap.total",
        "By",
        "Swap on the host: zswap's slots, one per page it holds at its original size.",
    ),
    gauge(
        "compute.host.swap.free",
        "By",
        "Free swap slots: with none left zswap takes no more pages and running sandboxes are no longer compressed.",
    ),
    gauge(
        "compute.host.hugepages.free",
        "{page}",
        "Free pages in the huge-page pool.",
    ),
    by(
        sum(
            "compute.host.pressure.stall",
            "us",
            "Host pressure stall time.",
        ),
        &[
            Label {
                name: "compute.resource",
                values: &PRESSURE_RESOURCES,
            },
            Label {
                name: "compute.pressure",
                values: &PRESSURES,
            },
        ],
    ),
    gauge(
        "compute.transfer.foreground",
        "{transfer}",
        "Object-storage transfers wakes wait on.",
    ),
    gauge(
        "compute.transfer.background",
        "{transfer}",
        "Background object-storage transfers.",
    ),
    gauge(
        "compute.memory.requested",
        "By",
        "Memory running sandboxes requested.",
    ),
    gauge(
        "compute.memory.borrowed",
        "By",
        "Host memory running sandboxes hold above their requests.",
    ),
    gauge(
        "compute.memory.compressed",
        "By",
        "Host memory running sandboxes' compressed pages take.",
    ),
    gauge(
        "compute.memory.swapped",
        "By",
        "Memory of running sandboxes out of RAM, at its original size.",
    ),
    by(
        gauge(
            "compute.memory.stalled",
            "{sandbox}",
            "Running sandboxes by how long they stalled on memory lately.",
        ),
        &[Label {
            name: "compute.stall",
            values: &STALLS,
        }],
    ),
    by(
        largest(gauge(
            "compute.memory.level",
            "By",
            "Borrowed memory each running sandbox may keep now.",
        )),
        &[ACTIVITY],
    ),
    by(
        gauge(
            "compute.memory.held_back",
            "{sandbox}",
            "Running sandboxes the borrowed-memory level holds back now.",
        ),
        &[ACTIVITY],
    ),
    gauge(
        "compute.memory.shortfall",
        "By",
        "How far the host is short of memory with every sandbox at its request and what is \
         on its way back counted: what guests are shrunk for.",
    ),
    gauge(
        "compute.memory.relief",
        "By",
        "Memory on its way back: sandboxes the host is putting to sleep and spares ending. \
         The borrowed-memory levels count it as available.",
    ),
    gauge(
        "compute.memory.over_bound",
        "{sandbox}",
        "Running sandboxes holding more than their bound while the host is below its low \
         watermark: memory the kernel cannot compress.",
    ),
    gauge(
        "compute.memory.bringing_down",
        "{sandbox}",
        "Running sandboxes holding more than their bound while the host is below its low \
         watermark that the kernel is still bringing down: slow to start compressing, \
         aging their pages first, and not yet counted over their bound.",
    ),
    by(
        sum(
            "compute.memory.shrink.count",
            "{shrink}",
            "Guests asked to shrink for host memory, by answer.",
        ),
        &[Label {
            name: "compute.outcome",
            values: &SHRINK_OUTCOMES,
        }],
    ),
    sum(
        "compute.memory.shrink.freed",
        "By",
        "Memory guests freed when asked to shrink.",
    ),
    sum(
        "compute.memory.processes.ended",
        "{process}",
        "Processes guests ended to shrink for host memory.",
    ),
    by(
        sum(
            "compute.memory.vms.ended",
            "{vm}",
            "VMs ended for host memory without their memory saved, by what ended them and \
             whether a command was known to run. Pressure ends none that runs one.",
        ),
        &[
            Label {
                name: "compute.ended.by",
                values: &ENDED_BY,
            },
            Label {
                name: "compute.commands",
                values: &COMMANDS,
            },
        ],
    ),
    by(
        sum("process.cpu.time", "s", "Processor time the agent used."),
        &[Label {
            name: "cpu.mode",
            values: &CPU_MODES,
        }],
    ),
    gauge("process.memory.usage", "By", "The agent's resident memory."),
];

/// The metric named `name`, if a host exports it.
#[must_use]
pub fn metric(name: &str) -> Option<&'static Metric> {
    METRICS.iter().find(|metric| metric.name == name)
}

/// The only resource attributes the control service passes on with a
/// host's metrics, all of which it sets itself: the service
/// (`service.name`) and the host's name as its certificate proved it
/// (`service.instance.id`, `host.name`). Whatever else a host says about
/// itself is left out, so a host cannot add series by varying it; what
/// the fleet registered about a host, such as its memory profile, is on
/// the control service's own `compute_fleet_host_info`.
pub const RESOURCE: [&str; 3] = ["service.name", "service.instance.id", "host.name"];

/// The instrumentation scope a host's metrics come under, and its
/// `service.name`.
pub const SERVICE: &str = "compute-host";

/// Cumulative aggregation, OTLP's `AGGREGATION_TEMPORALITY_CUMULATIVE`,
/// the only temporality hosts send.
pub const CUMULATIVE: u8 = 2;

#[cfg(test)]
mod tests;
