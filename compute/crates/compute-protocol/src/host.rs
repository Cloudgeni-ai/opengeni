//! The host agent's local API: one JSON request per line on a Unix socket,
//! answered by one JSON reply line.
//!
//! A `connect` request turns the connection into a byte stream to a port
//! inside the sandbox after its reply line, waking the sandbox first. That
//! single primitive serves commands, terminals, file access and previews.

use std::fmt;
use std::str::FromStr;
use std::time::Duration;

use compute_core::{Durability, Level, Priority, SandboxId, SleepPolicy, SleepRules, Step};
use serde::{Deserialize, Deserializer, Serialize, Serializer};

/// A sandbox id on the wire: 32 lowercase hex digits (a UUID without dashes).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Id(pub SandboxId);

impl fmt::Display for Id {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:032x}", self.0.0)
    }
}

impl FromStr for Id {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, Self::Err> {
        let digits: String = text.chars().filter(|c| *c != '-').collect();
        if digits.len() != 32 {
            return Err(format!("sandbox id must have 32 hex digits: {text}"));
        }
        u128::from_str_radix(&digits, 16)
            .map(|value| Self(SandboxId(value)))
            .map_err(|error| format!("bad sandbox id {text}: {error}"))
    }
}

impl Serialize for Id {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for Id {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        text.parse().map_err(serde::de::Error::custom)
    }
}

/// [`Level`] on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[allow(missing_docs)]
pub enum LevelName {
    Running,
    Paused,
    Compressed,
    Saved,
    Archived,
    Remote,
}

impl From<Level> for LevelName {
    fn from(level: Level) -> Self {
        match level {
            Level::Running => Self::Running,
            Level::Paused => Self::Paused,
            Level::Compressed => Self::Compressed,
            Level::Saved => Self::Saved,
            Level::Archived => Self::Archived,
            Level::Remote => Self::Remote,
        }
    }
}

impl From<LevelName> for Level {
    fn from(level: LevelName) -> Self {
        match level {
            LevelName::Running => Self::Running,
            LevelName::Paused => Self::Paused,
            LevelName::Compressed => Self::Compressed,
            LevelName::Saved => Self::Saved,
            LevelName::Archived => Self::Archived,
            LevelName::Remote => Self::Remote,
        }
    }
}

/// [`Priority`] on the wire.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[allow(missing_docs)]
pub enum PriorityName {
    #[default]
    Interactive,
    Proactive,
    Background,
}

impl From<PriorityName> for Priority {
    fn from(priority: PriorityName) -> Self {
        match priority {
            PriorityName::Interactive => Self::Interactive,
            PriorityName::Proactive => Self::Proactive,
            PriorityName::Background => Self::Background,
        }
    }
}

/// [`Durability`] on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
#[allow(missing_docs)]
pub enum DurabilityName {
    Volatile,
    Local,
    Remote,
}

impl From<Durability> for DurabilityName {
    fn from(durability: Durability) -> Self {
        match durability {
            Durability::Volatile => Self::Volatile,
            Durability::Local => Self::Local,
            Durability::Remote => Self::Remote,
        }
    }
}

/// How a sandbox sleeps: idle milliseconds before each rule applies, and an
/// omitted rule never applies. The default never sleeps. See
/// [`SleepRules`] for what each rule does.
///
/// A sandbox's memory is saved nowhere unless `keep_memory` says so: idle,
/// it stays paused in host RAM, and when the host needs that memory its VM
/// process ends and its next wake boots fresh from its files.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SleepConfig {
    /// Pause the VM.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pause_after_ms: Option<u64>,
    /// From when the sandbox may be put away: its VM process ended for
    /// memory, and what is kept of it copied to object storage. With
    /// `keep_memory`, its memory is saved to local disk at this time while
    /// the VM stays paused; without, nothing is written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub save_after_ms: Option<u64>,
    /// Save the sandbox's memory, so its programs survive the end of its
    /// VM process and a wake continues them. Omitted, memory stays in host
    /// RAM alone. A host that does not know this field refuses it, so one
    /// that would not keep the memory never takes such a sandbox.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub keep_memory: bool,
    /// Copy what is kept, the files and any saved memory, to object
    /// storage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_after_ms: Option<u64>,
    /// End the VM process even without memory pressure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drop_after_ms: Option<u64>,
    /// Delete the local copy, keeping object storage.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evict_after_ms: Option<u64>,
    /// Delete the memory image, keeping the files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forget_after_ms: Option<u64>,
    /// Let memory pressure compress the paused VM's memory, on hosts that
    /// can, before it ends the VM process. Off unless asked for (ADR 37).
    /// A host that does not know this field refuses it, as with
    /// `keep_memory`.
    #[serde(
        default,
        rename = "compress_paused",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub compress: bool,
    /// The `compress` of earlier releases, read and dropped. Their
    /// recommended settings had it on for every sandbox, so a stored `true`
    /// says nothing anyone chose; reading it as off turns compression off
    /// for the sandboxes created before (ADR 37).
    #[serde(default, rename = "compress", skip_serializing)]
    pub earlier_compress: Dropped,
    /// Copy the sandbox to object storage after it ran this many
    /// milliseconds since its last copy there, while it runs; counts running
    /// time, not idle time (see [`SleepRules::checkpoint_every`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checkpoint_every_ms: Option<u64>,
}

/// A setting of earlier releases that is read, whatever it held, and never
/// written again.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub struct Dropped;

impl<'de> Deserialize<'de> for Dropped {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        serde::de::IgnoredAny::deserialize(deserializer).map(|_| Self)
    }
}

impl SleepConfig {
    /// [`SleepRules::RECOMMENDED`] on the wire.
    pub const RECOMMENDED: Self = Self::from_rules(SleepRules::RECOMMENDED);

