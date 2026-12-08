//! Verification of the Ed25519 signature on control requests.
//!
//! NATS subject permissions decide who may publish to this agent's control
//! subjects. When the control plane hands the agent verification keys (over
//! HTTPS, in its enrollment or renewed credentials), the agent also requires
//! each control request to carry a signature from one of those keys, so only
//! the components holding the control signing key can make it act.
//!
//! The signed message is the domain `opengeni-control-request/v1`, a newline,
//! the exact subject the request arrived on, a newline, then the request bytes.
//! Binding the subject keeps a signature from being reused for another agent,
//! connection or delivery. The control plane's side is
//! `packages/events/src/control-signature.ts`.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use ed25519_dalek::{Signature, Verifier as _, VerifyingKey};

/// The NATS header carrying the signature (base64url, no padding).
pub(crate) const CONTROL_SIGNATURE_HEADER: &str = "Opengeni-Control-Signature";

const SIGNATURE_DOMAIN: &[u8] = b"opengeni-control-request/v1\n";

/// The bytes a control signature covers.
fn signed_message(subject: &str, payload: &[u8]) -> Vec<u8> {
    let mut message =
        Vec::with_capacity(SIGNATURE_DOMAIN.len() + subject.len() + 1 + payload.len());
    message.extend_from_slice(SIGNATURE_DOMAIN);
    message.extend_from_slice(subject.as_bytes());
    message.push(b'\n');
    message.extend_from_slice(payload);
    message
}

fn decode_key(key: &str) -> Option<VerifyingKey> {
    let bytes: [u8; 32] = URL_SAFE_NO_PAD
        .decode(key.trim().trim_end_matches('='))
        .ok()?
        .try_into()
        .ok()?;
    VerifyingKey::from_bytes(&bytes).ok()
}

/// Whether a control request may be served under `keys`. With no keys the
/// deployment does not sign and every request passes; otherwise the request
/// must carry a signature over `subject` and `payload` from one of the keys.
pub(crate) fn request_is_authorized(
    keys: &[String],
    subject: &str,
    headers: Option<&async_nats::HeaderMap>,
    payload: &[u8],
) -> bool {
    if keys.is_empty() {
        return true;
    }
    let Some(signature) = headers
        .and_then(|headers| headers.get(CONTROL_SIGNATURE_HEADER))
        .and_then(|value| URL_SAFE_NO_PAD.decode(value.as_str().trim()).ok())
        .and_then(|bytes| Signature::from_slice(&bytes).ok())
    else {
        return false;
    };
    let message = signed_message(subject, payload);
    keys.iter()
        .filter_map(|key| decode_key(key))
        .any(|key| key.verify(&message, &signature).is_ok())
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    const SUBJECT: &str = "agent.ws.agent.connection.instance.rpc";

    fn key_pair(seed: u8) -> (SigningKey, String) {
        let signing = SigningKey::from_bytes(&[seed; 32]);
        let public = URL_SAFE_NO_PAD.encode(signing.verifying_key().to_bytes());
        (signing, public)
    }

    fn signed(signing: &SigningKey, subject: &str, payload: &[u8]) -> async_nats::HeaderMap {
        let signature = signing.sign(&signed_message(subject, payload));
        let mut headers = async_nats::HeaderMap::new();
        headers.insert(
            CONTROL_SIGNATURE_HEADER,
            URL_SAFE_NO_PAD.encode(signature.to_bytes()).as_str(),
        );
        headers
    }

    #[test]
    fn no_keys_means_signatures_are_not_required() {
        assert!(request_is_authorized(&[], SUBJECT, None, b"request"));
    }

    #[test]
    fn a_signature_from_a_listed_key_is_accepted() {
        let (signing, public) = key_pair(7);
        let (_, other) = key_pair(8);
        let headers = signed(&signing, SUBJECT, b"request");
        assert!(request_is_authorized(
            &[other, public],
            SUBJECT,
            Some(&headers),
            b"request"
        ));
    }

    #[test]
    fn missing_malformed_or_foreign_signatures_are_refused() {
        let (signing, public) = key_pair(7);
        let (foreign, _) = key_pair(9);
        let keys = [public];
        assert!(!request_is_authorized(&keys, SUBJECT, None, b"request"));
        let mut garbage = async_nats::HeaderMap::new();
        garbage.insert(CONTROL_SIGNATURE_HEADER, "not-a-signature");
        assert!(!request_is_authorized(
            &keys,
            SUBJECT,
            Some(&garbage),
            b"request"
        ));
        let headers = signed(&foreign, SUBJECT, b"request");
        assert!(!request_is_authorized(
            &keys,
            SUBJECT,
            Some(&headers),
            b"request"
        ));
        // A valid signature does not carry over to other bytes or another subject.
        let headers = signed(&signing, SUBJECT, b"request");
        assert!(!request_is_authorized(
            &keys,
            SUBJECT,
            Some(&headers),
            b"other"
        ));
        assert!(!request_is_authorized(
            &keys,
            "agent.ws.other.connection.instance.rpc",
            Some(&headers),
            b"request"
        ));
    }

    #[test]
    fn matches_the_control_plane_signature_format() {
        // The key and signature packages/events/src/control-signature.ts
        // produces for the Ed25519 seed [1; 32], this subject and payload
        // (control-signature.test.ts pins the same values).
        let public = "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w".to_string();
        assert_eq!(
            URL_SAFE_NO_PAD.encode(SigningKey::from_bytes(&[1; 32]).verifying_key().to_bytes()),
            public
        );
        let mut headers = async_nats::HeaderMap::new();
        headers.insert(
            CONTROL_SIGNATURE_HEADER,
            "qGrrflURVtBHiHv62wcZis9m2087D-Q1jV0t0c79BmwGGp7K_NRcS7cnV935xes_IhPAMKQGeO6WX0hh89PcDA",
        );
        assert!(request_is_authorized(
            &[public],
            SUBJECT,
            Some(&headers),
            b"\x0a\x03abc"
        ));
    }
}
