//! Isolated bounded byte ABI for the native presentation kernel.
//!
//! `OGAPC001` contains pure presentation commands only. Artifact identity,
//! actor identity, transaction identity, and causality remain exclusively in
//! the outer collaboration protocol.

mod queries;
mod responses;
mod wire;

use opengeni_artifact_kernel::presentation::{
    decode_presentation_snapshot, encode_presentation_snapshot, presentation_state_hash,
    Presentation, PresentationBatch, PresentationBatchError, PresentationError, SlideSize,
};

pub use self::queries::{
    encode_presentation_editor_slide_query, encode_presentation_hit_test_query,
    encode_presentation_metadata_query, encode_presentation_slide_catalog_query,
    encode_presentation_viewport_query, encode_resolved_slide_query, PresentationEditorSlideQuery,
    PresentationHitTestQuery, PresentationMetadataQuery, PresentationQueryKind,
    PresentationSlideCatalogQuery, PresentationViewportQuery, ResolvedSlideQuery,
};
use self::responses::query_presentation;
pub use self::responses::{
    decode_presentation_query_response, PresentationEditorSceneNode,
    PresentationEditorSlideResponse, PresentationMetadataResponse, PresentationQueryResponse,
    PresentationSlideCatalogItem, PresentationSlideCatalogResponse, PresentationSlideLayoutFacts,
    ResolvedSlideResponse,
};
use self::wire::{WireDecoder, WireEncoder};
use super::{
    checksum, decode_namespace, read_u16, read_u32, read_u64, validate_limits, BindingError,
    BindingLimits, NATIVE_LIMITS,
};

pub const PRESENTATION_COMMAND_VERSION: u16 = 1;
pub const PRESENTATION_QUERY_VERSION: u16 = 1;
pub const PRESENTATION_RESPONSE_VERSION: u16 = 1;
pub const MAX_PRESENTATION_COMMAND_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_PRESENTATION_COMMANDS: usize = 10_000;
pub const MAX_PRESENTATION_QUERY_BYTES: usize = 96;
pub const MAX_PRESENTATION_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_PRESENTATION_QUERY_TEXT_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_PRESENTATION_SLIDES: usize = 10_000;

const COMMAND_MAGIC: [u8; 8] = *b"OGAPC001";
const RECEIPT_MAGIC: [u8; 8] = *b"OGAPR001";
const QUERY_MAGIC: [u8; 8] = *b"OGAPQ001";
const RESPONSE_MAGIC: [u8; 8] = *b"OGAPV001";
const COMMAND_HEADER_BYTES: usize = 8 + 2 + 2 + 4 + 8;
const QUERY_HEADER_BYTES: usize = 8 + 2 + 2 + 1 + 3 + 4 + 4 + 4;
const RESPONSE_HEADER_BYTES: usize = 8 + 2 + 2 + 1 + 3 + 8 + 4 + 4;
const CHECKSUM_BYTES: usize = 8;
const RESPONSE_FLAG_TRUNCATED: u16 = 1;

#[derive(Debug)]
pub struct PresentationBindingSession {
    presentation: Option<Presentation>,
    snapshot_size_upper_bound: usize,
    limits: BindingLimits,
}

impl PresentationBindingSession {
    pub fn create(namespace_envelope: &[u8]) -> Result<Self, BindingError> {
        Self::create_with_limits(namespace_envelope, NATIVE_LIMITS)
    }

    pub fn create_with_limits(
        namespace_envelope: &[u8],
        limits: BindingLimits,
    ) -> Result<Self, BindingError> {
        validate_limits(limits)?;
        let namespace = decode_namespace(namespace_envelope)?;
        let presentation = Presentation::new(namespace, SlideSize::widescreen())
            .map_err(map_presentation_error)?;
        let snapshot_size_upper_bound = encode_presentation_snapshot(&presentation)
            .map_err(map_presentation_error)?
            .len();
        if snapshot_size_upper_bound > limits.max_snapshot_bytes {
            return Err(BindingError::Limit("presentation snapshot"));
        }
        Ok(Self {
            presentation: Some(presentation),
            snapshot_size_upper_bound,
            limits,
        })
    }