    /// The rules on the wire. Durations round down to whole milliseconds.
    #[must_use]
    pub const fn from_rules(rules: SleepRules) -> Self {
        const fn ms(duration: Option<Duration>) -> Option<u64> {
            match duration {
                // Saturates far beyond any useful idle time.
                #[allow(clippy::cast_possible_truncation)]
                Some(duration) => Some(duration.as_millis() as u64),
                None => None,
            }
        }
        Self {
            pause_after_ms: ms(rules.pause_after),
            save_after_ms: ms(rules.save_after),
            keep_memory: rules.keep_memory,
            archive_after_ms: ms(rules.archive_after),
            drop_after_ms: ms(rules.drop_after),
            evict_after_ms: ms(rules.evict_after),
            forget_after_ms: ms(rules.forget_after),
            compress: rules.compress_under_pressure,
            earlier_compress: Dropped,
            checkpoint_every_ms: ms(rules.checkpoint_every),
        }
    }

    /// These settings for a sandbox whose memory is saved.
    #[must_use]
    pub const fn keeping_memory(self) -> Self {
        Self {
            keep_memory: true,
            ..self
        }
    }

    /// The rules these settings describe.
    #[must_use]
    pub fn rules(&self) -> SleepRules {
        let after = |ms: Option<u64>| ms.map(Duration::from_millis);
        SleepRules {
            pause_after: after(self.pause_after_ms),
            save_after: after(self.save_after_ms),
            keep_memory: self.keep_memory,
            archive_after: after(self.archive_after_ms),
            drop_after: after(self.drop_after_ms),
            evict_after: after(self.evict_after_ms),
            forget_after: after(self.forget_after_ms),
            compress_under_pressure: self.compress,
            checkpoint_every: after(self.checkpoint_every_ms),
        }
    }
}

/// The most guest memory a sandbox may have, in MiB.
pub const MAX_MEMORY_MIB: u32 = 65_536;

/// The least guest memory a sandbox may have, in MiB.
pub const MIN_MEMORY_MIB: u32 = 128;

/// The most virtual processors a sandbox may have.
pub const MAX_VCPUS: u8 = 32;

/// The longest disk a sandbox may ask for, in MiB: 1 TiB.
pub const MAX_DISK_MIB: u32 = 1 << 20;

/// The most private destinations a sandbox may ask to reach
/// ([`SandboxConfig::reach`]).
pub const MAX_REACH: usize = 8;

/// Whether `name` can name what a host offers sandboxes to reach
/// ([`SandboxConfig::reach`]): 1 to 63 lowercase letters, digits and
/// inner hyphens, such as `previews`.
#[must_use]
pub fn is_offer_name(name: &str) -> bool {
    (1..=63).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        && !name.starts_with('-')
        && !name.ends_with('-')
}

/// The least processor time a sandbox may be guaranteed, in thousandths
/// of a processor: what one `cpu.weight` step stands for.
pub const MIN_CPU_REQUEST_MILLIS: u32 = 10;

/// The processor time a sandbox that sets no request is guaranteed for
/// each of its virtual processors, in thousandths of a processor: a
/// tenth, so sandboxes that ask for nothing pack as densely as before
/// requests counted, each still sure of a share, and burst to all of
/// their processors when the host has them spare.
pub const DEFAULT_CPU_REQUEST_MILLIS_PER_VCPU: u32 = 100;

/// A sandbox image built from an OCI image (ADR 19): the BLAKE3 digest of
/// its ext4 file, written as 64 lowercase hex digits. The same file always
/// has the same id, on every host, and a host checks a fetched image
/// against it.
#[derive(Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ImageId(pub [u8; 32]);

impl ImageId {
    /// The name of the pointer that keeps this image in a fleet's object
    /// storage, which hosts store it under and the control service
    /// forgets once nothing uses it (ADR 22).
    #[must_use]
    pub fn pointer(self) -> String {
        format!("rootfs-{self}")
    }
}

impl fmt::Display for ImageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        for byte in self.0 {
            write!(f, "{byte:02x}")?;
        }
        Ok(())
    }
}

impl fmt::Debug for ImageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ImageId({self})")
    }
}

impl FromStr for ImageId {
    type Err = String;

    fn from_str(text: &str) -> Result<Self, String> {
        let bad = || format!("image id {text:?} is not 64 lowercase hex digits");
        let digits = text.as_bytes();
        if digits.len() != 64 {
            return Err(bad());
        }
        let nibble = |digit: u8| match digit {
            b'0'..=b'9' => Some(digit - b'0'),
            b'a'..=b'f' => Some(digit - b'a' + 10),
            _ => None,
        };
        let mut id = [0; 32];
        for (byte, [high, low]) in id.iter_mut().zip(digits.as_chunks::<2>().0) {
            *byte = (nibble(*high).ok_or_else(bad)? << 4) | nibble(*low).ok_or_else(bad)?;
        }
        Ok(Self(id))
    }
}

impl Serialize for ImageId {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> Deserialize<'de> for ImageId {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer)?
            .parse()
            .map_err(serde::de::Error::custom)
    }
}

