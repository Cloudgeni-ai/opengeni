//! EC2 Auto Scaling Query API and SSM. Use the same `SigV4` implementation
//! and credential chain as S3, never a caller-provided endpoint.
use super::{Member, Provider};
use anyhow::{Context, Result, ensure};
use object_store::aws::{AmazonS3Builder, AwsAuthorizer, AwsCredentialProvider};
use reqwest::Client;
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

pub(super) struct Aws {
    http: Client,
    region: String,
    name: String,
    credentials: AwsCredentialProvider,
    #[cfg(test)]
    endpoint: Option<String>,
}

#[derive(Deserialize)]
struct Response {
    #[serde(rename = "DescribeAutoScalingGroupsResult")]
    result: Groups,
}
#[derive(Deserialize)]
struct Groups {
    #[serde(rename = "AutoScalingGroups")]
    groups: List<Group>,
    #[serde(rename = "NextToken")]
    next: Option<String>,
}
#[derive(Deserialize)]
#[serde(bound(deserialize = "T: Deserialize<'de>"))]
struct List<T> {
    #[serde(default)]
    member: Vec<T>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Group {
    auto_scaling_group_name: String,
    desired_capacity: u32,
    new_instances_protected_from_scale_in: bool,
    instances: List<AsgMember>,
}
#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct AsgMember {
    instance_id: String,
    lifecycle_state: String,
    protected_from_scale_in: bool,
}

fn parse(text: &str, name: &str) -> Result<Group> {
    let response: Response = quick_xml::de::from_str(text)?;
    let mut groups = response.result.groups.member;
    ensure!(
        response.result.next.is_none() && groups.len() == 1,
        "expected one complete ASG"
    );
    let group = groups.pop().context("missing ASG")?;
    ensure!(
        group.auto_scaling_group_name == name && group.new_instances_protected_from_scale_in,
        "unexpected ASG or scale-in protection disabled"
    );
    Ok(group)
}

fn instance(name: &str) -> Result<&str> {
    let id = name.strip_prefix("aws-").context("invalid ASG host")?;
    let suffix = id.strip_prefix("i-").context("invalid EC2 ID")?;
    ensure!(
        matches!(suffix.len(), 8 | 17) && suffix.bytes().all(|b| b.is_ascii_hexdigit()),
        "invalid EC2 ID"
    );
    Ok(id)
}

#[cfg(test)]
const ASG: &str = r#"<DescribeAutoScalingGroupsResponse xmlns="http://autoscaling.amazonaws.com/doc/2011-01-01/">
    <DescribeAutoScalingGroupsResult><AutoScalingGroups><member>
    <AutoScalingGroupName>fleet</AutoScalingGroupName><DesiredCapacity>1</DesiredCapacity>
    <NewInstancesProtectedFromScaleIn>true</NewInstancesProtectedFromScaleIn>
    <Instances><member><InstanceId>i-0123456789abcdef0</InstanceId><LifecycleState>InService</LifecycleState><ProtectedFromScaleIn>true</ProtectedFromScaleIn></member></Instances>
    </member></AutoScalingGroups></DescribeAutoScalingGroupsResult></DescribeAutoScalingGroupsResponse>"#;

#[test]
fn only_a_complete_protected_group_can_supply_members() {
    let group = parse(ASG, "fleet").unwrap();
    assert_eq!(group.desired_capacity, 1);
    let vm = &group.instances.member[0];
    assert!(vm.protected_from_scale_in);
    assert_eq!(instance("aws-i-0123456789abcdef0").unwrap(), vm.instance_id);
    assert!(instance("aws-i-0123456789abcdef0/../other").is_err());
    assert!(parse(ASG, "another").is_err());
    assert!(parse(&ASG.replace("true", "false"), "fleet").is_err());
    assert!(
        parse(
            &ASG.replace(
                "</AutoScalingGroups>",
                "</AutoScalingGroups><NextToken>more</NextToken>"
            ),
            "fleet"
        )
        .is_err()
    );
    let empty = ASG.replace(
        &ASG[ASG.find("<Instances>").unwrap()..ASG.find("</Instances>").unwrap()],
        "<Instances>",
    );
    assert!(parse(&empty, "fleet").unwrap().instances.member.is_empty());
}

