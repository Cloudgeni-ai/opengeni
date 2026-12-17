//! Scope the sizing loop and any enrollment work to one store lock.
use super::{EVERY, Instant, Leading, Metrics, Scaling, Sizing, Store, View, members, scale};

pub(super) async fn run<S: Store>(
    store: &S,
    view: &View,
    mut leading: Leading<S>,
    scaling: Option<&Scaling>,
    mut sizing: Sizing<S>,
    metrics: &Metrics,
    lead: S::Lead,
) {
    let lease = tokio::sync::Mutex::new(lead);
    // Consume on entry, before a growth decision (or an error) could
    // interrupt the handoff. A disabled successor discards the checkpoint.
    if scaling.is_some() {
        sizing.window = super::window::claim(store, &lease).await;
    }
    let leads = || async { store.leads(&mut *lease.lock().await).await };
    let enrolling = scaling.filter(|s| s.group.enrollment_concurrency() > 0);
    let (send, receive) = tokio::sync::watch::channel(Vec::new());
    sizing.enrollments = enrolling.map(|_| send);
    let scan = async {
        let mut tick = tokio::time::interval(EVERY);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut scaled: Option<Instant> = None;
        loop {
            tick.tick().await;
            if !leads().await {
                return;
            }
            leading.tick(view).await;
            metrics.still(leading.still());
            if let Some(scaling) = scaling
                && scaled.is_none_or(|when| when.elapsed() >= scaling.every)
            {
                // Handoff expires relative to this tick, before any cloud I/O.
                sizing.poll_started_ms = crate::service::now_ms();
                scaled = Some(Instant::now());
                match scale(scaling, view, &mut sizing, &lease).await {
                    Ok((prefix, seen)) => {
                        leading.prefix = Some(prefix);
                        metrics.group(seen);
                    }
                    Err(error) => {
                        if scaling.shrinking.is_some_and(|s| s.windowed) {
                            sizing.reset_window(&lease).await;
                        }
                        metrics.group_failed();
                        tracing::warn!(%error, "sizing the host group failed");
                    }
                }
            }
        }
    };
    let Some(scaling) = enrolling else {
        return scan.await;
    };
    let group = &scaling.group;
    // Neither future is detached. Losing either drops the other synchronously,
    // including all provider futures, before this replica can lead again.
    tokio::select! {
        () = scan => {},
        () = members::drive(receive, group.enrollment_concurrency() as usize, leads,
            |member| async move { group.enroll(&member).await }) => {},
    }
}