/// What a sandbox looks like and how it sleeps.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SandboxConfig {
    /// Virtual processors.
    pub vcpus: u8,
    /// Guest memory in MiB.
    pub memory_mib: u32,
    /// Guest memory in MiB the sandbox is guaranteed while it runs: what the
    /// host reserves for it when it wakes. Above this it may use free memory
    /// up to `memory_mib`, best effort. Omitted, it is `memory_mib`. Hosts
    /// that back guest memory with huge pages cannot take memory back from a
    /// guest, so they reserve `memory_mib` whatever this says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_request_mib: Option<u32>,
    /// Processor time the sandbox is guaranteed while it is awake, in
    /// thousandths of a processor: the host reserves it when the sandbox
    /// wakes and refuses a wake it has no processor time left for, and
    /// shares of contended time follow it. Above it the sandbox may use
    /// idle processor time up to `vcpus`, best effort. Omitted, it is a
    /// tenth of each of its `vcpus`
    /// ([`DEFAULT_CPU_REQUEST_MILLIS_PER_VCPU`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu_request_millis: Option<u32>,
    /// How it sleeps; omitted, it never sleeps.
    #[serde(default)]
    pub sleep: SleepConfig,
    /// The image its disk starts as; omitted, the host's base image. A
    /// host that does not have it yet fetches it from its store first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageId>,
    /// How long its disk is, in MiB: its image's file system grown to this
    /// length, or its image's own length when that is longer, since a file
    /// system does not shrink. Omitted, its image's length. The host books
    /// the whole length on a host while the sandbox runs, as for any disk;
    /// a disk at rest holds only what its files use.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub disk_mib: Option<u32>,
    /// Its disk is scratch: nothing on it needs to survive its host losing
    /// power while it runs, so the guest is offered no flush and its
    /// `fsync` ends in the host's memory, as it did before
    /// [ADR 47](../../docs/adr/0047-a-sandboxs-disk-passes-its-guests-flushes-on.md)
    /// ([ADR 48](../../docs/adr/0048-a-scratch-sandboxs-disk-takes-no-flushes.md)).
    /// Omitted, the disk passes its guest's flushes on. A host of an
    /// earlier release ignores it and passes them on, so such a sandbox is
    /// slower there, never less durable.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub scratch_disk: bool,
    /// The private destinations it may reach besides the internet, by the
    /// names of what hosts offer (`compute-host --offer`), sorted and each
    /// once: it is placed only on a host that offers every one, which opens
    /// their destinations, and answers their names, to it alone. Omitted,
    /// none: it reaches only what its host opens to every sandbox
    /// (`--reach`). A host of an earlier release, which offers nothing,
    /// would ignore it, so such a sandbox reaches less, never more.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reach: Vec<String>,
    /// How the host reaches its guest's Opengeni agent, when it runs one
    /// ([ADR 21](../../docs/adr/0021-opengeni-runs-natively-its-agent-behind-the-hosts-link.md)):
    /// the control service sets it for the host and owner epoch it gives the
    /// sandbox to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<crate::link::AgentLink>,
}

impl SandboxConfig {
    /// A sandbox of `vcpus` processors and `memory_mib` of memory, all of
    /// it guaranteed, sleeping as `sleep` says.
    #[must_use]
    pub fn new(vcpus: u8, memory_mib: u32, sleep: SleepConfig) -> Self {
        Self {
            vcpus,
            memory_mib,
            memory_request_mib: None,
            cpu_request_millis: None,
            sleep,
            image: None,
            disk_mib: None,
            scratch_disk: false,
            reach: Vec::new(),
            link: None,
        }
    }

    /// The same, starting from the image `image`.
    #[must_use]
    pub fn with_image(mut self, image: ImageId) -> Self {
        self.image = Some(image);
        self
    }

    /// The same, with a disk of at least `disk_mib`.
    #[must_use]
    pub fn with_disk_mib(mut self, disk_mib: u32) -> Self {
        self.disk_mib = Some(disk_mib);
        self
    }

    /// The same, with a scratch disk when `scratch`; see
    /// [`Self::scratch_disk`].
    #[must_use]
    pub fn with_scratch_disk(mut self, scratch: bool) -> Self {
        self.scratch_disk = scratch;
        self
    }

    /// The same, reaching what hosts offer as `reach` names, put in order.
    #[must_use]
    pub fn with_reach<I: IntoIterator<Item = S>, S: Into<String>>(mut self, reach: I) -> Self {
        self.reach = reach.into_iter().map(Into::into).collect();
        self.reach.sort_unstable();
        self.reach.dedup();
        self
    }

    /// The length its disk is made with when its image's disk is
    /// `image_bytes` long.
    #[must_use]
    pub fn disk_bytes(&self, image_bytes: u64) -> u64 {
        self.disk_mib
            .map_or(image_bytes, |mib| image_bytes.max(u64::from(mib) << 20))
    }

    /// Whether `other` asks for the same sandbox: equal in everything but
    /// its [`Self::link`], which the control service sets for each host and
    /// owner epoch it gives the sandbox to, and may send again changed.
    #[must_use]
    pub fn same_sandbox(&self, other: &Self) -> bool {
        let Self {
            vcpus,
            memory_mib,
            memory_request_mib,
            cpu_request_millis,
            sleep,
            image,
            disk_mib,
            scratch_disk,
            reach,
            link: _,
        } = self;
        *vcpus == other.vcpus
            && *memory_mib == other.memory_mib
            && *memory_request_mib == other.memory_request_mib
            && *cpu_request_millis == other.cpu_request_millis
            && *sleep == other.sleep
            && *image == other.image
            && *disk_mib == other.disk_mib
            && *scratch_disk == other.scratch_disk
            && *reach == other.reach
    }

    /// Guest memory in MiB it is guaranteed.
    #[must_use]
    pub fn memory_request(&self) -> u32 {
        self.memory_request_mib.unwrap_or(self.memory_mib)
    }

    /// Millicores of processor time it is guaranteed awake, rounded up to
    /// the 10 a `cpu.weight` step stands for, so its weight never gives
    /// it less than the host reserved for it.
    #[must_use]
    pub fn cpu_request(&self) -> u32 {
        self.cpu_request_millis
            .unwrap_or(u32::from(self.vcpus) * DEFAULT_CPU_REQUEST_MILLIS_PER_VCPU)
            .div_ceil(10)
            * 10
    }

    /// Its `cpu.weight`: 100 per processor requested.
    #[must_use]
    pub fn cpu_weight(&self) -> u16 {
        u16::try_from((self.cpu_request() / 10).clamp(1, 10_000)).unwrap_or(10_000)
    }

    /// The sleep settings as a validated core policy.
    pub fn sleep_policy(&self) -> Result<SleepPolicy, String> {
        SleepPolicy::new(self.sleep.rules())
            .map_err(|error| format!("invalid sleep settings: {error}"))
    }

