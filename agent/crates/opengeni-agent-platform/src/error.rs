//! Typed platform errors and their mapping to the wire [`AgentError`].
//!
//! Every fallible [`Platform`](crate::Platform) method returns a
//! [`PlatformError`]. The error carries enough structure that the agent's RPC
//! dispatch can translate it into a proto [`AgentError`] with a stable
//! [`ErrorCode`] (so the control plane can decide whether to pause-and-retry a
//! reconnect blip versus surface a hard failure). The mapping lives here, beside
//! the error definition, so the two never drift.

use std::collections::BTreeMap;

use opengeni_agent_proto::v1::{AgentError, ErrorCode};
use thiserror::Error;

/// The `detail` key an [`ErrorCode::Unsupported`] error uses to say why, when
/// the control plane may word that reason itself. Its values are fixed codes,
/// such as [`UNSUPPORTED_PLATFORM`]; the free-form message never is one.
pub const UNSUPPORTED_DETAIL_KEY: &str = "unsupported";

/// [`UNSUPPORTED_DETAIL_KEY`]'s value for [`PlatformError::UnsupportedPlatform`].
pub const UNSUPPORTED_PLATFORM: &str = "platform";

/// A typed error raised by a [`Platform`](crate::Platform) operation.
///
/// Variants map 1:1 onto the proto [`ErrorCode`] discriminants via
/// [`PlatformError::to_agent_error`]. Free-form OS detail (an errno, a non-zero
/// exit code, a path) rides the `detail` map for logs without bloating the
/// human-facing message.
#[derive(Debug, Error)]
pub enum PlatformError {
    /// The operation is not implemented on this platform (e.g. desktop capture on
    /// a headless host) or is reserved for a later milestone (terminal/desktop
    /// streams are the M8 seam). Maps to [`ErrorCode::Unsupported`].
    #[error("unsupported operation: {0}")]
    Unsupported(String),

    /// This computer's system cannot run the operation at all, and neither a
    /// retry nor updating or reinstalling the agent changes that (for example
    /// a Linux without the system loader the browser controller needs). Maps
    /// to [`ErrorCode::Unsupported`], with [`UNSUPPORTED_DETAIL_KEY`] set to
    /// [`UNSUPPORTED_PLATFORM`] so the control plane can tell it apart from a
    /// missing or outdated component.
    #[error("unsupported operation: {0}")]
    UnsupportedPlatform(String),

    /// The referenced path / ref / target does not exist. Maps to
    /// [`ErrorCode::NotFound`].
    #[error("not found: {0}")]
    NotFound(String),

    /// The operation was rejected because a required consent grant (whole-machine
    /// or screen-control) was not given at enrollment. Maps to
    /// [`ErrorCode::ConsentRequired`].
    #[error("consent required: {0}")]
    ConsentRequired(String),

    /// The operation exceeded its wall-clock budget. Maps to
    /// [`ErrorCode::Timeout`].
    #[error("timed out: {0}")]
    Timeout(String),

    /// An OS-level failure (a syscall, spawning a child, an IO error). Carries an
    /// optional errno-style code in `detail`. Maps to [`ErrorCode::Os`].
    #[error("os error: {message}")]
    Os {
        /// Human-facing summary.
        message: String,
        /// Structured detail (e.g. `errno`, `path`) surfaced in logs only.
        detail: BTreeMap<String, String>,
    },

    /// The request's `run_as` names no account in the password database. Maps
    /// to [`ErrorCode::RunAsUnknownUser`].
    #[error("run_as names no local user: {0}")]
    RunAsUnknownUser(String),

    /// A stream producer or relay channel could not be established. Unlike a
    /// generic OS failure, this preserves whether the stream layer knows a
    /// fresh channel may be retried safely. Maps to [`ErrorCode::Stream`].
    #[error("stream error: {message}")]
    Stream {
        /// Bounded operator-facing summary. Public API adapters must still
        /// project this through their secret-safe error vocabulary.
        message: String,
        /// True only for transport-class stream failures; protocol and rejected
        /// opens are deterministic for the current request.
        retryable: bool,
    },
}

impl PlatformError {
    /// Constructs an [`PlatformError::Os`] from a message with no extra detail.
    #[must_use]
    pub fn os(message: impl Into<String>) -> Self {
        Self::Os {
            message: message.into(),
            detail: BTreeMap::new(),
        }
    }

    /// Constructs a typed stream-plane failure without collapsing it into the
    /// OS bucket. The caller supplies the stream layer's retryability ruling.
    #[must_use]
    pub fn stream(message: impl Into<String>, retryable: bool) -> Self {
        Self::Stream {
            message: message.into(),
            retryable,
        }
    }

    /// Constructs an [`PlatformError::Os`] from an [`std::io::Error`], folding the
    /// raw OS error code (errno) and a contextual label into `detail`. A
    /// not-found IO error is promoted to [`PlatformError::NotFound`] so the
    /// control plane sees the precise [`ErrorCode::NotFound`].
    #[must_use]
    pub fn from_io(context: &str, err: &std::io::Error) -> Self {
        if err.kind() == std::io::ErrorKind::NotFound {
            return Self::NotFound(format!("{context}: {err}"));
        }
        let mut detail = BTreeMap::new();
        detail.insert("context".to_string(), context.to_string());
        if let Some(code) = err.raw_os_error() {
            detail.insert("errno".to_string(), code.to_string());
        }
        Self::Os {
            message: format!("{context}: {err}"),
            detail,
        }
    }

