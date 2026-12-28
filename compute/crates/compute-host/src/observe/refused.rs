//! Wakes refused because the host was full, by what was short.

use compute_core::Resource;

/// Everything a wake can be refused for, in the order metrics list it.
pub(crate) const SHORTAGES: [Resource; 5] = [
    Resource::Memory,
    Resource::Disk,
    Resource::Inodes,
    Resource::Cpu,
    Resource::LateCheckpoint,
];

/// What was short, as metrics name it.
pub(crate) fn shortage_name(resource: Resource) -> &'static str {
    match resource {
        Resource::Memory => "memory",
        Resource::Disk => "disk",
        Resource::Inodes => "inodes",
        Resource::Cpu => "cpu",
        Resource::LateCheckpoint => "late_checkpoint",
    }
}