    /// Checks everything that can be wrong before any work is done.
    pub fn validate(&self) -> Result<SleepPolicy, String> {
        if self.vcpus == 0 || self.vcpus > MAX_VCPUS {
            return Err(format!("vcpus must be between 1 and {MAX_VCPUS}"));
        }
        if !(MIN_MEMORY_MIB..=MAX_MEMORY_MIB).contains(&self.memory_mib) {
            return Err(format!(
                "memory_mib must be between {MIN_MEMORY_MIB} and {MAX_MEMORY_MIB}"
            ));
        }
        if let Some(request) = self.memory_request_mib
            && !(64..=self.memory_mib).contains(&request)
        {
            return Err("memory_request_mib must be between 64 and memory_mib".into());
        }
        if let Some(millis) = self.cpu_request_millis
            && !(MIN_CPU_REQUEST_MILLIS..=u32::from(self.vcpus) * 1000).contains(&millis)
        {
            return Err(format!(
                "cpu_request_millis must be between {MIN_CPU_REQUEST_MILLIS} and vcpus * 1000"
            ));
        }
        if let Some(mib) = self.disk_mib
            && !(1..=MAX_DISK_MIB).contains(&mib)
        {
            return Err(format!("disk_mib must be between 1 and {MAX_DISK_MIB}"));
        }
        if self.reach.len() > MAX_REACH {
            return Err(format!("reach may name at most {MAX_REACH} offers"));
        }
        if let Some(bad) = self.reach.iter().find(|name| !is_offer_name(name)) {
            return Err(format!(
                "reach {bad:?} is not an offer's name: 1 to 63 lowercase letters, digits and \
                 inner hyphens"
            ));
        }
        if !self.reach.is_sorted_by(|a, b| a < b) {
            return Err("reach must be sorted, each name once".into());
        }
        self.sleep_policy()
    }
}