    /// The stable [`ErrorCode`] this error maps to on the wire.
    #[must_use]
    pub fn code(&self) -> ErrorCode {
        match self {
            Self::Unsupported(_) | Self::UnsupportedPlatform(_) => ErrorCode::Unsupported,
            Self::NotFound(_) => ErrorCode::NotFound,
            Self::ConsentRequired(_) => ErrorCode::ConsentRequired,
            Self::Timeout(_) => ErrorCode::Timeout,
            Self::Os { .. } => ErrorCode::Os,
            Self::Stream { .. } => ErrorCode::Stream,
            Self::RunAsUnknownUser(_) => ErrorCode::RunAsUnknownUser,
        }
    }

    /// Whether the control plane should treat this as retryable. Platform errors
    /// are deterministic OS-level failures (a missing path, a non-zero exit, a
    /// consent gap) — retrying does not help, so they are not retryable. Transient
    /// retryable conditions (a reconnect blip, an offline agent) are synthesized
    /// by the transport layer, not here.
    #[must_use]
    pub fn retryable(&self) -> bool {
        matches!(self, Self::Timeout(_))
            || matches!(
                self,
                Self::Stream {
                    retryable: true,
                    ..
                }
            )
    }

    /// Renders this error into the proto [`AgentError`] carried on a
    /// [`ControlResponse`](opengeni_agent_proto::v1::ControlResponse).
    #[must_use]
    pub fn to_agent_error(&self) -> AgentError {
        let detail = match self {
            Self::Os { detail, .. } => detail.iter().map(|(k, v)| (k.clone(), v.clone())).collect(),
            Self::UnsupportedPlatform(_) => std::collections::HashMap::from([(
                UNSUPPORTED_DETAIL_KEY.to_string(),
                UNSUPPORTED_PLATFORM.to_string(),
            )]),
            _ => std::collections::HashMap::new(),
        };
        AgentError {
            code: self.code() as i32,
            message: self.to_string(),
            retryable: self.retryable(),
            detail,
        }
    }
}

/// A convenience result alias for [`Platform`](crate::Platform) operations.
pub type PlatformResult<T> = Result<T, PlatformError>;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn io_not_found_promotes_to_not_found() {
        let io = std::io::Error::new(std::io::ErrorKind::NotFound, "no such file");
        let err = PlatformError::from_io("stat /missing", &io);
        assert!(matches!(err, PlatformError::NotFound(_)));
        assert_eq!(err.code(), ErrorCode::NotFound);
    }

    #[test]
    fn io_other_carries_errno_detail() {
        let io = std::io::Error::from_raw_os_error(13); // EACCES
        let err = PlatformError::from_io("open /root/secret", &io);
        let proto = err.to_agent_error();
        assert_eq!(proto.code, ErrorCode::Os as i32);
        assert_eq!(proto.detail.get("errno"), Some(&"13".to_string()));
        assert!(!proto.retryable);
    }

    #[test]
    fn timeout_is_retryable() {
        let err = PlatformError::Timeout("exec exceeded 5000ms".to_string());
        assert!(err.retryable());
        assert_eq!(err.code(), ErrorCode::Timeout);
        assert!(err.to_agent_error().retryable);
    }

    #[test]
    fn consent_maps_to_consent_required() {
        let err = PlatformError::ConsentRequired("screen-control".to_string());
        assert_eq!(err.to_agent_error().code, ErrorCode::ConsentRequired as i32);
    }

    #[test]
    fn an_unsupported_platform_is_unsupported_with_its_fixed_detail_code() {
        let err = PlatformError::UnsupportedPlatform("no loader here".to_string());
        let proto = err.to_agent_error();
        assert_eq!(proto.code, ErrorCode::Unsupported as i32);
        assert_eq!(proto.message, "unsupported operation: no loader here");
        assert!(!proto.retryable);
        assert_eq!(
            proto.detail,
            std::collections::HashMap::from([(
                UNSUPPORTED_DETAIL_KEY.to_string(),
                UNSUPPORTED_PLATFORM.to_string()
            )])
        );
        // Any other unsupported operation carries no such code.
        let other = PlatformError::Unsupported("no relay".to_string()).to_agent_error();
        assert_eq!(other.code, ErrorCode::Unsupported as i32);
        assert!(other.detail.is_empty());
    }

    #[test]
    fn stream_preserves_its_code_and_retryability() {
        let transport = PlatformError::stream("relay transport dropped", true);
        let protocol = PlatformError::stream("frame source rejected", false);
        assert_eq!(transport.code(), ErrorCode::Stream);
        assert!(transport.to_agent_error().retryable);
        assert_eq!(protocol.to_agent_error().code, ErrorCode::Stream as i32);
        assert!(!protocol.retryable());
    }
}
