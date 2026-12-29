//! The document queries, and the byte envelopes of their answers.

use super::super::BindingError;
use opengeni_artifact_kernel::document::{
    CommentThread, DocumentIdKind, DocumentProjection, DocumentProjectionItem, DocumentQuery,
    DocumentQueryLimits, DocumentSummaryProjection, PageGeometryProjection, Paragraph, ReviewItem,
    SectionProjection, Table, TrackedChange, TrackedChangeKind, MAX_COMMENT_REPLIES,
    MAX_DOCUMENT_BLOCKS, MAX_DOCUMENT_SECTIONS,
};

use super::wire::{
    decode_envelope, encode_envelope, ensure_document_id_kind, story_kind_tag, story_variant_tag,
    Decoder, Encoder,
};
use super::{
    CHECKSUM_BYTES, DOCUMENT_QUERY_RESPONSE_VERSION, DOCUMENT_QUERY_VERSION, HEADER_BYTES,
    MAX_DOCUMENT_QUERY_BYTES, MAX_DOCUMENT_QUERY_RESPONSE_BYTES, PAGE_EXTRAS_EXTENSION_VERSION,
    QUERY_MAGIC, QUERY_RESPONSE_EXTENSION_MARKER, QUERY_RESPONSE_MAGIC,
};

pub fn encode_document_query(query: DocumentQuery) -> Result<Vec<u8>, BindingError> {
    let mut payload = Encoder::new(MAX_DOCUMENT_QUERY_BYTES - HEADER_BYTES - CHECKSUM_BYTES);
    match query {
        DocumentQuery::Summary => payload.u8(0)?,
        DocumentQuery::Body {
            start_block,
            limits,
        } => {
            validate_document_query_limits(limits)?;
            payload.u8(1)?;
            payload.usize(start_block)?;
            payload.query_limits(limits)?;
        }
        DocumentQuery::Story {
            section_id,
            kind,
            variant,
            start_block,
            limits,
        } => {
            validate_document_query_limits(limits)?;
            if section_id.kind() != DocumentIdKind::Section {
                return Err(BindingError::NonCanonical(
                    "document story query section id kind mismatch",
                ));
            }
            payload.u8(2)?;
            payload.document_id(section_id)?;
            payload.u8(story_kind_tag(kind))?;
            payload.u8(story_variant_tag(variant))?;
            payload.usize(start_block)?;
            payload.query_limits(limits)?;
        }
        DocumentQuery::Sections {
            start_section,
            limits,
        } => {
            validate_document_query_limits(limits)?;
            payload.u8(3)?;
            payload.usize(start_section)?;
            payload.query_limits(limits)?;
        }
        DocumentQuery::Review { start_item, limits } => {
            validate_document_query_limits(limits)?;
            payload.u8(4)?;
            payload.usize(start_item)?;
            payload.query_limits(limits)?;
        }
    }
    encode_envelope(
        QUERY_MAGIC,
        DOCUMENT_QUERY_VERSION,
        1,
        payload.finish(),
        MAX_DOCUMENT_QUERY_BYTES,
    )
}

pub fn decode_document_query(bytes: &[u8]) -> Result<DocumentQuery, BindingError> {
    let (count, payload) = decode_envelope(
        bytes,
        QUERY_MAGIC,
        DOCUMENT_QUERY_VERSION,
        MAX_DOCUMENT_QUERY_BYTES,
        1,
    )?;
    if count != 1 {
        return Err(BindingError::NonCanonical(
            "document query envelope must contain exactly one query",
        ));
    }
    let mut decoder = Decoder::new(payload);
    let query = match decoder.u8()? {
        0 => DocumentQuery::Summary,
        1 => DocumentQuery::Body {
            start_block: decoder.usize()?,
            limits: decoder.query_limits()?,
        },
        2 => DocumentQuery::Story {
            section_id: decoder.document_id_of_kind(DocumentIdKind::Section)?,
            kind: decoder.story_kind()?,
            variant: decoder.story_variant()?,
            start_block: decoder.usize()?,
            limits: decoder.query_limits()?,
        },
        3 => DocumentQuery::Sections {
            start_section: decoder.usize()?,
            limits: decoder.query_limits()?,
        },
        4 => DocumentQuery::Review {
            start_item: decoder.usize()?,
            limits: decoder.query_limits()?,
        },
        tag => return Err(BindingError::InvalidTag(tag)),
    };
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(query)
}

