//! Provider-native groups. Names include the immutable VM identity, not a
//! reusable scale-set slot, DNS name or private address. First certificates
//! travel over the provider's command channel; keys never leave their VM.
mod aws;
mod azure;

use super::{Boot, Described, Duration, Fenced, HostGroup, Made, Member, Started};
use crate::{authority::Proven, hostapi::Certificates};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::SystemTime,
};
use tokio::task::JoinHandle;

#[async_trait::async_trait]
trait Provider: Send + Sync {
    async fn size(&self) -> Result<u32>;
    async fn members(&self) -> Result<Vec<Member>>;
    async fn grow(&self, to: u32) -> Result<()>;
    async fn remove(&self, member: &Member) -> Result<()>;
    async fn power(&self, member: &Member, start: bool) -> Result<()>;
    /// Only definitive provider proof, never absence from group membership.
    async fn gone(&self, name: &str) -> Result<bool>;
    async fn run(&self, member: &Member, script: &str) -> Result<String>;
}

pub struct ManagedGroup {
    prefix: &'static str,
    provider: Arc<dyn Provider>,
    certificates: Arc<Certificates>,
    enrolling: Mutex<Enrollments>,
    limit: u32,
}

impl std::fmt::Debug for ManagedGroup {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ManagedGroup")
            .field("provider", &self.prefix)
            .finish_non_exhaustive()
    }
}

impl ManagedGroup {
    pub fn new(
        azure: Option<&str>,
        aws: Option<&str>,
        certificates: Certificates,
        limit: u32,
        claims: Arc<dyn crate::store::SlotClaims>,
    ) -> Result<Self> {
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build()?;
        let (prefix, provider): (_, Arc<dyn Provider>) = match (azure, aws) {
            (Some(path), None) => ("az", Arc::new(azure::Azure::new(http, path, claims)?)),
            (None, Some(path)) => ("aws", Arc::new(aws::Aws::new(http, path, claims)?)),
            _ => anyhow::bail!("select one VM scale set or Auto Scaling group"),
        };
        Ok(Self {
            prefix,
            provider,
            certificates: Arc::new(certificates),
            enrolling: Mutex::default(),
            limit,
        })
    }

    async fn find(&self, name: &str) -> Result<Option<Member>> {
        Ok(self
            .provider
            .members()
            .await?
            .into_iter()
            .find(|vm| vm.name == name))
    }
}

#[cfg(test)]
async fn drained(store: &crate::store::MemoryStore, name: &str) -> compute_fleet::HostId {
    use crate::store::{Admission, Store};
    use compute_protocol::fleet::{HostInfo, Register};
    let Admission::Registered { host, .. } = store
        .register(&Register {
            host: None,
            attempt: 1,
            held: vec![],
            capacity: compute_protocol::fleet::Capacity::default(),
            info: HostInfo {
                name: name.into(),
                address: "127.0.0.1:1".into(),
                zone: "test".into(),
                profile: "nested".into(),
                cpu_template: "none".into(),
                memory_mib: 4096,
                cpu_millis: 4000,
                disk_mib: 4096,
                offers: vec![],
                boot: None,
                keeps_memory: false,
            },
        })
        .await
        .unwrap()
    else {
        panic!("host not admitted")
    };
    assert!(store.drain_to_remove(host, 1).await.unwrap());
    host
}

async fn issue(provider: &dyn Provider, certificates: &Certificates, vm: &Member) -> Result<()> {
    let response = provider
        .run(vm, "set -eu\ncd /var/lib/opengeni-enroll\ncat request.pem")
        .await?;
    let begin = response
        .find("-----BEGIN CERTIFICATE REQUEST-----")
        .context("host has not prepared its request")?;
    let end = "-----END CERTIFICATE REQUEST-----";
    let csr = response[begin..]
        .split_once(end)
        .context("incomplete CSR")?
        .0;
    let issued = certificates
        .issue(
            &vm.name,
            &format!("{csr}{end}\n"),
            SystemTime::now(),
            Proven::Certificate,
        )
        .map_err(|_| anyhow::anyhow!("invalid host certificate request"))?;
    let ca = STANDARD.encode(certificates.authority.pem());
    let cert = STANDARD.encode(issued.certificate);
    let name = STANDARD.encode(&vm.name);
    let result = provider.run(vm, &format!("set -eu\numask 077\ncd /var/lib/opengeni-enroll\nexec 9>delivery.lock\nflock 9\necho {ca} | base64 -d > ca.tmp\necho {cert} | base64 -d > cert.tmp\necho {name} | base64 -d > host.name\nmv ca.tmp ca.pem\nmv cert.tmp cert.pem\n{RENEW}\necho enrolled")).await?;
    ensure!(
        result.contains("enrolled"),
        "certificate delivery not confirmed"
    );
    Ok(())
}

