//! Native, dependency-free Codemode client for Connected Machine commands.
//!
//! This is deliberately a thin client for the public attempt-scoped Codemode
//! API. It does not execute tools, hold a second catalog, or own authority: the
//! API's durable operation journal and the worker's exact attempt executor remain
//! the only execution path. The worker injects a short-lived bearer into each
//! child process; this module never persists or logs it. It only keeps a
//! domain-separated hash of a bearer the API refused for good, so a script that
//! runs this client in a loop stops reaching the API (`RefusedBearers`).

use std::{fmt::Write as _, path::PathBuf, time::Duration};

use reqwest::{Client, Response, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest as _, Sha256};
use thiserror::Error;
use tokio::time::{sleep, Instant};
use uuid::Uuid;

use crate::cli::{
    CodemodeAction, CodemodeArgs, CodemodeCallArgs, CodemodeListArgs, DocumentIdKind,
};
use opengeni_agent_proto::v1::{self, ControlRequest, ExecRequest};

mod connection_failure;

const URL_ENV: &str = "OPENGENI_CODEMODE_URL";
const TOKEN_ENV: &str = "OPENGENI_CODEMODE_TOKEN";
const TOKEN_FILE_ENV: &str = "OPENGENI_CODEMODE_TOKEN_FILE";
// Client-compiled protocol acknowledgement, not a value echoed from a server.
// packages/codemode/test/native-api-contract.test.ts pins this mirror to contracts.
const API_CONTRACT_HEADER: &str = "x-opengeni-api-contract";
const API_CONTRACT_REVISION: &str = "2026-09-plugins-and-skills-v1";
/// Executable path for the exact running binary, exposed only to an
/// attempt-scoped child that already carries Codemode authority.
pub const NATIVE_CLIENT_ENV: &str = "OPENGENI_CODEMODE_NATIVE_CLIENT";
const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const MAX_ERROR_BYTES: usize = 64 * 1024;
/// Tool names sent with a catalog request, so its URL stays within what
/// proxies accept. Longer requests ask for the whole catalog.
const MAX_CATALOG_REFERENCE_BYTES: usize = 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// A connection (TCP and TLS) that is not up by then is blocked or dropped;
/// failing here names that instead of waiting out the whole request timeout
/// and reporting a server that did not answer.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const CALL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const POLL_INTERVAL: Duration = Duration::from_millis(500);
const QUEUED_RENOTIFY_INTERVAL: Duration = Duration::from_secs(2);

/// Add the exact running agent binary to a Codemode-authorized child. The path
/// is non-secret and process-local; no stable machine manifest is changed.
pub fn expose_native_client(request: &mut ExecRequest) {
    if !request.env.contains_key(URL_ENV) || !request.env.contains_key(TOKEN_ENV) {
        return;
    }
    let Some(executable) = running_native_client_path() else {
        return;
    };
    if let Some(executable) = executable.to_str() {
        request
            .env
            .insert(NATIVE_CLIENT_ENV.to_string(), executable.to_string());
    }
}

fn running_native_client_path() -> Option<PathBuf> {
    // Linux reports an unlinked running executable as "/path/agent (deleted)".
    // A child cannot execute that literal path, and the replacement at
    // /path/agent may be a different release. The proc link remains bound to
    // this exact running binary until the agent exits.
    #[cfg(target_os = "linux")]
    {
        let running = PathBuf::from(format!("/proc/{}/exe", std::process::id()));
        if running.is_file() {
            return Some(running);
        }
    }
    std::env::current_exe().ok()?.canonicalize().ok()
}

/// Bind an attempt-scoped Codemode exec to the deployment origin of the exact
/// Connected Machine link carrying it. The control plane cannot safely infer
/// this route: one runner may serve several deployments, while `localhost` has
/// a different meaning on each host.
///
/// Only the origin comes from the link. The workspace stays the one the
/// control plane addressed, because the attempt's token is minted for the
/// chat's workspace: a personal machine serves its owner in every workspace
/// they use, so that can differ from the workspace that enrolled the machine.
/// The link's workspace is the fallback when the request names none.
pub fn bind_connection_origin(
    request: &mut ControlRequest,
    api_base_url: &str,
    link_workspace_id: &str,
) {
    let Some(exec) = request_exec_mut(request) else {
        return;
    };
    if !exec.env.contains_key(TOKEN_ENV) {
        return;
    }
    let Ok(mut url) = Url::parse(api_base_url) else {
        return;
    };
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return;
    }
    let workspace_id = exec
        .env
        .get(URL_ENV)
        .and_then(|requested| requested_workspace_id(requested))
        .unwrap_or_else(|| link_workspace_id.to_string());
    let prefix = url.path().trim_end_matches('/');
    url.set_path(&format!("{prefix}/v1/workspaces/{workspace_id}/codemode"));
    url.set_query(None);
    url.set_fragment(None);
    exec.env.insert(URL_ENV.to_string(), url.to_string());
}

/// The workspace in a control-plane Codemode URL (`…/workspaces/<id>/codemode`).
fn requested_workspace_id(requested: &str) -> Option<String> {
    let url = Url::parse(requested).ok()?;
    let segments: Vec<&str> = url
        .path_segments()?
        .filter(|segment| !segment.is_empty())
        .collect();
    let [.., workspaces, workspace_id, codemode] = segments.as_slice() else {
        return None;
    };
    let valid = *workspaces == "workspaces"
        && *codemode == "codemode"
        && workspace_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_');
    valid.then(|| (*workspace_id).to_string())
}

fn request_exec_mut(request: &mut ControlRequest) -> Option<&mut ExecRequest> {
    match request.op.as_mut()? {
        v1::control_request::Op::OpStart(start) => match start.op.as_mut()? {
            v1::op_start::Op::Exec(exec) => Some(exec),
            _ => None,
        },
        _ => None,
    }
}

#[derive(Debug, Error)]
pub enum CodemodeError {
    #[error("{0}")]
    Configuration(String),
    #[error("{0}")]
    InvalidArguments(String),
    #[error("Codemode request failed: {0}")]
    Transport(String),
    /// A request got no HTTP answer for a known network reason; the message
    /// names it and what to check.
    #[error("{0}")]
    Unreachable(String),
    #[error("Codemode request failed with HTTP {status}: {message}")]
    Http {
        status: StatusCode,
        /// The API's typed `details.code`, when it sent one.
        code: Option<String>,
        message: String,
    },
    #[error("Codemode response was invalid: {0}")]
    InvalidResponse(String),
    #[error("Codemode operation {operation_id} did not settle before the client deadline")]
    Deadline { operation_id: String },
    #[error("Codemode operation {operation_id} ({state}): {message}")]
    Operation {
        operation_id: String,
        state: String,
        code: Option<String>,
        message: String,
    },
    #[error("Codemode operation {operation_id}: {source}")]
    Observation {
        operation_id: String,
        #[source]
        source: Box<CodemodeError>,
    },
}