pub fn encode_document_query_response(
    projection: &DocumentProjection,
) -> Result<Vec<u8>, BindingError> {
    if projection.items.len() > opengeni_artifact_kernel::document::MAX_QUERY_ITEMS
        || projection.projected_text_utf16
            > opengeni_artifact_kernel::document::MAX_QUERY_TEXT_UTF16
        || projection.projected_table_cells
            > opengeni_artifact_kernel::document::MAX_QUERY_TABLE_CELLS
        || projection.truncated != projection.next_cursor.is_some()
    {
        return Err(BindingError::Limit("document query response"));
    }
    let (actual_text, actual_cells) = document_projection_metrics(&projection.items)?;
    if actual_text != projection.projected_text_utf16
        || actual_cells != projection.projected_table_cells
    {
        return Err(BindingError::NonCanonical(
            "document query response metrics do not match its items",
        ));
    }
    let mut payload =
        Encoder::new(MAX_DOCUMENT_QUERY_RESPONSE_BYTES - HEADER_BYTES - CHECKSUM_BYTES);
    payload.u64(projection.revision)?;
    payload.optional_usize(projection.next_cursor)?;
    payload.bool(projection.truncated)?;
    payload.usize(projection.projected_text_utf16)?;
    payload.usize(projection.projected_table_cells)?;
    for item in &projection.items {
        encode_projection_item(&mut payload, item)?;
    }
    let page_extras_count = projection
        .items
        .iter()
        .filter_map(projection_page)
        .filter(|page| has_non_default_projection_page_extras(**page))
        .count();
    if page_extras_count > 0 {
        payload.u8(QUERY_RESPONSE_EXTENSION_MARKER)?;
        payload.u8(PAGE_EXTRAS_EXTENSION_VERSION)?;
        payload.count(page_extras_count)?;
        for (index, item) in projection.items.iter().enumerate() {
            let Some(page) = projection_page(item) else {
                continue;
            };
            if !has_non_default_projection_page_extras(*page) {
                continue;
            }
            payload.count(index)?;
            payload.i64(page.header_millipoints)?;
            payload.i64(page.footer_millipoints)?;
            payload.i64(page.gutter_millipoints)?;
        }
    }
    encode_envelope(
        QUERY_RESPONSE_MAGIC,
        DOCUMENT_QUERY_RESPONSE_VERSION,
        projection.items.len(),
        payload.finish(),
        MAX_DOCUMENT_QUERY_RESPONSE_BYTES,
    )
}

pub fn decode_document_query_response(bytes: &[u8]) -> Result<DocumentProjection, BindingError> {
    let (count, payload) = decode_envelope(
        bytes,
        QUERY_RESPONSE_MAGIC,
        DOCUMENT_QUERY_RESPONSE_VERSION,
        MAX_DOCUMENT_QUERY_RESPONSE_BYTES,
        opengeni_artifact_kernel::document::MAX_QUERY_ITEMS,
    )?;
    let mut decoder = Decoder::new(payload);
    let revision = decoder.u64()?;
    let next_cursor = decoder.optional_usize()?;
    let truncated = decoder.bool()?;
    if truncated != next_cursor.is_some() {
        return Err(BindingError::NonCanonical(
            "document query cursor and truncation flag disagree",
        ));
    }
    let projected_text_utf16 = decoder.usize_bounded(
        opengeni_artifact_kernel::document::MAX_QUERY_TEXT_UTF16,
        "document projected text",
    )?;
    let projected_table_cells = decoder.usize_bounded(
        opengeni_artifact_kernel::document::MAX_QUERY_TABLE_CELLS,
        "document projected table cells",
    )?;
    let mut items = Vec::new();
    items
        .try_reserve_exact(count)
        .map_err(|_| BindingError::Limit("document query items"))?;
    for _ in 0..count {
        items.push(decode_projection_item(&mut decoder)?);
    }
    if !decoder.is_empty() {
        decode_projection_page_extras(&mut decoder, &mut items)?;
    }
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    let projection = DocumentProjection {
        revision,
        items,
        next_cursor,
        truncated,
        projected_text_utf16,
        projected_table_cells,
    };
    if encode_document_query_response(&projection)? != bytes {
        return Err(BindingError::NonCanonical(
            "document query response is not canonically encoded",
        ));
    }
    Ok(projection)
}