#[async_trait::async_trait]
impl HostGroup for ManagedGroup {
    async fn describe(&self) -> Result<Described> {
        Ok(Described {
            target_size: self.provider.size().await?,
            base_instance_name: self.prefix.into(),
            instance_template: None,
        })
    }
    async fn members(&self) -> Result<Vec<Member>> {
        self.provider.members().await
    }
    async fn resize(&self, size: u32) -> Result<()> {
        let to = size.min(self.limit);
        if to > self.provider.size().await? {
            self.provider.grow(to).await?;
        }
        Ok(())
    }
    async fn remove(&self, name: &str) -> Result<()> {
        let vm = self
            .find(name)
            .await?
            .context("drained VM no longer a member")?;
        ensure!(vm.idle && !vm.leaving, "VM is transitioning");
        self.provider.remove(&vm).await
    }
    async fn made(&self, _: &str) -> Result<Option<Made>> {
        anyhow::bail!("rotation requires a GCP group")
    }
    async fn may_hold_memory(&self, name: &str, _: Option<&Boot>) -> Result<bool> {
        Ok(self.find(name).await?.is_none_or(|vm| !vm.stopped))
    }
    async fn fence(&self, name: &str, _: Option<&Boot>, within: Duration) -> Result<Fenced> {
        tokio::time::timeout(within, async {
            let mut asked = false;
            loop {
                let Some(vm) = self.find(name).await? else {
                    ensure!(
                        self.provider.gone(name).await?,
                        "absent member may still be running"
                    );
                    return Ok(Fenced::Gone);
                };
                if vm.stopped {
                    return Ok(Fenced::Stopped);
                }
                if !asked && vm.idle && !vm.leaving {
                    self.provider.power(&vm, false).await?;
                    asked = true;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        })
        .await
        .context("VM stop has not been confirmed")?
    }
    async fn start(&self, name: &str) -> Result<Started> {
        let vm = self.find(name).await?.context("VM no longer in group")?;
        ensure!(vm.stopped && !vm.leaving, "VM not stopped");
        self.provider.power(&vm, true).await?;
        Ok(Started::Asked)
    }
    fn enroll(&self, members: &[&Member]) {
        let mut jobs = self
            .enrolling
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for member in jobs.select(members, tokio::time::Instant::now()) {
            let vm = member.clone();
            let provider = self.provider.clone();
            let certificates = self.certificates.clone();
            jobs.running.insert(
                vm.name.clone(),
                tokio::spawn(async move {
                    if let Err(error) = issue(&*provider, &certificates, &vm).await {
                        tracing::warn!(host=%vm.name,%error,"host enrollment will retry");
                    }
                }),
            );
        }
    }
}

// After initial installation the installer is a one-shot. Hand an expired
// host's fresh pair to the existing atomic publisher, not the public paths.
const RENEW: &str = include_str!("managed/renew.sh");

#[derive(Default)]
struct Enrollments {
    running: HashMap<String, JoinHandle<()>>,
    finished: HashMap<String, tokio::time::Instant>,
}

impl Enrollments {
    fn select<'a>(&mut self, members: &[&'a Member], now: tokio::time::Instant) -> Vec<&'a Member> {
        self.running.retain(|name, job| {
            if !job.is_finished() {
                return true;
            }
            self.finished.insert(name.clone(), now);
            false
        });
        let waiting = members
            .iter()
            .map(|m| m.name.as_str())
            .collect::<std::collections::HashSet<_>>();
        self.finished
            .retain(|name, _| waiting.contains(name.as_str()));
        let mut ready = members
            .iter()
            .copied()
            .filter(|m| {
                !self.running.contains_key(&m.name)
                    && self
                        .finished
                        .get(&m.name)
                        .is_none_or(|last| now.duration_since(*last) >= Duration::from_secs(30))
            })
            .collect::<Vec<_>>();
        ready.sort_by_key(|m| self.finished.get(&m.name).copied());
        ready.truncate(8usize.saturating_sub(self.running.len()));
        ready
    }
}

#[tokio::test]
async fn eight_failures_do_not_monopolize_enrollment() {
    let members = (0..10)
        .map(|id| Member {
            name: id.to_string(),
            id: None,
            stopped: false,
            idle: true,
            leaving: false,
        })
        .collect::<Vec<_>>();
    let all = members.iter().collect::<Vec<_>>();
    let now = tokio::time::Instant::now();
    let mut queue = Enrollments::default();
    for member in queue.select(&all, now) {
        queue
            .running
            .insert(member.name.clone(), tokio::spawn(async {}));
    }
    while queue.running.values().any(|job| !job.is_finished()) {
        tokio::task::yield_now().await;
    }
    let next = queue.select(&all, now);
    assert_eq!(next.len(), 2);
    assert_eq!(next[0].name, "8");
    assert_eq!(
        queue.select(&all, now + Duration::from_secs(31))[0].name,
        "8"
    );
}
