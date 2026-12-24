//! The values each label takes, as the metrics name them.

/// Steps, as [`crate::host::step_name`] names them, in
/// [`compute_core::Step::ALL`] order.
pub const STEPS: [&str; 13] = [
    "resume",
    "restore",
    "boot",
    "fetch",
    "pause",
    "drop",
    "end",
    "compress",
    "save",
    "archive",
    "checkpoint",
    "evict",
    "forget",
];
/// Why a step started.
pub const CAUSES: [&str; 5] = ["request", "idle", "pressure", "recovery", "schedule"];
/// How a step ended.
pub const STEP_OUTCOMES: [&str; 8] = [
    "done",
    "cancelled",
    "transient",
    "untrusted",
    "remote_untrusted",
    "memory_lost",
    "unsavable",
    "fatal",
];
/// How a step ended, in classes: what step durations are kept by.
pub const OUTCOME_CLASSES: [&str; 3] = ["done", "cancelled", "failed"];

/// What a step's bytes went to: uploaded to object storage, copied within
/// it, fetched from it, or freed for the host; and of a disk it brought
/// back, written here, or left shared with the image it was fetched over;
/// and of the files it stored, read to find what changed, or read again to
/// store in a fuller pack what the store holds in a sparse one.
pub const BYTE_KINDS: [&str; 8] = [
    "uploaded", "copied", "fetched", "freed", "written", "shared", "read", "reread",
];
/// The kinds of request the host answers.
pub const REQUESTS: [&str; 18] = [
    "create",
    "remove",
    "touch",
    "wake",
    "connect",
    "sleep",
    "hold",
    "release",
    "status",
    "adopt",
    "hand_off",
    "restart",
    "grow_disk",
    "prepare",
    "keep",
    "stay",
    "capture",
    "invalid",
];
/// What a request's answer was: `ok`, or its error code.
pub const RESULTS: [&str; 14] = [
    "ok",
    "invalid",
    "not_found",
    "exists",
    "busy",
    "broken",
    "blocked",
    "removed",
    "stale",
    "unreachable",
    "host_full",
    "unavailable",
    "expired",
    "internal",
];
/// Which way a stream's bytes went.
pub const DIRECTIONS: [&str; 2] = ["to_guest", "to_client"];
/// Things that must never happen.
pub const ALARMS: [&str; 9] = [
    "only_copy_kept",
    "verification_failed",
    "quarantined",
    "copy_lost",
    "broken",
    "programs_lost",
    "ended_for_memory",
    "oom_killed",
    "fenced",
];
/// How a guest asked to shrink for host memory answered.
pub const SHRINK_OUTCOMES: [&str; 3] = ["freed", "spent", "failed"];
/// What ended a VM for host memory: pressure, which takes idle sandboxes,
/// or the rule for those in use.
pub const ENDED_BY: [&str; 2] = ["pressure", "busy_rule"];
/// Whether a VM ran a command as far as its guest said.
pub const COMMANDS: [&str; 3] = ["running", "none", "unknown"];
/// Whether a running sandbox counts as idle or in use.
pub const ACTIVITIES: [&str; 2] = ["idle", "busy"];
/// How much of the last ten seconds all of a running sandbox's threads
/// stalled on memory: under 1 %, 1 to 10 %, 10 to 40 %, and 40 % up.
pub const STALLS: [&str; 4] = ["none", "light", "heavy", "severe"];
/// The paths the canary runs.
pub const CANARY_PATHS: [&str; 4] = ["resume", "restore", "remote", "create"];
/// How a canary run ended.
pub const CANARY_OUTCOMES: [&str; 3] = ["ok", "failed", "timed_out"];
/// What a wake refused by a full host was short of. The last is disk
/// that a checkpoint too late to give way keeps.
pub const SHORTAGES: [&str; 5] = ["memory", "disk", "inodes", "cpu", "late_checkpoint"];
/// What the exporter sends.
pub const SIGNALS: [&str; 2] = ["logs", "metrics"];
/// Why the exporter dropped records or data points.
pub const DROP_REASONS: [&str; 3] = ["buffer_full", "rejected", "failed"];
/// A sandbox's levels, as events and metrics name them.
pub const LEVELS: [&str; 6] = [
    "running",
    "paused",
    "compressed",
    "saved",
    "archived",
    "remote",
];
/// What is wrong with an unhealthy sandbox.
pub const HEALTH: [&str; 3] = ["broken", "blocked", "unsavable"];
/// The resources the kernel reports pressure stalls for.
pub const PRESSURE_RESOURCES: [&str; 3] = ["memory", "io", "cpu"];
/// Whether some or all tasks stalled.
pub const PRESSURES: [&str; 2] = ["some", "full"];
/// The agent's processor time, by mode.
pub const CPU_MODES: [&str; 2] = ["user", "system"];