pub(super) fn projection_page(item: &DocumentProjectionItem) -> Option<&PageGeometryProjection> {
    match item {
        DocumentProjectionItem::Summary(summary) => Some(&summary.page),
        DocumentProjectionItem::Section(section) => Some(&section.page),
        _ => None,
    }
}

pub(super) fn projection_page_mut(
    item: &mut DocumentProjectionItem,
) -> Option<&mut PageGeometryProjection> {
    match item {
        DocumentProjectionItem::Summary(summary) => Some(&mut summary.page),
        DocumentProjectionItem::Section(section) => Some(&mut section.page),
        _ => None,
    }
}

pub(super) fn has_non_default_projection_page_extras(page: PageGeometryProjection) -> bool {
    page.header_millipoints != 36_000
        || page.footer_millipoints != 36_000
        || page.gutter_millipoints != 0
}

pub(super) fn decode_projection_page_extras(
    decoder: &mut Decoder<'_>,
    items: &mut [DocumentProjectionItem],
) -> Result<(), BindingError> {
    if items.is_empty() {
        return Err(BindingError::NonCanonical(
            "document page extras require a page item",
        ));
    }
    if decoder.u8()? != QUERY_RESPONSE_EXTENSION_MARKER {
        return Err(BindingError::NonCanonical(
            "unknown document query response extension",
        ));
    }
    let extension_version = decoder.u8()?;
    if extension_version != PAGE_EXTRAS_EXTENSION_VERSION {
        return Err(BindingError::UnsupportedVersion(u16::from(
            extension_version,
        )));
    }
    let extras_count = decoder.count(items.len())?;
    if extras_count == 0 {
        return Err(BindingError::NonCanonical(
            "empty document page extras extension",
        ));
    }
    let mut previous_index = None;
    for _ in 0..extras_count {
        let index = decoder.count(items.len().saturating_sub(1))?;
        if previous_index.is_some_and(|previous| index <= previous) {
            return Err(BindingError::NonCanonical(
                "document page extras are not strictly ordered",
            ));
        }
        previous_index = Some(index);
        let page = projection_page_mut(&mut items[index]).ok_or(BindingError::NonCanonical(
            "document page extras reference a non-page item",
        ))?;
        page.header_millipoints = decoder.i64()?;
        page.footer_millipoints = decoder.i64()?;
        page.gutter_millipoints = decoder.i64()?;
        if !has_non_default_projection_page_extras(*page) {
            return Err(BindingError::NonCanonical("redundant document page extras"));
        }
    }
    Ok(())
}

pub(super) fn validate_document_query_limits(
    limits: DocumentQueryLimits,
) -> Result<(), BindingError> {
    if limits.max_items == 0
        || limits.max_items > opengeni_artifact_kernel::document::MAX_QUERY_ITEMS
        || limits.max_text_utf16 == 0
        || limits.max_text_utf16 > opengeni_artifact_kernel::document::MAX_QUERY_TEXT_UTF16
        || limits.max_table_cells == 0
        || limits.max_table_cells > opengeni_artifact_kernel::document::MAX_QUERY_TABLE_CELLS
    {
        return Err(BindingError::InvalidQuery("invalid document query limits"));
    }
    Ok(())
}

