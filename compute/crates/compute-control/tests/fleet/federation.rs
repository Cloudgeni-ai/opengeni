//! Keyless tokens through workload identity federation, against a fake
//! Security Token Service and IAM credentials API: a Kubernetes service
//! account token read from its file is exchanged for a federated token,
//! and that for the control service account's, which the group and the
//! archive share. Before, a federation file was refused at start, and the
//! only way off Google Cloud was a key that never expires.

use std::collections::HashMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::Path as FilePath;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use compute_control::gcp_auth::{self, Credentials, Tokens};
use compute_control::group::GcpGroup;
use serde_json::{Value, json};

const GROUP: &str = "projects/p/zones/z/instanceGroupManagers/hosts";
const AUDIENCE: &str =
    "//iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/pool/providers/aks";
const ACCOUNT: &str = "control@p.iam.gserviceaccount.com";

/// What the fake token services were sent.
#[derive(Default)]
struct Sts {
    /// The subject token of each exchange, in order.
    subjects: Mutex<Vec<String>>,
    /// The federated token each impersonation was asked with.
    impersonations: Mutex<Vec<String>>,
    /// How long each federated token lives.
    expires_in: Mutex<u64>,
    /// The exchange is refused with this answer while set.
    refuse: Mutex<Option<Value>>,
}

/// Exchanges a subject token as Google's STS does, checking the request.
async fn exchange(State(sts): State<Arc<Sts>>, body: String) -> Response {
    let form: HashMap<String, String> = form_urlencoded::parse(body.as_bytes())
        .into_owned()
        .collect();
    if let Some(refusal) = sts.refuse.lock().unwrap().clone() {
        return (StatusCode::BAD_REQUEST, Json(refusal)).into_response();
    }
    assert_eq!(
        form["grant_type"],
        "urn:ietf:params:oauth:grant-type:token-exchange"
    );
    assert_eq!(form["audience"], AUDIENCE);
    assert_eq!(
        form["scope"],
        "https://www.googleapis.com/auth/cloud-platform"
    );
    assert_eq!(
        form["requested_token_type"],
        "urn:ietf:params:oauth:token-type:access_token"
    );
    assert_eq!(
        form["subject_token_type"],
        "urn:ietf:params:oauth:token-type:jwt"
    );
    let mut subjects = sts.subjects.lock().unwrap();
    subjects.push(form["subject_token"].clone());
    Json(json!({
        "access_token": format!("federated-{}", subjects.len()),
        "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
        "token_type": "Bearer",
        "expires_in": *sts.expires_in.lock().unwrap(),
    }))
    .into_response()
}

