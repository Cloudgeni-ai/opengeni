//! The out-of-memory score adjustment (`oom_score_adj`) of each VM's VMM.
//!
//! By default every VMM is protected from the kernel's out-of-memory
//! killer by its memory request, so that at the VMs' wall the VM furthest
//! above its request ends first and nothing else on the host does (ADR
//! 24). On a machine the host shares with other work the operator may
//! instead give every VMM one value, such as 1000, so that when the whole
//! machine runs out of memory the VMs end before the machine's own
//! processes (ADR 26).

use std::io;
use std::ops::RangeInclusive;

use super::process;

/// The values an operator may give every VMM (see
/// [`super::Firecracker::with_vm_oom_score_adj`]): the kernel's range but
/// -1000, which would make a VMM unkillable and a machine with nothing
/// else left to end panic. The engine never writes it.
pub const VM_OOM_SCORE_ADJ: RangeInclusive<i32> = -999..=1000;

/// How the engine scores each VMM for the out-of-memory killer.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct OomScore {
    /// Bytes the out-of-memory killer counts a VM's badness against when
    /// the VMs' group reaches its `memory.max`: that limit and the swap
    /// the group may use. `None` without such a limit.
    total: Option<u64>,
    /// The operator's value for every VMM, in place of one scaled by its
    /// request. `None`: scaled by its request.
    fixed: Option<i32>,
}

impl OomScore {
    /// The same, counting a VM's badness against `total` bytes at the
    /// VMs' wall, or with no wall for `None`.
    pub(super) fn with_total(self, total: Option<u64>) -> Self {
        Self { total, ..self }
    }

    /// The same, giving every VMM `adj`, or scoring each by its request
    /// again for `None`. Refuses a value outside [`VM_OOM_SCORE_ADJ`].
    pub(super) fn with_fixed(self, adj: Option<i32>) -> io::Result<Self> {
        if let Some(adj) = adj.filter(|adj| !VM_OOM_SCORE_ADJ.contains(adj)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!(
                    "a VM's oom_score_adj must be from {} to {}, not {adj}",
                    VM_OOM_SCORE_ADJ.start(),
                    VM_OOM_SCORE_ADJ.end()
                ),
            ));
        }
        Ok(Self { fixed: adj, ..self })
    }

    /// The adjustment of the VMM of a VM that requests `request` bytes.
    /// With the operator's value, that value whatever the request, so a
    /// later change of guarantees never moves it. Otherwise, with a limit
    /// for the VMs together, its request in thousandths of what the killer
    /// counts against, so that a VM's badness is what it holds above its
    /// request: the VM furthest above its request goes first, and one
    /// within it last of all. Without such a limit,
    /// [`process::OOM_SCORE_ADJ`] for every VM.
    pub(super) fn of(&self, request: u64) -> i32 {
        if let Some(adj) = self.fixed {
            return adj;
        }
        let Some(total) = self.total.filter(|total| *total > 0) else {
            return process::OOM_SCORE_ADJ;
        };
        let thousandths = u128::from(request) * 999 / u128::from(total);
        -i32::try_from(thousandths.min(999)).unwrap_or(999)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1 << 20;
    const GIB: u64 = 1 << 30;

    #[test]
    fn unset_scores_by_request_as_before() {
        // No wall: the fixed protection for every VM.
        let none = OomScore::default();
        for request in [0, 512 * MIB, 64 * GIB] {
            assert_eq!(none.of(request), process::OOM_SCORE_ADJ);
        }
        // A wall: the request in thousandths of the wall and swap, at most
        // 999, never the unkillable -1000.
        let walled = OomScore::default().with_total(Some(16 * GIB));
        assert_eq!(walled.of(0), 0);
        assert_eq!(walled.of(512 * MIB), -31);
        assert_eq!(walled.of(8 * GIB), -499);
        assert_eq!(walled.of(16 * GIB), -999);
        assert_eq!(walled.of(64 * GIB), -999);
        // A wall of nothing counts as none.
        let empty = OomScore::default().with_total(Some(0));
        assert_eq!(empty.of(512 * MIB), process::OOM_SCORE_ADJ);
        // Lifting the option restores exactly that.
        let lifted = walled.with_fixed(Some(1000)).unwrap().with_fixed(None);
        assert_eq!(lifted.unwrap(), walled);
    }

    #[test]
    fn set_gives_every_vmm_the_value_whatever_its_request() {
        for adj in [1000, 500, 0, -999] {
            for total in [None, Some(16 * GIB)] {
                let score = OomScore::default()
                    .with_total(total)
                    .with_fixed(Some(adj))
                    .unwrap();
                for request in [0, 512 * MIB, 8 * GIB, 64 * GIB] {
                    assert_eq!(score.of(request), adj, "{adj} {total:?} {request}");
                }
            }
        }
    }

    #[test]
    fn a_later_wall_or_guarantee_change_keeps_the_value() {
        // The agent sets the wall after the option, and a guarantee change
        // scores the VMM again with its new request: neither lowers it.
        let score = OomScore::default()
            .with_fixed(Some(1000))
            .unwrap()
            .with_total(Some(16 * GIB));
        let at_spawn = score.of(512 * MIB);
        let after_guarantees = score.of(12 * GIB);
        assert_eq!((at_spawn, after_guarantees), (1000, 1000));
    }

    #[test]
    fn refuses_values_outside_the_range() {
        for adj in [-1000, 1001, i32::MIN, i32::MAX] {
            let error = OomScore::default().with_fixed(Some(adj)).unwrap_err();
            assert_eq!(error.kind(), io::ErrorKind::InvalidInput, "{adj}");
        }
        for adj in [-999, 1000] {
            assert!(OomScore::default().with_fixed(Some(adj)).is_ok(), "{adj}");
        }
    }
}