/// One request.
///
/// Requests about an existing sandbox may name the `generation` (the
/// sandbox's execution, from [`SandboxStatus::generation`]) they were issued
/// under. Such a request is refused with [`ErrorCode::Stale`] once a boot has
/// replaced that execution (memory was lost), so a caller relying on programs
/// it started inside the sandbox learns they are gone instead of acting on a
/// different execution. Pausing, saving and restoring continue the same
/// execution and keep the generation.
///
/// Every request may be retried after a lost reply. Create is idempotent:
/// repeating it with the same settings succeeds, with other settings it is
/// refused with [`ErrorCode::Exists`], and while the first attempt is still
/// under way with [`ErrorCode::Busy`]. Remove reports
/// [`ErrorCode::NotFound`] once the sandbox is gone, which a retrying
/// caller takes as done. Waking, holding and connecting change nothing a
/// repeat would undo.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    /// Create a sandbox, or confirm one made with the same settings. It
    /// costs nothing until first needed: the first wake boots it.
    Create {
        /// Its id.
        id: Id,
        /// Its shape and sleep ladder.
        config: SandboxConfig,
    },
    /// Delete a sandbox and everything it stores.
    Remove {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
    },
    /// Note that a sandbox will probably be needed soon and start waking it,
    /// without waiting.
    Touch {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// How urgently.
        #[serde(default)]
        priority: PriorityName,
    },
    /// Wake a sandbox and reply once it runs.
    Wake {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// How urgently.
        #[serde(default)]
        priority: PriorityName,
    },
    /// Wake a sandbox, then turn this connection into a byte stream to
    /// `port` inside it. The sandbox stays awake while the stream carries
    /// traffic; once it has been silent both ways for the host's stream
    /// idle time it may sleep, and the next byte either way wakes it. A
    /// stream whose sandbox slept past Paused ends.
    Connect {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// The guest vsock port.
        port: u32,
        /// How urgently.
        #[serde(default)]
        priority: PriorityName,
    },
    /// Put a sandbox at least as deep as `level` now, whatever its sleep
    /// settings say, for example to drain the host. Replies at once; the
    /// sandbox waits while something holds it awake, and a later wake
    /// cancels the request.
    Sleep {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// The least depth to reach.
        level: LevelName,
    },
    /// Keep a sandbox awake for a named reason, such as an agent turn in
    /// progress, waking it if it sleeps. Replies once the hold is on disk,
    /// without waiting for the wake: it outlasts a restart of the host
    /// agent. Holding again under the same name refreshes the hold, and
    /// with `ttl_ms` it lapses on its own unless refreshed in time, so a
    /// caller that disappears cannot keep a sandbox awake forever.
    Hold {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// The reason, unique within the sandbox.
        hold: String,
        /// Milliseconds until the hold lapses; omitted, it lasts until
        /// released.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        /// How urgently to wake for it.
        #[serde(default)]
        priority: PriorityName,
    },
    /// End a named hold. Ending one that does not exist does nothing.
    Release {
        /// Its id.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// The reason that ended.
        hold: String,
    },
    /// Take a sandbox over from the store's latest copy, as its owner under
    /// `owner_epoch`
    /// ([ADR 18](../../docs/adr/0018-the-control-service-leases-and-fences.md)).
    /// The host claims the copy under that epoch, so no earlier owner's
    /// archive can land after it, and keeps the sandbox at Remote: its
    /// next wake fetches it. A copy of the sandbox this host holds under an
    /// earlier epoch is dropped first. Adopting again under the same epoch
    /// succeeds; under an earlier epoch than the one held, or than the
    /// store's, it is refused with [`ErrorCode::Stale`], and without a
    /// stored copy with [`ErrorCode::NotFound`].
    ///
    /// The host restores the copy's memory only with `whole`, which the
    /// service sends when it knows the copy to be the sandbox's whole
    /// latest state (its last owner handed it off). Otherwise the copy may
    /// be older than the sandbox had become, as when its last owner was
    /// lost, and its memory image would bring back programs at a point
    /// they had already run past: the host deletes the image from the
    /// store's copy as it claims it, and the next wake boots from the
    /// copy's files, as after a crash.
    Adopt {
        /// Its id.
        id: Id,
        /// Its shape and sleep ladder.
        config: SandboxConfig,
        /// The owner epoch the host takes it under.
        owner_epoch: u64,
        /// Whether the copy is whole, memory and all.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        whole: bool,
    },
    /// Hand a sandbox off to whichever host adopts it next: the host stops
    /// taking wakes for it (they are refused with [`ErrorCode::Busy`]),
    /// archives its latest state, ends its VM, forgets it, keeping the
    /// store's copy, and replies once all that is done. Only the last step,
    /// forgetting it, is recorded, so a restarted agent finishes a hand-off
    /// that got that far; one cut short earlier leaves the sandbox here,
    /// awake or asleep, and the service, which had no answer, sends it
    /// again. Refused with [`ErrorCode::Busy`] while something holds the
    /// sandbox awake, unless `awake`, with [`ErrorCode::Stale`] under an
    /// earlier owner epoch than the one held, and with
    /// [`ErrorCode::NotFound`] under a later one, which this host never
    /// held; once it is done the host no longer has the sandbox
    /// ([`ErrorCode::NotFound`]).
    HandOff {
        /// Its id.
        id: Id,
        /// The owner epoch the host holds it under.
        owner_epoch: u64,
        /// Hand it off even while it is awake: every hold on it ends, and
        /// it is paused, saved and archived where it stands, memory and
        /// all, so its programs carry on on the host that adopts it, after
        /// a pause, while its open connections end. A host from before
        /// this field ignores it and refuses an awake sandbox as busy.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        awake: bool,
        /// Keep its programs even while it is idle: it is saved with its
        /// memory where it stands, as an explicit sleep saves it, whatever
        /// its rules say, so they carry on on the host that adopts it. The
        /// host decides by the sandbox as it is when the hand-off arrives,
        /// so one that woke and paused again since the caller last looked
        /// keeps the programs it ran meanwhile. A host from before this
        /// field ignores it, and hands an idle sandbox off as its rules say.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        keep_memory: bool,
    },
    /// Boot a sandbox afresh from its disk where it is, keeping its files:
    /// any step under way that would keep its running programs is
    /// cancelled, its VM ends without being saved, and its saved memory
    /// image is deleted here and from the store's copy, so its next wake,
    /// on this host, boots it from its files. Nothing is stored first, so
    /// it takes as long as ending a VM, however slow the store is; the
    /// files here, its newest copy, stay. Answered once the VM has ended
    /// and the image is gone; a wake asked meanwhile waits for that, then
    /// boots it. Refused with [`ErrorCode::Busy`] while the sandbox is
    /// being created, removed or handed off, with [`ErrorCode::Broken`]
    /// for a broken sandbox, and by a host from before this request with
    /// [`ErrorCode::Invalid`].
    Restart {
        /// Its id.
        id: Id,
    },
    /// Make a sandbox's disk at least `disk_mib` MiB long where it is,
    /// without moving it or ending anything in it
    /// ([ADR 49](../../docs/adr/0049-a-disk-grows-where-its-sandbox-runs.md)):
    /// the host books the longer disk in its disk book, lengthens the
    /// disk's file (its new end a hole that takes no disk until written),
    /// records the length and tells the sandbox's VM, if it has one, that
    /// its drive grew, so its guest grows its file system as it runs. A
    /// sandbox with no VM is told at its next wake, and one kept only in
    /// the store gets the length at its next fetch. A disk already that
    /// long stays as it is, and its VM is told its length again. Answered
    /// once all that is done. Refused with [`ErrorCode::Busy`] while the
    /// sandbox is being created, removed or handed off, or a step holds
    /// its disk (ask again shortly), with [`ErrorCode::HostFull`] when the
    /// host's disk cannot book the longer disk, with
    /// [`ErrorCode::Broken`] for a broken sandbox, and by a host from
    /// before this request with [`ErrorCode::Invalid`].
    GrowDisk {
        /// Its id.
        id: Id,
        /// The least length its disk is to have, in MiB, at most
        /// [`MAX_DISK_MIB`].
        disk_mib: u32,
    },
    /// Report every sandbox and host counters.
    Status,
    /// Build a sandbox image (ADR 19) from the OCI image `image` with this
    /// host's guest programs and store it. Answered at once: with
    /// [`Reply::Preparing`] while the build, which takes minutes, is under
    /// way or waiting for the one before it (ask again to learn how it
    /// went); with [`Reply::Prepared`] and the image's id once it is
    /// stored, which every later ask gets too; and with the error of a
    /// build that failed, after which asking again builds again. Refused
    /// (`Unavailable`) by a host that cannot build or store images.
    Prepare {
        /// The OCI image, pinned by digest: `registry/repository@sha256:…`,
        /// optionally with its tag before the digest.
        image: String,
        /// The image creates of this name start from now, usually built
        /// from the OCI image's version before. A host that keeps it builds
        /// by changing a copy of it, so the two images share all but what
        /// changed and hosts and the store holding it need only that (ADR
        /// 40); one that does not builds a new file system.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<ImageId>,
    },
    /// Have the stored image `image` on this host ahead of the creates
    /// that will start from it, so none waits for its fetch (ADR 41):
    /// fetched in the background unless the host has it, with the image
    /// `before` it as the seed when the host has that (only the chunks that
    /// differ are downloaded), and then the templates of every shape the
    /// host keeps a template of on `before` built on `image` too. Answered
    /// at once with [`Reply::Done`], before any of it; a host with no
    /// store has nothing to fetch and does nothing. Refused by a host from
    /// before this request with [`ErrorCode::Invalid`].
    Keep {
        /// The image.
        image: ImageId,
        /// The image creates of its name started from until now.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        before: Option<ImageId>,
    },
    /// Store a copy of a sandbox's disk as a sandbox image, from which
    /// creates may start
    /// ([ADR 22](../../docs/adr/0022-templates-saved-from-sandboxes.md)).
    /// The sandbox must be saved here already, Saved or Archived, with no
    /// step under way: its guest wrote its disks out before it was saved,
    /// so the disk is whole without its memory. The host copies the disk
    /// at once, sharing its blocks, so a wake right after changes nothing
    /// in the copy, and stores the copy in the background. Answered at
    /// once: with [`Reply::Capturing`] while the copy is stored (ask again
    /// with the same `key` to learn how it went), with [`Reply::Captured`]
    /// once it is, which later asks with that key get too, and with the
    /// error of a store that failed, after which asking again copies
    /// again. Refused with [`ErrorCode::Busy`] while the sandbox is awake,
    /// waking, holds or is not saved here, with [`ErrorCode::Unavailable`]
    /// by a host with no store or whose files cannot share blocks (a copy
    /// would then hold up every other sandbox while it is made), and by a
    /// host from before this request with [`ErrorCode::Invalid`].
    Capture {
        /// The sandbox.
        id: Id,
        /// Only while the sandbox is at this generation.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        generation: Option<u64>,
        /// Names this capture: a later ask with the same key learns how it
        /// stands rather than copying again. At most 64 letters, digits,
        /// `-` and `_`.
        key: String,
    },
}