impl CodemodeError {
    /// A recovery receipt, not permission to retry. Missing state means that
    /// this client could not observe the journal, not that execution failed.
    pub fn receipt(&self) -> Value {
        let (operation_id, state, code) = match self {
            Self::Operation {
                operation_id,
                state,
                code,
                ..
            } => (
                Some(operation_id.as_str()),
                Some(state.as_str()),
                code.as_deref(),
            ),
            Self::Observation { operation_id, .. } => (
                Some(operation_id.as_str()),
                None,
                Some("operation_observation_failed"),
            ),
            Self::Deadline { operation_id } => {
                (Some(operation_id.as_str()), None, Some("client_deadline"))
            }
            _ => (None, None, Some("client_error")),
        };
        json!({ "error": { "operationId": operation_id, "state": state,
            "code": code, "message": self.to_string(),
            "recovery": operation_id.map(|_| "Read this operation with the current authorized attempt of the same turn. Approval resumes the stored operation. Do not automatically start another call.") } })
    }

    fn observing(self, operation_id: &str) -> Self {
        Self::Observation {
            operation_id: operation_id.to_string(),
            source: Box::new(self),
        }
    }
}

/// Run one native Codemode command. Discovery is compact text by default;
/// `list --json`, `list --full`, and `show` provide explicit JSON output.
pub async fn run(args: CodemodeArgs) -> Result<(), CodemodeError> {
    if let CodemodeAction::DocumentId { kind, namespace } = &args.action {
        println!("{}", json!({ "id": document_id(*kind, *namespace) }));
        return Ok(());
    }
    if matches!(args.action, CodemodeAction::Doctor) {
        let report = doctor_report();
        println!("{}", serde_json::to_string_pretty(&report)?);
        return if report.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(())
        } else {
            Err(CodemodeError::Configuration(
                "Codemode environment is not ready".to_string(),
            ))
        };
    }

    let client = CodemodeClient::from_environment().map_err(|error| match &args.action {
        CodemodeAction::Read { operation_id } => error.observing(&operation_id.to_string()),
        _ => error,
    })?;
    match args.action {
        CodemodeAction::List(args) => {
            let catalog = client.catalog().await?;
            if args.full {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&catalog.list_projection())?
                );
            } else {
                print!("{}", catalog.compact_output(&args)?);
            }
        }
        CodemodeAction::Show(args) => {
            let catalog = client.catalog_for(&args.tools).await?;
            print!("{}", catalog.show_output(&args.tools)?);
        }
        CodemodeAction::Call(args) => run_call(&client, args).await?,
        CodemodeAction::Read { operation_id } => {
            // A GET only. Neither catalog discovery nor submission is needed.
            let operation = client
                .read(&operation_id.to_string())
                .await
                .map_err(|error| error.observing(&operation_id.to_string()))?;
            println!(
                "{}",
                serde_json::to_string_pretty(&json!({
                    "operationId": operation_id.to_string(), "operation": operation
                }))?
            );
        }
        CodemodeAction::Doctor => unreachable!("doctor returned before client construction"),
        CodemodeAction::DocumentId { .. } => {
            unreachable!("ID helper returned before client construction")
        }
    }
    Ok(())
}

/// IEEE-754 safe-integer bound shared with the JavaScript clients.
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const MAX_SAFE_INTEGER_F64: f64 = 9_007_199_254_740_991.0;

const TEMP_IMAGE_PREFIX: &str = "opengeni-codemode-image-";

/// Exit status of a completed call whose image could not be saved; matches
/// `ogtool call`.
const IMAGE_SAVE_FAILED_EXIT_CODE: i32 = 4;

/// `codemode call`: run the tool, then write any images to files. A failure
/// to save an image after the call completed still prints the result, with
/// `imageSaveError` and the operation ID, and exits with status 4.
/// An error result (`isError`) with `--save-image` prints as the call's
/// answer, saves no file and exits 0, so scripts check `isError`.
async fn run_call(client: &CodemodeClient, args: CodemodeCallArgs) -> Result<(), CodemodeError> {
    use std::io::Write as _;
    let full = args.full;
    let save_image = args.save_image.clone();
    if let Some(path) = save_image.as_deref() {
        preflight_image_path(path)?;
    }
    let operation_id = Uuid::new_v4().to_string();
    let result = client.call_as(args, operation_id.clone()).await?;
    // An error result has no image to save; print it as the call's answer
    // rather than as a completed call whose image could not be saved.
    let save_image = if result.get("isError").and_then(Value::as_bool) == Some(true) {
        None
    } else {
        save_image
    };
    let materialized = if full && save_image.is_none() {
        Ok(result.clone())
    } else {
        materialize_images(result.clone(), save_image.as_deref(), !full)
    };
    let error = match materialized {
        Ok(result) => {
            let printed = if full {
                result
            } else {
                omit_structured_content_text_duplicates(result)
            };
            println!("{}", serde_json::to_string_pretty(&printed)?);
            return Ok(());
        }
        Err(error) => error,
    };
    let mut printed = if full {
        result
    } else {
        omit_structured_content_text_duplicates(
            materialize_images(result.clone(), None, true).unwrap_or(result),
        )
    };
    if let Some(object) = printed.as_object_mut() {
        object.insert(
            "imageSaveError".to_string(),
            json!({
                "operationId": operation_id,
                "message": error.to_string(),
                "note": "The call completed; only saving its image failed. Do not repeat the call.",
            }),
        );
    }
    println!("{}", serde_json::to_string_pretty(&printed)?);
    let _ = std::io::stdout().flush();
    std::process::exit(IMAGE_SAVE_FAILED_EXIT_CODE);
}

/// Refuse a --save-image path before the tool runs when the file could not be
/// written anyway, so nothing is called for a screenshot that cannot be kept.
fn preflight_image_path(path: &std::path::Path) -> Result<(), CodemodeError> {
    let absolute = std::path::absolute(path).unwrap_or_else(|_| path.to_path_buf());
    if std::fs::symlink_metadata(&absolute).is_ok() {
        return Err(CodemodeError::InvalidArguments(format!(
            "--save-image {} already exists; choose a new path (nothing was called)",
            absolute.display()
        )));
    }
    if let Some(parent) = absolute
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty())
    {
        std::fs::create_dir_all(parent).map_err(|error| {
            CodemodeError::InvalidArguments(format!(
                "--save-image could not create {}: {error} (nothing was called)",
                parent.display()
            ))
        })?;
    }
    Ok(())
}

