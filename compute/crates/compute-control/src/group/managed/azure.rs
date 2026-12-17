//! Uniform VMSS. The scale set slot is an address only; pair it with the
//! VM's immutable UUID on every lookup, including recovery after deletion.
use super::{Member, Provider};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const ARM: &str = "https://management.azure.com";
const VERSION: &str = "api-version=2025-04-01";
#[derive(Clone)]
pub(super) struct Azure {
    http: Client,
    base: String,
    cached: Arc<Mutex<Option<(Instant, String)>>>,
    claims: Arc<dyn crate::store::SlotClaims>,
    #[cfg(test)]
    endpoint: Option<String>,
}

fn field<'a>(value: &'a Value, path: &str) -> Result<&'a str> {
    value
        .pointer(path)
        .and_then(Value::as_str)
        .with_context(|| format!("missing VMSS {path}"))
}

fn segment(s: &str) -> bool {
    !s.is_empty()
        && s != "."
        && s != ".."
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

fn member(vm: &Value) -> Result<Member> {
    let slot = field(vm, "/instanceId")?.parse::<u32>()?;
    let id = field(vm, "/properties/vmId")?.to_ascii_lowercase();
    ensure!(valid_uuid(&id), "invalid VM UUID");
    let provisioning = field(vm, "/properties/provisioningState")?;
    let power = vm
        .pointer("/properties/instanceView/statuses")
        .and_then(Value::as_array)
        .and_then(|statuses| {
            statuses
                .iter()
                .find_map(|s| s["code"].as_str()?.strip_prefix("PowerState/"))
        });
    let stopped = matches!(power, Some("stopped" | "deallocated"));
    Ok(Member {
        name: format!("az-{slot}-{id}"),
        id: Some(id),
        stopped,
        idle: provisioning == "Succeeded" && (stopped || power == Some("running")),
        leaving: provisioning == "Deleting",
    })
}

fn slot(name: &str) -> Result<u32> {
    let (slot, id) = name
        .strip_prefix("az-")
        .and_then(|s| s.split_once('-'))
        .context("invalid Azure host")?;
    let slot = slot.parse::<u32>()?;
    ensure!(
        valid_uuid(id) && name == format!("az-{slot}-{}", id.to_ascii_lowercase()),
        "invalid VM identity"
    );
    Ok(slot)
}

impl Azure {
    pub(super) fn new(
        http: Client,
        path: &str,
        claims: Arc<dyn crate::store::SlotClaims>,
    ) -> Result<Self> {
        let parts = path.split('/').collect::<Vec<_>>();
        let [
            "",
            "subscriptions",
            subscription,
            "resourceGroups",
            group,
            "providers",
            "Microsoft.Compute",
            "virtualMachineScaleSets",
            set,
        ] = parts.as_slice()
        else {
            anyhow::bail!("expected a full Azure VMSS resource ID")
        };
        ensure!(
            segment(subscription) && segment(group) && segment(set),
            "invalid VMSS resource ID"
        );
        Ok(Self {
            http,
            base: format!("{ARM}{path}"),
            cached: Arc::default(),
            claims,
            #[cfg(test)]
            endpoint: None,
        })
    }
    async fn token(&self) -> Result<String> {
        let mut cached = self.cached.lock().await;
        if let Some((at, token)) = &*cached
            && at.elapsed() < Duration::from_secs(240)
        {
            return Ok(token.clone());
        }
        let client = std::env::var("AZURE_CLIENT_ID").ok();
        let request = if let Ok(path) = std::env::var("AZURE_FEDERATED_TOKEN_FILE") {
            let tenant = std::env::var("AZURE_TENANT_ID")?;
            ensure!(segment(&tenant), "invalid tenant");
            let assertion = std::fs::read_to_string(path)?;
            self.http
                .post(format!(
                    "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"
                ))
                .form(&[
                    (
                        "client_id",
                        client.as_deref().context("missing AZURE_CLIENT_ID")?,
                    ),
                    ("scope", "https://management.azure.com/.default"),
                    ("grant_type", "client_credentials"),
                    (
                        "client_assertion_type",
                        "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
                    ),
                    ("client_assertion", assertion.trim()),
                ])
        } else {
            let req = self
                .http
                .get("http://169.254.169.254/metadata/identity/oauth2/token")
                .header("Metadata", "true")
                .query(&[
                    ("api-version", "2018-02-01"),
                    ("resource", "https://management.azure.com/"),
                ]);
            if let Some(id) = client {
                req.query(&[("client_id", id)])
            } else {
                req
            }
        };
        let response = request
            .send()
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let token = field(&response, "/access_token")?.to_owned();
        *cached = Some((Instant::now(), token.clone()));
        Ok(token)
    }
    async fn request(&self, method: Method, url: &str) -> Result<reqwest::RequestBuilder> {
        ensure!(
            url.starts_with("https://management.azure.com/"),
            "unexpected ARM origin"
        );
        #[cfg(test)]
        if let Some(endpoint) = &self.endpoint {
            return Ok(self.http.request(method, url.replacen(ARM, endpoint, 1)));
        }
        Ok(self
            .http
            .request(method, url)
            .bearer_auth(self.token().await?))
    }
    async fn get(&self, url: &str) -> Result<Response> {
        self.request(Method::GET, url)
            .await?
            .send()
            .await
            .map_err(Into::into)
    }
    async fn group(&self) -> Result<Value> {
        let group = self
            .get(&format!("{}?{VERSION}", self.base))
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        ensure!(
            group["properties"]["orchestrationMode"] == "Uniform"
                && group["properties"]["upgradePolicy"]["mode"] == "Manual",
            "VMSS must be Uniform with Manual upgrades"
        );
        Ok(group)
    }
    async fn instance(&self, name: &str) -> Result<Option<String>> {
        let path = format!("{}/virtualMachines/{}", self.base, slot(name)?);
        let response = self.get(&format!("{path}?{VERSION}")).await?;
        if response.status() == StatusCode::NOT_FOUND {
            let error = response.json::<Value>().await?;
            ensure!(
                matches!(
                    error["error"]["code"].as_str(),
                    Some("ResourceNotFound" | "InstanceNotFound" | "NotFound")
                ),
                "unconfirmed VM absence"
            );
            return Ok(None);
        }
        let vm = response.error_for_status()?.json::<Value>().await?;
        Ok((member(&vm)?.name == name).then_some(path))
    }
    /// ARM addresses VM actions by a reusable slot, without If-Match.
    /// Serialize destructive actions for a slot across leaders, from *before*
    /// the UUID check until ARM accepts the action. Hold a delete until
    /// the old VM disappears. Never release an ambiguous power or delete.
    async fn submit(
        &self,
        vm: &Member,
        action: &'static str,
        script: Option<&str>,
    ) -> Result<Response> {
        // Enrollment has its own in-guest identity precondition and is
        // idempotent. Never leave a durable lock if control dies mid-call.
        if action == "runCommand" {
            let target = slot(&vm.name)?;
            ensure!(
                !self
                    .claims
                    .deletions()
                    .await?
                    .iter()
                    .any(|d| slot(&d.host).ok() == Some(target)),
                "VMSS slot {target} has a pending operation"
            );
            return Ok(self
                .prepare(
                    &vm.name,
                    action,
                    Some(script.context("missing enrollment script")?),
                )
                .await?
                .send()
                .await?
                .error_for_status()?);
        }
        // A caller timing out must not drop an in-flight dispatch.
        let this = self.clone();
        let name = vm.name.clone();
        let script = script.map(str::to_owned);
        tokio::spawn(async move { this.dispatch(&name, action, script.as_deref()).await }).await?
    }

    async fn dispatch(&self, name: &str, action: &str, script: Option<&str>) -> Result<Response> {
        let slot = &slot(name)?.to_string();
        ensure!(
            self.claims.claim_slot(slot, name, action).await?,
            "VMSS slot {slot} has a pending operation"
        );
        let request = match self.prepare(name, action, script).await {
            Ok(request) => request,
            Err(error) => {
                self.claims.release_slot(slot, name).await?;
                return Err(error);
            }
        };
        let response = request
            .send()
            .await
            .context("uncertain VMSS dispatch; slot remains interlocked")?;
        if response.status().is_server_error() || response.status() == StatusCode::REQUEST_TIMEOUT {
            anyhow::bail!(
                "uncertain VMSS dispatch ({}); slot remains interlocked",
                response.status()
            );
        }
        if action == "delete" && response.status().is_success() {
            // Return on acceptance as for other providers. Membership
            // refreshes (including a future leader's) finish the deletion.
            let operation = response
                .headers()
                .get("azure-asyncoperation")
                .or_else(|| response.headers().get("location"))
                .and_then(|v| v.to_str().ok())
                .filter(|url| url.starts_with("https://management.azure.com/"));
            self.claims.accept_delete(slot, name, operation).await?;
            return Ok(response);
        }
        self.claims.release_slot(slot, name).await?;
        Ok(response.error_for_status()?)
    }

    async fn terminal_failure(&self, url: &str) -> Result<bool> {
        let response = self.get(url).await?.error_for_status()?;
        if response.status() != StatusCode::OK {
            return Ok(false);
        }
        let result = response.json::<Value>().await?;
        Ok(matches!(
            result["status"].as_str(),
            Some("Failed" | "Canceled" | "Cancelled")
        ))
    }

    async fn reconcile_deletes(&self, members: &mut [Member]) -> Result<()> {
        for deletion in self.claims.deletions().await? {
            let name = deletion.host;
            if let Some(vm) = members.iter_mut().find(|m| m.name == name) {
                // ARM can keep reporting Succeeded while it acts. Never
                // take this drain back, including before acknowledgement.
                vm.leaving = true;
                if let Some(url) = deletion.operation
                    && self.terminal_failure(&url).await.unwrap_or(false)
                {
                    // Match this exact operation: a slower replica must not
                    // release a later retry on the same VM.
                    self.claims.failed_delete(&name, &url).await?;
                }
                continue;
            }
            if !deletion.accepted {
                continue;
            }
            // Require both a complete list and a fresh slot read. A
            // transient failure leaves the claim for the next refresh.
            match self.instance(&name).await {
                Ok(None) => {
                    self.claims
                        .release_slot(&slot(&name)?.to_string(), &name)
                        .await?;
                }
                Ok(Some(_)) => (),
                Err(error) => {
                    tracing::warn!(%name,%error,"retrying VMSS deletion confirmation on next refresh");
                }
            }
        }
        Ok(())
    }

    async fn prepare(
        &self,
        name: &str,
        action: &str,
        script: Option<&str>,
    ) -> Result<reqwest::RequestBuilder> {
        let path = self
            .instance(name)
            .await?
            .context("scale set slot changed")?;
        if action == "delete" {
            return self
                .request(Method::DELETE, &format!("{path}?{VERSION}"))
                .await;
        }
        let request = self
            .request(Method::POST, &format!("{path}/{action}?{VERSION}"))
            .await?;
        let Some(script) = script else {
            return Ok(request.header("Content-Length", "0"));
        };
        let id = name
            .strip_prefix(&format!("az-{}-", slot(name)?))
            .context("missing VM ID")?;
        let check = format!(
            "test \"$(curl -fsS -H Metadata:true 'http://169.254.169.254/metadata/instance/compute/vmId?api-version=2021-02-01&format=text')\" = '{id}' || exit 1"
        );
        let lines = std::iter::once(check.as_str())
            .chain(script.lines())
            .collect::<Vec<_>>();
        Ok(request.json(&json!({"commandId":"RunShellScript","script":lines})))
    }
}

fn capacity(group: &Value) -> Result<u32> {
    Ok(u32::try_from(
        group["sku"]["capacity"]
            .as_u64()
            .context("missing VMSS capacity")?,
    )?)
}

#[async_trait::async_trait]
impl Provider for Azure {
    async fn size(&self) -> Result<u32> {
        capacity(&self.group().await?)
    }
    async fn members(&self) -> Result<Vec<Member>> {
        let mut next = Some(format!(
            "{}/virtualMachines?{VERSION}&$expand=instanceView",
            self.base
        ));
        let mut members = Vec::new();
        while let Some(url) = next {
            ensure!(
                url.starts_with(&format!("{}/virtualMachines?", self.base)),
                "unexpected VMSS page"
            );
            let page = self
                .get(&url)
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            for vm in page["value"].as_array().context("missing VMSS members")? {
                members.push(member(vm)?);
            }
            next = page["nextLink"].as_str().map(str::to_owned);
        }
        self.reconcile_deletes(&mut members).await?;
        Ok(members)
    }
    async fn grow(&self, to: u32) -> Result<()> {
        let group = self.group().await?;
        if capacity(&group)? >= to {
            return Ok(());
        }
        ensure!(
            group["properties"]["provisioningState"] == "Succeeded",
            "VMSS busy"
        );
        self.request(Method::PATCH, &format!("{}?{VERSION}", self.base))
            .await?
            .header("If-Match", field(&group, "/etag")?)
            .json(&json!({"sku":{"capacity":to}}))
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    async fn remove(&self, vm: &Member) -> Result<()> {
        self.submit(vm, "delete", None).await?;
        Ok(())
    }
    async fn power(&self, vm: &Member, start: bool) -> Result<()> {
        let action = if start { "start" } else { "powerOff" };
        self.submit(vm, action, None).await?;
        Ok(())
    }
    async fn gone(&self, name: &str) -> Result<bool> {
        Ok(self.instance(name).await?.is_none())
    }
    async fn run(&self, vm: &Member, script: &str) -> Result<String> {
        let mut response = self.submit(vm, "runCommand", Some(script)).await?;
        if response.status() == StatusCode::ACCEPTED {
            let url = response
                .headers()
                .get("location")
                .context("no command result URL")?
                .to_str()?
                .to_owned();
            let deadline = Instant::now() + Duration::from_secs(180);
            while response.status() == StatusCode::ACCEPTED {
                ensure!(Instant::now() < deadline, "VM command not finished");
                tokio::time::sleep(Duration::from_secs(5)).await;
                response = self.get(&url).await?.error_for_status()?;
            }
            tracing::info!(host=%vm.name,status=%response.status(),"read asynchronous VMSS command result");
        }
        let result = response.json::<Value>().await?;
        command_output(&result)
    }
}

fn command_output(result: &Value) -> Result<String> {
    let output = result["value"]
        .as_array()
        .context("no Run Command result")?
        .iter()
        .find(|r| {
            matches!(
                r["code"].as_str(),
                Some("ComponentStatus/StdOut/succeeded" | "ProvisioningState/succeeded")
            )
        })
        .context("VM command failed")?;
    let message = field(output, "/message")?;
    Ok(message
        .split_once("[stdout]")
        .map_or(message, |(_, out)| out)
        .split("[stderr]")
        .next()
        .unwrap_or_default()
        .to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    use super::super::drained;

    #[tokio::test]
    async fn pending_delete_blocks_takeback_until_arm_reports_failure() {
        use crate::store::{MemoryStore, SlotClaims, Store};
        use axum::{Json, Router, routing::get};
        use std::sync::atomic::{AtomicBool, Ordering};
        let body = json!({"instanceId":"3","properties":{"provisioningState":"Succeeded","vmId":"01234567-abcd-4567-9000-0123456789ab","instanceView":{"statuses":[{"code":"PowerState/running"}]}}});
        let listed = body.clone();
        let vm = member(&body).unwrap();
        let path = "/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachineScaleSets/v";
        let finished = Arc::new(AtomicBool::new(false));
        let flag = finished.clone();
        let app = Router::new()
            .route(
                &format!("{path}/virtualMachines"),
                get(move || async move { Json(json!({"value":[listed]})) }),
            )
            .route(
                &format!("{path}/virtualMachines/3"),
                get(move || async move { Json(body) }).delete(|| async {
                    (
                        StatusCode::ACCEPTED,
                        [(
                            "azure-asyncoperation",
                            "https://management.azure.com/operations/delete1",
                        )],
                    )
                }),
            )
            .route(
                "/operations/delete1",
                get(move || {
                    let done = flag.load(Ordering::SeqCst);
                    async move { Json(json!({"status":if done {"Failed"}else{"InProgress"}})) }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = Arc::new(MemoryStore::default());
        let host = drained(&store, &vm.name).await;
        let mut azure = Azure::new(Client::new(), path, store.clone()).unwrap();
        azure.endpoint = Some(format!("http://{}", listener.local_addr().unwrap()));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        azure.remove(&vm).await.unwrap();
        let next = azure.clone();
        assert!(next.members().await.unwrap()[0].leaving);
        assert!(!store.take_back_slow(host, 2).await.unwrap());
        finished.store(true, Ordering::SeqCst);
        next.members().await.unwrap();
        assert!(!next.members().await.unwrap()[0].leaving);
        assert_eq!(store.deletions().await.unwrap().len(), 0);
        next.remove(&vm).await.unwrap();
        server.abort();
    }

    #[tokio::test]
    async fn accepted_delete_survives_throttling_and_leader_change() {
        use crate::store::{MemoryStore, SlotClaims};
        use axum::{Json, Router, routing::get};
        use std::sync::atomic::{AtomicU32, Ordering};

        let body = json!({"instanceId":"3","properties":{"provisioningState":"Succeeded","vmId":"01234567-abcd-4567-9000-0123456789ab"}});
        let vm = member(&body).unwrap();
        let path = "/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachineScaleSets/v";
        let reads = Arc::new(AtomicU32::new(0));
        let app = Router::new()
            .route(
                &format!("{path}/virtualMachines"),
                get(|| async { Json(json!({"value":[]})) }),
            )
            .route(
                &format!("{path}/virtualMachines/3"),
                get(move || {
                    let n = reads.fetch_add(1, Ordering::SeqCst);
                    let body = body.clone();
                    async move {
                        match n {
                            0 => (StatusCode::OK, Json(body)),
                            1 => (StatusCode::TOO_MANY_REQUESTS, Json(Value::Null)),
                            _ => (
                                StatusCode::NOT_FOUND,
                                Json(json!({"error":{"code":"NotFound"}})),
                            ),
                        }
                    }
                })
                .delete(|| async { StatusCode::ACCEPTED }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let store = Arc::new(MemoryStore::default());
        let leader = || {
            let mut azure = Azure::new(Client::new(), path, store.clone()).unwrap();
            azure.endpoint = Some(endpoint.clone());
            azure
        };
        drained(&store, &vm.name).await;
        leader().remove(&vm).await.unwrap();
        leader().members().await.unwrap();
        assert_eq!(store.deletions().await.unwrap()[0].host, vm.name);
        assert!(!store.claim_slot("3", "replacement", "start").await.unwrap());
        leader().members().await.unwrap();
        assert!(store.claim_slot("3", "replacement", "start").await.unwrap());
        server.abort();
    }

    #[tokio::test]
    async fn another_leader_cannot_dispatch_against_a_recycled_or_claimed_slot() {
        use crate::store::{MemoryStore, SlotClaims};
        use axum::{Json, Router, routing::get};
        use std::sync::atomic::{AtomicBool, Ordering};
        let replacement = json!({"instanceId":"3","properties":{"provisioningState":"Succeeded","vmId":"01234567-abcd-4567-9000-0123456789ab"}});
        let vm = member(&replacement).unwrap();
        let mut old = vm.clone();
        old.name = "az-3-01234567-abcd-4567-9000-0123456789ac".into();
        let path = "/subscriptions/s/resourceGroups/r/providers/Microsoft.Compute/virtualMachineScaleSets/v";
        let first = Arc::new(AtomicBool::new(true));
        let csr = rcgen::CertificateParams::new(vec![vm.name.clone()])
            .unwrap()
            .serialize_request(&rcgen::KeyPair::generate().unwrap())
            .unwrap()
            .pem()
            .unwrap();
        let app=Router::new().route(&format!("{path}/virtualMachines/3"),get(move ||async move {Json(replacement)}))
            .route(&format!("{path}/virtualMachines/3/powerOff"),axum::routing::post(||async { StatusCode::ACCEPTED }))
            .route(&format!("{path}/virtualMachines/3/runCommand"),axum::routing::post(move |Json(body):Json<Value>| {
                let unavailable = first.swap(false, Ordering::SeqCst);
                async move {
                    use axum::response::IntoResponse;
                    assert!(body["script"][0].as_str().unwrap().contains("01234567-abcd-4567-9000-0123456789ab"));
                    if unavailable {return StatusCode::SERVICE_UNAVAILABLE.into_response();}
                    if body["script"].as_array().unwrap().iter().any(|v|v=="echo enrolled") {
                        assert!(body["script"].as_array().unwrap().iter().any(|v|v=="mv cert.tmp cert.pem"));
                        return Json(json!({"value":[{"code":"ProvisioningState/succeeded","message":"[stdout]enrolled[stderr]"}]})).into_response();
                    }
                    (StatusCode::ACCEPTED,[("location","https://management.azure.com/operations/test")]).into_response()
                }
            }))
            .route("/operations/test",get(move ||async move {Json(json!({"value":[{"code":"ProvisioningState/succeeded","message":format!("[stdout]{csr}[stderr]")}]}))}));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = Arc::new(MemoryStore::default());
        let mut azure = Azure::new(Client::new(), path, store.clone()).unwrap();
        azure.endpoint = Some(format!("http://{}", listener.local_addr().unwrap()));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        drained(&store, &old.name).await;
        assert!(store.claim_slot("3", &old.name, "delete").await.unwrap());
        let mut stale = [old.clone()];
        azure.reconcile_deletes(&mut stale).await.unwrap();
        assert!(stale[0].leaving);
        for error in [
            azure.remove(&vm).await.unwrap_err(),
            azure.power(&vm, false).await.unwrap_err(),
            azure.run(&vm, "true").await.unwrap_err(),
        ] {
            assert!(error.to_string().contains("pending operation"));
        }
        store.accept_delete("3", &old.name, None).await.unwrap();
        azure.reconcile_deletes(&mut [vm.clone()]).await.unwrap();
        assert_eq!(store.deletions().await.unwrap().len(), 0);
        assert!(
            azure
                .remove(&old)
                .await
                .unwrap_err()
                .to_string()
                .contains("slot changed")
        );
        let (certificate, key) = crate::authority::generate("test authority").unwrap();
        let issuer = crate::hostapi::Certificates {
            authority: Arc::new(crate::authority::Authority::from_pem(&certificate, &key).unwrap()),
            identity: None,
            reserved: vec![],
        };
        assert!(
            super::super::issue(&azure, &issuer, &vm)
                .await
                .unwrap_err()
                .to_string()
                .contains("503")
        );
        // Simulate process loss with a committed enrollment claim from
        // an older build. It must not pin the only slot on restart.
        assert!(store.claim_slot("3", &vm.name, "runCommand").await.unwrap());
        let mut successor = Azure::new(Client::new(), path, store.clone()).unwrap();
        successor.endpoint = azure.endpoint.clone();
        super::super::issue(&successor, &issuer, &vm).await.unwrap();
        successor.power(&vm, false).await.unwrap();
        assert!(store.claim_slot("3", &vm.name, "start").await.unwrap());
        assert!(!store.claim_slot("3", &vm.name, "powerOff").await.unwrap());
        server.abort();
    }

    #[test]
    fn vmss_and_component_command_envelopes_keep_only_stdout() {
        for (code, message) in [
            (
                "ProvisioningState/succeeded",
                "Enable succeeded: \n[stdout]\nexpected\n[stderr]\nother",
            ),
            ("ComponentStatus/StdOut/succeeded", "expected"),
        ] {
            let result = json!({"value":[{"code":code,"message":message}]});
            assert_eq!(command_output(&result).unwrap().trim(), "expected");
        }
        assert!(
            command_output(
                &json!({"value":[{"code":"ProvisioningState/failed","message":"failed"}]})
            )
            .is_err()
        );
    }

    #[test]
    fn recycled_slots_are_different_hosts_and_transition_is_not_stopped() {
        assert!(slot("az-0-other-host").is_err());
        let mut vm = json!({"instanceId":"3","properties":{"provisioningState":"Succeeded","vmId":"01234567-abcd-4567-9000-0123456789ab","instanceView":{"statuses":[{"code":"PowerState/stopping"}]}}});
        let before = member(&vm).unwrap();
        assert!(!before.idle && !before.stopped);
        vm["properties"]["vmId"] = json!("01234567-abcd-4567-9000-0123456789ac");
        vm["properties"]["instanceView"]["statuses"][0]["code"] = json!("PowerState/deallocated");
        let after = member(&vm).unwrap();
        assert!(after.stopped);
        assert_ne!(before.name, after.name);
        assert_eq!(slot(&before.name).unwrap(), slot(&after.name).unwrap());
    }
}
