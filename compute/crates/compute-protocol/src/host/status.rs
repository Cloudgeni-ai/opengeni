//! What the host reports of itself and its sandboxes: the reply to `status`.

use serde::{Deserialize, Serialize};

use super::{DurabilityName, Id, ImageId, LevelName};
#[cfg(doc)]
use super::{ErrorCode, SandboxConfig};

/// One sandbox's state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxStatus {
    /// Its id.
    pub id: Id,
    /// Its execution: raised by every boot; pausing, saving and restoring
    /// keep it.
    pub generation: u64,
    /// The ownership of it this host holds (see [`Request::Adopt`]); 1
    /// outside a fleet.
    pub owner_epoch: u64,
    /// How many times its record has been written.
    pub revision: u64,
    /// Where its state lives.
    pub level: LevelName,
    /// Where a copy of its current state is kept besides the VM.
    pub durability: DurabilityName,
    /// When the store's latest copy of it was made, in milliseconds since
    /// the Unix epoch: what losing this host would go back to. A sandbox
    /// that stays busy is not archived, so this can be long ago.
    pub backed_up_ms: Option<u64>,
    /// Whether its running programs survive (a memory image or live VM).
    pub memory_saved: bool,
    /// The step in progress.
    pub step: Option<String>,
    /// Reasons it is held awake.
    pub holds: usize,
    /// VM processes started for it, boots and restores alike, since the
    /// host agent started: every one the engine saw running, including
    /// those that then failed to boot or restore.
    pub launches: u64,
    /// Host memory it holds, when a VM process exists.
    pub resident_bytes: Option<u64>,
    /// Whether no copy of its VM process can be trusted, such as when its
    /// disk may have lost writes: it keeps running and pausing, but sleeps
    /// no deeper than compressed until its VM process is replaced.
    pub unsavable: bool,
    /// Whether it is beyond recovery on this host.
    pub broken: bool,
    /// Bytes of memory it waits for while held awake with its wake refused
    /// because the host is full ([`ErrorCode::HostFull`]); it wakes by
    /// itself once room can be made. Also set while it waits after being
    /// paused for host memory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_for_room: Option<u64>,
    /// Bytes of host memory its VM held when an earlier release paused it,
    /// or began pausing and saving it, to free memory while it was in use
    /// above its memory request; set until it wakes again. It loses
    /// nothing and wakes by itself once there is room; a control plane may
    /// rather move it to another host. This release never pauses a
    /// sandbox in use for memory (ADR 24).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_for_memory: Option<u64>,
    /// Bytes the host asked its guest to give back through its balloon
    /// while it runs above its memory request, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balloon_bytes: Option<u64>,
    /// Its VM's zswap traffic and memory pressure, when a VM process exists
    /// and the engine reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<MemoryStatus>,
    /// The last step that failed and has not succeeded since, such as a
    /// save that could not be written for want of disk; it is retried.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed_step: Option<FailedStep>,
    /// How many commands its guest said its agent was running, quiet or not,
    /// as its VM was last paused; told only while that VM stays paused or
    /// compressed, whose processes, those commands among them, end if the VM
    /// ends without its memory saved. `None` when its guest did not say, as
    /// one of an earlier release does not, and from a host of an earlier
    /// release.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub running_commands: Option<u32>,
}

/// A step that failed, with what went wrong.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailedStep {
    /// The step, such as `save`.
    pub step: String,
    /// What went wrong.
    pub error: String,
}

/// A VM's zswap traffic and memory pressure. A running VM is compressed
/// only on a host that bounds running sandboxes (ADR 24), and then only
/// what it holds above its request; elsewhere its `zswpout` grows only
/// while it is paused.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct MemoryStatus {
    /// Pages compressed into zswap since the VM process started.
    pub zswpout: u64,
    /// Pages brought back from zswap since the VM process started.
    pub zswpin: u64,
    /// Share of the last ten seconds in which some of its processes waited
    /// for memory, in hundredths of a percent; `None` without pressure
    /// stall information.
    pub pressure_some_avg10_hundredths: Option<u32>,
}