/// Mirrors `materializeCodemodeImages` in `packages/codemode/src/images.ts`:
/// write each image block (such as a browser screenshot) to a file and, when
/// `replace` is set, print `{type, mimeType, path, sizeBytes}` in place of its
/// base64 pixels so a script's output stays small. `save_to` names the file
/// for a result with exactly one image and never overwrites; otherwise the
/// images go to a new private temporary directory.
fn materialize_images(
    mut result: Value,
    save_to: Option<&std::path::Path>,
    replace: bool,
) -> Result<Value, CodemodeError> {
    use base64::Engine as _;
    let local = |message: String| CodemodeError::InvalidArguments(message);
    let Some(Value::Array(content)) = result.get_mut("content") else {
        return match save_to {
            Some(_) => Err(local("the result has no image to save".to_string())),
            None => Ok(result),
        };
    };
    let indexes: Vec<usize> = content
        .iter()
        .enumerate()
        .filter(|(_, block)| block.get("type").and_then(Value::as_str) == Some("image"))
        .map(|(index, _)| index)
        .collect();
    if save_to.is_some() && indexes.len() != 1 {
        return Err(local(format!(
            "--save-image needs a result with exactly one image; this one has {}",
            indexes.len()
        )));
    }
    if indexes.is_empty() {
        return Ok(result);
    }
    let directory = if save_to.is_none() {
        // Same shape as the JavaScript client's mkdtemp directories, so either
        // client's cleanup removes the other's expired images.
        let suffix: String = Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(6)
            .collect();
        let root = std::env::temp_dir();
        let directory = root.join(format!("{TEMP_IMAGE_PREFIX}{suffix}"));
        create_private_directory(&directory)
            .map_err(|error| local(format!("could not create an image directory: {error}")))?;
        prune_expired_private_images(&root, &directory);
        Some(directory)
    } else {
        None
    };
    for (position, index) in indexes.iter().enumerate() {
        let block = &content[*index];
        let mime_type = block
            .get("mimeType")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let extension = match mime_type.as_str() {
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/webp" => "webp",
            other => return Err(local(format!("unsupported image type {other:?}"))),
        };
        let data = block
            .get("data")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(data)
            .ok()
            .filter(|bytes| !bytes.is_empty())
            .ok_or_else(|| local("the image bytes are invalid".to_string()))?;
        let path = match (save_to, &directory) {
            (Some(path), _) => {
                if let Some(parent) = path
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                {
                    std::fs::create_dir_all(parent).map_err(|error| {
                        local(format!("could not create {}: {error}", parent.display()))
                    })?;
                }
                path.to_path_buf()
            }
            (None, Some(directory)) => directory.join(if indexes.len() == 1 {
                format!("frame.{extension}")
            } else {
                format!("image-{}.{extension}", position + 1)
            }),
            (None, None) => unreachable!("a temporary directory exists without save_to"),
        };
        write_new_file(&path, &bytes)
            .map_err(|error| local(format!("could not save {}: {error}", path.display())))?;
        let absolute = std::path::absolute(&path).unwrap_or(path);
        if replace {
            content[*index] = json!({
                "type": "image",
                "mimeType": mime_type,
                "path": absolute.to_string_lossy(),
                "sizeBytes": bytes.len(),
            });
        }
    }
    Ok(result)
}

fn create_private_directory(path: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        builder.mode(0o700);
    }
    builder.create(path)
}

/// Best-effort removal of this client's temporary image directories in `root`
/// (the temporary directory) older than a day. Only private (0700-style)
/// directories owned by the same user as the directory just created are
/// removed, as in the JavaScript client. Paths named with --save-image are
/// never touched.
#[cfg(unix)]
fn prune_expired_private_images(root: &std::path::Path, own_directory: &std::path::Path) {
    use std::os::unix::fs::MetadataExt as _;
    const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
    let Ok(owner) = std::fs::symlink_metadata(own_directory).map(|metadata| metadata.uid()) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(root) else {
        return;
    };
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(suffix) = name
            .to_str()
            .and_then(|name| name.strip_prefix(TEMP_IMAGE_PREFIX))
        else {
            continue;
        };
        if suffix.len() != 6 || !suffix.chars().all(|c| c.is_ascii_alphanumeric()) {
            continue;
        }
        let path = entry.path();
        if path == own_directory {
            continue;
        }
        // lstat: a symlink with a matching name is never followed.
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        let expired = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age >= MAX_AGE);
        let private = metadata.mode().trailing_zeros() >= 6;
        if metadata.is_dir()
            && metadata.uid() == owner
            && private
            && expired
            && std::fs::remove_dir_all(&path).is_ok()
        {
            removed += 1;
            if removed >= 64 {
                return;
            }
        }
    }
}

/// Without Unix ownership and modes there is no safe way to tell this
/// client's directories from anyone else's, so nothing is pruned.
#[cfg(not(unix))]
fn prune_expired_private_images(_root: &std::path::Path, _own_directory: &std::path::Path) {}

fn write_new_file(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// Mirrors `omitStructuredContentTextDuplicates` in
/// `packages/contracts/src/mcp-structured-content.ts` so `codemode call` and
/// `ogtool call` print the same result. A plain `{type: "text", text}` block
/// whose text parses as JSON equal to `structuredContent` (numbers compared by
/// IEEE-754 value) is omitted. Prose, differing JSON, annotated text, other
/// block types, and text carrying an integer outside the safe range stay.
fn omit_structured_content_text_duplicates(mut result: Value) -> Value {
    let Some(object) = result.as_object_mut() else {
        return result;
    };
    let structured = match object.get("structuredContent") {
        None | Some(Value::Null) => return result,
        Some(value) => value.clone(),
    };
    if let Some(Value::Array(content)) = object.get_mut("content") {
        content.retain(|entry| !text_block_duplicates_structured_content(entry, &structured));
    }
    result
}

fn text_block_duplicates_structured_content(entry: &Value, structured: &Value) -> bool {
    let Some(block) = entry.as_object() else {
        return false;
    };
    // Annotations or _meta are block-level facts the structured value lacks.
    if block.len() != 2 || block.get("type").and_then(Value::as_str) != Some("text") {
        return false;
    }
    let Some(text) = block.get("text").and_then(Value::as_str) else {
        return false;
    };
    let trimmed = text.trim_start_matches([' ', '\t', '\n', '\r']);
    if !trimmed.starts_with('{') && !trimmed.starts_with('[') {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<Value>(text) else {
        return false;
    };
    !contains_unsafe_integer(&parsed) && json_values_equal(&parsed, structured)
}

fn contains_unsafe_integer(value: &Value) -> bool {
    match value {
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                integer.unsigned_abs() > MAX_SAFE_INTEGER
            } else if let Some(integer) = number.as_u64() {
                integer > MAX_SAFE_INTEGER
            } else {
                number.as_f64().is_some_and(|float| {
                    float.is_finite() && float.fract() == 0.0 && float.abs() > MAX_SAFE_INTEGER_F64
                })
            }
        }
        Value::Array(entries) => entries.iter().any(contains_unsafe_integer),
        Value::Object(entries) => entries.values().any(contains_unsafe_integer),
        _ => false,
    }
}

