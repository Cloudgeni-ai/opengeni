//! VMs ended for host memory without their memory saved, by what ended them
//! and whether a command ran in them.

/// What ended a running or paused VM for host memory without its memory
/// saved.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndedBy {
    /// Memory pressure, the free buffer or room for a wake, which take
    /// idle sandboxes (ADR 4).
    Pressure,
    /// The rule for sandboxes in use, whose guest could not be shrunk
    /// (ADR 24).
    BusyRule,
}

impl EndedBy {
    /// Every one.
    pub const ALL: [Self; 2] = [Self::Pressure, Self::BusyRule];

    /// Its name on metrics.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Pressure => "pressure",
            Self::BusyRule => "busy_rule",
        }
    }
}

/// Whether a VM ran a command as far as its guest said (ADR 3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommandsRun {
    /// At least one.
    Running,
    /// None.
    None,
    /// It said nothing since its last use: not asked while held or busy,
    /// or a guest that does not answer.
    Unknown,
}

impl CommandsRun {
    /// Every one.
    pub const ALL: [Self; 3] = [Self::Running, Self::None, Self::Unknown];

    /// Its name on metrics.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::None => "none",
            Self::Unknown => "unknown",
        }
    }
}
