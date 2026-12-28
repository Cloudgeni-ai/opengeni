//! Who may reach envd's port, by envd's own rules.
//!
//! envd asks for the sandbox's access token itself, but only once the
//! sandbox runs. The front door asks first, by the same rules, so that only
//! a request envd would take can resume a sandbox: the token in
//! `X-Access-Token`, or on `/files` a signature made with it.
//!
//! Two requests need no token, a health check and a browser's preflight.
//! The front door answers those itself, without reaching the sandbox, so
//! they leave it as it is: E2B's front door answers a paused sandbox's
//! health check the same way, and a browser can still send its preflight
//! before the request that resumes the sandbox.

use axum::Json;
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD_NO_PAD;
use serde_json::json;

/// The header carrying the sandbox's access token.
const ACCESS_TOKEN: &str = "x-access-token";
/// How long a browser may keep a preflight's answer, as envd says.
const PREFLIGHT_SECS: &str = "7200";

/// What the front door does with a request to envd's port.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    /// envd takes it: it goes to the sandbox, resuming it if need be.
    Granted,
    /// A health check without the token: answered from the record.
    Health,
    /// A browser's preflight, which never carries a token.
    Preflight,
    /// envd would refuse it, with this message.
    Refused(&'static str),
}

/// Compared by digest, so the time taken says nothing of `wanted`.
fn same(given: &[u8], wanted: &str) -> bool {
    blake3::hash(given) == blake3::hash(wanted.as_bytes())
}

/// What a request gets on envd's port of a sandbox whose access token is
/// `token`, at `now_secs` since the epoch.
#[must_use]
pub fn access(
    method: &Method,
    uri: &Uri,
    headers: &HeaderMap,
    token: &str,
    now_secs: u64,
) -> Access {
    let given = headers
        .get(ACCESS_TOKEN)
        .map(HeaderValue::as_bytes)
        .filter(|given| !given.is_empty());
    if given.is_some_and(|given| same(given, token)) {
        return Access::Granted;
    }
    if *method == Method::OPTIONS && headers.contains_key(header::ACCESS_CONTROL_REQUEST_METHOD) {
        return Access::Preflight;
    }
    if *method == Method::GET && uri.path() == "/health" {
        return Access::Health;
    }
    let operation = match (method, uri.path()) {
        (&Method::GET, "/files") => "read",
        (&Method::POST, "/files") => "write",
        _ => {
            return Access::Refused(
                "unauthorized access, please provide a valid access token or method signing if supported",
            );
        }
    };
    if given.is_some() {
        return Access::Refused("access token present in header but does not match");
    }
    signed(uri.query().unwrap_or(""), operation, token, now_secs)
}

/// What a `/files` request gets for the signature in its `query`: SHA-256
/// over its path, operation, user, the token and its expiry if it has one.
fn signed(query: &str, operation: &str, token: &str, now_secs: u64) -> Access {
    let field = |name: &str| {
        form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value)
    };
    let Some(signature) = field("signature") else {
        return Access::Refused("missing signature query parameter");
    };
    let expires = match field("signature_expiration").map(|value| value.parse::<u64>()) {
        None => None,
        Some(Ok(expires)) => Some(expires),
        Some(Err(_)) => return Access::Refused("invalid signature"),
    };
    let path = field("path").unwrap_or_default();
    let user = field("username").unwrap_or_default();
    let mut text = format!("{path}:{operation}:{user}:{token}");
    if let Some(expires) = expires {
        text = format!("{text}:{expires}");
    }
    let digest = ring::digest::digest(&ring::digest::SHA256, text.as_bytes());
    if !same(
        signature.as_bytes(),
        &format!("v1_{}", STANDARD_NO_PAD.encode(digest)),
    ) {
        return Access::Refused("invalid signature");
    }
    if expires.is_some_and(|expires| expires < now_secs) {
        return Access::Refused("signature is already expired");
    }
    Access::Granted
}

/// `response` as envd answers it, readable from any page.
fn readable(mut response: Response) -> Response {
    response.headers_mut().insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("*"),
    );
    response
}

/// envd's refusal, with `message`.
#[must_use]
pub fn refusal(message: &str) -> Response {
    let body = json!({ "code": 401, "message": message });
    readable((StatusCode::UNAUTHORIZED, Json(body)).into_response())
}

/// envd's answer to a health check while it runs.
#[must_use]
pub fn healthy() -> Response {
    readable(
        (
            StatusCode::NO_CONTENT,
            [(header::CACHE_CONTROL, "no-store")],
        )
            .into_response(),
    )
}