    pub fn open(snapshot: &[u8]) -> Result<Self, BindingError> {
        Self::open_with_limits(snapshot, NATIVE_LIMITS)
    }

    pub fn open_with_limits(snapshot: &[u8], limits: BindingLimits) -> Result<Self, BindingError> {
        validate_limits(limits)?;
        if snapshot.len() > limits.max_snapshot_bytes {
            return Err(BindingError::Limit("presentation snapshot"));
        }
        let presentation =
            decode_presentation_snapshot(snapshot).map_err(map_presentation_error)?;
        Ok(Self {
            presentation: Some(presentation),
            snapshot_size_upper_bound: snapshot.len(),
            limits,
        })
    }

    pub fn apply_commands(&mut self, command_envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
        self.ensure_open()?;
        let command_limit = self
            .limits
            .max_command_bytes
            .min(MAX_PRESENTATION_COMMAND_BYTES);
        if command_envelope.len() > command_limit {
            return Err(BindingError::Limit("presentation command envelope"));
        }
        let batch = decode_presentation_command_batch_with_limit(command_envelope, command_limit)?;
        let growth_bound = command_envelope
            .len()
            .checked_mul(2)
            .and_then(|value| value.checked_add(batch.commands().len().saturating_mul(256)))
            .ok_or(BindingError::Limit("presentation snapshot growth"))?;
        let needs_boundary_probe = self
            .snapshot_size_upper_bound
            .checked_add(growth_bound)
            .is_none_or(|size| size > self.limits.max_snapshot_bytes);
        let receipt = if needs_boundary_probe {
            if !self.limits.allow_boundary_probe {
                return Err(BindingError::Limit("presentation snapshot growth"));
            }
            let transaction = self
                .presentation
                .as_mut()
                .ok_or(BindingError::Closed)?
                .begin_batch(&batch)
                .map_err(map_presentation_batch_error)?;
            let exact = encode_presentation_snapshot(transaction.presentation())
                .map_err(map_presentation_error)?;
            if exact.len() > self.limits.max_snapshot_bytes {
                return Err(BindingError::Limit("presentation snapshot"));
            }
            self.snapshot_size_upper_bound = exact.len();
            transaction.commit()
        } else {
            let receipt = self
                .presentation
                .as_mut()
                .ok_or(BindingError::Closed)?
                .apply_batch(&batch)
                .map_err(map_presentation_batch_error)?;
            self.snapshot_size_upper_bound = self
                .snapshot_size_upper_bound
                .checked_add(growth_bound)
                .ok_or(BindingError::Limit("presentation snapshot growth"))?;
            receipt
        };
        Ok(encode_presentation_receipt(
            receipt.revision,
            receipt.command_count,
        ))
    }

    pub fn snapshot(&self) -> Result<Vec<u8>, BindingError> {
        let snapshot =
            encode_presentation_snapshot(self.presentation.as_ref().ok_or(BindingError::Closed)?)
                .map_err(map_presentation_error)?;
        if snapshot.len() > self.limits.max_snapshot_bytes {
            return Err(BindingError::Limit("presentation snapshot"));
        }
        Ok(snapshot)
    }

    pub fn revision(&self) -> Result<u64, BindingError> {
        Ok(self
            .presentation
            .as_ref()
            .ok_or(BindingError::Closed)?
            .revision())
    }

    pub fn state_hash(&self) -> Result<String, BindingError> {
        let hash = presentation_state_hash(self.presentation.as_ref().ok_or(BindingError::Closed)?)
            .map_err(map_presentation_error)?;
        Ok(format_hash(hash))
    }

    pub fn query(&self, query_envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
        query_presentation(
            self.presentation.as_ref().ok_or(BindingError::Closed)?,
            query_envelope,
            self.limits
                .max_command_bytes
                .min(MAX_PRESENTATION_RESPONSE_BYTES),
        )
    }

    pub fn fork(&self) -> Result<Self, BindingError> {
        Ok(Self {
            presentation: Some(
                self.presentation
                    .as_ref()
                    .ok_or(BindingError::Closed)?
                    .clone(),
            ),
            snapshot_size_upper_bound: self.snapshot_size_upper_bound,
            limits: self.limits,
        })
    }