fn json_values_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => left.as_f64() == right.as_f64(),
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| json_values_equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, left)| {
                    right
                        .get(key)
                        .is_some_and(|right| json_values_equal(left, right))
                })
        }
        _ => left == right,
    }
}

/// Mirrors openGeni.artifacts.ids.document: uint64 namespace, nonzero random
/// JS-safe counter, and the modality's canonical object prefix. IDs are names,
/// not authority; the normal artifact edit fence still applies.
fn document_id(kind: DocumentIdKind, namespace: u64) -> String {
    const MAX_SAFE_INTEGER: u64 = (1_u64 << 53) - 1;
    loop {
        let bytes = *Uuid::new_v4().as_bytes();
        let counter = u64::from_be_bytes(bytes[8..16].try_into().expect("eight UUID bytes"))
            & MAX_SAFE_INTEGER;
        if counter > 0 && counter < MAX_SAFE_INTEGER {
            return format!("{}/{namespace:016x}{counter:016x}", kind.prefix());
        }
    }
}

impl From<serde_json::Error> for CodemodeError {
    fn from(error: serde_json::Error) -> Self {
        Self::InvalidResponse(error.to_string())
    }
}

struct CodemodeClient {
    base_url: Url,
    token: String,
    /// Marker name for this bearer at this API base; a hash, never the bearer.
    refusal_key: String,
    refused_bearers: Option<RefusedBearers>,
    http: Client,
}

impl CodemodeClient {
    fn from_environment() -> Result<Self, CodemodeError> {
        let base_url = environment_value(URL_ENV)
            .ok_or_else(|| CodemodeError::Configuration(format!("{URL_ENV} is required")))?;
        let token = configured_token()?;
        Ok(Self::new(&base_url, token)?
            .with_refused_bearers(RefusedBearers::in_temporary_directory()))
    }

    fn new(base_url: &str, token: String) -> Result<Self, CodemodeError> {
        let normalized = format!("{}/", base_url.trim().trim_end_matches('/'));
        let parsed = Url::parse(&normalized).map_err(|_| {
            CodemodeError::Configuration(format!("{URL_ENV} must be an absolute HTTP(S) URL"))
        })?;
        if !matches!(parsed.scheme(), "http" | "https") || parsed.host_str().is_none() {
            return Err(CodemodeError::Configuration(format!(
                "{URL_ENV} must be an absolute HTTP(S) URL"
            )));
        }
        if token.trim().is_empty() {
            return Err(CodemodeError::Configuration(format!(
                "{TOKEN_ENV} is empty"
            )));
        }
        let http = Client::builder()
            .default_headers(reqwest::header::HeaderMap::from_iter([(
                reqwest::header::HeaderName::from_static(API_CONTRACT_HEADER),
                reqwest::header::HeaderValue::from_static(API_CONTRACT_REVISION),
            )]))
            .timeout(REQUEST_TIMEOUT)
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(concat!("opengeni-agent/", env!("CARGO_PKG_VERSION")))
            .use_preconfigured_tls(opengeni_agent_tls::http_client_config())
            .build()
            .map_err(|error| CodemodeError::Transport(error.to_string()))?;
        Ok(Self {
            base_url: parsed,
            refusal_key: refused_bearer_key(base_url, &token),
            token,
            refused_bearers: None,
            http,
        })
    }

    fn with_refused_bearers(mut self, refused_bearers: RefusedBearers) -> Self {
        self.refused_bearers = Some(refused_bearers);
        self
    }

    /// A bearer the API already refused for good fails here, unsent, with the
    /// same refusal. A renewed bearer has another key and is sent normally.
    fn refuse_known_dead_bearer(&self) -> Result<(), CodemodeError> {
        match self
            .refused_bearers
            .as_ref()
            .and_then(|store| store.read(&self.refusal_key))
        {
            Some(refusal) => Err(CodemodeError::Http {
                status: StatusCode::from_u16(refusal.status).unwrap_or(StatusCode::UNAUTHORIZED),
                code: refusal.code,
                message: refusal.message,
            }),
            None => Ok(()),
        }
    }

    fn remember_dead_bearer<T>(
        &self,
        result: Result<T, CodemodeError>,
    ) -> Result<T, CodemodeError> {
        if let (
            Err(CodemodeError::Http {
                status,
                code,
                message,
            }),
            Some(store),
        ) = (&result, &self.refused_bearers)
        {
            store.record(
                &self.refusal_key,
                &BearerRefusal {
                    status: status.as_u16(),
                    code: code.clone(),
                    message: message.clone(),
                },
            );
        }
        result
    }

    async fn catalog(&self) -> Result<Catalog, CodemodeError> {
        self.catalog_for(&[]).await
    }

    /// The catalog entries that decide what `references` name. The API leaves
    /// out the others, or sends the whole catalog when a name matches nothing;
    /// an API without this parameter always sends the whole one. Each name
    /// resolves, or fails, the same way in all three.
    async fn catalog_for(&self, references: &[String]) -> Result<Catalog, CodemodeError> {
        self.refuse_known_dead_bearer()?;
        let mut url = self.url("catalog")?;
        let length: usize = references.iter().map(String::len).sum();
        if !references.is_empty() && length <= MAX_CATALOG_REFERENCE_BYTES {
            url.query_pairs_mut()
                .extend_pairs(references.iter().map(|reference| ("tool", reference)));
        }
        let response = opengeni_agent_tls::retry_untrusted(|| {
            self.http.get(url.clone()).bearer_auth(&self.token).send()
        })
        .await
        .map_err(|error| transport_error(&error))?;
        self.remember_dead_bearer(decode_json_response(response).await)
    }

    #[cfg(test)]
    async fn call(&self, args: CodemodeCallArgs) -> Result<Value, CodemodeError> {
        self.call_as(args, Uuid::new_v4().to_string()).await
    }

