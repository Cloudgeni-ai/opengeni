//! Bounded byte ABI for the native structured-document kernel.
//!
//! These envelopes are modality-specific and deliberately do not alter the
//! frozen spreadsheet OGAKC/OGAKQ or collaboration OGATX/OGACO bytes.

mod commands;
mod queries;
mod wire;

use opengeni_artifact_kernel::document::{
    decode_document_snapshot, encode_document_snapshot, Document, DocumentBatchError,
    DocumentBatchReceipt, DocumentError, DocumentId, DocumentQueryError,
};
use sha2::{Digest, Sha256};

pub use self::commands::{decode_document_command_batch, encode_document_command_batch};
use self::commands::{decode_document_command_batch_with_limit, document_dynamic_growth_bound};
pub use self::queries::{
    decode_document_query, decode_document_query_response, encode_document_query,
    encode_document_query_response,
};
use self::wire::{decode_envelope, encode_envelope, Decoder, Encoder};
use super::{decode_namespace, validate_limits, BindingError, BindingLimits, NATIVE_LIMITS};

pub const DOCUMENT_COMMAND_VERSION: u16 = 1;
pub const DOCUMENT_QUERY_VERSION: u16 = 1;
pub const DOCUMENT_QUERY_RESPONSE_VERSION: u16 = 1;
pub const DOCUMENT_RECEIPT_VERSION: u16 = 1;
pub const MAX_DOCUMENT_COMMANDS: usize = 4_096;
pub const MAX_DOCUMENT_COMMAND_STRING_BYTES: usize = 40 * 1024 * 1024;
pub const MAX_DOCUMENT_QUERY_BYTES: usize = 256;
pub const MAX_DOCUMENT_QUERY_RESPONSE_BYTES: usize = 8 * 1024 * 1024;

const COMMAND_MAGIC: [u8; 8] = *b"OGADC001";
const QUERY_MAGIC: [u8; 8] = *b"OGADQ001";
const QUERY_RESPONSE_MAGIC: [u8; 8] = *b"OGADP001";
const RECEIPT_MAGIC: [u8; 8] = *b"OGADR001";
const HEADER_BYTES: usize = 8 + 2 + 2 + 4 + 8;
const CHECKSUM_BYTES: usize = 8;
const QUERY_RESPONSE_EXTENSION_MARKER: u8 = 0xff;
const PAGE_EXTRAS_EXTENSION_VERSION: u8 = 1;
const MAX_CREATED_IDS_PER_COMMAND: usize = 7;
const ENCODED_DOCUMENT_ID_BYTES: usize = 17;
const MAX_DOCUMENT_RECEIPT_BYTES: usize = HEADER_BYTES
    + 8
    + 4
    + 4
    + MAX_DOCUMENT_COMMANDS * MAX_CREATED_IDS_PER_COMMAND * ENCODED_DOCUMENT_ID_BYTES
    + CHECKSUM_BYTES;

pub fn create_document(namespace_envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
    create_document_with_limits(namespace_envelope, NATIVE_LIMITS)
}

pub fn create_document_with_limits(
    namespace_envelope: &[u8],
    limits: BindingLimits,
) -> Result<Vec<u8>, BindingError> {
    DocumentBindingSession::create_with_limits(namespace_envelope, limits)?.snapshot()
}

pub fn apply_document_commands(
    snapshot: &[u8],
    command_envelope: &[u8],
) -> Result<Vec<u8>, BindingError> {
    apply_document_commands_with_limits(snapshot, command_envelope, NATIVE_LIMITS)
}

pub fn apply_document_commands_with_limits(
    snapshot: &[u8],
    command_envelope: &[u8],
    limits: BindingLimits,
) -> Result<Vec<u8>, BindingError> {
    let mut session = DocumentBindingSession::open_with_limits(snapshot, limits)?;
    session.apply_commands(command_envelope)?;
    session.snapshot()
}

pub fn canonicalize_document_snapshot(snapshot: &[u8]) -> Result<Vec<u8>, BindingError> {
    canonicalize_document_snapshot_with_limits(snapshot, NATIVE_LIMITS)
}

pub fn canonicalize_document_snapshot_with_limits(
    snapshot: &[u8],
    limits: BindingLimits,
) -> Result<Vec<u8>, BindingError> {
    DocumentBindingSession::open_with_limits(snapshot, limits)?.snapshot()
}

pub fn query_document(snapshot: &[u8], query_envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
    query_document_with_limits(snapshot, query_envelope, NATIVE_LIMITS)
}

pub fn query_document_with_limits(
    snapshot: &[u8],
    query_envelope: &[u8],
    limits: BindingLimits,
) -> Result<Vec<u8>, BindingError> {
    DocumentBindingSession::open_with_limits(snapshot, limits)?.query(query_envelope)
}