/// Gives the account's token for a federated one, as IAM credentials does.
async fn impersonate(
    State(sts): State<Arc<Sts>>,
    Path(account): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Response {
    assert_eq!(account, format!("{ACCOUNT}:generateAccessToken"));
    assert_eq!(
        body,
        json!({"scope": ["https://www.googleapis.com/auth/cloud-platform"], "lifetime": "3600s"})
    );
    let Some(federated) = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer federated-"))
    else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    sts.impersonations
        .lock()
        .unwrap()
        .push(format!("federated-{federated}"));
    Json(json!({
        "accessToken": format!("impersonated-{federated}"),
        "expireTime": "2099-01-01T00:00:00Z",
    }))
    .into_response()
}

/// Answers the group with the bearer it was called with as its base name.
async fn describe(headers: HeaderMap) -> Json<Value> {
    let bearer = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_owned();
    Json(json!({ "targetSize": 1, "baseInstanceName": bearer }))
}

async fn serve(sts: Arc<Sts>) -> String {
    let router = axum::Router::new()
        .route("/v1/token", post(exchange))
        .route(
            "/v1/projects/-/serviceAccounts/{account}",
            post(impersonate),
        )
        .route(&format!("/compute/v1/{GROUP}"), get(describe))
        .with_state(sts);
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    format!("http://{address}")
}

/// A federation file as `gcloud iam workload-identity-pools
/// create-cred-config` writes one, with the subject token in `token`.
fn federation_file(api: &str, token: &FilePath, impersonate: bool) -> Value {
    let mut file = json!({
        "universe_domain": "googleapis.com",
        "type": "external_account",
        "audience": AUDIENCE,
        "subject_token_type": "urn:ietf:params:oauth:token-type:jwt",
        "token_url": format!("{api}/v1/token"),
        "credential_source": {"file": token, "format": {"type": "text"}},
    });
    if impersonate {
        file["service_account_impersonation_url"] =
            format!("{api}/v1/projects/-/serviceAccounts/{ACCOUNT}:generateAccessToken").into();
    }
    file
}

/// Writes `file` to `dir` and reads it as the service does.
fn tokens(dir: &FilePath, file: &Value) -> Arc<Tokens> {
    let path = dir.join("credentials.json");
    std::fs::write(&path, serde_json::to_vec(file).unwrap()).unwrap();
    let tokens = gcp_auth::federated(&path)
        .unwrap()
        .expect("a federation file");
    assert!(matches!(
        Credentials::from_file(&path).unwrap(),
        Credentials::Federated(_)
    ));
    tokens
}

/// The group's calls carry the service account's token, got from the
/// Kubernetes token in the file by one exchange and one impersonation,
/// kept until it nears expiry; and the archive's store gets the very same
/// token from the same source, with no exchange of its own.
#[tokio::test]
async fn the_group_and_the_archive_share_one_keyless_token() {
    let sts = Arc::new(Sts::default());
    *sts.expires_in.lock().unwrap() = 3600;
    let api = serve(Arc::clone(&sts)).await;
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("token");
    std::fs::write(&token, "kubernetes-token-1\n").unwrap();
    let tokens = tokens(dir.path(), &federation_file(&api, &token, true));
    assert!(tokens.credentials().serves_storage());
    assert!(
        !format!("{tokens:?}").contains("kubernetes-token"),
        "{tokens:?}"
    );

    let group = GcpGroup::with_tokens(GROUP, &api, Arc::clone(&tokens)).unwrap();
    for _ in 0..2 {
        assert_eq!(
            group.describe().await.unwrap().base_instance_name,
            "impersonated-1"
        );
    }
    assert_eq!(tokens.token().await.unwrap(), "impersonated-1");
    assert_eq!(
        compute_storage::gcp_tokens::GcpTokens::token(&*tokens)
            .await
            .unwrap(),
        "impersonated-1"
    );
    assert_eq!(*sts.subjects.lock().unwrap(), ["kubernetes-token-1"]);
    assert_eq!(*sts.impersonations.lock().unwrap(), ["federated-1"]);
    // The archive opens on the shared tokens, not the environment's chain,
    // which refuses a federation file.
    assert!(gcp_auth::chunk_store("gs://archive/prefix", Some(&tokens)).is_ok());
}

/// Without an account to impersonate, the federated token is used as it is,
/// and fetched again as it nears expiry with the token the file holds
/// then: the kubelet rotates it.
#[tokio::test]
async fn a_federated_token_is_renewed_from_the_rotated_kubernetes_token() {
    let sts = Arc::new(Sts::default());
    // A minute of slack, so this one is stale a second after it is had.
    *sts.expires_in.lock().unwrap() = 61;
    let api = serve(Arc::clone(&sts)).await;
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("token");
    std::fs::write(&token, "kubernetes-token-1").unwrap();
    let group = GcpGroup::with_tokens(
        GROUP,
        &api,
        tokens(dir.path(), &federation_file(&api, &token, false)),
    )
    .unwrap();
    assert_eq!(
        group.describe().await.unwrap().base_instance_name,
        "federated-1"
    );
    std::fs::write(&token, "kubernetes-token-2").unwrap();
    tokio::time::sleep(Duration::from_millis(1100)).await;
    assert_eq!(
        group.describe().await.unwrap().base_instance_name,
        "federated-2"
    );
    assert_eq!(
        *sts.subjects.lock().unwrap(),
        ["kubernetes-token-1", "kubernetes-token-2"]
    );
    assert!(sts.impersonations.lock().unwrap().is_empty());
}

/// A refused exchange says why, as Google's STS put it, so an operator sees
/// a wrong audience or subject in the service's log.
#[tokio::test]
async fn a_refused_exchange_says_why() {
    let sts = Arc::new(Sts::default());
    *sts.refuse.lock().unwrap() = Some(json!({
        "error": "invalid_grant",
        "error_description": "The audience in ID Token does not match the expected audience.",
    }));
    let api = serve(Arc::clone(&sts)).await;
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("token");
    std::fs::write(&token, "kubernetes-token-1").unwrap();
    let group = GcpGroup::with_tokens(
        GROUP,
        &api,
        tokens(dir.path(), &federation_file(&api, &token, true)),
    )
    .unwrap();
    let error = format!("{:#}", group.describe().await.unwrap_err());
    assert!(error.contains("400"), "{error}");
    assert!(
        error.contains("audience in ID Token does not match"),
        "{error}"
    );
}

/// Only what the service can use is taken, when it starts: a subject token
/// from a file, as text or a JSON field, and an impersonated token's
/// lifetime Google allows. Other credential files are left to what reads
/// them already.
#[test]
fn federation_files_are_checked_when_read() {
    let dir = tempfile::tempdir().unwrap();
    let token = dir.path().join("token");
    std::fs::write(&token, r#"{"id_token": "from-json"}"#).unwrap();
    let base = federation_file("https://sts.example", &token, true);
    let path = dir.path().join("credentials.json");
    let read = |file: &Value| {
        std::fs::write(&path, serde_json::to_vec(file).unwrap()).unwrap();
        gcp_auth::federated(&path)
    };

    let mut json = base.clone();
    json["credential_source"]["format"] =
        json!({"type": "json", "subject_token_field_name": "id_token"});
    assert!(read(&json).unwrap().is_some());

    let mut url = base.clone();
    url["credential_source"] = json!({"url": "http://169.254.169.254/token"});
    let error = format!("{:#}", read(&url).unwrap_err());
    assert!(error.contains("credential_source.file"), "{error}");

    let mut field = base.clone();
    field["credential_source"]["format"] = json!({"type": "json"});
    assert!(read(&field).is_err());

    let mut lifetime = base.clone();
    lifetime["service_account_impersonation"] = json!({"token_lifetime_seconds": 60});
    assert!(read(&lifetime).is_err());

    for other in [
        json!({"type": "authorized_user", "client_id": "x"}),
        json!({"type": "service_account"}),
    ] {
        assert!(read(&other).unwrap().is_none(), "{other}");
    }
}