impl MemoryStatus {
    /// From a VM cgroup's zswap counters and its `some avg10` memory
    /// pressure in percent.
    #[must_use]
    pub fn new(zswpout: u64, zswpin: u64, pressure_some_avg10: Option<f64>) -> Self {
        Self {
            zswpout,
            zswpin,
            pressure_some_avg10_hundredths: pressure_some_avg10.map(|percent| {
                // At most 100 percent: 10 000 hundredths.
                #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
                let hundredths = (percent * 100.0).round().clamp(0.0, 10_000.0) as u32;
                hundredths
            }),
        }
    }
}

/// Counters for one kind of step.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StepStats {
    /// Steps started.
    pub started: u64,
    /// Steps that reached their target.
    pub done: u64,
    /// Steps cancelled before taking effect.
    pub cancelled: u64,
    /// Steps that failed.
    pub failed: u64,
    /// Running now.
    pub in_flight: u32,
    /// Total microseconds of finished steps.
    pub total_us: u64,
    /// Slowest finished step in microseconds.
    pub max_us: u64,
}

/// The host's state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostStatus {
    /// Every sandbox.
    pub sandboxes: Vec<SandboxStatus>,
    /// Counters per step kind, by name.
    pub steps: Vec<(String, StepStats)>,
    /// Host memory available, as last sampled.
    pub available_memory: Option<u64>,
    /// Bytes beyond [`CapacityStatus::free`] that a new sandbox's first
    /// wake could take now by ending VM processes without losing anything
    /// (idle ones whose state is saved, ready spare VMs), as the host's
    /// admission counts it: none while an overdrawn budget or wakes
    /// already queued take that relief. The host reports it to its fleet,
    /// whose placement and scaling count it as free.
    pub reclaimable_memory: u64,
    /// Sandboxes the host cannot manage: their record could not be read,
    /// their recovery or removal failed. Their ids are refused for new
    /// sandboxes and their files and any VM left alone; removing one retries
    /// when its record is readable.
    pub blocked: Vec<BlockedSandbox>,
    /// How much memory is promised to sandboxes; `None` on a host that
    /// does not limit what it takes on.
    pub capacity: Option<CapacityStatus>,
    /// How much processor time is promised to sandboxes; `None` on a host
    /// that does not guarantee it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<CpuStatus>,
    /// How much of the local disk saves have booked; `None` on a host that
    /// does not book disk.
    pub disk: Option<DiskStatus>,
    /// The warm templates new sandboxes start from, one per shape.
    pub templates: Vec<TemplateStatus>,
    /// How long, in milliseconds, memory waking from object storage has
    /// been failing to arrive, because the store does not answer or its
    /// pages cannot be written to local disk, if it is. Sandboxes waking
    /// from the store stall meanwhile; they lose nothing and carry on once
    /// the store answers and there is room.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub store_stalled_ms: Option<u64>,
    /// Running sandboxes whose processor use and traffic could not be read
    /// lately. They count as busy, so none falls asleep unseen; a number
    /// above zero means the host's sensing is failing.
    pub unseen_activity: usize,
    /// Sandboxes asleep with their VM's memory in host RAM (paused or
    /// compressed) whose guest said, as they paused, that commands were
    /// still running ([`SandboxStatus::running_commands`]), and whose VM
    /// would end without its memory saved, those commands with it: none
    /// whose memory is saved, or whose rules or unwritten files keep it.
    /// Told for watching only. Missing from what a host of an earlier
    /// release wrote: none.
    #[serde(default)]
    pub paused_holding_commands: u32,
    /// The bytes of host memory those sandboxes' VMs hold, as far as it is
    /// known: what ending them frees.
    #[serde(default)]
    pub paused_holding_memory: u64,
    /// The bytes saves of those sandboxes' VMs may write at most: what
    /// keeping their memory on local disk instead would book.
    #[serde(default)]
    pub paused_holding_save: u64,
    /// What the host runs.
    pub about: About,
}

/// How much of a host's guest memory its sandboxes are promised, for
/// placing sandboxes and watching a buffer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapacityStatus {
    /// Bytes of guest memory the host lets its sandboxes take at once.
    pub total: u64,
    /// Bytes guaranteed to sandboxes awake or waking: their requests.
    pub reserved: u64,
    /// Bytes taken: the requests of awake sandboxes or what they use beyond
    /// them, and what paused ones still hold.
    pub occupied: u64,
    /// Bytes a wake can take without ending any VM first.
    pub free: u64,
    /// Sandboxes awake or waking.
    pub awake: u32,
}