#[derive(Clone, Debug)]
pub struct DocumentBindingSession {
    document: Option<Document>,
    snapshot_size_upper_bound: usize,
    limits: BindingLimits,
}

impl DocumentBindingSession {
    pub fn create(namespace_envelope: &[u8]) -> Result<Self, BindingError> {
        Self::create_with_limits(namespace_envelope, NATIVE_LIMITS)
    }

    pub fn create_with_limits(
        namespace_envelope: &[u8],
        limits: BindingLimits,
    ) -> Result<Self, BindingError> {
        validate_limits(limits)?;
        let namespace = decode_namespace(namespace_envelope)?;
        let document = Document::new(namespace).map_err(map_document_error)?;
        let size = encode_document_snapshot(&document)
            .map_err(map_document_error)?
            .len();
        check_snapshot_bound(size, limits)?;
        Ok(Self {
            document: Some(document),
            snapshot_size_upper_bound: size,
            limits,
        })
    }

    pub fn open(snapshot: &[u8]) -> Result<Self, BindingError> {
        Self::open_with_limits(snapshot, NATIVE_LIMITS)
    }

    pub fn open_with_limits(snapshot: &[u8], limits: BindingLimits) -> Result<Self, BindingError> {
        validate_limits(limits)?;
        check_snapshot_bound(snapshot.len(), limits)?;
        let document = decode_document_snapshot(snapshot).map_err(map_document_error)?;
        Ok(Self {
            document: Some(document),
            snapshot_size_upper_bound: snapshot.len(),
            limits,
        })
    }

