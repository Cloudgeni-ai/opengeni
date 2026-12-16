//! Reconcile only unregistered members that the group is doing nothing to.
use super::{GroupHost, HashMap, Member, Scaling, Started};

/// A stopped member still live in the view is started only once it is
/// given up on. Failure on one VM does not prevent the others from starting.
pub(super) async fn reconcile(
    scaling: &Scaling,
    hosts: &HashMap<String, GroupHost>,
    members: &[Member],
) {
    let mut enrolling = Vec::new();
    for member in members {
        if !member.idle || member.leaving || hosts.contains_key(&member.name) {
            continue;
        }
        if !member.stopped {
            enrolling.push(member);
            continue;
        }
        let name = &member.name;
        tracing::info!(%name, "starting a stopped host");
        match scaling.group.start(name).await {
            Ok(Started::Asked) => {}
            Ok(Started::Gone) => tracing::info!(%name, "a stopped host is gone"),
            Err(error) => tracing::warn!(%error, %name, "starting a stopped host failed"),
        }
    }
    scaling.group.enroll(&enrolling);
}