/// How much of a host's processor time its sandboxes are guaranteed, in
/// millicores: a thousand per processor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CpuStatus {
    /// Millicores the host guarantees its sandboxes at once.
    pub total: u64,
    /// Millicores guaranteed to sandboxes awake or waking, and to VMs the
    /// host does not manage that may run: their CPU requests.
    pub reserved: u64,
    /// Millicores a wake can still reserve.
    pub free: u64,
    /// Processors the VMs of sandboxes awake or waking have in all, which
    /// may be more than the host has when they share them. Missing from
    /// what a host of an earlier release wrote: none.
    #[serde(default)]
    pub vcpus: u64,
}

/// How much of a host's local disk the next saves of VMs not saved yet may
/// need; a wake that would book more than is free is refused as host full.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskStatus {
    /// Bytes available at the last reading.
    pub available: u64,
    /// Bytes booked for saves.
    pub booked: u64,
    /// Bytes never booked.
    pub reserve: u64,
    /// Bytes more wakes may book.
    pub free: u64,
    /// Bytes beyond [`DiskStatus::free`] that a new sandbox could book now
    /// by disk relief (ADR 30): what the host frees without losing
    /// anything, idle sandboxes' local copies that object storage holds
    /// and templates and cached images nothing uses, as its admission
    /// counts it. Missing from what a host of an earlier release wrote,
    /// which then counts none.
    #[serde(default)]
    pub reclaimable: u64,
    /// Bytes beyond both that a new sandbox could book now by running
    /// checkpoints giving way, which then start over (ADR 52). Missing from
    /// what a host of an earlier release wrote, which then counts none.
    #[serde(default)]
    pub from_checkpoints: u64,
    /// Inodes available at the last reading.
    pub inodes_available: u64,
    /// Inodes booked for saves.
    pub inodes_booked: u64,
    /// Inodes more wakes may book.
    pub inodes_free: u64,
}

/// What a host agent runs, so a measurement can say what it measured.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct About {
    /// The agent's build: the start of a hash of its executable.
    pub build: String,
    /// What memory images made here depend on, such as the VMM's version
    /// and the processor.
    pub runtime: String,
    /// How guest memory is backed.
    pub memory_profile: String,
    /// The disk image new sandboxes start from: its path, size and last
    /// change.
    pub base_image: String,
    /// Whether it checkpoints running sandboxes that ask for it: it has a
    /// store, and files under its state root share extents.
    pub checkpoints: bool,
}

/// One shape's warm template.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TemplateStatus {
    pub vcpus: u8,
    pub memory_mib: u32,
    /// The image its sandboxes start as; omitted, the host's base image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageId>,
    /// Its sandboxes' disks offer their guests no flush
    /// ([`SandboxConfig::scratch_disk`]); omitted, they pass them on.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub scratch_disk: bool,
    pub state: TemplateState,
    /// Ready sandboxes of the shape: restored, warm and paused, waiting
    /// for a create to claim one.
    pub ready: u32,
    /// What the ready sandboxes of the shape hold in memory.
    pub ready_resident_bytes: u64,
    /// How many ready sandboxes the host keeps of the shape.
    pub target: u32,
    /// Ready sandboxes of the shape being filled.
    pub filling: u32,
}

/// Whether new sandboxes of a shape can start from its template.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TemplateState {
    /// New sandboxes of the shape start from it.
    Ready,
    /// Being built; new sandboxes boot cold meanwhile.
    Building,
    /// The last build failed, or was put off for want of room; new
    /// sandboxes boot cold, and a later one tries again.
    Failed,
    /// Unused for long enough that the host gave it and its ready
    /// sandboxes up; the next create of the shape boots cold and builds it
    /// again.
    Retired,
}

/// A sandbox the host cannot manage.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockedSandbox {
    /// Its id, which the host refuses to reuse.
    pub id: Id,
    /// What went wrong.
    pub problem: String,
    /// For one whose VM was found held frozen, as the guard leaves VMs
    /// once the lease has run out, so that the agent could not take it
    /// back: the owner epoch its record names. A registration lists it
    /// with that epoch, and the service's ruling decides whether its VM
    /// is ended or taken back once the lease lets it run again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frozen_owner_epoch: Option<u64>,
}