pub(super) fn document_projection_metrics(
    items: &[DocumentProjectionItem],
) -> Result<(usize, usize), BindingError> {
    let mut text = 0_usize;
    let mut cells = 0_usize;
    for item in items {
        match item {
            DocumentProjectionItem::Summary(_)
            | DocumentProjectionItem::Section(_)
            | DocumentProjectionItem::PageBreak(_) => {}
            DocumentProjectionItem::Paragraph(paragraph) => {
                for run in &paragraph.runs {
                    text = text
                        .checked_add(run.text.encode_utf16().count())
                        .ok_or(BindingError::Limit("document projected text"))?;
                }
            }
            DocumentProjectionItem::Table(table) => {
                for row in &table.rows {
                    cells = cells
                        .checked_add(row.len())
                        .ok_or(BindingError::Limit("document projected table cells"))?;
                    for cell in row {
                        for run in cell {
                            text = text
                                .checked_add(run.text.encode_utf16().count())
                                .ok_or(BindingError::Limit("document projected text"))?;
                        }
                    }
                }
            }
            DocumentProjectionItem::Review(ReviewItem::Comment(comment)) => {
                for reply in &comment.replies {
                    for value in [&reply.author, &reply.text, &reply.created_at] {
                        text = text
                            .checked_add(value.encode_utf16().count())
                            .ok_or(BindingError::Limit("document projected text"))?;
                    }
                }
            }
            DocumentProjectionItem::Review(ReviewItem::TrackedChange(change)) => {
                text = text
                    .checked_add(change.author.encode_utf16().count())
                    .and_then(|value| value.checked_add(change.created_at.encode_utf16().count()))
                    .ok_or(BindingError::Limit("document projected text"))?;
            }
        }
    }
    if text > opengeni_artifact_kernel::document::MAX_QUERY_TEXT_UTF16
        || cells > opengeni_artifact_kernel::document::MAX_QUERY_TABLE_CELLS
    {
        return Err(BindingError::Limit("document query response"));
    }
    Ok((text, cells))
}

pub(super) fn encode_projection_item(
    encoder: &mut Encoder,
    item: &DocumentProjectionItem,
) -> Result<(), BindingError> {
    match item {
        DocumentProjectionItem::Summary(summary) => {
            encoder.u8(0)?;
            encoder.u64(summary.id_namespace)?;
            encoder.u64(summary.revision)?;
            encoder.u64(summary.next_id_counter)?;
            encoder.usize(summary.block_count)?;
            encoder.usize(summary.section_count)?;
            encoder.usize(summary.comment_count)?;
            encoder.usize(summary.tracked_change_count)?;
            encoder.bool(summary.even_and_odd_headers)?;
            encoder.bool(summary.track_revisions)?;
            encoder.page_projection(summary.page)
        }
        DocumentProjectionItem::Section(section) => {
            ensure_document_id_kind(section.id, DocumentIdKind::Section)?;
            encoder.u8(1)?;
            encoder.document_id(section.id)?;
            encoder.usize(section.start_block_index)?;
            encoder.bool(section.title_page)?;
            encoder.page_projection(section.page)?;
            for count in section.header_block_counts {
                encoder.usize(count)?;
            }
            for count in section.footer_block_counts {
                encoder.usize(count)?;
            }
            Ok(())
        }
        DocumentProjectionItem::Paragraph(paragraph) => {
            ensure_document_id_kind(paragraph.id, DocumentIdKind::Paragraph)?;
            encoder.u8(2)?;
            encoder.document_id(paragraph.id)?;
            encoder.runs(&paragraph.runs)?;
            encoder.paragraph_style(&paragraph.style)
        }
        DocumentProjectionItem::Table(table) => {
            ensure_document_id_kind(table.id, DocumentIdKind::Table)?;
            encoder.u8(3)?;
            encoder.document_id(table.id)?;
            encoder.table_rows(&table.rows)?;
            encoder.table_style(&table.style)
        }
        DocumentProjectionItem::PageBreak(id) => {
            ensure_document_id_kind(*id, DocumentIdKind::PageBreak)?;
            encoder.u8(4)?;
            encoder.document_id(*id)
        }
        DocumentProjectionItem::Review(ReviewItem::Comment(comment)) => {
            ensure_document_id_kind(comment.id, DocumentIdKind::Comment)?;
            ensure_document_id_kind(comment.block_id, DocumentIdKind::Paragraph)?;
            encoder.u8(5)?;
            encoder.document_id(comment.id)?;
            encoder.document_id(comment.block_id)?;
            encoder.text_range(comment.range)?;
            encoder.bool(comment.resolved)?;
            encoder.count(comment.replies.len())?;
            for reply in &comment.replies {
                encoder.comment_reply(reply)?;
            }
            Ok(())
        }
        DocumentProjectionItem::Review(ReviewItem::TrackedChange(change)) => {
            ensure_document_id_kind(change.id, DocumentIdKind::TrackedChange)?;
            ensure_document_id_kind(change.block_id, DocumentIdKind::Paragraph)?;
            encoder.u8(6)?;
            encoder.document_id(change.id)?;
            encoder.document_id(change.block_id)?;
            encoder.u8(match change.kind {
                TrackedChangeKind::Insert => 1,
                TrackedChangeKind::Delete => 2,
            })?;
            encoder.text_range(change.range)?;
            encoder.string(&change.author)?;
            encoder.string(&change.created_at)
        }
    }
}