    /// Run one call under the caller-chosen operation ID, so the caller can
    /// name the completed operation if printing its result fails afterwards.
    async fn call_as(
        &self,
        args: CodemodeCallArgs,
        operation_id: String,
    ) -> Result<Value, CodemodeError> {
        let arguments = read_arguments(&args.arguments).await?;
        let catalog = self.catalog_for(std::slice::from_ref(&args.tool)).await?;
        let entry = catalog.resolve_for_call(&args.tool)?;
        let request = CallRequest {
            operation_id: operation_id.clone(),
            catalog_digest: catalog.digest.clone(),
            durable_approval: true,
            identity: entry.identity.clone(),
            arguments,
        };
        let deadline = Instant::now() + CALL_TIMEOUT;
        let mut submitted = false;
        let mut operation: Option<Operation> = None;
        let mut next_notify_at = Instant::now();

        loop {
            if Instant::now() >= deadline {
                return Err(CodemodeError::Deadline {
                    operation_id: operation_id.clone(),
                });
            }
            let should_notify = !submitted
                || operation
                    .as_ref()
                    .is_some_and(|value| value.state == OperationState::Queued)
                    && Instant::now() >= next_notify_at;
            let next = if should_notify {
                submitted = true;
                next_notify_at = Instant::now() + QUEUED_RENOTIFY_INTERVAL;
                match self.submit(&request).await {
                    Ok(value) => value,
                    Err(submit_error) => match self.read(&operation_id).await {
                        Ok(value) => value,
                        Err(_) => return Err(submit_error.observing(&operation_id)),
                    },
                }
            } else {
                self.read(&operation_id)
                    .await
                    .map_err(|error| error.observing(&operation_id))?
            };

            match next.state {
                OperationState::WaitingForApproval => {
                    return Err(CodemodeError::Operation {
                        operation_id: operation_id.clone(),
                        state: "waiting_for_approval".to_string(),
                        code: Some("codemode_approval_pending".to_string()),
                        message: "Waiting for review. The worker resumes this stored operation after approval; read this handle without submitting the arguments again.".to_string(),
                    });
                }
                OperationState::Completed => {
                    // Standard error, so what a script reads stays the tool's own.
                    if let Some(note) = &next.ignored_arguments {
                        eprintln!("[codemode] {}: {note}", request.identity.tool_name);
                    }
                    return next.result.ok_or_else(|| {
                        CodemodeError::InvalidResponse(
                            "completed operation omitted its result".to_string(),
                        )
                        .observing(&operation_id)
                    });
                }
                OperationState::Failed
                | OperationState::Cancelled
                | OperationState::OutcomeUnknown
                | OperationState::Unknown => {
                    return Err(CodemodeError::Operation {
                        operation_id: operation_id.clone(),
                        state: serde_json::to_value(next.state)?
                            .as_str()
                            .expect("state string")
                            .to_string(),
                        message: next.error_summary(),
                        code: next.error_code,
                    });
                }
                OperationState::Queued | OperationState::Running => operation = Some(next),
            }
            sleep(POLL_INTERVAL).await;
        }
    }

    async fn submit(&self, request: &CallRequest) -> Result<Operation, CodemodeError> {
        self.refuse_known_dead_bearer()?;
        let url = self.url("calls")?;
        let response = opengeni_agent_tls::retry_untrusted(|| {
            self.http
                .post(url.clone())
                .bearer_auth(&self.token)
                .json(request)
                .send()
        })
        .await
        .map_err(|error| transport_error(&error))?;
        let ignored_arguments = ignored_arguments_note(response.headers());
        let submission: Submission =
            self.remember_dead_bearer(decode_json_response(response).await)?;
        Ok(Operation {
            ignored_arguments,
            ..submission.operation
        })
    }

    async fn read(&self, operation_id: &str) -> Result<Operation, CodemodeError> {
        self.refuse_known_dead_bearer()?;
        let url = self.url(&format!("calls/{operation_id}"))?;
        let response = opengeni_agent_tls::retry_untrusted(|| {
            self.http
                .get(url.clone())
                .header("x-opengeni-codemode-capabilities", "durable-approval-v1")
                .bearer_auth(&self.token)
                .send()
        })
        .await
        .map_err(|error| transport_error(&error))?;
        let ignored_arguments = ignored_arguments_note(response.headers());
        let operation: Operation =
            self.remember_dead_bearer(decode_json_response(response).await)?;
        Ok(Operation {
            ignored_arguments,
            ..operation
        })
    }

    fn url(&self, path: &str) -> Result<Url, CodemodeError> {
        self.base_url
            .join(path)
            .map_err(|error| CodemodeError::Configuration(error.to_string()))
    }
}

/// Bearers the API refused for good, remembered across processes.
///
/// Every `codemode` command is its own process, so a script that calls it in a
/// loop would otherwise send a dead bearer on every iteration. A 401, or a 403
/// `agent_attempt_caller_stale` (the bearer's turn attempt ended), can never
/// clear for that bearer. Markers live in one private (0700) per-user directory
/// under the temporary directory and hold only the refusal's status, code and
/// message under a domain-separated hash of the API base and bearer. The
/// JavaScript clients (packages/codemode/src/refused-bearers.ts) share the
/// exact format. Any file-system problem only disables the memory.
struct RefusedBearers {
    directory: PathBuf,
}

const REFUSED_BEARER_DIRECTORY_PREFIX: &str = "opengeni-codemode-refused-";
/// Delegated bearers live at most 24 hours; an older marker names nothing usable.
const REFUSED_BEARER_MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_REFUSAL_MARKER_BYTES: u64 = 8 * 1024;
const MAX_REFUSAL_MESSAGE_CHARS: usize = 2048;
const MAX_REFUSAL_MARKERS_PRUNED: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct BearerRefusal {
    status: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    code: Option<String>,
    message: String,
}

impl BearerRefusal {
    /// Only a well-formed refusal that can never clear is remembered or replayed.
    fn validated(self) -> Option<Self> {
        if let Some(code) = &self.code {
            if code.is_empty()
                || code.len() > 128
                || !code
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            {
                return None;
            }
        }
        let status = StatusCode::from_u16(self.status).ok()?;
        if !is_terminal_bearer_refusal(status, self.code.as_deref()) {
            return None;
        }
        Some(Self {
            message: self
                .message
                .chars()
                .take(MAX_REFUSAL_MESSAGE_CHARS)
                .collect(),
            ..self
        })
    }
}

fn is_terminal_bearer_refusal(status: StatusCode, code: Option<&str>) -> bool {
    status == StatusCode::UNAUTHORIZED
        || (status == StatusCode::FORBIDDEN && code == Some("agent_attempt_caller_stale"))
}

/// Marker name for one bearer at one API base (trailing slashes ignored).
fn refused_bearer_key(base_url: &str, token: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"opengeni:codemode-refused-bearer:v1\0");
    digest.update(base_url.trim().trim_end_matches('/').as_bytes());
    digest.update(b"\0");
    digest.update(token.as_bytes());
    hex::encode(digest.finalize())
}

