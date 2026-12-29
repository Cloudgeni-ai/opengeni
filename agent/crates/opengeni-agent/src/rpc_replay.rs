//! Process-scoped control delivery receipts. Transport generations never own
//! execution. A delivery is admitted once, and a successor socket can retrieve
//! its exact reply. Expiry rejects delayed buffered requests, not just cached
//! replies, so collecting a receipt cannot license another execution.
//!
//! An in-place update keeps answering the same subject, so the successor
//! image takes over the tokens this image issued and never admitted
//! ([`Registry::hand_over_unused`], [`Registry::adopt`]). The hand-off is
//! exclusive: a token is either still here, admitted here, or carried, so it
//! is admitted at most once across both images.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use opengeni_agent_platform::WorkReservation;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

tokio::task_local! {
    static REPLY: Option<Arc<Receipt>>;
}

pub fn current() -> Option<Arc<Receipt>> {
    REPLY.try_with(Clone::clone).ok().flatten()
}

pub async fn scope<F: Future>(receipt: Option<Arc<Receipt>>, work: F) -> F::Output {
    REPLY.scope(receipt, work).await
}

#[derive(Default)]
pub struct Registry {
    entries: HashMap<String, Lease>,
}

struct Lease {
    issued_at: Duration,
    expires_at: Duration,
    receipt: Option<Arc<Receipt>>,
}

/// An issued delivery identity no delivery has used yet, carried into the
/// successor image of an in-place update. Both times are on this boot's
/// elapsed clock, which the successor (the same process, replaced by `exec`)
/// shares.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CarriedLease {
    pub token: String,
    pub issued_at: Duration,
    pub expires_at: Duration,
}

pub enum Admission {
    New(Arc<Receipt>),
    Existing(Arc<Receipt>),
    Rejected(Rejection),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Rejection {
    ExpiredOrUnknown(Refusal),
    ConflictingPayload,
    InvalidWindow,
    ClockUnavailable,
}

/// Why a delivery was not admitted, for this machine's log only. The caller
/// gets one answer for all of them: none proves whether an earlier attempt ran.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// The delivery's timing could not be read.
    Malformed,
    /// Never issued here, or already collected.
    UnknownToken,
    TokenExpired {
        ago_ms: u128,
    },
    /// The call's own time had run out before it arrived.
    TooLate {
        by_ms: u128,
    },
    /// The caller's age for the token lies ahead of this machine's clock.
    AheadOfClock {
        by_ms: u128,
    },
}

impl Rejection {
    pub fn response(self, request_id: String) -> opengeni_agent_proto::v1::ControlResponse {
        use opengeni_agent_proto::v1;
        let (code, message) = match self {
            Self::ExpiredOrUnknown(_) => (
                "control_delivery_expired",
                "The machine's control delivery receipt expired or is unavailable. Earlier execution may have occurred; inspect the outcome before retrying.",
            ),
            Self::ConflictingPayload => (
                "control_delivery_conflict",
                "The control delivery conflicts with its original request. Earlier execution may have occurred; inspect the outcome before retrying.",
            ),
            Self::InvalidWindow => (
                "control_delivery_window_invalid",
                "The requested control delivery lifetime is invalid.",
            ),
            Self::ClockUnavailable => (
                "control_delivery_clock_unavailable",
                "The machine could not read its elapsed-time clock. Check the agent logs before retrying; an earlier delivery may have executed.",
            ),
        };
        v1::ControlResponse {
            request_id,
            result: None,
            error: Some(v1::AgentError {
                code: v1::ErrorCode::Protocol as i32,
                message: message.to_owned(),
                retryable: false,
                detail: HashMap::from([
                    ("failure_code".to_owned(), code.to_owned()),
                    (
                        "outcome_unknown".to_owned(),
                        (self != Self::InvalidWindow).to_string(),
                    ),
                ]),
            }),
        }
    }
}

impl Registry {
    pub fn collect(&mut self) {
        if let Ok(now) = opengeni_agent_platform::continuous_time() {
            self.collect_at(now);
        }
    }

    fn collect_at(&mut self, now: Duration) {
        self.entries.retain(|_, entry| entry.expires_at > now);
    }

    /// Removes and returns every unexpired token no delivery has used, for the
    /// successor image of an in-place update. This image refuses them from
    /// now on; a token it already admitted stays here, because only this
    /// image knows whether that delivery ran.
    pub fn hand_over_unused(&mut self) -> Vec<CarriedLease> {
        match Self::now() {
            Ok(now) => self.hand_over_unused_at(now),
            Err(_) => Vec::new(),
        }
    }