impl Aws {
    pub(super) fn new(http: Client, path: &str) -> Result<Self> {
        let (region, name) = path.split_once('/').context("expected REGION/ASG")?;
        ensure!(
            !region.is_empty()
                && region
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !name.is_empty(),
            "invalid REGION/ASG"
        );
        let provider = AmazonS3Builder::from_env()
            .with_bucket_name("compute-control")
            .with_region(region)
            .build()?;
        Ok(Self {
            http,
            region: region.into(),
            name: name.into(),
            credentials: provider.credentials().clone(),
            #[cfg(test)]
            endpoint: None,
        })
    }
    async fn signed(
        &self,
        service: &str,
        target: Option<&str>,
        body: String,
    ) -> Result<reqwest::Response> {
        let url = format!("https://{service}.{}.amazonaws.com/", self.region);
        let mut builder = axum::http::Request::post(&url);
        builder = if let Some(action) = target {
            let api = if service == "logs" {
                "Logs_20140328"
            } else {
                "AmazonSSM"
            };
            builder
                .header("content-type", "application/x-amz-json-1.1")
                .header("x-amz-target", format!("{api}.{action}"))
        } else {
            builder.header("content-type", "application/x-www-form-urlencoded")
        };
        let mut request = builder.body(body.clone().into())?;
        let credentials = self.credentials.get_credential().await?;
        AwsAuthorizer::new(&credentials, service, &self.region).authorize(&mut request, None);
        #[cfg(test)]
        let url = self.endpoint.as_ref().unwrap_or(&url);
        Ok(self
            .http
            .post(url)
            .headers(request.into_parts().0.headers)
            .body(body)
            .send()
            .await?)
    }
    async fn query(&self, service: &str, action: &str, params: &[(&str, &str)]) -> Result<String> {
        let version = if service == "ec2" {
            "2016-11-15"
        } else {
            "2011-01-01"
        };
        let body = form_urlencoded::Serializer::new(String::new())
            .append_pair("Action", action)
            .append_pair("Version", version)
            .extend_pairs(params.iter().copied())
            .finish();
        Ok(self
            .signed(service, None, body)
            .await?
            .error_for_status()?
            .text()
            .await?)
    }
    async fn group(&self) -> Result<Group> {
        let text = self
            .query(
                "autoscaling",
                "DescribeAutoScalingGroups",
                &[("AutoScalingGroupNames.member.1", &self.name)],
            )
            .await?;
        parse(&text, &self.name)
    }

    /// EC2 eventually drops terminated instances. Only the matching
    /// successful ASG termination event can replace that evidence.
    async fn recorded_termination(&self, id: &str) -> Result<bool> {
        let mut body = json!({"logGroupName":format!("/opengeni/compute/{}/terminated",self.name),"filterPattern":format!("{{ $.detail.EC2InstanceId = \"{id}\" }}")});
        for _ in 0..10 {
            let page = self
                .signed("logs", Some("FilterLogEvents"), body.to_string())
                .await?
                .error_for_status()?
                .json::<Value>()
                .await?;
            for entry in page["events"]
                .as_array()
                .context("missing termination records")?
            {
                let event: Value = serde_json::from_str(
                    entry["message"]
                        .as_str()
                        .context("missing termination event")?,
                )?;
                if event["source"] == "aws.autoscaling"
                    && event["detail-type"] == "EC2 Instance Terminate Successful"
                    && event["region"] == self.region
                    && event["detail"]["AutoScalingGroupName"] == self.name
                    && event["detail"]["EC2InstanceId"] == id
                {
                    return Ok(true);
                }
            }
            let Some(token) = page["nextToken"].as_str() else {
                return Ok(false);
            };
            body["nextToken"] = json!(token);
        }
        anyhow::bail!("incomplete termination records")
    }
    async fn check<'a>(&self, vm: &'a Member) -> Result<&'a str> {
        let id = instance(&vm.name)?;
        ensure!(
            self.group()
                .await?
                .instances
                .member
                .iter()
                .any(|i| i.instance_id == id
                    && i.lifecycle_state == "InService"
                    && i.protected_from_scale_in),
            "instance no longer a protected ASG member"
        );
        Ok(id)
    }
    async fn states(&self, ids: &[&str]) -> Result<std::collections::HashMap<String, String>> {
        #[derive(Deserialize)]
        struct Reservations {
            #[serde(rename = "reservationSet")]
            set: Items<Reservation>,
        }
        #[derive(Deserialize)]
        #[serde(bound(deserialize = "T: Deserialize<'de>"))]
        struct Items<T> {
            #[serde(default)]
            item: Vec<T>,
        }
        #[derive(Deserialize)]
        struct Reservation {
            #[serde(rename = "instancesSet")]
            set: Items<Vm>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Vm {
            instance_id: String,
            instance_state: State,
        }
        #[derive(Deserialize)]
        struct State {
            name: String,
        }
        let mut out = std::collections::HashMap::new();
        for chunk in ids.chunks(100) {
            let keys = (1..=chunk.len())
                .map(|i| format!("Filter.1.Value.{i}"))
                .collect::<Vec<_>>();
            let mut args = vec![("Filter.1.Name", "instance-id")];
            args.extend(keys.iter().map(String::as_str).zip(chunk.iter().copied()));
            let text = self.query("ec2", "DescribeInstances", &args).await?;
            let result: Reservations = quick_xml::de::from_str(&text)?;
            for vm in result.set.item.into_iter().flat_map(|r| r.set.item) {
                out.insert(vm.instance_id, vm.instance_state.name);
            }
        }
        Ok(out)
    }
}