    pub fn close(&mut self) {
        self.presentation = None;
        self.snapshot_size_upper_bound = 0;
    }

    #[must_use]
    pub const fn is_closed(&self) -> bool {
        self.presentation.is_none()
    }

    fn ensure_open(&self) -> Result<(), BindingError> {
        if self.is_closed() {
            Err(BindingError::Closed)
        } else {
            Ok(())
        }
    }
}

pub fn create_presentation(namespace_envelope: &[u8]) -> Result<Vec<u8>, BindingError> {
    PresentationBindingSession::create(namespace_envelope)?.snapshot()
}

pub fn canonicalize_presentation_snapshot(snapshot: &[u8]) -> Result<Vec<u8>, BindingError> {
    PresentationBindingSession::open(snapshot)?.snapshot()
}

pub fn apply_presentation_commands(
    snapshot: &[u8],
    command_envelope: &[u8],
) -> Result<Vec<u8>, BindingError> {
    let mut session = PresentationBindingSession::open(snapshot)?;
    session.apply_commands(command_envelope)?;
    session.snapshot()
}

pub fn query_presentation_snapshot(
    snapshot: &[u8],
    query_envelope: &[u8],
) -> Result<Vec<u8>, BindingError> {
    PresentationBindingSession::open(snapshot)?.query(query_envelope)
}

pub fn encode_presentation_command_batch(
    batch: &PresentationBatch,
) -> Result<Vec<u8>, BindingError> {
    encode_command_batch_with_limit(batch, MAX_PRESENTATION_COMMAND_BYTES)
}

pub fn decode_presentation_command_batch(bytes: &[u8]) -> Result<PresentationBatch, BindingError> {
    decode_presentation_command_batch_with_limit(bytes, MAX_PRESENTATION_COMMAND_BYTES)
}

fn encode_command_batch_with_limit(
    batch: &PresentationBatch,
    maximum: usize,
) -> Result<Vec<u8>, BindingError> {
    if batch.commands().len() > MAX_PRESENTATION_COMMANDS {
        return Err(BindingError::Limit("presentation command count"));
    }
    let mut encoder = WireEncoder::new(maximum - COMMAND_HEADER_BYTES - CHECKSUM_BYTES);
    for command in batch.commands() {
        encoder.command(command)?;
    }
    let payload = encoder.finish();
    let mut output = Vec::with_capacity(COMMAND_HEADER_BYTES + payload.len() + CHECKSUM_BYTES);
    output.extend_from_slice(&COMMAND_MAGIC);
    output.extend_from_slice(&PRESENTATION_COMMAND_VERSION.to_le_bytes());
    output.extend_from_slice(&0u16.to_le_bytes());
    output.extend_from_slice(
        &u32::try_from(batch.commands().len())
            .map_err(|_| BindingError::Limit("presentation command count"))?
            .to_le_bytes(),
    );
    output.extend_from_slice(
        &u64::try_from(payload.len())
            .map_err(|_| BindingError::Limit("presentation command payload"))?
            .to_le_bytes(),
    );
    output.extend_from_slice(&payload);
    output.extend_from_slice(&checksum(&output).to_le_bytes());
    if output.len() > maximum {
        return Err(BindingError::Limit("presentation command envelope"));
    }
    Ok(output)
}

fn decode_presentation_command_batch_with_limit(
    bytes: &[u8],
    maximum: usize,
) -> Result<PresentationBatch, BindingError> {
    let (command_count, payload) = decode_envelope(
        bytes,
        maximum,
        COMMAND_MAGIC,
        PRESENTATION_COMMAND_VERSION,
        "presentation command",
    )?;
    if command_count > MAX_PRESENTATION_COMMANDS {
        return Err(BindingError::Limit("presentation command count"));
    }
    let mut decoder = WireDecoder::new(payload);
    let mut commands = Vec::new();
    commands
        .try_reserve_exact(command_count)
        .map_err(|_| BindingError::Limit("presentation command count"))?;
    for _ in 0..command_count {
        commands.push(decoder.command()?);
    }
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(PresentationBatch::from_commands(commands))
}