    fn hand_over_unused_at(&mut self, now: Duration) -> Vec<CarriedLease> {
        let mut carried = Vec::new();
        self.entries.retain(|token, lease| {
            if lease.receipt.is_some() {
                return true;
            }
            if lease.expires_at > now {
                carried.push(CarriedLease {
                    token: token.clone(),
                    issued_at: lease.issued_at,
                    expires_at: lease.expires_at,
                });
            }
            false
        });
        carried
    }

    /// Takes over the unused tokens a predecessor image handed over, with
    /// their original issuance and expiry. A token that has expired, was
    /// issued after this image's present (a clock this image does not share)
    /// or is already known here is not taken.
    pub fn adopt(&mut self, leases: Vec<CarriedLease>) {
        if let Ok(now) = Self::now() {
            self.adopt_at(leases, now);
        }
    }

    fn adopt_at(&mut self, leases: Vec<CarriedLease>, now: Duration) {
        for lease in leases {
            if lease.issued_at > now || lease.expires_at <= now {
                continue;
            }
            self.entries.entry(lease.token).or_insert(Lease {
                issued_at: lease.issued_at,
                expires_at: lease.expires_at,
                receipt: None,
            });
        }
    }

    /// The receiver issues the identity before execution. An absent identity is
    /// never admitted, including after collection, restart or a clock correction.
    pub fn issue(&mut self, lifetime: Duration) -> Result<String, Rejection> {
        self.issue_at(lifetime, Self::now()?)
    }

    pub fn issue_batch(&mut self, lifetime: Duration) -> Result<Vec<String>, Rejection> {
        (0..64).map(|_| self.issue(lifetime)).collect()
    }

    fn now() -> Result<Duration, Rejection> {
        opengeni_agent_platform::continuous_time().map_err(|error| {
            tracing::warn!(%error, "control delivery elapsed clock unavailable");
            Rejection::ClockUnavailable
        })
    }

    fn issue_at(&mut self, lifetime: Duration, now: Duration) -> Result<String, Rejection> {
        let Some(expires_at) = now.checked_add(lifetime).filter(|_| !lifetime.is_zero()) else {
            return Err(Rejection::InvalidWindow);
        };
        let token = uuid::Uuid::new_v4().to_string();
        self.entries.insert(
            token.clone(),
            Lease {
                issued_at: now,
                expires_at,
                receipt: None,
            },
        );
        Ok(token)
    }

    pub fn admit(&mut self, token: &str, payload: &[u8]) -> Admission {
        match Self::now() {
            Ok(now) => self.admit_at(token, payload, now),
            Err(reason) => Admission::Rejected(reason),
        }
    }

    fn admit_at(&mut self, delivery: &str, payload: &[u8], now: Duration) -> Admission {
        let refuse = |refusal| Admission::Rejected(Rejection::ExpiredOrUnknown(refusal));
        let mut parts = delivery.split('.');
        let token = parts.next().unwrap_or_default();
        let timing = match (parts.next(), parts.next(), parts.next()) {
            (None, None, None) => None,
            (Some(age), Some(lifetime), None) => {
                let (Ok(age), Ok(lifetime)) = (age.parse::<u64>(), lifetime.parse::<u64>()) else {
                    return refuse(Refusal::Malformed);
                };
                Some((Duration::from_millis(age), Duration::from_millis(lifetime)))
            }
            _ => return refuse(Refusal::Malformed),
        };
        let Some(lease) = self.entries.get_mut(token) else {
            return refuse(Refusal::UnknownToken);
        };
        if lease.expires_at <= now {
            return refuse(Refusal::TokenExpired {
                ago_ms: now.saturating_sub(lease.expires_at).as_millis(),
            });
        }
        let digest = blake3::hash(payload);
        if let Some(entry) = &lease.receipt {
            return if entry.digest == digest && entry.delivery == delivery {
                Admission::Existing(entry.clone())
            } else {
                Admission::Rejected(Rejection::ConflictingPayload)
            };
        }
        // Prefetch age is measured by the caller from receipt of the batch.
        // Anchoring that age at issuance is conservative by the return-path
        // latency. Neither retries nor time spent buffered can reset a budget.
        let (issued_at, expires_at) = if let Some((age, lifetime)) = timing {
            let Some(start) = lease.issued_at.checked_add(age) else {
                return refuse(Refusal::Malformed);
            };
            let Some(end) = start.checked_add(lifetime) else {
                return refuse(Refusal::Malformed);
            };
            if start > now {
                return refuse(Refusal::AheadOfClock {
                    by_ms: start.saturating_sub(now).as_millis(),
                });
            }
            if lifetime.is_zero() || end <= now {
                return refuse(Refusal::TooLate {
                    by_ms: now.saturating_sub(end).as_millis(),
                });
            }
            (start, end.min(lease.expires_at))
        } else {
            (lease.issued_at, lease.expires_at)
        };
        lease.expires_at = expires_at;
        let (reply, _) = watch::channel(None);
        let entry = Arc::new(Receipt {
            issued_at,
            delivery: delivery.to_owned(),
            digest,
            reply,
            reservation: Mutex::new(None),
        });
        lease.receipt = Some(entry.clone());
        Admission::New(entry)
    }
}