    pub fn apply_commands(&mut self, envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
        self.ensure_open()?;
        if envelope.len() > self.limits.max_command_bytes {
            return Err(BindingError::Limit("document command envelope"));
        }
        let batch =
            decode_document_command_batch_with_limit(envelope, self.limits.max_command_bytes)?;
        let dynamic_growth = document_dynamic_growth_bound(
            self.document.as_ref().ok_or(BindingError::Closed)?,
            &batch,
        )?;
        let growth_bound = envelope
            .len()
            .checked_mul(2)
            .and_then(|value| value.checked_add(batch.commands().len().saturating_mul(64)))
            .and_then(|value| value.checked_add(dynamic_growth))
            .ok_or(BindingError::Limit("document snapshot growth"))?;
        if self
            .snapshot_size_upper_bound
            .checked_add(growth_bound)
            .is_none_or(|size| size > self.limits.max_snapshot_bytes)
        {
            self.snapshot_size_upper_bound = self.snapshot()?.len();
        }
        let needs_probe = self
            .snapshot_size_upper_bound
            .checked_add(growth_bound)
            .is_none_or(|size| size > self.limits.max_snapshot_bytes);
        if needs_probe && !self.limits.allow_boundary_probe {
            return Err(BindingError::Limit("document snapshot growth"));
        }
        let transaction = self
            .document
            .as_mut()
            .ok_or(BindingError::Closed)?
            .begin_batch(&batch)
            .map_err(map_document_batch_error)?;
        let exact_snapshot_size = if needs_probe {
            let snapshot =
                encode_document_snapshot(transaction.document()).map_err(map_document_error)?;
            check_snapshot_bound(snapshot.len(), self.limits)?;
            Some(snapshot.len())
        } else {
            None
        };
        let encoded_receipt = encode_document_receipt(transaction.receipt())?;
        transaction.commit();
        if let Some(exact_snapshot_size) = exact_snapshot_size {
            self.snapshot_size_upper_bound = exact_snapshot_size;
        } else {
            self.snapshot_size_upper_bound = self
                .snapshot_size_upper_bound
                .checked_add(growth_bound)
                .ok_or(BindingError::Limit("document snapshot growth"))?;
        }
        Ok(encoded_receipt)
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, BindingError> {
        let snapshot =
            encode_document_snapshot(self.document.as_ref().ok_or(BindingError::Closed)?)
                .map_err(map_document_error)?;
        check_snapshot_bound(snapshot.len(), self.limits)?;
        Ok(snapshot)
    }

    pub fn revision(&self) -> Result<u64, BindingError> {
        Ok(self
            .document
            .as_ref()
            .ok_or(BindingError::Closed)?
            .revision())
    }

    pub fn query(&self, envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
        self.ensure_open()?;
        if envelope.len() > self.limits.max_command_bytes.min(MAX_DOCUMENT_QUERY_BYTES) {
            return Err(BindingError::Limit("document query envelope"));
        }
        let query = decode_document_query(envelope)?;
        let projection = self
            .document
            .as_ref()
            .ok_or(BindingError::Closed)?
            .query(query)
            .map_err(map_document_query_error)?;
        encode_document_query_response(&projection)
    }

    pub fn fork(&self) -> Result<Self, BindingError> {
        Ok(Self {
            document: Some(self.document.as_ref().ok_or(BindingError::Closed)?.clone()),
            snapshot_size_upper_bound: self.snapshot_size_upper_bound,
            limits: self.limits,
        })
    }

    pub fn state_hash(&self) -> Result<String, BindingError> {
        let digest = Sha256::digest(self.snapshot()?);
        Ok(format!("sha256:{digest:x}"))
    }

    pub fn close(&mut self) {
        self.document = None;
        self.snapshot_size_upper_bound = 0;
    }

    #[must_use]
    pub const fn is_closed(&self) -> bool {
        self.document.is_none()
    }

    fn ensure_open(&self) -> Result<(), BindingError> {
        if self.is_closed() {
            Err(BindingError::Closed)
        } else {
            Ok(())
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DocumentBindingReceipt {
    pub revision: u64,
    pub command_count: u32,
    pub created_ids: Vec<DocumentId>,
}

pub fn decode_document_receipt(bytes: &[u8]) -> Result<DocumentBindingReceipt, BindingError> {
    let (count, payload) = decode_envelope(
        bytes,
        RECEIPT_MAGIC,
        DOCUMENT_RECEIPT_VERSION,
        MAX_DOCUMENT_RECEIPT_BYTES,
        MAX_DOCUMENT_COMMANDS,
    )?;
    let mut decoder = Decoder::new(payload);
    let revision = decoder.u64()?;
    if revision > opengeni_artifact_kernel::document::MAX_DOCUMENT_REVISION {
        return Err(BindingError::NonCanonical(
            "document receipt revision exceeds the JavaScript-safe bound",
        ));
    }
    let command_count = decoder.u32()?;
    if usize::try_from(command_count).map_err(|_| BindingError::Limit("document command count"))?
        != count
    {
        return Err(BindingError::NonCanonical(
            "document receipt command count mismatch",
        ));
    }
    let created_count = decoder.count(MAX_DOCUMENT_COMMANDS.saturating_mul(7))?;
    if created_count > count.saturating_mul(MAX_CREATED_IDS_PER_COMMAND) {
        return Err(BindingError::NonCanonical(
            "document receipt contains too many created ids",
        ));
    }
    let mut created_ids = Vec::new();
    created_ids
        .try_reserve_exact(created_count)
        .map_err(|_| BindingError::Limit("document receipt ids"))?;
    for _ in 0..created_count {
        created_ids.push(decoder.document_id()?);
    }
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(DocumentBindingReceipt {
        revision,
        command_count,
        created_ids,
    })
}

fn encode_document_receipt(receipt: &DocumentBatchReceipt) -> Result<Vec<u8>, BindingError> {
    if receipt.command_count > MAX_DOCUMENT_COMMANDS
        || receipt.created_ids.len()
            > MAX_DOCUMENT_COMMANDS.saturating_mul(MAX_CREATED_IDS_PER_COMMAND)
    {
        return Err(BindingError::Limit("document receipt"));
    }
    let mut payload = Encoder::new(MAX_DOCUMENT_RECEIPT_BYTES - HEADER_BYTES - CHECKSUM_BYTES);
    payload.u64(receipt.revision)?;
    payload.u32(
        u32::try_from(receipt.command_count)
            .map_err(|_| BindingError::Limit("document command count"))?,
    )?;
    payload.count(receipt.created_ids.len())?;
    for id in &receipt.created_ids {
        payload.document_id(*id)?;
    }
    encode_envelope(
        RECEIPT_MAGIC,
        DOCUMENT_RECEIPT_VERSION,
        receipt.command_count,
        payload.finish(),
        MAX_DOCUMENT_RECEIPT_BYTES,
    )
}

fn check_snapshot_bound(size: usize, limits: BindingLimits) -> Result<(), BindingError> {
    if size > limits.max_snapshot_bytes {
        Err(BindingError::Limit("document snapshot envelope"))
    } else {
        Ok(())
    }
}

fn map_document_error(error: DocumentError) -> BindingError {
    BindingError::Kernel(format!("document: {error}"))
}

fn map_document_batch_error(error: DocumentBatchError) -> BindingError {
    BindingError::Kernel(format!("document batch: {error}"))
}

fn map_document_query_error(error: DocumentQueryError) -> BindingError {
    let message = match error {
        DocumentQueryError::InvalidLimits => "invalid document query limits",
        DocumentQueryError::UnknownSection(_) => "document query references an unknown section",
        DocumentQueryError::CursorOutOfBounds => "document query cursor is out of bounds",
        DocumentQueryError::FirstItemExceedsLimits => {
            "first complete document query item exceeds limits"
        }
        DocumentQueryError::InconsistentModel => "document query found inconsistent model state",
    };
    BindingError::InvalidQuery(message)
}

#[cfg(test)]
mod tests;
