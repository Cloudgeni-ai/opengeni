//! Answering a query, and the byte envelopes of the answers.

use super::super::{checksum, read_u16, read_u32, read_u64, BindingError};
use opengeni_artifact_kernel::presentation::{
    Fill, NodeKind, Presentation, PresentationError, ProjectedSceneNode, Rect, ResolvedSceneNode,
    RichText, SceneOwner, Slide, SlideSize, Transform, ViewportProjection, MAX_NAME_BYTES,
    MAX_VIEWPORT_RESULTS,
};
use opengeni_artifact_kernel::StableId;
use std::collections::BTreeSet;

use super::queries::{
    decode_query_envelope, valid_presentation_id, PresentationEditorSlideQuery, PresentationQuery,
    PresentationQueryKind, PresentationSlideCatalogQuery,
};
use super::wire::{decode_node_kind_tag, node_kind_tag, reserve, WireDecoder, WireEncoder};
use super::{
    map_presentation_error, CHECKSUM_BYTES, MAX_PRESENTATION_QUERY_TEXT_BYTES,
    MAX_PRESENTATION_RESPONSE_BYTES, MAX_PRESENTATION_SLIDES, PRESENTATION_RESPONSE_VERSION,
    RESPONSE_FLAG_TRUNCATED, RESPONSE_HEADER_BYTES, RESPONSE_MAGIC,
};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PresentationSlideLayoutFacts {
    pub id: StableId,
    pub name: String,
    pub master_id: Option<StableId>,
    pub background: Fill,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PresentationSlideCatalogItem {
    pub index: u32,
    pub id: StableId,
    pub title: String,
    pub background: Fill,
    pub layout: Option<PresentationSlideLayoutFacts>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PresentationSlideCatalogResponse {
    pub revision: u64,
    pub start_slide: u32,
    pub next_slide: Option<u32>,
    pub projected_text_bytes: u32,
    pub slides: Vec<PresentationSlideCatalogItem>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PresentationEditorSceneNode {
    pub id: StableId,
    pub source: SceneOwner,
    pub inherited: bool,
    pub parent: Option<StableId>,
    pub order: u32,
    pub name: String,
    pub bounds: Rect,
    pub transform: Transform,
    pub kind: NodeKind,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PresentationEditorSlideResponse {
    pub revision: u64,
    pub slide: PresentationSlideCatalogItem,
    /// `None` means notes were omitted by a caller-provided text/byte bound.
    pub notes: Option<RichText>,
    pub projected_text_bytes: u32,
    pub nodes: Vec<PresentationEditorSceneNode>,
    pub truncated: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PresentationMetadataResponse {
    pub revision: u64,
    pub presentation_id: StableId,
    pub slide_size: SlideSize,
    pub masters: u32,
    pub layouts: u32,
    pub slides: u32,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedSlideResponse {
    pub revision: u64,
    pub slide_id: StableId,
    pub nodes: Vec<ResolvedSceneNode>,
    pub truncated: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum PresentationQueryResponse {
    Viewport(ViewportProjection),
    HitTest(ViewportProjection),
    ResolvedSlide(ResolvedSlideResponse),
    Metadata(PresentationMetadataResponse),
    SlideCatalog(PresentationSlideCatalogResponse),
    EditorSlide(PresentationEditorSlideResponse),
}

pub(super) fn query_presentation(
    presentation: &Presentation,
    query_envelope: &[u8],
    maximum_response_bytes: usize,
) -> Result<Vec<u8>, BindingError> {
    let query = decode_query_envelope(query_envelope)?;
    let requested_bytes = match query {
        PresentationQuery::Viewport(query) => query.max_bytes,
        PresentationQuery::HitTest(query) => query.max_bytes,
        PresentationQuery::ResolvedSlide(query) => query.max_bytes,
        PresentationQuery::Metadata(query) => query.max_bytes,
        PresentationQuery::SlideCatalog(query) => query.max_bytes,
        PresentationQuery::EditorSlide(query) => query.max_bytes,
    };
    if usize::try_from(requested_bytes).map_or(true, |value| value > maximum_response_bytes) {
        return Err(BindingError::Limit("presentation response"));
    }
    match query {
        PresentationQuery::Viewport(query) => {
            let projection = presentation
                .viewport_projection(
                    query.owner,
                    query.viewport,
                    usize::try_from(query.max_nodes)
                        .map_err(|_| BindingError::Limit("presentation query nodes"))?,
                )
                .map_err(map_presentation_error)?;
            encode_projection_response(
                PresentationQueryKind::Viewport,
                &projection,
                query.max_bytes,
            )
        }
        PresentationQuery::HitTest(query) => {
            let projection = presentation
                .hit_test_projection(
                    query.owner,
                    query.x,
                    query.y,
                    usize::try_from(query.max_nodes)
                        .map_err(|_| BindingError::Limit("presentation query nodes"))?,
                )
                .map_err(map_presentation_error)?;
            encode_projection_response(PresentationQueryKind::HitTest, &projection, query.max_bytes)
        }
        PresentationQuery::ResolvedSlide(query) => {
            let resolved = presentation
                .resolved_slide_scene(query.slide_id)
                .map_err(map_presentation_error)?;
            let maximum = usize::try_from(query.max_nodes)
                .map_err(|_| BindingError::Limit("presentation query nodes"))?;
            let truncated = resolved.nodes.len() > maximum;
            encode_resolved_response(
                presentation.revision(),
                query.slide_id,
                &resolved.nodes[..resolved.nodes.len().min(maximum)],
                truncated,
                query.max_bytes,
            )
        }
        PresentationQuery::Metadata(query) => {
            let response = PresentationMetadataResponse {
                revision: presentation.revision(),
                presentation_id: presentation.id(),
                slide_size: presentation.slide_size(),
                masters: u32::try_from(presentation.masters().count())
                    .map_err(|_| BindingError::Limit("presentation masters"))?,
                layouts: u32::try_from(presentation.layouts().count())
                    .map_err(|_| BindingError::Limit("presentation layouts"))?,
                slides: u32::try_from(presentation.slides().count())
                    .map_err(|_| BindingError::Limit("presentation slides"))?,
            };
            encode_metadata_response(&response, query.max_bytes)
        }
        PresentationQuery::SlideCatalog(query) => {
            encode_slide_catalog_response(presentation, query)
        }
        PresentationQuery::EditorSlide(query) => encode_editor_slide_response(presentation, query),
    }
}

pub(super) fn encode_projection_response(
    kind: PresentationQueryKind,
    projection: &ViewportProjection,
    max_bytes: u32,
) -> Result<Vec<u8>, BindingError> {
    let payload_budget = response_payload_budget(max_bytes)?;
    let mut payload = WireEncoder::new(payload_budget);
    payload.owner(projection.owner)?;
    payload.rect(projection.viewport)?;
    let mut item_count = 0usize;
    let mut truncated = projection.truncated;
    for node in &projection.nodes {
        let encoded_len = 16 + 17 + 1 + usize::from(node.parent.is_some()) * 16 + 1 + 32 + 4;
        if payload
            .len()
            .checked_add(encoded_len)
            .is_none_or(|next| next > payload_budget)
        {
            truncated = true;
            break;
        }
        encode_projected_node(&mut payload, node)?;
        item_count += 1;
    }
    encode_response_envelope(
        kind,
        projection.revision,
        item_count,
        truncated,
        &payload.finish(),
        max_bytes,
    )
}

pub(super) fn encode_projected_node(
    payload: &mut WireEncoder,
    node: &ProjectedSceneNode,
) -> Result<(), BindingError> {
    payload.id(node.id)?;
    payload.owner(node.owner)?;
    payload.optional_id(node.parent)?;
    payload.u8(node_kind_tag(node.kind))?;
    payload.rect(node.bounds)?;
    payload.u32(node.paint_order)
}

pub(super) fn encode_resolved_response(
    revision: u64,
    slide_id: StableId,
    nodes: &[ResolvedSceneNode],
    truncated: bool,
    max_bytes: u32,
) -> Result<Vec<u8>, BindingError> {
    let payload_budget = response_payload_budget(max_bytes)?;
    let mut payload = WireEncoder::new(payload_budget);
    payload.id(slide_id)?;
    let mut item_count = 0usize;
    let mut truncated = truncated;
    for node in nodes {
        if payload
            .len()
            .checked_add(16 + 17 + 1)
            .is_none_or(|next| next > payload_budget)
        {
            truncated = true;
            break;
        }
        payload.id(node.id)?;
        payload.owner(node.source)?;
        payload.bool(node.inherited)?;
        item_count += 1;
    }
    encode_response_envelope(
        PresentationQueryKind::ResolvedSlide,
        revision,
        item_count,
        truncated,
        &payload.finish(),
        max_bytes,
    )
}

pub(super) fn response_payload_budget(max_bytes: u32) -> Result<usize, BindingError> {
    let maximum = usize::try_from(max_bytes)
        .map_err(|_| BindingError::Limit("presentation response"))?
        .min(MAX_PRESENTATION_RESPONSE_BYTES);
    maximum
        .checked_sub(RESPONSE_HEADER_BYTES + CHECKSUM_BYTES)
        .ok_or(BindingError::Limit("presentation response"))
}

pub(super) fn encode_metadata_response(
    response: &PresentationMetadataResponse,
    max_bytes: u32,
) -> Result<Vec<u8>, BindingError> {
    let mut payload = WireEncoder::new(MAX_PRESENTATION_RESPONSE_BYTES);
    payload.id(response.presentation_id)?;
    payload.i64(response.slide_size.width.raw())?;
    payload.i64(response.slide_size.height.raw())?;
    payload.u32(response.masters)?;
    payload.u32(response.layouts)?;
    payload.u32(response.slides)?;
    encode_response_envelope(
        PresentationQueryKind::Metadata,
        response.revision,
        1,
        false,
        &payload.finish(),
        max_bytes,
    )
}

pub(super) fn encode_slide_catalog_response(
    presentation: &Presentation,
    query: PresentationSlideCatalogQuery,
) -> Result<Vec<u8>, BindingError> {
    let payload_budget = response_payload_budget(query.max_bytes)?;
    const PREFIX_BYTES: usize = 4 + 1 + 4 + 4;
    let item_budget = payload_budget
        .checked_sub(PREFIX_BYTES)
        .ok_or(BindingError::Limit("presentation slide catalog response"))?;
    let start = usize::try_from(query.start_slide)
        .map_err(|_| BindingError::Limit("presentation slide catalog start"))?;
    let maximum = usize::try_from(query.max_slides)
        .map_err(|_| BindingError::Limit("presentation slide catalog count"))?;
    let total = presentation.slides().count();
    let mut encoded_items = WireEncoder::new(item_budget);
    let mut projected_text_bytes = 0usize;
    let mut item_count = 0usize;
    for (index, slide) in presentation.slides().enumerate().skip(start).take(maximum) {
        let item = slide_catalog_item(presentation, index, slide)?;
        let item_text = slide_catalog_item_text_bytes(&item)?;
        if projected_text_bytes
            .checked_add(item_text)
            .is_none_or(|value| value > query.max_text_bytes as usize)
        {
            break;
        }
        let remaining = item_budget.saturating_sub(encoded_items.len());
        let mut candidate = WireEncoder::new(remaining);
        match encode_slide_catalog_item(&mut candidate, &item) {
            Ok(()) => {}
            Err(BindingError::Limit(_)) => break,
            Err(error) => return Err(error),
        }
        encoded_items.append(&candidate.finish())?;
        projected_text_bytes += item_text;
        item_count += 1;
    }
    if start < total && item_count == 0 {
        return Err(BindingError::Limit("presentation slide catalog first item"));
    }
    let consumed = start.saturating_add(item_count).min(total);
    let next_slide = (consumed < total)
        .then(|| {
            u32::try_from(consumed).map_err(|_| BindingError::Limit("presentation slide cursor"))
        })
        .transpose()?;
    let truncated = next_slide.is_some();
    let mut payload = WireEncoder::new(payload_budget);
    payload.u32(query.start_slide)?;
    payload.bool(next_slide.is_some())?;
    if let Some(next) = next_slide {
        payload.u32(next)?;
    }
    payload.u32(
        u32::try_from(projected_text_bytes)
            .map_err(|_| BindingError::Limit("presentation projected text"))?,
    )?;
    payload.append(&encoded_items.finish())?;
    encode_response_envelope(
        PresentationQueryKind::SlideCatalog,
        presentation.revision(),
        item_count,
        truncated,
        &payload.finish(),
        query.max_bytes,
    )
}

pub(super) fn encode_editor_slide_response(
    presentation: &Presentation,
    query: PresentationEditorSlideQuery,
) -> Result<Vec<u8>, BindingError> {
    let slide = presentation
        .slide(query.slide_id)
        .ok_or_else(|| map_presentation_error(PresentationError::UnknownSlide(query.slide_id)))?;
    let index = presentation
        .slides()
        .position(|candidate| candidate.id == query.slide_id)
        .ok_or(BindingError::NonCanonical("presentation slide order"))?;
    let slide_item = slide_catalog_item(presentation, index, slide)?;
    let payload_budget = response_payload_budget(query.max_bytes)?;
    let mut prefix = WireEncoder::new(
        payload_budget
            .checked_sub(4)
            .ok_or(BindingError::Limit("presentation editor response"))?,
    );
    encode_slide_catalog_item(&mut prefix, &slide_item)?;
    let mut projected_text_bytes = slide_catalog_item_text_bytes(&slide_item)?;
    if projected_text_bytes > query.max_text_bytes as usize {
        return Err(BindingError::Limit("presentation editor slide text"));
    }
    let notes_text = rich_text_projection_bytes(&slide.notes)?;
    let notes_budget = prefix.maximum.saturating_sub(prefix.len() + 1);
    let mut notes = WireEncoder::new(notes_budget);
    let notes_encoded = match notes.rich_text(&slide.notes) {
        Ok(()) => true,
        Err(BindingError::Limit(_)) => false,
        Err(error) => return Err(error),
    };
    let include_notes = projected_text_bytes
        .checked_add(notes_text)
        .is_some_and(|value| value <= query.max_text_bytes as usize)
        && notes_encoded;
    prefix.bool(include_notes)?;
    let mut truncated = !include_notes;
    if include_notes {
        prefix.append(&notes.finish())?;
        projected_text_bytes += notes_text;
    }

    let resolved = presentation
        .resolved_slide_scene(query.slide_id)
        .map_err(map_presentation_error)?;
    let maximum_nodes = usize::try_from(query.max_nodes)
        .map_err(|_| BindingError::Limit("presentation editor nodes"))?;
    let node_budget = payload_budget.saturating_sub(prefix.len() + 4);
    let mut encoded_nodes = WireEncoder::new(node_budget);
    let mut item_count = 0usize;
    for resolved_node in resolved.nodes.iter().take(maximum_nodes) {
        let source = presentation.node(resolved_node.id).ok_or_else(|| {
            map_presentation_error(PresentationError::UnknownNode(resolved_node.id))
        })?;
        if source.owner != resolved_node.source {
            return Err(BindingError::NonCanonical(
                "resolved presentation node source",
            ));
        }
        let node = PresentationEditorSceneNode {
            id: source.id,
            source: resolved_node.source,
            inherited: resolved_node.inherited,
            parent: source.parent,
            order: u32::try_from(
                presentation
                    .node_sibling_order(source.id)
                    .map_err(map_presentation_error)?,
            )
            .map_err(|_| BindingError::Limit("presentation node order"))?,
            name: source.name.clone(),
            bounds: source.bounds,
            transform: source.transform,
            kind: source.kind.clone(),
        };
        let node_text = editor_scene_node_text_bytes(&node)?;
        if projected_text_bytes
            .checked_add(node_text)
            .is_none_or(|value| value > query.max_text_bytes as usize)
        {
            truncated = true;
            break;
        }
        let remaining = node_budget.saturating_sub(encoded_nodes.len());
        let mut candidate = WireEncoder::new(remaining);
        match encode_editor_scene_node(&mut candidate, &node) {
            Ok(()) => {}
            Err(BindingError::Limit(_)) => {
                truncated = true;
                break;
            }
            Err(error) => return Err(error),
        }
        encoded_nodes.append(&candidate.finish())?;
        projected_text_bytes += node_text;
        item_count += 1;
    }
    if item_count < resolved.nodes.len() {
        truncated = true;
    }
    let mut payload = WireEncoder::new(payload_budget);
    payload.append(&prefix.finish())?;
    payload.u32(
        u32::try_from(projected_text_bytes)
            .map_err(|_| BindingError::Limit("presentation projected text"))?,
    )?;
    payload.append(&encoded_nodes.finish())?;
    encode_response_envelope(
        PresentationQueryKind::EditorSlide,
        presentation.revision(),
        item_count,
        truncated,
        &payload.finish(),
        query.max_bytes,
    )
}

pub(super) fn slide_catalog_item(
    presentation: &Presentation,
    index: usize,
    slide: &Slide,
) -> Result<PresentationSlideCatalogItem, BindingError> {
    let layout = slide
        .layout_id
        .map(|id| {
            let layout = presentation
                .layout(id)
                .ok_or_else(|| map_presentation_error(PresentationError::UnknownLayout(id)))?;
            Ok(PresentationSlideLayoutFacts {
                id: layout.id,
                name: layout.name.clone(),
                master_id: layout.master_id,
                background: layout.background,
            })
        })
        .transpose()?;
    Ok(PresentationSlideCatalogItem {
        index: u32::try_from(index).map_err(|_| BindingError::Limit("presentation slide index"))?,
        id: slide.id,
        title: slide.title.clone(),
        background: slide.background,
        layout,
    })
}

pub(super) fn encode_slide_catalog_item(
    payload: &mut WireEncoder,
    item: &PresentationSlideCatalogItem,
) -> Result<(), BindingError> {
    payload.u32(item.index)?;
    payload.id(item.id)?;
    payload.string(&item.title, MAX_NAME_BYTES)?;
    payload.fill(item.background)?;
    payload.bool(item.layout.is_some())?;
    if let Some(layout) = &item.layout {
        payload.id(layout.id)?;
        payload.string(&layout.name, MAX_NAME_BYTES)?;
        payload.optional_id(layout.master_id)?;
        payload.fill(layout.background)?;
    }
    Ok(())
}

pub(super) fn encode_editor_scene_node(
    payload: &mut WireEncoder,
    node: &PresentationEditorSceneNode,
) -> Result<(), BindingError> {
    payload.id(node.id)?;
    payload.owner(node.source)?;
    payload.bool(node.inherited)?;
    payload.optional_id(node.parent)?;
    payload.u32(node.order)?;
    payload.string(&node.name, MAX_NAME_BYTES)?;
    payload.rect(node.bounds)?;
    payload.transform(node.transform)?;
    payload.node_kind(&node.kind)
}

pub(super) fn decode_slide_catalog_item(
    decoder: &mut WireDecoder<'_>,
) -> Result<PresentationSlideCatalogItem, BindingError> {
    let index = decoder.u32()?;
    let id = decoder.id()?;
    let title = decoder.string(MAX_NAME_BYTES)?;
    let background = decoder.fill()?;
    let layout = if decoder.bool()? {
        Some(PresentationSlideLayoutFacts {
            id: decoder.id()?,
            name: decoder.string(MAX_NAME_BYTES)?,
            master_id: decoder.optional_id()?,
            background: decoder.fill()?,
        })
    } else {
        None
    };
    if !valid_presentation_id(id)
        || layout.as_ref().is_some_and(|layout| {
            !valid_presentation_id(layout.id)
                || layout
                    .master_id
                    .is_some_and(|id| !valid_presentation_id(id))
        })
    {
        return Err(BindingError::NonCanonical(
            "invalid presentation slide catalog item",
        ));
    }
    Ok(PresentationSlideCatalogItem {
        index,
        id,
        title,
        background,
        layout,
    })
}

pub(super) fn decode_editor_scene_node(
    decoder: &mut WireDecoder<'_>,
) -> Result<PresentationEditorSceneNode, BindingError> {
    Ok(PresentationEditorSceneNode {
        id: decoder.id()?,
        source: decoder.owner()?,
        inherited: decoder.bool()?,
        parent: decoder.optional_id()?,
        order: decoder.u32()?,
        name: decoder.string(MAX_NAME_BYTES)?,
        bounds: decoder.rect()?,
        transform: decoder.transform()?,
        kind: decoder.node_kind()?,
    })
}

pub(super) fn validate_editor_node_references(
    node: &PresentationEditorSceneNode,
) -> Result<(), BindingError> {
    match &node.kind {
        NodeKind::Group(group) => {
            let mut ids = BTreeSet::new();
            if group
                .children
                .iter()
                .any(|id| !valid_presentation_id(*id) || *id == node.id || !ids.insert(*id))
            {
                return Err(BindingError::NonCanonical(
                    "invalid presentation editor group children",
                ));
            }
        }
        NodeKind::Connector(connector) => {
            for endpoint in [connector.start, connector.end] {
                if endpoint
                    .node_id
                    .is_some_and(|id| !valid_presentation_id(id) || id == node.id)
                {
                    return Err(BindingError::NonCanonical(
                        "invalid presentation editor connector endpoint",
                    ));
                }
            }
        }
        NodeKind::Shape(_) | NodeKind::Chart(_) | NodeKind::Table(_) | NodeKind::Media(_) => {}
    }
    Ok(())
}

pub(super) fn slide_catalog_item_text_bytes(
    item: &PresentationSlideCatalogItem,
) -> Result<usize, BindingError> {
    let mut total = item.title.len();
    if let Some(layout) = &item.layout {
        total = checked_text_add(total, layout.name.len())?;
    }
    Ok(total)
}

pub(super) fn editor_scene_node_text_bytes(
    node: &PresentationEditorSceneNode,
) -> Result<usize, BindingError> {
    checked_text_add(node.name.len(), node_kind_projection_bytes(&node.kind)?)
}

pub(super) fn node_kind_projection_bytes(kind: &NodeKind) -> Result<usize, BindingError> {
    match kind {
        NodeKind::Shape(shape) => {
            let mut total = 0usize;
            if let Some(text) = &shape.text {
                total = rich_text_projection_bytes(text)?;
            }
            if let Some(placeholder) = &shape.placeholder {
                total = checked_text_add(total, placeholder.kind.len())?;
            }
            Ok(total)
        }
        NodeKind::Group(_) | NodeKind::Connector(_) => Ok(0),
        NodeKind::Chart(chart) => {
            let mut total = rich_text_projection_bytes(&chart.title)?;
            for series in &chart.series {
                total = checked_text_add(total, series.name.len())?;
                for category in &series.categories {
                    total = checked_text_add(total, category.len())?;
                }
            }
            Ok(total)
        }
        NodeKind::Table(table) => {
            let mut total = 0usize;
            for cell in table.rows.iter().flatten().flatten() {
                total = checked_text_add(total, rich_text_projection_bytes(&cell.text)?)?;
            }
            Ok(total)
        }
        NodeKind::Media(media) => checked_text_add(media.content_type.len(), media.alt_text.len()),
    }
}

pub(super) fn rich_text_projection_bytes(text: &RichText) -> Result<usize, BindingError> {
    let mut total = 0usize;
    for run in text.paragraphs.iter().flat_map(|paragraph| &paragraph.runs) {
        total = checked_text_add(total, run.text.len())?;
        total = checked_text_add(total, run.style.font_family.len())?;
        if let Some(language) = &run.style.language {
            total = checked_text_add(total, language.len())?;
        }
    }
    Ok(total)
}

pub(super) fn checked_text_add(left: usize, right: usize) -> Result<usize, BindingError> {
    left.checked_add(right)
        .ok_or(BindingError::Limit("presentation projected text"))
}

pub(super) fn encode_response_envelope(
    kind: PresentationQueryKind,
    revision: u64,
    item_count: usize,
    truncated: bool,
    payload: &[u8],
    max_bytes: u32,
) -> Result<Vec<u8>, BindingError> {
    let maximum = usize::try_from(max_bytes)
        .map_err(|_| BindingError::Limit("presentation response"))?
        .min(MAX_PRESENTATION_RESPONSE_BYTES);
    let mut output = Vec::with_capacity(RESPONSE_HEADER_BYTES + payload.len() + CHECKSUM_BYTES);
    output.extend_from_slice(&RESPONSE_MAGIC);
    output.extend_from_slice(&PRESENTATION_RESPONSE_VERSION.to_le_bytes());
    output.extend_from_slice(
        &(if truncated {
            RESPONSE_FLAG_TRUNCATED
        } else {
            0
        })
        .to_le_bytes(),
    );
    output.push(kind as u8);
    output.extend_from_slice(&[0; 3]);
    output.extend_from_slice(&revision.to_le_bytes());
    output.extend_from_slice(
        &u32::try_from(item_count)
            .map_err(|_| BindingError::Limit("presentation response items"))?
            .to_le_bytes(),
    );
    output.extend_from_slice(
        &u32::try_from(payload.len())
            .map_err(|_| BindingError::Limit("presentation response"))?
            .to_le_bytes(),
    );
    output.extend_from_slice(payload);
    output.extend_from_slice(&checksum(&output).to_le_bytes());
    if output.len() > maximum {
        return Err(BindingError::Limit("presentation response"));
    }
    Ok(output)
}

pub fn decode_presentation_query_response(
    bytes: &[u8],
) -> Result<PresentationQueryResponse, BindingError> {
    if bytes.len() > MAX_PRESENTATION_RESPONSE_BYTES {
        return Err(BindingError::Limit("presentation response"));
    }
    if bytes.len() < RESPONSE_HEADER_BYTES + CHECKSUM_BYTES {
        return Err(BindingError::Truncated);
    }
    if bytes[..8] != RESPONSE_MAGIC {
        return Err(BindingError::BadMagic("presentation response"));
    }
    let version = read_u16(&bytes[8..10])?;
    if version != PRESENTATION_RESPONSE_VERSION {
        return Err(BindingError::UnsupportedVersion(version));
    }
    let flags = read_u16(&bytes[10..12])?;
    if flags & !RESPONSE_FLAG_TRUNCATED != 0 || bytes[13..16] != [0; 3] {
        return Err(BindingError::NonCanonical(
            "reserved presentation response bits",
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
    let revision = read_u64(&bytes[16..24])?;
    let item_count = usize::try_from(read_u32(&bytes[24..28])?)
        .map_err(|_| BindingError::Limit("presentation response items"))?;
    let payload_len = usize::try_from(read_u32(&bytes[28..32])?)
        .map_err(|_| BindingError::Limit("presentation response"))?;
    let payload_end = RESPONSE_HEADER_BYTES
        .checked_add(payload_len)
        .ok_or(BindingError::Limit("presentation response"))?;
    let expected = payload_end
        .checked_add(CHECKSUM_BYTES)
        .ok_or(BindingError::Limit("presentation response"))?;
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
    let mut decoder = WireDecoder::new(&bytes[RESPONSE_HEADER_BYTES..payload_end]);
    let truncated = flags & RESPONSE_FLAG_TRUNCATED != 0;
    let response = match kind {
        PresentationQueryKind::Viewport | PresentationQueryKind::HitTest => {
            if item_count > MAX_VIEWPORT_RESULTS {
                return Err(BindingError::Limit("presentation response items"));
            }
            let owner = decoder.owner()?;
            validate_response_owner(owner)?;
            let viewport = decoder.rect()?;
            let mut nodes = reserve(item_count, "presentation response nodes")?;
            let mut ids = BTreeSet::new();
            let mut previous_paint_order = None;
            for _ in 0..item_count {
                let node = ProjectedSceneNode {
                    id: decoder.id()?,
                    owner: decoder.owner()?,
                    parent: decoder.optional_id()?,
                    kind: decode_node_kind_tag(decoder.u8()?)?,
                    bounds: decoder.rect()?,
                    paint_order: decoder.u32()?,
                };
                if !valid_presentation_id(node.id)
                    || node.owner != owner
                    || node
                        .parent
                        .is_some_and(|parent| !valid_presentation_id(parent) || parent == node.id)
                    || !ids.insert(node.id)
                {
                    return Err(BindingError::NonCanonical(
                        "invalid presentation projection node",
                    ));
                }
                if previous_paint_order.is_some_and(|previous| match kind {
                    PresentationQueryKind::Viewport => node.paint_order <= previous,
                    PresentationQueryKind::HitTest => node.paint_order >= previous,
                    _ => false,
                }) {
                    return Err(BindingError::NonCanonical(
                        "presentation projection is not in paint order",
                    ));
                }
                previous_paint_order = Some(node.paint_order);
                nodes.push(node);
            }
            let projection = ViewportProjection {
                owner,
                revision,
                viewport,
                nodes,
                truncated,
            };
            if kind == PresentationQueryKind::Viewport {
                PresentationQueryResponse::Viewport(projection)
            } else {
                PresentationQueryResponse::HitTest(projection)
            }
        }
        PresentationQueryKind::ResolvedSlide => {
            if item_count > MAX_VIEWPORT_RESULTS {
                return Err(BindingError::Limit("presentation response items"));
            }
            let slide_id = decoder.id()?;
            if !valid_presentation_id(slide_id) {
                return Err(BindingError::NonCanonical(
                    "invalid resolved presentation slide",
                ));
            }
            let mut nodes = reserve(item_count, "presentation response nodes")?;
            let mut ids = BTreeSet::new();
            for _ in 0..item_count {
                let node = ResolvedSceneNode {
                    id: decoder.id()?,
                    source: decoder.owner()?,
                    inherited: decoder.bool()?,
                };
                let expected_inherited = node.source != SceneOwner::Slide(slide_id);
                if !valid_presentation_id(node.id)
                    || !ids.insert(node.id)
                    || validate_response_owner(node.source).is_err()
                    || matches!(node.source, SceneOwner::Slide(source) if source != slide_id)
                    || node.inherited != expected_inherited
                {
                    return Err(BindingError::NonCanonical(
                        "invalid resolved presentation node",
                    ));
                }
                nodes.push(node);
            }
            PresentationQueryResponse::ResolvedSlide(ResolvedSlideResponse {
                revision,
                slide_id,
                nodes,
                truncated,
            })
        }
        PresentationQueryKind::Metadata => {
            if item_count != 1 || truncated {
                return Err(BindingError::NonCanonical(
                    "invalid presentation metadata response",
                ));
            }
            let presentation_id = decoder.id()?;
            if !valid_presentation_id(presentation_id) {
                return Err(BindingError::NonCanonical(
                    "invalid presentation metadata id",
                ));
            }
            PresentationQueryResponse::Metadata(PresentationMetadataResponse {
                revision,
                presentation_id,
                slide_size: SlideSize::new(decoder.i64()?, decoder.i64()?)
                    .map_err(map_presentation_error)?,
                masters: decoder.u32()?,
                layouts: decoder.u32()?,
                slides: decoder.u32()?,
            })
        }
        PresentationQueryKind::SlideCatalog => {
            if item_count > MAX_PRESENTATION_SLIDES {
                return Err(BindingError::Limit("presentation slide catalog items"));
            }
            let start_slide = decoder.u32()?;
            let next_slide = if decoder.bool()? {
                Some(decoder.u32()?)
            } else {
                None
            };
            let projected_text_bytes = decoder.u32()?;
            validate_projected_text_bytes(projected_text_bytes)?;
            let mut slides = reserve(item_count, "presentation slide catalog items")?;
            let mut ids = BTreeSet::new();
            let mut measured_text = 0usize;
            for offset in 0..item_count {
                let item = decode_slide_catalog_item(&mut decoder)?;
                let expected_index = usize::try_from(start_slide)
                    .ok()
                    .and_then(|start| start.checked_add(offset))
                    .and_then(|value| u32::try_from(value).ok());
                if Some(item.index) != expected_index || !ids.insert(item.id) {
                    return Err(BindingError::NonCanonical(
                        "invalid presentation slide catalog order",
                    ));
                }
                measured_text =
                    checked_text_add(measured_text, slide_catalog_item_text_bytes(&item)?)?;
                slides.push(item);
            }
            let expected_next = start_slide
                .checked_add(
                    u32::try_from(item_count)
                        .map_err(|_| BindingError::Limit("presentation slide catalog items"))?,
                )
                .ok_or(BindingError::NonCanonical(
                    "presentation slide catalog cursor overflow",
                ))?;
            if truncated != next_slide.is_some()
                || next_slide.is_some_and(|next| next != expected_next)
                || (next_slide.is_some() && item_count == 0)
                || measured_text != projected_text_bytes as usize
            {
                return Err(BindingError::NonCanonical(
                    "invalid presentation slide catalog boundary",
                ));
            }
            PresentationQueryResponse::SlideCatalog(PresentationSlideCatalogResponse {
                revision,
                start_slide,
                next_slide,
                projected_text_bytes,
                slides,
                truncated,
            })
        }
        PresentationQueryKind::EditorSlide => {
            if item_count > MAX_VIEWPORT_RESULTS {
                return Err(BindingError::Limit("presentation editor scene nodes"));
            }
            let slide = decode_slide_catalog_item(&mut decoder)?;
            let notes = if decoder.bool()? {
                Some(decoder.rich_text()?)
            } else {
                None
            };
            if notes.is_none() && !truncated {
                return Err(BindingError::NonCanonical(
                    "omitted presentation notes require truncation",
                ));
            }
            let projected_text_bytes = decoder.u32()?;
            validate_projected_text_bytes(projected_text_bytes)?;
            let mut measured_text = slide_catalog_item_text_bytes(&slide)?;
            if let Some(notes) = &notes {
                measured_text =
                    checked_text_add(measured_text, rich_text_projection_bytes(notes)?)?;
            }
            let mut nodes = reserve(item_count, "presentation editor scene nodes")?;
            let mut ids = BTreeSet::new();
            let mut sources = std::collections::BTreeMap::new();
            let mut positions = BTreeSet::new();
            for _ in 0..item_count {
                let node = decode_editor_scene_node(&mut decoder)?;
                let expected_inherited = node.source != SceneOwner::Slide(slide.id);
                if !valid_presentation_id(node.id)
                    || !ids.insert(node.id)
                    || validate_response_owner(node.source).is_err()
                    || matches!(node.source, SceneOwner::Slide(source) if source != slide.id)
                    || node.inherited != expected_inherited
                    || node.parent.is_some_and(|parent| {
                        !valid_presentation_id(parent)
                            || parent == node.id
                            || sources.get(&parent).copied() != Some(node.source)
                    })
                    || !positions.insert((node.source, node.parent, node.order))
                    || validate_editor_node_references(&node).is_err()
                {
                    return Err(BindingError::NonCanonical(
                        "invalid presentation editor scene node",
                    ));
                }
                measured_text =
                    checked_text_add(measured_text, editor_scene_node_text_bytes(&node)?)?;
                sources.insert(node.id, node.source);
                nodes.push(node);
            }
            if measured_text != projected_text_bytes as usize {
                return Err(BindingError::NonCanonical(
                    "presentation editor projected text mismatch",
                ));
            }
            PresentationQueryResponse::EditorSlide(PresentationEditorSlideResponse {
                revision,
                slide,
                notes,
                projected_text_bytes,
                nodes,
                truncated,
            })
        }
    };
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(response)
}

pub(super) fn validate_response_owner(owner: SceneOwner) -> Result<(), BindingError> {
    if valid_presentation_id(owner.id()) {
        Ok(())
    } else {
        Err(BindingError::NonCanonical(
            "invalid presentation scene owner",
        ))
    }
}

pub(super) fn validate_projected_text_bytes(projected_text_bytes: u32) -> Result<(), BindingError> {
    if usize::try_from(projected_text_bytes)
        .map_or(true, |value| value > MAX_PRESENTATION_QUERY_TEXT_BYTES)
    {
        return Err(BindingError::Limit("presentation projected text"));
    }
    Ok(())
}

pub(super) fn validate_response_bytes(max_bytes: u32) -> Result<(), BindingError> {
    let maximum =
        usize::try_from(max_bytes).map_err(|_| BindingError::Limit("presentation response"))?;
    if !(RESPONSE_HEADER_BYTES + CHECKSUM_BYTES..=MAX_PRESENTATION_RESPONSE_BYTES)
        .contains(&maximum)
    {
        return Err(BindingError::Limit("presentation response"));
    }
    Ok(())
}

pub(super) fn validate_minimum_response_bytes(
    max_bytes: u32,
    mandatory_payload_bytes: usize,
) -> Result<(), BindingError> {
    let maximum =
        usize::try_from(max_bytes).map_err(|_| BindingError::Limit("presentation response"))?;
    let minimum = RESPONSE_HEADER_BYTES
        .checked_add(CHECKSUM_BYTES)
        .and_then(|value| value.checked_add(mandatory_payload_bytes))
        .ok_or(BindingError::Limit("presentation response"))?;
    if maximum < minimum {
        return Err(BindingError::Limit("presentation response"));
    }
    Ok(())
}