pub struct Receipt {
    issued_at: Duration,
    delivery: String,
    digest: blake3::Hash,
    reply: watch::Sender<Option<Arc<Vec<u8>>>>,
    // Keep the original guard through publication or receipt expiry. Physical
    // producers own their own clones; losing a reply is not live native work.
    reservation: Mutex<Option<WorkReservation>>,
}

impl Receipt {
    /// The existing relative exec budget starts at call issuance, not at a
    /// delayed delivery or retry. A zero budget still means no process deadline.
    pub fn exec_deadline(
        &self,
        timeout_ms: u32,
    ) -> Result<Option<tokio::time::Instant>, Rejection> {
        Ok(self
            .exec_remaining(timeout_ms, Registry::now()?)
            .map(|remaining| tokio::time::Instant::now() + remaining))
    }

    fn exec_remaining(&self, timeout_ms: u32, now: Duration) -> Option<Duration> {
        (timeout_ms != 0).then(|| {
            Duration::from_millis(u64::from(timeout_ms))
                .saturating_sub(now.saturating_sub(self.issued_at))
        })
    }

    pub fn complete(&self, payload: Vec<u8>, reservation: Option<WorkReservation>) {
        *self.reservation.lock().expect("reply reservation") = reservation;
        self.reply.send_replace(Some(Arc::new(payload)));
    }

