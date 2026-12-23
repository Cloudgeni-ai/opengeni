//! The queries a presentation answers, and their byte envelopes.

use super::super::{checksum, read_u16, read_u32, read_u64, BindingError};
use opengeni_artifact_kernel::presentation::{Emu, Rect, SceneOwner, MAX_VIEWPORT_RESULTS};
use opengeni_artifact_kernel::StableId;

use super::responses::{validate_minimum_response_bytes, validate_response_bytes};
use super::wire::{WireDecoder, WireEncoder};
use super::{
    map_presentation_error, CHECKSUM_BYTES, MAX_PRESENTATION_QUERY_BYTES,
    MAX_PRESENTATION_QUERY_TEXT_BYTES, MAX_PRESENTATION_SLIDES, PRESENTATION_QUERY_VERSION,
    QUERY_HEADER_BYTES, QUERY_MAGIC,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
#[repr(u8)]
pub enum PresentationQueryKind {
    Viewport = 0,
    HitTest = 1,
    ResolvedSlide = 2,
    Metadata = 3,
    SlideCatalog = 4,
    EditorSlide = 5,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PresentationViewportQuery {
    pub owner: SceneOwner,
    pub viewport: Rect,
    pub max_nodes: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PresentationHitTestQuery {
    pub owner: SceneOwner,
    pub x: Emu,
    pub y: Emu,
    pub max_nodes: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ResolvedSlideQuery {
    pub slide_id: StableId,
    pub max_nodes: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PresentationMetadataQuery {
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PresentationSlideCatalogQuery {
    pub start_slide: u32,
    pub max_slides: u32,
    pub max_text_bytes: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PresentationEditorSlideQuery {
    pub slide_id: StableId,
    pub max_nodes: u32,
    pub max_text_bytes: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Copy, Debug)]
pub(super) enum PresentationQuery {
    Viewport(PresentationViewportQuery),
    HitTest(PresentationHitTestQuery),
    ResolvedSlide(ResolvedSlideQuery),
    Metadata(PresentationMetadataQuery),
    SlideCatalog(PresentationSlideCatalogQuery),
    EditorSlide(PresentationEditorSlideQuery),
}

pub fn encode_presentation_viewport_query(
    query: PresentationViewportQuery,
) -> Result<Vec<u8>, BindingError> {
    validate_query_limits(query.max_nodes, query.max_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 17 + 32)?;
    let mut payload = WireEncoder::new(MAX_PRESENTATION_QUERY_BYTES);
    payload.owner(query.owner)?;
    payload.rect(query.viewport)?;
    encode_query_envelope(
        PresentationQueryKind::Viewport,
        query.max_nodes,
        query.max_bytes,
        &payload.finish(),
    )
}

pub fn encode_presentation_hit_test_query(
    query: PresentationHitTestQuery,
) -> Result<Vec<u8>, BindingError> {
    validate_query_limits(query.max_nodes, query.max_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 17 + 32)?;
    let mut payload = WireEncoder::new(MAX_PRESENTATION_QUERY_BYTES);
    payload.owner(query.owner)?;
    payload.i64(query.x.raw())?;
    payload.i64(query.y.raw())?;
    encode_query_envelope(
        PresentationQueryKind::HitTest,
        query.max_nodes,
        query.max_bytes,
        &payload.finish(),
    )
}

pub fn encode_resolved_slide_query(query: ResolvedSlideQuery) -> Result<Vec<u8>, BindingError> {
    validate_query_limits(query.max_nodes, query.max_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 16)?;
    encode_query_envelope(
        PresentationQueryKind::ResolvedSlide,
        query.max_nodes,
        query.max_bytes,
        &query.slide_id.to_le_bytes(),
    )
}

pub fn encode_presentation_metadata_query(
    query: PresentationMetadataQuery,
) -> Result<Vec<u8>, BindingError> {
    validate_response_bytes(query.max_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 16 + 16 + 12)?;
    encode_query_envelope(PresentationQueryKind::Metadata, 0, query.max_bytes, &[])
}

pub fn encode_presentation_slide_catalog_query(
    query: PresentationSlideCatalogQuery,
) -> Result<Vec<u8>, BindingError> {
    validate_catalog_query_limits(query.max_slides, query.max_text_bytes, query.max_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 13)?;
    let mut payload = WireEncoder::new(MAX_PRESENTATION_QUERY_BYTES);
    payload.u32(query.start_slide)?;
    payload.u32(query.max_text_bytes)?;
    encode_query_envelope(
        PresentationQueryKind::SlideCatalog,
        query.max_slides,
        query.max_bytes,
        &payload.finish(),
    )
}

pub fn encode_presentation_editor_slide_query(
    query: PresentationEditorSlideQuery,
) -> Result<Vec<u8>, BindingError> {
    validate_query_limits(query.max_nodes, query.max_bytes)?;
    validate_query_text_bytes(query.max_text_bytes)?;
    validate_minimum_response_bytes(query.max_bytes, 35)?;
    let mut payload = WireEncoder::new(MAX_PRESENTATION_QUERY_BYTES);
    payload.id(query.slide_id)?;
    payload.u32(query.max_text_bytes)?;
    encode_query_envelope(
        PresentationQueryKind::EditorSlide,
        query.max_nodes,
        query.max_bytes,
        &payload.finish(),
    )
}

pub(super) fn encode_query_envelope(
    kind: PresentationQueryKind,
    max_items: u32,
    max_bytes: u32,
    payload: &[u8],
) -> Result<Vec<u8>, BindingError> {
    let mut output = Vec::with_capacity(QUERY_HEADER_BYTES + payload.len() + CHECKSUM_BYTES);
    output.extend_from_slice(&QUERY_MAGIC);
    output.extend_from_slice(&PRESENTATION_QUERY_VERSION.to_le_bytes());
    output.extend_from_slice(&0u16.to_le_bytes());
    output.push(kind as u8);
    output.extend_from_slice(&[0; 3]);
    output.extend_from_slice(&max_items.to_le_bytes());
    output.extend_from_slice(&max_bytes.to_le_bytes());
    output.extend_from_slice(
        &u32::try_from(payload.len())
            .map_err(|_| BindingError::Limit("presentation query"))?
            .to_le_bytes(),
    );
    output.extend_from_slice(payload);
    output.extend_from_slice(&checksum(&output).to_le_bytes());
    if output.len() > MAX_PRESENTATION_QUERY_BYTES {
        return Err(BindingError::Limit("presentation query"));
    }
    Ok(output)
}

pub(super) fn decode_query_envelope(bytes: &[u8]) -> Result<PresentationQuery, BindingError> {
    if bytes.len() > MAX_PRESENTATION_QUERY_BYTES {
        return Err(BindingError::Limit("presentation query"));
    }
    if bytes.len() < QUERY_HEADER_BYTES + CHECKSUM_BYTES {
        return Err(BindingError::Truncated);
    }
    if bytes[..8] != QUERY_MAGIC {
        return Err(BindingError::BadMagic("presentation query"));
    }
    let version = read_u16(&bytes[8..10])?;
    if version != PRESENTATION_QUERY_VERSION {
        return Err(BindingError::UnsupportedVersion(version));
    }
    if read_u16(&bytes[10..12])? != 0 || bytes[13..16] != [0; 3] {
        return Err(BindingError::NonCanonical(
            "reserved presentation query bits",
        ));
    }
    let kind = match bytes[12] {
        0 => PresentationQueryKind::Viewport,
        1 => PresentationQueryKind::HitTest,
        2 => PresentationQueryKind::ResolvedSlide,
        3 => PresentationQueryKind::Metadata,
        4 => PresentationQueryKind::SlideCatalog,
        5 => PresentationQueryKind::EditorSlide,
        tag => return Err(BindingError::InvalidTag(tag)),
    };
    let max_items = read_u32(&bytes[16..20])?;
    let max_bytes = read_u32(&bytes[20..24])?;
    let payload_len = usize::try_from(read_u32(&bytes[24..28])?)
        .map_err(|_| BindingError::Limit("presentation query"))?;
    let payload_end = QUERY_HEADER_BYTES
        .checked_add(payload_len)
        .ok_or(BindingError::Limit("presentation query"))?;
    let expected = payload_end
        .checked_add(CHECKSUM_BYTES)
        .ok_or(BindingError::Limit("presentation query"))?;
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
    validate_response_bytes(max_bytes)?;
    let payload = &bytes[QUERY_HEADER_BYTES..payload_end];
    let mut decoder = WireDecoder::new(payload);
    let query = match kind {
        PresentationQueryKind::Viewport => {
            validate_query_limits(max_items, max_bytes)?;
            validate_minimum_response_bytes(max_bytes, 17 + 32)?;
            PresentationQuery::Viewport(PresentationViewportQuery {
                owner: decoder.owner()?,
                viewport: decoder.rect()?,
                max_nodes: max_items,
                max_bytes,
            })
        }
        PresentationQueryKind::HitTest => {
            validate_query_limits(max_items, max_bytes)?;
            validate_minimum_response_bytes(max_bytes, 17 + 32)?;
            PresentationQuery::HitTest(PresentationHitTestQuery {
                owner: decoder.owner()?,
                x: Emu::new(decoder.i64()?).map_err(map_presentation_error)?,
                y: Emu::new(decoder.i64()?).map_err(map_presentation_error)?,
                max_nodes: max_items,
                max_bytes,
            })
        }
        PresentationQueryKind::ResolvedSlide => {
            validate_query_limits(max_items, max_bytes)?;
            validate_minimum_response_bytes(max_bytes, 16)?;
            PresentationQuery::ResolvedSlide(ResolvedSlideQuery {
                slide_id: decoder.id()?,
                max_nodes: max_items,
                max_bytes,
            })
        }
        PresentationQueryKind::Metadata => {
            if max_items != 0 {
                return Err(BindingError::NonCanonical(
                    "metadata max items must be zero",
                ));
            }
            validate_minimum_response_bytes(max_bytes, 16 + 16 + 12)?;
            PresentationQuery::Metadata(PresentationMetadataQuery { max_bytes })
        }
        PresentationQueryKind::SlideCatalog => {
            let start_slide = decoder.u32()?;
            let max_text_bytes = decoder.u32()?;
            validate_catalog_query_limits(max_items, max_text_bytes, max_bytes)?;
            validate_minimum_response_bytes(max_bytes, 13)?;
            PresentationQuery::SlideCatalog(PresentationSlideCatalogQuery {
                start_slide,
                max_slides: max_items,
                max_text_bytes,
                max_bytes,
            })
        }
        PresentationQueryKind::EditorSlide => {
            validate_query_limits(max_items, max_bytes)?;
            validate_minimum_response_bytes(max_bytes, 35)?;
            let slide_id = decoder.id()?;
            let max_text_bytes = decoder.u32()?;
            validate_query_text_bytes(max_text_bytes)?;
            PresentationQuery::EditorSlide(PresentationEditorSlideQuery {
                slide_id,
                max_nodes: max_items,
                max_text_bytes,
                max_bytes,
            })
        }
    };
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(query)
}

pub(super) fn valid_presentation_id(id: StableId) -> bool {
    id.namespace() != 0 && id.counter() != 0
}

pub(super) fn validate_query_limits(max_nodes: u32, max_bytes: u32) -> Result<(), BindingError> {
    if max_nodes == 0
        || usize::try_from(max_nodes).map_or(true, |value| value > MAX_VIEWPORT_RESULTS)
    {
        return Err(BindingError::Limit("presentation query nodes"));
    }
    validate_response_bytes(max_bytes)
}

pub(super) fn validate_catalog_query_limits(
    max_slides: u32,
    max_text_bytes: u32,
    max_bytes: u32,
) -> Result<(), BindingError> {
    if max_slides == 0
        || usize::try_from(max_slides).map_or(true, |value| value > MAX_PRESENTATION_SLIDES)
    {
        return Err(BindingError::Limit("presentation slide catalog count"));
    }
    validate_query_text_bytes(max_text_bytes)?;
    validate_response_bytes(max_bytes)
}

pub(super) fn validate_query_text_bytes(max_text_bytes: u32) -> Result<(), BindingError> {
    if max_text_bytes == 0
        || usize::try_from(max_text_bytes)
            .map_or(true, |value| value > MAX_PRESENTATION_QUERY_TEXT_BYTES)
    {
        return Err(BindingError::Limit("presentation query text"));
    }
    Ok(())
}