/// One reply.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "result", rename_all = "snake_case")]
pub enum Reply {
    /// The request succeeded.
    Done,
    /// The sandbox runs. `waited_us` is how long the host waited for it.
    Woken {
        /// Microseconds spent waking.
        waited_us: u64,
        /// The step under way when the wake arrived, if any; a wake during
        /// a sleep step such as `pause` or `save` cancels it or waits for
        /// it to finish.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        during: Option<String>,
        /// The execution that is running. It changes only when the sandbox
        /// boots afresh, which ends every program in it; pass it to later
        /// requests that rely on programs started now.
        generation: u64,
    },
    /// The stream to the guest port follows this line.
    Connected {
        /// Microseconds spent waking.
        waited_us: u64,
        /// Microseconds spent reaching the guest port after waking.
        connect_us: u64,
        /// The execution the stream reached, as in [`Reply::Woken`].
        generation: u64,
    },
    /// The host's state.
    Status(Box<HostStatus>),
    /// The image [`Request::Prepare`] named is being built: ask again.
    Preparing,
    /// The stored sandbox image built from what [`Request::Prepare`] named.
    Prepared {
        /// Its id, which creates name it by.
        image: ImageId,
        /// The digest of the image manifest built, for an index the one
        /// for this host's platform.
        digest: String,
        /// The digest of the guest programs it was built with
        /// ([`crate::fleet::Capacity::guest`]); `None` from a host of an
        /// earlier release.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        guest: Option<String>,
    },
    /// The copy [`Request::Capture`] made is being stored: ask again.
    Capturing,
    /// The stored sandbox image [`Request::Capture`] made.
    Captured {
        /// Its id, which creates name it by.
        image: ImageId,
        /// Its length in bytes: the disk's when it was copied.
        length: u64,
    },
    /// The request failed.
    Error {
        /// What went wrong.
        message: String,
        /// What kind of failure, for callers that act on it.
        code: ErrorCode,
    },
}

/// What kind of failure a [`Reply::Error`] reports.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// The request is malformed or not allowed.
    Invalid,
    /// No such sandbox.
    NotFound,
    /// A sandbox of that id exists with other settings, or is being
    /// removed.
    Exists,
    /// The sandbox is still being created; try again.
    Busy,
    /// The sandbox failed in a way this host cannot retry: it can be
    /// removed, or restored elsewhere from a stored copy. Retrying here
    /// does not help.
    Broken,
    /// The host does not manage the sandbox until someone resolves why
    /// (status lists it under `blocked`, with the reason). Its files and
    /// any VM are kept as they are, and it can still be removed. Retrying
    /// does not help until then.
    Blocked,
    /// The sandbox was removed while the request waited.
    Removed,
    /// The request names a generation the sandbox has moved past.
    Stale,
    /// A guest port did not answer.
    Unreachable,
    /// The host cannot take on the sandbox's memory now, even after ending
    /// its idle VMs that are already saved. It answers at once, never after
    /// slow work, and keeps making room in the background. Retry later or
    /// on another host; the message says how much was needed.
    HostFull,
    /// The host does not take requests sent under this registration, or
    /// may not run sandboxes now: it holds no sandbox the request is
    /// about, under it. Only requests from the control service get it.
    Unavailable,
    /// The request was sent more renewals ago than the host still takes:
    /// it changed nothing. Only requests from the control service get it.
    Expired,
    /// The host failed; the request may succeed if retried.
    #[default]
    Internal,
}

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

/// A step's name on the wire.
#[must_use]
pub fn step_name(step: Step) -> &'static str {
    match step {
        Step::Resume => "resume",
        Step::Restore => "restore",
        Step::Boot => "boot",
        Step::Fetch => "fetch",
        Step::Pause => "pause",
        Step::Drop => "drop",
        Step::End => "end",
        Step::Compress => "compress",
        Step::Save => "save",
        Step::Archive => "archive",
        Step::Evict => "evict",
        Step::Forget => "forget",
        Step::Checkpoint => "checkpoint",
    }
}