fn is_refusal_key(name: &str) -> bool {
    name.len() == 64 && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl RefusedBearers {
    fn in_temporary_directory() -> Self {
        Self::in_root(&std::env::temp_dir())
    }

    fn in_root(root: &std::path::Path) -> Self {
        #[cfg(unix)]
        let user = nix::unistd::getuid().as_raw().to_string();
        #[cfg(not(unix))]
        let user = "user".to_string();
        Self {
            directory: root.join(format!("{REFUSED_BEARER_DIRECTORY_PREFIX}{user}")),
        }
    }

    fn owned(metadata: &std::fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            metadata.uid() == nix::unistd::getuid().as_raw()
        }
        #[cfg(not(unix))]
        {
            let _ = metadata;
            true
        }
    }

    fn private_directory(&self, create: bool) -> bool {
        if create {
            let _ = create_private_directory(&self.directory);
        }
        // lstat: a symlink in its place is never followed or trusted.
        let Ok(metadata) = std::fs::symlink_metadata(&self.directory) else {
            return false;
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            if metadata.mode() & 0o077 != 0 {
                return false;
            }
        }
        metadata.is_dir() && Self::owned(&metadata)
    }

    fn expired(metadata: &std::fs::Metadata) -> bool {
        metadata
            .modified()
            .ok()
            .and_then(|modified| modified.elapsed().ok())
            .is_some_and(|age| age >= REFUSED_BEARER_MAX_AGE)
    }

    fn read(&self, key: &str) -> Option<BearerRefusal> {
        if !is_refusal_key(key) || !self.private_directory(false) {
            return None;
        }
        let path = self.directory.join(key);
        let metadata = std::fs::symlink_metadata(&path).ok()?;
        if !metadata.is_file()
            || !Self::owned(&metadata)
            || metadata.len() > MAX_REFUSAL_MARKER_BYTES
        {
            return None;
        }
        if Self::expired(&metadata) {
            let _ = std::fs::remove_file(&path);
            return None;
        }
        serde_json::from_slice::<BearerRefusal>(&std::fs::read(&path).ok()?)
            .ok()?
            .validated()
    }

    fn record(&self, key: &str, refusal: &BearerRefusal) {
        let Some(refusal) = refusal.clone().validated() else {
            return;
        };
        if !is_refusal_key(key) || !self.private_directory(true) {
            return;
        }
        let Ok(bytes) = serde_json::to_vec(&refusal) else {
            return;
        };
        // Exclusive create never follows or replaces an existing path.
        if write_new_file(&self.directory.join(key), &bytes).is_ok() {
            self.prune_expired();
        }
    }

    fn prune_expired(&self) {
        let Ok(entries) = std::fs::read_dir(&self.directory) else {
            return;
        };
        let mut removed = 0;
        for entry in entries.flatten() {
            if !entry.file_name().to_str().is_some_and(is_refusal_key) {
                continue;
            }
            let path = entry.path();
            let Ok(metadata) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if metadata.is_file()
                && Self::owned(&metadata)
                && Self::expired(&metadata)
                && std::fs::remove_file(&path).is_ok()
            {
                removed += 1;
                if removed >= MAX_REFUSAL_MARKERS_PRUNED {
                    return;
                }
            }
        }
    }
}

fn configured_token() -> Result<String, CodemodeError> {
    // Presence, not truthiness, selects the direct attempt bearer. A stale file
    // pointer can remain in inherited process state without overriding renewal.
    if std::env::var_os(TOKEN_ENV).is_some() {
        return environment_value(TOKEN_ENV)
            .ok_or_else(|| CodemodeError::Configuration(format!("{TOKEN_ENV} is empty")));
    }
    let token_file = environment_value(TOKEN_FILE_ENV).ok_or_else(|| {
        CodemodeError::Configuration(format!("{TOKEN_ENV} or {TOKEN_FILE_ENV} is required"))
    })?;
    let token = std::fs::read_to_string(&token_file)
        .map_err(|_| CodemodeError::Configuration(format!("{TOKEN_FILE_ENV} is not readable")))?;
    nonempty(&token)
        .ok_or_else(|| CodemodeError::Configuration(format!("{TOKEN_FILE_ENV} is empty")))
}

fn environment_value(name: &str) -> Option<String> {
    std::env::var(name).ok().and_then(|value| nonempty(&value))
}

fn nonempty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

async fn read_arguments(source: &str) -> Result<Map<String, Value>, CodemodeError> {
    let raw = if source == "-" {
        use tokio::io::AsyncReadExt as _;
        let mut input = String::new();
        tokio::io::stdin()
            .read_to_string(&mut input)
            .await
            .map_err(|_| {
                CodemodeError::InvalidArguments(
                    "tool arguments could not be read as UTF-8 from stdin".to_string(),
                )
            })?;
        input
    } else if let Some(path) = source.strip_prefix('@') {
        if path.is_empty() {
            return Err(CodemodeError::InvalidArguments(
                "tool arguments file path is required after @".to_string(),
            ));
        }
        tokio::fs::read_to_string(path).await.map_err(|_| {
            CodemodeError::InvalidArguments(
                "tool arguments file could not be read as UTF-8".to_string(),
            )
        })?
    } else {
        return parse_arguments(source);
    };
    parse_arguments(&raw)
}

fn parse_arguments(raw: &str) -> Result<Map<String, Value>, CodemodeError> {
    let parsed = serde_json::from_str(raw).or_else(|error| {
        // `\{{secret:` inside a JSON string: an escaped reference whose
        // backslash the agent doubled for JSON and the shell splice halved.
        // `\{` is not a valid JSON escape, so the literal reading is unambiguous.
        let repaired = unescape_secret_references(raw);
        if repaired == raw {
            Err(error)
        } else {
            serde_json::from_str(&repaired)
        }
    });
    match parsed {
        Ok(Value::Object(value)) => Ok(value),
        Ok(_) => Err(CodemodeError::InvalidArguments(
            "tool arguments must be a JSON object".to_string(),
        )),
        Err(_) if raw.contains("{{secret") => Err(CodemodeError::InvalidArguments(
            "tool arguments must be valid JSON; inside `codemode call` write a reference as \\{{secret:…}} with one backslash"
                .to_string(),
        )),
        Err(_) => Err(CodemodeError::InvalidArguments(
            "tool arguments must be valid JSON".to_string(),
        )),
    }
}

/// Drop a lone backslash directly before `{{secret:` or `{{secretfile:`.
fn unescape_secret_references(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut previous_backslash = false;
    let mut rest = raw;
    while let Some(ch) = rest.chars().next() {
        let after = &rest[ch.len_utf8()..];
        if ch == '\\'
            && !previous_backslash
            && (after.starts_with("{{secret:") || after.starts_with("{{secretfile:"))
        {
            previous_backslash = false;
            rest = after;
            continue;
        }
        previous_backslash = ch == '\\' && !previous_backslash;
        out.push(ch);
        rest = after;
    }
    out
}

fn transport_error(error: &reqwest::Error) -> CodemodeError {
    transport_error_for(error, None)
}

/// `request_url` names the host when reqwest leaves the URL off the error,
/// as it does for failures while reading a body.
fn transport_error_for(error: &reqwest::Error, request_url: Option<&Url>) -> CodemodeError {
    // reqwest's display omits Authorization headers. The URL is non-secret; the
    // attempt bearer never becomes part of it.
    match connection_failure::describe_connection_failure(
        error,
        request_url,
        std::time::SystemTime::now(),
    ) {
        Some(message) => CodemodeError::Unreachable(message),
        None => CodemodeError::Transport(error.to_string()),
    }
}