#[tokio::test]
async fn signed_lifecycle_targets_only_current_members_and_requires_proof_of_loss() {
    use axum::{Router, http::HeaderMap, routing::post};
    use object_store::{StaticCredentialProvider, aws::AwsCredential};
    use std::sync::{Arc, Mutex};
    let replies = Arc::new(Mutex::new(std::collections::VecDeque::from([
        ("DescribeAutoScalingGroups", ASG),
        (
            "DescribeInstances",
            "<response><reservationSet><item><instancesSet><item><instanceId>i-0123456789abcdef0</instanceId><instanceState><name>running</name></instanceState></item></instancesSet></item></reservationSet></response>",
        ),
        ("SetDesiredCapacity", ""),
        ("DescribeAutoScalingGroups", ASG),
        ("StopInstances", ""),
        ("DescribeAutoScalingGroups", ASG),
        ("StartInstances", ""),
        ("DescribeAutoScalingGroups", ASG),
        ("TerminateInstanceInAutoScalingGroup", ""),
        (
            "DescribeInstances",
            "<response><reservationSet/></response>",
        ),
        ("FilterLogEvents", r#"{"events":[]}"#),
        (
            "DescribeInstances",
            "<response><reservationSet/></response>",
        ),
        (
            "FilterLogEvents",
            r#"{"events":[{"message":"{\"source\":\"aws.autoscaling\",\"detail-type\":\"EC2 Instance Terminate Successful\",\"region\":\"eu-west-1\",\"detail\":{\"AutoScalingGroupName\":\"fleet\",\"EC2InstanceId\":\"i-0123456789abcdef0\"}}"}]}"#,
        ),
        (
            "DescribeInstances",
            "<response><reservationSet><item><instancesSet><item><instanceId>i-0123456789abcdef0</instanceId><instanceState><name>terminated</name></instanceState></item></instancesSet></item></reservationSet></response>",
        ),
        ("DescribeAutoScalingGroups", ASG),
    ])));
    let queue = replies.clone();
    let app = Router::new().route(
        "/",
        post(move |headers: HeaderMap, body: String| async move {
            let (action, reply) = queue.lock().unwrap().pop_front().unwrap();
            let service = headers["host"].to_str().unwrap().split('.').next().unwrap();
            assert!(
                headers["authorization"]
                    .to_str()
                    .unwrap()
                    .contains(&format!("/eu-west-1/{service}/aws4_request"))
            );
            if service == "logs" {
                assert_eq!(headers["x-amz-target"], "Logs_20140328.FilterLogEvents");
                assert!(body.contains("i-0123456789abcdef0"));
                return reply;
            }
            let params = form_urlencoded::parse(body.as_bytes())
                .collect::<std::collections::HashMap<_, _>>();
            assert_eq!(params["Action"], action);
            match action {
                "SetDesiredCapacity" => assert_eq!(params["DesiredCapacity"], "2"),
                "StopInstances" | "StartInstances" => {
                    assert_eq!(params["InstanceId.1"], "i-0123456789abcdef0");
                }
                "TerminateInstanceInAutoScalingGroup" => {
                    assert_eq!(params["InstanceId"], "i-0123456789abcdef0");
                    assert_eq!(params["ShouldDecrementDesiredCapacity"], "true");
                }
                _ => (),
            }
            reply
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let aws = Aws {
        http: Client::new(),
        region: "eu-west-1".into(),
        name: "fleet".into(),
        endpoint: Some(format!("http://{}", listener.local_addr().unwrap())),
        credentials: Arc::new(StaticCredentialProvider::new(AwsCredential {
            key_id: "offline".into(),
            secret_key: "fixture".into(),
            token: None,
        })),
    };
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut vm = aws.members().await.unwrap().pop().unwrap();
    assert!(vm.idle && !vm.stopped);
    aws.grow(2).await.unwrap();
    aws.power(&vm, false).await.unwrap();
    aws.power(&vm, true).await.unwrap();
    aws.remove(&vm).await.unwrap();
    assert!(!aws.gone(&vm.name).await.unwrap());
    assert!(aws.gone(&vm.name).await.unwrap());
    assert!(aws.gone(&vm.name).await.unwrap());
    vm.name = "aws-i-11111111111111111".into();
    assert!(aws.remove(&vm).await.is_err());
    assert!(replies.lock().unwrap().is_empty());
    server.abort();
}

#[async_trait::async_trait]
impl Provider for Aws {
    async fn size(&self) -> Result<u32> {
        Ok(self.group().await?.desired_capacity)
    }
    async fn members(&self) -> Result<Vec<Member>> {
        let instances = self.group().await?.instances.member;
        let ids = instances
            .iter()
            .map(|vm| vm.instance_id.as_str())
            .collect::<Vec<_>>();
        let states = self.states(&ids).await?;
        instances
            .into_iter()
            .map(|vm| {
                let name = format!("aws-{}", vm.instance_id);
                instance(&name)?;
                let state = states.get(&vm.instance_id).map(String::as_str);
                let live = vm.lifecycle_state == "InService";
                ensure!(
                    !live || vm.protected_from_scale_in,
                    "unprotected ASG member"
                );
                Ok(Member {
                    name,
                    id: Some(vm.instance_id),
                    idle: live && matches!(state, Some("running" | "stopped")),
                    stopped: state == Some("stopped"),
                    leaving: vm.lifecycle_state.starts_with("Terminating"),
                })
            })
            .collect()
    }
    async fn grow(&self, to: u32) -> Result<()> {
        self.query(
            "autoscaling",
            "SetDesiredCapacity",
            &[
                ("AutoScalingGroupName", &self.name),
                ("DesiredCapacity", &to.to_string()),
            ],
        )
        .await?;
        Ok(())
    }
    async fn remove(&self, vm: &Member) -> Result<()> {
        let id = self.check(vm).await?;
        self.query(
            "autoscaling",
            "TerminateInstanceInAutoScalingGroup",
            &[
                ("InstanceId", id),
                ("ShouldDecrementDesiredCapacity", "true"),
            ],
        )
        .await?;
        Ok(())
    }
    async fn power(&self, vm: &Member, start: bool) -> Result<()> {
        let id = self.check(vm).await?;
        self.query(
            "ec2",
            if start {
                "StartInstances"
            } else {
                "StopInstances"
            },
            &[("InstanceId.1", id)],
        )
        .await?;
        Ok(())
    }
    async fn gone(&self, name: &str) -> Result<bool> {
        let id = instance(name)?;
        if let Some(state) = self.states(&[id]).await?.get(id) {
            return Ok(state == "terminated");
        }
        self.recorded_termination(id).await
    }
    async fn run(&self, vm: &Member, script: &str) -> Result<String> {
        let id = self.check(vm).await?;
        let payload = json!({"DocumentName":"AWS-RunShellScript","InstanceIds":[id],"Parameters":{"commands":[script]},"TimeoutSeconds":60});
        let command = self
            .signed("ssm", Some("SendCommand"), payload.to_string())
            .await?
            .error_for_status()?
            .json::<Value>()
            .await?;
        let command = command["Command"]["CommandId"]
            .as_str()
            .context("missing SSM command ID")?;
        let args = json!({"CommandId":command,"InstanceId":id}).to_string();
        for _ in 0..30 {
            tokio::time::sleep(Duration::from_secs(3)).await;
            let result = self
                .signed("ssm", Some("GetCommandInvocation"), args.clone())
                .await?
                .json::<Value>()
                .await?;
            if result["__type"]
                .as_str()
                .is_some_and(|s| s.ends_with("InvocationDoesNotExist"))
            {
                continue;
            }
            match result["Status"].as_str() {
                Some("Success") => {
                    return Ok(result["StandardOutputContent"]
                        .as_str()
                        .context("missing SSM result")?
                        .into());
                }
                Some("Pending" | "Delayed" | "InProgress") => (),
                _ => anyhow::bail!("SSM enrollment command failed"),
            }
        }
        anyhow::bail!("SSM enrollment command not finished")
    }
}