fn decode_envelope<'a>(
    bytes: &'a [u8],
    maximum: usize,
    magic: [u8; 8],
    version: u16,
    label: &'static str,
) -> Result<(usize, &'a [u8]), BindingError> {
    if bytes.len() > maximum {
        return Err(BindingError::Limit(label));
    }
    if bytes.len() < COMMAND_HEADER_BYTES + CHECKSUM_BYTES {
        return Err(BindingError::Truncated);
    }
    if bytes[..8] != magic {
        return Err(BindingError::BadMagic(label));
    }
    let encoded_version = read_u16(&bytes[8..10])?;
    if encoded_version != version {
        return Err(BindingError::UnsupportedVersion(encoded_version));
    }
    if read_u16(&bytes[10..12])? != 0 {
        return Err(BindingError::NonCanonical(
            "reserved presentation header bits",
        ));
    }
    let count =
        usize::try_from(read_u32(&bytes[12..16])?).map_err(|_| BindingError::Limit(label))?;
    let payload_len =
        usize::try_from(read_u64(&bytes[16..24])?).map_err(|_| BindingError::Limit(label))?;
    let payload_end = COMMAND_HEADER_BYTES
        .checked_add(payload_len)
        .ok_or(BindingError::Limit(label))?;
    let expected = payload_end
        .checked_add(CHECKSUM_BYTES)
        .ok_or(BindingError::Limit(label))?;
    if bytes.len() != expected {
        return Err(if bytes.len() < expected {
            BindingError::Truncated
        } else {
            BindingError::TrailingBytes
        });
    }
    if checksum(&bytes[..payload_end]) != read_u64(&bytes[payload_end..])? {
        return Err(BindingError::ChecksumMismatch);
    }
    Ok((count, &bytes[COMMAND_HEADER_BYTES..payload_end]))
}

fn encode_presentation_receipt(revision: u64, command_count: usize) -> Vec<u8> {
    let mut output = Vec::with_capacity(32);
    output.extend_from_slice(&RECEIPT_MAGIC);
    output.extend_from_slice(&PRESENTATION_COMMAND_VERSION.to_le_bytes());
    output.extend_from_slice(&0u16.to_le_bytes());
    output.extend_from_slice(&revision.to_le_bytes());
    output.extend_from_slice(&(command_count as u32).to_le_bytes());
    output.extend_from_slice(&checksum(&output).to_le_bytes());
    output
}

pub fn decode_presentation_receipt(bytes: &[u8]) -> Result<(u64, u32), BindingError> {
    if bytes.len() != 32 {
        return Err(if bytes.len() < 32 {
            BindingError::Truncated
        } else {
            BindingError::TrailingBytes
        });
    }
    if bytes[..8] != RECEIPT_MAGIC {
        return Err(BindingError::BadMagic("presentation receipt"));
    }
    let version = read_u16(&bytes[8..10])?;
    if version != PRESENTATION_COMMAND_VERSION {
        return Err(BindingError::UnsupportedVersion(version));
    }
    if read_u16(&bytes[10..12])? != 0 {
        return Err(BindingError::NonCanonical(
            "reserved presentation receipt bits",
        ));
    }
    if checksum(&bytes[..24]) != read_u64(&bytes[24..32])? {
        return Err(BindingError::ChecksumMismatch);
    }
    Ok((read_u64(&bytes[12..20])?, read_u32(&bytes[20..24])?))
}

fn map_presentation_error(error: PresentationError) -> BindingError {
    BindingError::Presentation(error)
}

fn map_presentation_batch_error(error: PresentationBatchError) -> BindingError {
    BindingError::PresentationBatch(error)
}

fn format_hash(hash: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(71);
    output.push_str("sha256:");
    for byte in hash {
        output.push(char::from(HEX[(byte >> 4) as usize]));
        output.push(char::from(HEX[(byte & 0x0f) as usize]));
    }
    output
}

#[cfg(test)]
mod tests;