/// envd's answer to a preflight with `headers`: any origin may send what it
/// asks to send, since every request but a health check needs the token.
#[must_use]
pub fn preflight(headers: &HeaderMap) -> Response {
    let mut response = readable(StatusCode::NO_CONTENT.into_response());
    let answer = response.headers_mut();
    for (asked, allowed) in [
        (
            header::ACCESS_CONTROL_REQUEST_METHOD,
            header::ACCESS_CONTROL_ALLOW_METHODS,
        ),
        (
            header::ACCESS_CONTROL_REQUEST_HEADERS,
            header::ACCESS_CONTROL_ALLOW_HEADERS,
        ),
    ] {
        if let Some(value) = headers.get(&asked) {
            answer.insert(allowed, value.clone());
        }
        answer.append(header::VARY, HeaderValue::from(asked));
    }
    answer.insert(
        header::ACCESS_CONTROL_MAX_AGE,
        HeaderValue::from_static(PREFLIGHT_SECS),
    );
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "the-token";
    const NOW: u64 = 1_800_000_000;

    fn asked(method: &Method, uri: &str, headers: &[(&'static str, &'static str)]) -> Access {
        let headers = headers
            .iter()
            .map(|(name, value)| {
                (
                    header::HeaderName::from_static(name),
                    HeaderValue::from_static(value),
                )
            })
            .collect();
        access(method, &uri.parse().unwrap(), &headers, TOKEN, NOW)
    }

    fn refused(access: Access) -> bool {
        matches!(access, Access::Refused(_))
    }

    #[test]
    fn the_token_opens_every_path_and_nothing_else_does() {
        for (method, uri) in [
            (Method::GET, "/files?path=/a"),
            (Method::POST, "/process.Process/Start"),
            (Method::POST, "/init"),
            (Method::OPTIONS, "/files"),
            (Method::GET, "/"),
        ] {
            assert!(refused(asked(&method, uri, &[])), "{method} {uri}");
            for wrong in ["", "wrong"] {
                let access = asked(&method, uri, &[("x-access-token", wrong)]);
                assert!(refused(access), "{method} {uri} with {wrong:?}");
            }
            let access = asked(&method, uri, &[("x-access-token", TOKEN)]);
            assert_eq!(access, Access::Granted, "{method} {uri}");
        }
    }

    #[test]
    fn a_health_check_and_a_preflight_need_no_token() {
        assert_eq!(asked(&Method::GET, "/health", &[]), Access::Health);
        assert_eq!(
            asked(&Method::GET, "/health", &[("x-access-token", TOKEN)]),
            Access::Granted
        );
        let access = asked(
            &Method::OPTIONS,
            "/process.Process/Start",
            &[("access-control-request-method", "POST")],
        );
        assert_eq!(access, Access::Preflight);
        assert!(refused(asked(&Method::POST, "/health", &[])));
    }

    /// Signatures computed apart from this code, as the E2B SDK's
    /// `getSignature` does: `v1_` and unpadded base64 of the SHA-256.
    #[test]
    fn a_file_url_opens_with_its_signature_until_it_expires() {
        let read = "/files?path=%2Ftmp%2Fa+b&username=user&signature=v1_JXImaVRXGfxdHQt0JMI1VT%2FXgu0eAlyLJ5%2FTswRIsKQ";
        let write = "/files?path=%2Ftmp%2Fa&signature=v1_WgAd3Vms6NCisU9A3TYo3%2BkAik1cAxy4ZGQr74LE38A&signature_expiration=1800000060";
        let ended = "/files?path=%2Ftmp%2Fa&signature=v1_foPjfOls%2BHQ1jYOu5DfIipbAF%2FLrT99%2B8EebgHbGrKE&signature_expiration=1799999999";
        assert_eq!(asked(&Method::GET, read, &[]), Access::Granted);
        assert_eq!(asked(&Method::POST, write, &[]), Access::Granted);
        assert_eq!(
            asked(&Method::POST, ended, &[]),
            Access::Refused("signature is already expired")
        );
        // Each signs one operation, path, user and expiry.
        for (method, uri) in [
            (Method::POST, read.to_owned()),
            (Method::GET, write.to_owned()),
            (Method::GET, read.replace("a+b", "c")),
            (Method::GET, read.replace("=user", "=root")),
            (Method::POST, write.replace("0060", "0061")),
            (Method::POST, write.replace("1800000060", "never")),
            (Method::GET, read.replace("/files", "/metrics")),
        ] {
            assert!(refused(asked(&method, &uri, &[])), "{method} {uri}");
        }
        // A wrong token beside a signature is still wrong.
        assert!(refused(asked(
            &Method::GET,
            read,
            &[("x-access-token", "wrong")]
        )));
    }
}