    pub async fn deliver(&self, client: &async_nats::Client, subject: async_nats::Subject) {
        let mut receiver = self.reply.subscribe();
        let payload = loop {
            if let Some(payload) = receiver.borrow_and_update().clone() {
                break payload;
            }
            if receiver.changed().await.is_err() {
                return;
            }
        };
        match client
            .publish_with_flush(subject, payload.as_ref().clone().into())
            .await
        {
            Ok(()) => {
                self.reservation.lock().expect("reply reservation").take();
            }
            Err(error) => {
                tracing::debug!(%error, "control reply retained for transport recovery");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_reply_does_not_poison_updates_or_release_a_live_producer() {
        use opengeni_agent_engine::update_drain::{UpdateDrain, UpdateReservation};
        let drain = Arc::new(UpdateDrain::default());
        let physical = drain.reserve_work(None).unwrap();
        let mut registry = Registry::default();
        let start = Registry::now().unwrap();
        let expiry = start + Duration::from_secs(120);
        let subject = registry.issue_at(Duration::from_secs(120), start).unwrap();
        let Admission::New(receipt) = registry.admit(&subject, b"mutation") else {
            panic!("admit")
        };
        receipt.complete(b"reply".to_vec(), Some(physical.clone()));
        drop(receipt);
        registry.collect_at(expiry);
        assert!(matches!(
            registry.admit(&subject, b"mutation"),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        assert_eq!(drain.reserve_update("update"), UpdateReservation::Started);
        assert!(!drain.seal_update("update"));
        drop(physical);
        assert!(drain.seal_update("update"));
    }

    #[test]
    fn concurrent_delivery_joins_but_changed_bytes_cannot_execute() {
        let mut registry = Registry::default();
        let start = Registry::now().unwrap();
        let expiry = start + Duration::from_secs(120);
        let subject = registry.issue_at(Duration::from_secs(120), start).unwrap();
        let Admission::New(first) = registry.admit(&subject, b"mutation") else {
            panic!("new delivery");
        };
        let Admission::Existing(second) = registry.admit(&subject, b"mutation") else {
            panic!("must join accepted delivery");
        };
        assert!(Arc::ptr_eq(&first, &second));
        assert!(matches!(
            registry.admit(&subject, b"changed"),
            Admission::Rejected(Rejection::ConflictingPayload)
        ));
        assert!(matches!(
            registry.admit(&format!("9999999999999.{subject}"), b"mutation"),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        assert!(matches!(
            registry.admit_at(
                &subject,
                b"mutation",
                expiry.checked_sub(Duration::from_millis(1)).unwrap()
            ),
            Admission::Existing(_)
        ));
        assert!(matches!(
            registry.admit_at(&subject, b"mutation", expiry),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        registry.collect_at(expiry);
        assert!(registry.entries.is_empty());
        assert!(matches!(
            registry.admit(&subject, b"mutation"),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
    }

    #[test]
    fn expired_unused_tokens_and_other_registries_never_admit_delayed_delivery() {
        let mut registry = Registry::default();
        let start = Registry::now().unwrap();
        let token = registry.issue_at(Duration::from_secs(2), start).unwrap();
        let mut successor = Registry::default();
        assert!(matches!(
            successor.admit(&token, b"mutation"),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        assert!(matches!(
            registry.admit_at(&token, b"mutation", start + Duration::from_secs(2)),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        registry.collect_at(start + Duration::from_secs(2));
        assert!(matches!(
            registry.admit_at(&token, b"mutation", start),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        let fresh = registry
            .issue_at(Duration::from_secs(2), start + Duration::from_secs(3))
            .unwrap();
        assert!(matches!(
            registry.admit_at(&fresh, b"new request", start + Duration::from_secs(3)),
            Admission::New(_)
        ));
    }

    #[test]
    fn invalid_lifetime_does_not_allocate_a_token() {
        let mut registry = Registry::default();
        assert_eq!(
            registry.issue(Duration::ZERO),
            Err(Rejection::InvalidWindow)
        );
        assert_eq!(registry.issue(Duration::MAX), Err(Rejection::InvalidWindow));
        assert!(registry.entries.is_empty());
    }

    #[test]
    fn unused_tokens_move_to_the_successor_image_and_are_admitted_once() {
        let start = Duration::from_secs(100);
        let mut predecessor = Registry::default();
        let used = predecessor
            .issue_at(Duration::from_secs(240), start)
            .unwrap();
        let unused = predecessor
            .issue_at(Duration::from_secs(240), start)
            .unwrap();
        let lapsed = predecessor.issue_at(Duration::from_secs(5), start).unwrap();
        let now = start + Duration::from_secs(10);
        assert!(matches!(
            predecessor.admit_at(&used, b"read", now),
            Admission::New(_)
        ));

        let carried = predecessor.hand_over_unused_at(now);
        assert_eq!(
            carried,
            vec![CarriedLease {
                token: unused.clone(),
                issued_at: start,
                expires_at: start + Duration::from_secs(240),
            }],
            "only the unused, unexpired token is carried"
        );
        // The hand-off is exclusive: this image refuses what it carried and
        // keeps answering what it admitted.
        assert!(matches!(
            predecessor.admit_at(&unused, b"read", now),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        assert!(matches!(
            predecessor.admit_at(&used, b"read", now),
            Admission::Existing(_)
        ));

        let mut successor = Registry::default();
        successor.adopt_at(carried, now);
        // A prefetched call keeps its timing: the age is measured from the
        // original issuance, not from the hand-off.
        let delivery = format!("{unused}.9000.120000");
        let Admission::New(receipt) = successor.admit_at(&delivery, b"read", now) else {
            panic!("the carried token is admitted by the successor")
        };
        assert_eq!(receipt.issued_at, start + Duration::from_secs(9));
        assert!(matches!(
            successor.admit_at(&delivery, b"read", now),
            Admission::Existing(_)
        ));
        // A delivery the predecessor admitted may have run there.
        assert!(matches!(
            successor.admit_at(&used, b"read", now),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        assert!(matches!(
            successor.admit_at(&lapsed, b"read", now),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
    }

    #[test]
    fn a_successor_refuses_tokens_it_cannot_place_on_its_clock() {
        let now = Duration::from_secs(100);
        let mut successor = Registry::default();
        let known = successor.issue_at(Duration::from_secs(60), now).unwrap();
        successor.adopt_at(
            vec![
                CarriedLease {
                    token: "from-the-future".into(),
                    issued_at: now + Duration::from_secs(1),
                    expires_at: now + Duration::from_secs(120),
                },
                CarriedLease {
                    token: "expired".into(),
                    issued_at: Duration::from_secs(40),
                    expires_at: now,
                },
                CarriedLease {
                    token: known.clone(),
                    issued_at: Duration::ZERO,
                    expires_at: now + Duration::from_secs(600),
                },
            ],
            now,
        );
        assert!(!successor.entries.contains_key("from-the-future"));
        assert!(!successor.entries.contains_key("expired"));
        let kept = successor.entries.get(&known).unwrap();
        assert_eq!(kept.issued_at, now, "a known token keeps its own lease");
        assert_eq!(kept.expires_at, now + Duration::from_secs(60));
    }

    #[test]
    fn prefetched_token_binds_call_timing_and_cannot_extend_expiry() {
        let mut registry = Registry::default();
        let start = Duration::from_secs(100);
        let token = registry.issue_at(Duration::from_secs(240), start).unwrap();
        let delivery = format!("{token}.60000.120000");
        let now = start + Duration::from_secs(61);
        let Admission::New(receipt) = registry.admit_at(&delivery, b"exec", now) else {
            panic!("prefetched call admitted")
        };
        assert_eq!(
            receipt.exec_remaining(10_000, now),
            Some(Duration::from_secs(9))
        );
        assert!(matches!(
            registry.admit_at(&format!("{token}.61000.120000"), b"exec", now),
            Admission::Rejected(Rejection::ConflictingPayload)
        ));
        assert!(matches!(
            registry.admit_at(&delivery, b"exec", now),
            Admission::Existing(_)
        ));
        let expiry = start + Duration::from_secs(180);
        assert!(matches!(
            registry.admit_at(&delivery, b"exec", expiry),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
        registry.collect_at(expiry);
        assert!(matches!(
            registry.admit_at(&format!("{token}.180000.120000"), b"exec", expiry),
            Admission::Rejected(Rejection::ExpiredOrUnknown(_))
        ));
    }

    #[test]
    fn prefetched_delayed_calls_and_future_offsets_are_refused_before_execution() {
        let mut registry = Registry::default();
        let start = Duration::from_secs(100);
        let token = registry.issue_at(Duration::from_secs(240), start).unwrap();
        for (delivery, why) in [
            (
                format!("{token}.10000.1000"),
                Refusal::TooLate { by_ms: 9_000 },
            ),
            (
                format!("{token}.30000.1000"),
                Refusal::AheadOfClock { by_ms: 10_000 },
            ),
            (format!("{token}.10.0"), Refusal::TooLate { by_ms: 19_990 }),
            (format!("{token}.soon.1000"), Refusal::Malformed),
            ("never-issued.0.1000".to_owned(), Refusal::UnknownToken),
        ] {
            assert!(matches!(
                registry.admit_at(&delivery, b"exec", start + Duration::from_secs(20)),
                Admission::Rejected(Rejection::ExpiredOrUnknown(reason)) if reason == why
            ));
        }
        assert!(registry.entries.get(&token).unwrap().receipt.is_none());
    }

    #[test]
    fn exec_budget_starts_at_issuance_and_is_not_reset_by_delivery_or_retries() {
        let mut registry = Registry::default();
        let start = Registry::now().unwrap();
        let token = registry.issue_at(Duration::from_secs(120), start).unwrap();
        let Admission::New(receipt) =
            registry.admit_at(&token, b"exec", start + Duration::from_secs(5))
        else {
            panic!("lease admitted")
        };
        assert_eq!(
            receipt.exec_remaining(10_000, start + Duration::from_secs(5)),
            Some(Duration::from_secs(5))
        );
        assert!(receipt.exec_remaining(0, start).is_none());
        let Admission::Existing(replayed) =
            registry.admit_at(&token, b"exec", start + Duration::from_secs(15))
        else {
            panic!("same receipt")
        };
        assert_eq!(
            replayed.exec_remaining(10_000, start + Duration::from_secs(15)),
            Some(Duration::ZERO)
        );
    }

    #[tokio::test]
    async fn child_work_inherits_the_receipt_explicitly() {
        let mut registry = Registry::default();
        let subject = registry.issue(Duration::from_secs(120)).unwrap();
        let Admission::New(receipt) = registry.admit(&subject, b"mutation") else {
            panic!("new delivery");
        };
        scope(Some(receipt.clone()), async {
            let captured = current();
            tokio::spawn(scope(captured, async {
                current().unwrap().complete(b"exact reply".to_vec(), None);
            }))
            .await
            .unwrap();
        })
        .await;
        assert_eq!(
            receipt.reply.borrow().as_deref(),
            Some(&b"exact reply".to_vec())
        );
    }
}
