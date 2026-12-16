//! Uniform VMSS. The scale set slot is an address only; pair it with the
//! VM's immutable UUID on every lookup, including recovery after deletion.
use super::{Member, Provider};
use anyhow::{Context, Result, ensure};
use reqwest::{Client, Method, Response, StatusCode};
use serde_json::{Value, json};
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

const ARM: &str = "https://management.azure.com";
const VERSION: &str = "api-version=2025-04-01";
pub(super) struct Azure {
    http: Client,
    base: String,
    cached: Mutex<Option<(Instant, String)>>,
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
    pub(super) fn new(http: Client, path: &str) -> Result<Self> {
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
            cached: Mutex::default(),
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
                    Some("ResourceNotFound" | "InstanceNotFound")
                ),
                "unconfirmed VM absence"
            );
            return Ok(None);
        }
        let vm = response.error_for_status()?.json::<Value>().await?;
        Ok((member(&vm)?.name == name).then_some(path))
    }
    async fn target(&self, vm: &Member) -> Result<String> {
        self.instance(&vm.name)
            .await?
            .context("scale set slot changed")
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
        let path = self.target(vm).await?;
        self.request(Method::DELETE, &format!("{path}?{VERSION}"))
            .await?
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    async fn power(&self, vm: &Member, start: bool) -> Result<()> {
        let path = self.target(vm).await?;
        let action = if start { "start" } else { "powerOff" };
        self.request(Method::POST, &format!("{path}/{action}?{VERSION}"))
            .await?
            .header("Content-Length", "0")
            .send()
            .await?
            .error_for_status()?;
        Ok(())
    }
    async fn gone(&self, name: &str) -> Result<bool> {
        Ok(self.instance(name).await?.is_none())
    }
    async fn run(&self, vm: &Member, script: &str) -> Result<String> {
        let path = self.target(vm).await?;
        let mut response = self
            .request(Method::POST, &format!("{path}/runCommand?{VERSION}"))
            .await?
            .json(
                &json!({"commandId":"RunShellScript","script":script.lines().collect::<Vec<_>>()}),
            )
            .send()
            .await?
            .error_for_status()?;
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