pub(super) fn decode_projection_item(
    decoder: &mut Decoder<'_>,
) -> Result<DocumentProjectionItem, BindingError> {
    match decoder.u8()? {
        0 => Ok(DocumentProjectionItem::Summary(DocumentSummaryProjection {
            id_namespace: decoder.u64()?,
            revision: decoder.u64()?,
            next_id_counter: decoder.u64()?,
            block_count: decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document block count")?,
            section_count: decoder
                .usize_bounded(MAX_DOCUMENT_SECTIONS, "document section count")?,
            comment_count: decoder.usize_bounded(
                opengeni_artifact_kernel::document::MAX_COMMENTS,
                "document comment count",
            )?,
            tracked_change_count: decoder.usize_bounded(
                opengeni_artifact_kernel::document::MAX_TRACKED_CHANGES,
                "document tracked-change count",
            )?,
            even_and_odd_headers: decoder.bool()?,
            track_revisions: decoder.bool()?,
            page: decoder.page_projection()?,
        })),
        1 => Ok(DocumentProjectionItem::Section(SectionProjection {
            id: decoder.document_id_of_kind(DocumentIdKind::Section)?,
            start_block_index: decoder
                .usize_bounded(MAX_DOCUMENT_BLOCKS, "document section block index")?,
            title_page: decoder.bool()?,
            page: decoder.page_projection()?,
            header_block_counts: [
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document header blocks")?,
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document header blocks")?,
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document header blocks")?,
            ],
            footer_block_counts: [
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document footer blocks")?,
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document footer blocks")?,
                decoder.usize_bounded(MAX_DOCUMENT_BLOCKS, "document footer blocks")?,
            ],
        })),
        2 => Ok(DocumentProjectionItem::Paragraph(Paragraph {
            id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            runs: decoder.runs()?,
            style: decoder.paragraph_style()?,
        })),
        3 => Ok(DocumentProjectionItem::Table(Table {
            id: decoder.document_id_of_kind(DocumentIdKind::Table)?,
            rows: decoder.table_rows()?,
            style: decoder.table_style()?,
        })),
        4 => Ok(DocumentProjectionItem::PageBreak(
            decoder.document_id_of_kind(DocumentIdKind::PageBreak)?,
        )),
        5 => {
            let id = decoder.document_id_of_kind(DocumentIdKind::Comment)?;
            let block_id = decoder.document_id_of_kind(DocumentIdKind::Paragraph)?;
            let range = decoder.text_range()?;
            let resolved = decoder.bool()?;
            let count = decoder.count(MAX_COMMENT_REPLIES)?;
            let mut replies = Vec::new();
            replies
                .try_reserve_exact(count)
                .map_err(|_| BindingError::Limit("document comment replies"))?;
            for _ in 0..count {
                replies.push(decoder.comment_reply()?);
            }
            Ok(DocumentProjectionItem::Review(ReviewItem::Comment(
                CommentThread {
                    id,
                    block_id,
                    range,
                    resolved,
                    replies,
                },
            )))
        }
        6 => Ok(DocumentProjectionItem::Review(ReviewItem::TrackedChange(
            TrackedChange {
                id: decoder.document_id_of_kind(DocumentIdKind::TrackedChange)?,
                block_id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
                kind: match decoder.u8()? {
                    1 => TrackedChangeKind::Insert,
                    2 => TrackedChangeKind::Delete,
                    tag => return Err(BindingError::InvalidTag(tag)),
                },
                range: decoder.text_range()?,
                author: decoder.string()?,
                created_at: decoder.string()?,
            },
        ))),
        tag => Err(BindingError::InvalidTag(tag)),
    }
}