async fn decode_json_response<T: for<'de> Deserialize<'de>>(
    mut response: Response,
) -> Result<T, CodemodeError> {
    let status = response.status();
    let url = response.url().clone();
    let limit = if status.is_success() {
        MAX_RESPONSE_BYTES
    } else {
        MAX_ERROR_BYTES
    };
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| transport_error_for(&error, Some(&url)))?
    {
        if bytes.len().saturating_add(chunk.len()) > limit {
            return Err(CodemodeError::InvalidResponse(format!(
                "response exceeded {limit} bytes"
            )));
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        let body = serde_json::from_slice::<Value>(&bytes).ok();
        let message = body
            .as_ref()
            .and_then(|value| {
                value
                    .pointer("/error/message")
                    .or_else(|| value.get("message"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned)
            })
            .unwrap_or_else(|| "request rejected".to_string());
        let code = body
            .as_ref()
            .and_then(|value| {
                value
                    .pointer("/error/details/code")
                    .or_else(|| value.pointer("/details/code"))
                    .and_then(Value::as_str)
            })
            .filter(|code| {
                !code.is_empty()
                    && code.len() <= 128
                    && code
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
            })
            .map(ToOwned::to_owned);
        return Err(CodemodeError::Http {
            status,
            code,
            message,
        });
    }
    serde_json::from_slice(&bytes)
        .map_err(|error| CodemodeError::InvalidResponse(error.to_string()))
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ToolIdentity {
    server_id: String,
    tool_name: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogEntry {
    identity: ToolIdentity,
    model_name: String,
    codemode_path: Vec<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    description: Option<String>,
    input_schema: Value,
    #[serde(default)]
    output_schema: Option<Value>,
    #[serde(default)]
    annotations: Option<Value>,
    source: String,
    approval: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Catalog {
    attempt_id: String,
    digest: String,
    entries: Vec<CatalogEntry>,
}

impl Catalog {
    fn compact_output(&self, args: &CodemodeListArgs) -> Result<String, CodemodeError> {
        let query = args.query.as_deref().unwrap_or("");
        let matches: Vec<_> = self
            .entries
            .iter()
            .filter(|entry| {
                entry.codemode_path.join(".").contains(query)
                    || normalized_description(entry).contains(query)
            })
            .collect();
        let offset = args.offset.unwrap_or(0);
        let tools: Vec<_> = matches
            .iter()
            .skip(offset)
            .take(args.limit.unwrap_or(usize::MAX))
            .map(|entry| {
                json!({
                    "path": entry.codemode_path.join("."),
                    "description": short_description(entry),
                })
            })
            .collect();
        let text_lines: Vec<String> = if args.json {
            Vec::new()
        } else {
            tools
                .iter()
                .map(|tool| {
                    let path = tool["path"].as_str().unwrap_or_default();
                    let description = tool["description"].as_str().unwrap_or_default();
                    if description.is_empty() {
                        format!("{path}\n")
                    } else {
                        let description = terminal_description(description);
                        format!("{path} — {description}\n")
                    }
                })
                .collect()
        };
        let next_offset = (offset + tools.len() < matches.len()).then_some(offset + tools.len());
        let output = if args.json {
            format!(
                "{}\n",
                serde_json::to_string(&json!({
                    "catalogDigest": self.digest,
                    "total": matches.len(),
                    "offset": offset,
                    "nextOffset": next_offset,
                    "tools": tools,
                }))?
            )
        } else {
            let mut output = text_lines.concat();
            let _ = writeln!(
                output,
                "# total: {}; offset: {offset}; nextOffset: {}",
                matches.len(),
                next_offset.map_or_else(|| "none".to_string(), |value| value.to_string())
            );
            if let Some(next) = next_offset {
                let _ = writeln!(
                    output,
                    "# Continue with --offset {next} (keep the same --query and --limit)."
                );
            }
            output
        };
        Ok(output)
    }

    /// One tool prints its object; several print an array in the order asked.
    fn show_output(&self, names: &[String]) -> Result<String, CodemodeError> {
        let entries = names
            .iter()
            .map(|name| self.resolve(name).cloned())
            .collect::<Result<Vec<_>, _>>()?;
        let shown = Catalog {
            attempt_id: self.attempt_id.clone(),
            digest: self.digest.clone(),
            entries,
        };
        let tools = shown.list_projection()["tools"].clone();
        let value = if names.len() == 1 {
            tools[0].clone()
        } else {
            tools
        };
        let output = serde_json::to_string_pretty(&value)?;
        Ok(format!("{output}\n"))
    }

    /// Resolve the name an agent uses to ask for a tool, as `resolveCatalogTool`
    /// in `@opengeni/codemode` does: the exact path, model name or
    /// `serverId.tool`; then the namespace or server with the tool's own name
    /// (`.` or `__`); then the tool's own name when one tool has it. The first
    /// level with any match decides; a miss suggests the closest paths.
    fn resolve(&self, name: &str) -> Result<&CatalogEntry, CodemodeError> {
        self.resolve_name(name, true)
    }

    /// Resolve the tool a call names. The tool's own name alone does not
    /// name its server or account, and could mean another account's tool in a
    /// later turn, so a call by it runs nothing and is told the path instead.
    fn resolve_for_call(&self, name: &str) -> Result<&CatalogEntry, CodemodeError> {
        self.resolve_name(name, false)
    }

    fn resolve_name(&self, name: &str, allow_plain: bool) -> Result<&CatalogEntry, CodemodeError> {
        let plain = |entry: &CatalogEntry| {
            entry.identity.tool_name == name
                || entry.codemode_path.last().is_some_and(|last| last == name)
        };
        let levels: [&dyn Fn(&CatalogEntry) -> bool; 3] = [
            &|entry| {
                entry.codemode_path.join(".") == name
                    || entry.model_name == name
                    || format!("{}.{}", entry.identity.server_id, entry.identity.tool_name) == name
            },
            &|entry| {
                [
                    entry.codemode_path.first().map_or("", String::as_str),
                    entry.identity.server_id.as_str(),
                ]
                .iter()
                .any(|prefix| {
                    format!("{prefix}.{}", entry.identity.tool_name) == name
                        || format!("{prefix}__{}", entry.identity.tool_name) == name
                })
            },
            &|entry| allow_plain && plain(entry),
        ];
        for matches in levels {
            let found: Vec<_> = self.entries.iter().filter(|entry| matches(entry)).collect();
            match found.as_slice() {
                [] => {}
                [entry] => return Ok(entry),
                _ => {
                    let mut paths: Vec<_> = found
                        .iter()
                        .map(|entry| entry.codemode_path.join("."))
                        .collect();
                    paths.sort();
                    return Err(CodemodeError::InvalidArguments(format!(
                        "Ambiguous tool: {name} matches {}. Use one of these paths.",
                        paths.join(", ")
                    )));
                }
            }
        }
        if !allow_plain {
            let mut paths: Vec<_> = self
                .entries
                .iter()
                .filter(|entry| plain(entry))
                .map(|entry| entry.codemode_path.join("."))
                .collect();
            if !paths.is_empty() {
                paths.sort();
                return Err(CodemodeError::InvalidArguments(format!(
                    "Call a tool by its path, not its own name alone: {}.",
                    paths.join(", ")
                )));
            }
        }
        let closest = self.closest_paths(name);
        Err(CodemodeError::InvalidArguments(if closest.is_empty() {
            format!("Unknown Codemode tool: {name}")
        } else {
            format!(
                "Unknown Codemode tool: {name}. Closest: {}.",
                closest.join(", ")
            )
        }))
    }

    fn closest_paths(&self, name: &str) -> Vec<String> {
        fn words(value: &str) -> std::collections::BTreeSet<String> {
            let mut spaced = String::new();
            let mut previous: Option<char> = None;
            for character in value.chars() {
                if character.is_ascii_uppercase()
                    && previous.is_some_and(|before| {
                        before.is_ascii_lowercase() || before.is_ascii_digit()
                    })
                {
                    spaced.push(' ');
                }
                spaced.push(character.to_ascii_lowercase());
                previous = Some(character);
            }
            spaced
                .split(|character: char| !character.is_ascii_alphanumeric())
                .filter(|word| !word.is_empty())
                .map(str::to_string)
                .collect()
        }
        let wanted = words(name);
        let mut scored: Vec<(usize, String)> = self
            .entries
            .iter()
            .map(|entry| {
                let path = entry.codemode_path.join(".");
                let have = words(&format!("{path} {}", entry.identity.tool_name));
                (wanted.intersection(&have).count(), path)
            })
            .filter(|(score, _)| *score > 0)
            .collect();
        scored.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| left.1.cmp(&right.1)));
        scored.into_iter().take(5).map(|(_, path)| path).collect()
    }

    fn list_projection(&self) -> Value {
        let tools: Vec<_> = self
            .entries
            .iter()
            .map(|entry| {
                let mut value = Map::from_iter([
                    ("name".to_string(), json!(entry.model_name)),
                    ("path".to_string(), json!(entry.codemode_path.join("."))),
                    ("identity".to_string(), json!(entry.identity)),
                    ("inputSchema".to_string(), entry.input_schema.clone()),
                    ("approval".to_string(), json!(entry.approval)),
                    ("source".to_string(), json!(entry.source)),
                ]);
                for (key, optional) in [
                    ("title", entry.title.as_ref().map(|value| json!(value))),
                    (
                        "description",
                        entry.description.as_ref().map(|value| json!(value)),
                    ),
                    ("outputSchema", entry.output_schema.clone()),
                    ("annotations", entry.annotations.clone()),
                ] {
                    if let Some(optional) = optional {
                        value.insert(key.to_string(), optional);
                    }
                }
                Value::Object(value)
            })
            .collect();
        json!({
            "catalogDigest": self.digest,
            "attemptId": self.attempt_id,
            "tools": tools,
        })
    }
}

// Terminal-only presentation; catalog, query, and JSON content remain unchanged.
fn terminal_description(text: &str) -> String {
    let mut output = String::new();
    for character in text.chars() {
        if matches!(character, '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}') {
            let _ = write!(output, "\\u{:04x}", u32::from(character));
        } else {
            output.push(character);
        }
    }
    output
}

fn normalized_description(entry: &CatalogEntry) -> String {
    entry
        .description
        .as_deref()
        .filter(|value| !value.is_empty())
        .or(entry.title.as_deref())
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn short_description(entry: &CatalogEntry) -> String {
    let text = normalized_description(entry);
    if text.chars().count() <= 160 {
        text
    } else {
        format!("{}…", text.chars().take(159).collect::<String>())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct CallRequest {
    durable_approval: bool,
    operation_id: String,
    catalog_digest: String,
    identity: ToolIdentity,
    arguments: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
struct Submission {
    operation: Operation,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum OperationState {
    Queued,
    WaitingForApproval,
    Running,
    Completed,
    Failed,
    OutcomeUnknown,
    Cancelled,
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Operation {
    state: OperationState,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    error_message: Option<String>,
    /// The API's sentence about arguments the call's tool does not have.
    #[serde(skip)]
    ignored_arguments: Option<String>,
}

/// Matches `CODEMODE_IGNORED_ARGUMENTS_HEADER` in packages/contracts.
const IGNORED_ARGUMENTS_HEADER: &str = "x-opengeni-ignored-arguments";

fn ignored_arguments_note(headers: &reqwest::header::HeaderMap) -> Option<String> {
    let header = headers.get(IGNORED_ARGUMENTS_HEADER)?;
    serde_json::from_slice(header.as_bytes()).ok()
}

impl Operation {
    fn error_summary(&self) -> String {
        self.error_message
            .clone()
            .or_else(|| self.error_code.clone())
            .unwrap_or_else(|| format!("operation {:?}", self.state))
    }
}

fn doctor_report() -> Value {
    let raw_url = std::env::var(URL_ENV).ok();
    let url_valid = raw_url.as_deref().is_some_and(|raw| {
        Url::parse(raw)
            .is_ok_and(|url| matches!(url.scheme(), "http" | "https") && url.host_str().is_some())
    });
    let direct_raw = std::env::var(TOKEN_ENV).ok();
    let direct_token_configured = std::env::var_os(TOKEN_ENV).is_some();
    let direct_token_nonempty = direct_raw
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let token_file = environment_value(TOKEN_FILE_ENV).map(PathBuf::from);
    let token_file_configured = std::env::var_os(TOKEN_FILE_ENV).is_some();
    let file_contents = token_file
        .as_ref()
        .and_then(|path| std::fs::read_to_string(path).ok());
    let token_file_readable = file_contents.is_some();
    let token_file_nonempty = file_contents
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty());
    let token_ready = if direct_token_configured {
        direct_token_nonempty
    } else {
        token_file_nonempty
    };
    json!({
        "ok": url_valid && token_ready,
        "urlConfigured": raw_url.is_some(),
        "urlValid": url_valid,
        "tokenMode": if direct_token_configured {
            Some("environment")
        } else if token_file_configured {
            Some("file")
        } else {
            None
        },
        "directTokenConfigured": direct_token_configured,
        "directTokenNonempty": direct_token_nonempty,
        "tokenFileConfigured": token_file_configured,
        "tokenFileReadable": token_file_readable,
        "tokenFileNonempty": token_file_nonempty,
    })
}

#[cfg(test)]
mod tests;