/// Whether `key` may name a [`Request::Capture`]: 1 to 64 ASCII letters,
/// digits, `-` and `_`, so it can also name the host's copy on disk.
#[must_use]
pub fn valid_capture_key(key: &str) -> bool {
    (1..=64).contains(&key.len())
        && key
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_round_trip_with_or_without_dashes() {
        let id: Id = "0193f3c2-7a1b-7cde-8f00-112233445566".parse().unwrap();
        assert_eq!(id.to_string(), "0193f3c27a1b7cde8f00112233445566");
        assert_eq!(id.to_string().parse::<Id>().unwrap(), id);
        assert!("abc".parse::<Id>().is_err());
    }

    #[test]
    fn requests_parse_from_compact_json() {
        let request: Request = serde_json::from_str(
            r#"{"op":"connect","id":"0193f3c27a1b7cde8f00112233445566","port":52}"#,
        )
        .unwrap();
        assert!(matches!(
            request,
            Request::Connect {
                port: 52,
                priority: PriorityName::Interactive,
                ..
            }
        ));
    }

    #[test]
    fn fleet_requests_name_the_owner_epoch() {
        let request: Request = serde_json::from_str(
            r#"{"op":"hand_off","id":"0193f3c27a1b7cde8f00112233445566","owner_epoch":3}"#,
        )
        .unwrap();
        assert!(matches!(
            request,
            Request::HandOff {
                owner_epoch: 3,
                awake: false,
                ..
            }
        ));
        assert_eq!(
            serde_json::to_string(&request).unwrap(),
            r#"{"op":"hand_off","id":"0193f3c27a1b7cde8f00112233445566","owner_epoch":3}"#,
            "a hand-off of a sleeping sandbox reads as it always did"
        );
        let awake: Request = serde_json::from_str(
            r#"{"op":"hand_off","id":"0193f3c27a1b7cde8f00112233445566","owner_epoch":3,"awake":true}"#,
        )
        .unwrap();
        assert!(matches!(awake, Request::HandOff { awake: true, .. }));
        let keep: Request = serde_json::from_str(
            r#"{"op":"hand_off","id":"0193f3c27a1b7cde8f00112233445566","owner_epoch":3,"keep_memory":true}"#,
        )
        .unwrap();
        assert!(matches!(
            keep,
            Request::HandOff {
                awake: false,
                keep_memory: true,
                ..
            }
        ));
        assert!(
            serde_json::from_str::<Request>(
                r#"{"op":"hand_off","id":"0193f3c27a1b7cde8f00112233445566"}"#
            )
            .is_err(),
            "a hand-off says which ownership it ends"
        );
        let code: ErrorCode = serde_json::from_str(r#""unavailable""#).unwrap();
        assert_eq!(code, ErrorCode::Unavailable);
    }

    #[test]
    fn configs_are_validated() {
        let mut config = SandboxConfig {
            disk_mib: None,
            scratch_disk: false,
            reach: Vec::new(),
            image: None,
            vcpus: 2,
            memory_mib: 1024,
            memory_request_mib: None,
            cpu_request_millis: None,
            sleep: SleepConfig::RECOMMENDED,
            link: None,
        };
        assert!(config.validate().is_ok());
        config.sleep.pause_after_ms = None;
        assert!(config.validate().is_err(), "saving requires pausing");
        config.sleep = SleepConfig::default();
        assert!(config.validate().is_ok(), "never sleeping is valid");
        config.vcpus = 0;
        assert!(config.validate().is_err());
    }

    /// A disk size is optional, at least 1 MiB and at most
    /// [`MAX_DISK_MIB`]; it only ever lengthens the image's disk, it is
    /// part of what makes a create the same sandbox, and a config without
    /// one reads and writes as before.
    #[test]
    fn a_disk_size_lengthens_the_image_and_is_part_of_the_sandbox() {
        let config = SandboxConfig::new(2, 1024, SleepConfig::default());
        assert_eq!(config.disk_bytes(5 << 20), 5 << 20);
        let sized = config.clone().with_disk_mib(16);
        assert!(sized.validate().is_ok());
        assert_eq!(sized.disk_bytes(5 << 20), 16 << 20);
        assert_eq!(sized.disk_bytes(32 << 20), 32 << 20, "never shorter");
        assert!(
            config
                .clone()
                .with_disk_mib(MAX_DISK_MIB)
                .validate()
                .is_ok()
        );
        for wrong in [0, MAX_DISK_MIB + 1] {
            let error = config.clone().with_disk_mib(wrong).validate().unwrap_err();
            assert!(error.contains("disk_mib"), "{error}");
        }

        assert!(sized.same_sandbox(&sized.clone()));
        assert!(!sized.same_sandbox(&config));
        assert!(!sized.same_sandbox(&config.clone().with_disk_mib(17)));

        let json = serde_json::to_value(&config).unwrap();
        assert!(json.get("disk_mib").is_none(), "{json}");
        let read: SandboxConfig = serde_json::from_value(json).unwrap();
        assert_eq!(read.disk_mib, None);
        let json = serde_json::to_value(&sized).unwrap();
        assert_eq!(json["disk_mib"], 16);
        let read: SandboxConfig = serde_json::from_value(json).unwrap();
        assert_eq!(read, sized);
    }

    /// A scratch disk is part of what makes a create the same sandbox; a
    /// config without one reads and writes as before, so an earlier host
    /// reads what a later control service sends.
    #[test]
    fn a_scratch_disk_is_part_of_the_sandbox_and_omitted_when_not() {
        let config = SandboxConfig::new(2, 1024, SleepConfig::default());
        assert!(
            !config.scratch_disk,
            "a disk passes flushes on unless asked"
        );
        let scratch = config.clone().with_scratch_disk(true);
        assert!(scratch.validate().is_ok());
        assert!(!scratch.same_sandbox(&config));
        assert!(scratch.same_sandbox(&scratch.clone()));

        let json = serde_json::to_value(&config).unwrap();
        assert!(json.get("scratch_disk").is_none(), "{json}");
        let read: SandboxConfig = serde_json::from_value(json).unwrap();
        assert_eq!(read, config);
        let json = serde_json::to_value(&scratch).unwrap();
        assert_eq!(json["scratch_disk"], true);
        let read: SandboxConfig = serde_json::from_value(json).unwrap();
        assert_eq!(read, scratch);
    }

    /// What a sandbox reaches is a short, sorted list of offer names, part
    /// of what makes a create the same sandbox; a config without one reads
    /// and writes as before.
    #[test]
    fn reach_names_offers_in_order_and_is_part_of_the_sandbox() {
        let config = SandboxConfig::new(2, 1024, SleepConfig::default());
        let reaching = config
            .clone()
            .with_reach(["previews", "builds-2", "previews"]);
        assert_eq!(reaching.reach, ["builds-2", "previews"]);
        assert!(reaching.validate().is_ok());
        assert!(!reaching.same_sandbox(&config));
        assert!(!reaching.same_sandbox(&config.clone().with_reach(["previews"])));
        assert!(reaching.same_sandbox(&reaching.clone()));

        let wrong = |reach: &[&str]| {
            let mut config = config.clone();
            config.reach = reach.iter().map(|name| (*name).to_owned()).collect();
            config.validate().unwrap_err()
        };
        for bad in ["", "Previews", "-a", "a-", "a.b", "a_b", &"a".repeat(64)] {
            assert!(wrong(&[bad]).contains("not an offer's name"), "{bad:?}");
        }
        assert!(wrong(&["b", "a"]).contains("sorted"));
        assert!(wrong(&["a", "a"]).contains("sorted"));
        let many: Vec<String> = (0..=MAX_REACH).map(|n| format!("o{n}")).collect();
        assert!(wrong(&many.iter().map(String::as_str).collect::<Vec<_>>()).contains("at most"));
        assert!(is_offer_name(&"a".repeat(63)));
        assert!(is_offer_name("k3s-api"));

        let json = serde_json::to_value(&config).unwrap();
        assert!(json.get("reach").is_none(), "{json}");
        let json = serde_json::to_value(&reaching).unwrap();
        assert_eq!(json["reach"], serde_json::json!(["builds-2", "previews"]));
        let read: SandboxConfig = serde_json::from_value(json).unwrap();
        assert_eq!(read, reaching);
    }

    #[test]
    fn sleep_settings_round_trip_and_omit_disabled_rules() {
        assert_eq!(
            SleepConfig::RECOMMENDED.rules(),
            compute_core::SleepRules::RECOMMENDED
        );
        let json = serde_json::to_string(&SleepConfig {
            pause_after_ms: Some(10_000),
            ..SleepConfig::default()
        })
        .unwrap();
        assert_eq!(json, r#"{"pause_after_ms":10000}"#);
        let parsed: SleepConfig = serde_json::from_str(r#"{"pause_after_ms":5}"#).unwrap();
        assert_eq!(parsed.rules().pause_after, Some(Duration::from_millis(5)));
        assert!(serde_json::from_str::<SleepConfig>(r#"{"pause":5}"#).is_err());
    }

    /// Compression is asked for by its own name, and the `compress` that
    /// earlier recommended settings wrote for every sandbox is read as off
    /// and never written again (ADR 37).
    #[test]
    fn compression_is_only_what_was_asked_for() {
        const { assert!(!SleepConfig::RECOMMENDED.compress) };
        let earlier: SleepConfig =
            serde_json::from_str(r#"{"pause_after_ms":10000,"compress":true}"#).unwrap();
        assert!(!earlier.rules().compress_under_pressure);
        let written = serde_json::to_string(&earlier).unwrap();
        assert_eq!(written, r#"{"pause_after_ms":10000}"#);

        let asked = SleepConfig {
            compress: true,
            ..SleepConfig::RECOMMENDED
        };
        let json = serde_json::to_string(&asked).unwrap();
        assert!(json.contains(r#""compress_paused":true"#), "{json}");
        assert!(!json.contains(r#""compress":"#), "{json}");
        let parsed: SleepConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, asked);
        assert!(parsed.rules().compress_under_pressure);
    }

    /// Memory is kept only where the settings say so, and settings that do
    /// not are written as a host of an earlier release reads them.
    #[test]
    fn sleep_settings_keep_memory_only_when_they_say_so() {
        let plain = serde_json::to_string(&SleepConfig::RECOMMENDED).unwrap();
        assert!(!plain.contains("keep_memory"), "{plain}");
        let parsed: SleepConfig = serde_json::from_str(&plain).unwrap();
        assert_eq!(parsed, SleepConfig::RECOMMENDED);
        assert!(!parsed.rules().keep_memory);

        let kept = SleepConfig::RECOMMENDED.keeping_memory();
        let json = serde_json::to_string(&kept).unwrap();
        assert!(json.contains(r#""keep_memory":true"#), "{json}");
        let parsed: SleepConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, kept);
        assert!(parsed.rules().keep_memory);
    }

    /// Growing a disk where it is reads and writes as `grow_disk`, with
    /// the least length it asks for.
    #[test]
    fn a_disk_growth_round_trips() {
        let json = r#"{"op":"grow_disk","id":"0193f3c27a1b7cde8f00112233445566","disk_mib":16384}"#;
        let request: Request = serde_json::from_str(json).unwrap();
        assert!(matches!(
            request,
            Request::GrowDisk {
                disk_mib: 16384,
                ..
            }
        ));
        assert_eq!(serde_json::to_string(&request).unwrap(), json);
    }

    #[test]
    fn captures_round_trip_and_name_their_copy_by_a_short_key() {
        let request: Request = serde_json::from_str(
            r#"{"op":"capture","id":"0193f3c27a1b7cde8f00112233445566","key":"t-1"}"#,
        )
        .unwrap();
        assert!(matches!(
            &request,
            Request::Capture {
                generation: None,
                key,
                ..
            } if key == "t-1"
        ));
        assert_eq!(
            serde_json::to_string(&request).unwrap(),
            r#"{"op":"capture","id":"0193f3c27a1b7cde8f00112233445566","key":"t-1"}"#
        );
        let image = ImageId([7; 32]);
        let reply = Reply::Captured {
            image,
            length: 4096,
        };
        let json = serde_json::to_string(&reply).unwrap();
        assert_eq!(
            json,
            format!(r#"{{"result":"captured","image":"{image}","length":4096}}"#)
        );
        assert_eq!(serde_json::from_str::<Reply>(&json).unwrap(), reply);
        assert_eq!(
            serde_json::to_string(&Reply::Capturing).unwrap(),
            r#"{"result":"capturing"}"#
        );

        assert!(valid_capture_key("0193f3c27a1b7cde8f00112233445566"));
        assert!(valid_capture_key("a_B-9"));
        for bad in ["", "../x", "a b", "a/b", "é", &"x".repeat(65)] {
            assert!(!valid_capture_key(bad), "{bad:?}");
        }
    }
}
