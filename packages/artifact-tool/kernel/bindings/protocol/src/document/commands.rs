//! Encoding, decoding and sizing the commands of a document batch.

use super::super::BindingError;
use opengeni_artifact_kernel::document::{
    Document, DocumentBatch, DocumentCommand, DocumentId, DocumentIdKind, PageGeometry, SectionIds,
    TextRun, TextStyle, TextStylePatch, TrackedChangeKind, MAX_TEXT_RUNS,
};
use std::collections::BTreeMap;

use super::wire::{decode_envelope, encode_envelope, ensure_document_id_kind, Decoder, Encoder};
use super::{
    CHECKSUM_BYTES, COMMAND_MAGIC, DOCUMENT_COMMAND_VERSION, HEADER_BYTES, MAX_DOCUMENT_COMMANDS,
};

pub fn encode_document_command_batch(batch: &DocumentBatch) -> Result<Vec<u8>, BindingError> {
    if batch.commands().len() > MAX_DOCUMENT_COMMANDS {
        return Err(BindingError::Limit("document command count"));
    }
    let mut payload =
        Encoder::new(super::super::MAX_COMMAND_ENVELOPE_BYTES - HEADER_BYTES - CHECKSUM_BYTES);
    for command in batch.commands() {
        encode_command(&mut payload, command)?;
    }
    encode_envelope(
        COMMAND_MAGIC,
        DOCUMENT_COMMAND_VERSION,
        batch.commands().len(),
        payload.finish(),
        super::super::MAX_COMMAND_ENVELOPE_BYTES,
    )
}

pub fn decode_document_command_batch(bytes: &[u8]) -> Result<DocumentBatch, BindingError> {
    decode_document_command_batch_with_limit(bytes, super::super::MAX_COMMAND_ENVELOPE_BYTES)
}

pub(super) fn decode_document_command_batch_with_limit(
    bytes: &[u8],
    maximum: usize,
) -> Result<DocumentBatch, BindingError> {
    let (count, payload) = decode_envelope(
        bytes,
        COMMAND_MAGIC,
        DOCUMENT_COMMAND_VERSION,
        maximum,
        MAX_DOCUMENT_COMMANDS,
    )?;
    let mut decoder = Decoder::new(payload);
    let mut commands = Vec::new();
    commands
        .try_reserve_exact(count)
        .map_err(|_| BindingError::Limit("document command count"))?;
    for _ in 0..count {
        commands.push(decode_command(&mut decoder)?);
    }
    if !decoder.is_empty() {
        return Err(BindingError::TrailingBytes);
    }
    Ok(DocumentBatch::from_commands(commands))
}

#[derive(Clone, Copy, Debug, Default)]
pub(super) struct ParagraphGrowth {
    pub(super) run_count: usize,
    pub(super) maximum_style_bytes: usize,
}

pub(super) fn document_dynamic_growth_bound(
    document: &Document,
    batch: &DocumentBatch,
) -> Result<usize, BindingError> {
    let mut paragraphs = BTreeMap::<DocumentId, ParagraphGrowth>::new();
    let mut growth = 0_usize;
    for command in batch.commands() {
        match command {
            DocumentCommand::AddParagraph { id, runs, .. } => {
                paragraphs.insert(*id, paragraph_growth(runs));
            }
            DocumentCommand::EditParagraph { id, style, .. } => {
                let info = paragraph_growth_for(document, &mut paragraphs, *id);
                let inserted_style = style.as_ref().map_or(0, text_style_encoded_size);
                let maximum_style_bytes = info.maximum_style_bytes.max(inserted_style);
                let split_growth = maximum_style_bytes
                    .checked_mul(2)
                    .ok_or(BindingError::Limit("document snapshot growth"))?;
                growth = growth
                    .checked_add(split_growth)
                    .ok_or(BindingError::Limit("document snapshot growth"))?;
                paragraphs.insert(
                    *id,
                    ParagraphGrowth {
                        run_count: info.run_count.saturating_add(2).min(MAX_TEXT_RUNS),
                        maximum_style_bytes,
                    },
                );
            }
            DocumentCommand::FormatParagraph { id, style, .. } => {
                let info = paragraph_growth_for(document, &mut paragraphs, *id);
                let patch_growth = text_style_patch_maximum_growth(style);
                let repeated = info
                    .run_count
                    .checked_mul(patch_growth)
                    .ok_or(BindingError::Limit("document snapshot growth"))?;
                let boundary = info
                    .maximum_style_bytes
                    .checked_add(patch_growth)
                    .and_then(|value| value.checked_mul(2))
                    .ok_or(BindingError::Limit("document snapshot growth"))?;
                growth = growth
                    .checked_add(repeated)
                    .and_then(|value| value.checked_add(boundary))
                    .ok_or(BindingError::Limit("document snapshot growth"))?;
                paragraphs.insert(
                    *id,
                    ParagraphGrowth {
                        run_count: info.run_count.saturating_add(2).min(MAX_TEXT_RUNS),
                        maximum_style_bytes: info
                            .maximum_style_bytes
                            .checked_add(patch_growth)
                            .ok_or(BindingError::Limit("document snapshot growth"))?,
                    },
                );
            }
            _ => {}
        }
    }
    Ok(growth)
}

pub(super) fn paragraph_growth_for(
    document: &Document,
    cache: &mut BTreeMap<DocumentId, ParagraphGrowth>,
    id: DocumentId,
) -> ParagraphGrowth {
    if let Some(info) = cache.get(&id) {
        return *info;
    }
    let info = document
        .paragraph(id)
        .map_or_else(ParagraphGrowth::default, |paragraph| {
            paragraph_growth(&paragraph.runs)
        });
    cache.insert(id, info);
    info
}

pub(super) fn paragraph_growth(runs: &[TextRun]) -> ParagraphGrowth {
    ParagraphGrowth {
        run_count: runs.len(),
        maximum_style_bytes: runs
            .iter()
            .map(|run| text_style_encoded_size(&run.style))
            .max()
            .unwrap_or(1),
    }
}

pub(super) fn text_style_encoded_size(style: &TextStyle) -> usize {
    1 + style
        .font_family
        .as_ref()
        .map_or(0, |value| 4_usize.saturating_add(value.len()))
        + style.font_size_pt.map_or(0, |_| 8)
        + style
            .color
            .as_ref()
            .map_or(0, |value| 4_usize.saturating_add(value.len()))
        + [style.bold, style.italic, style.underline, style.strike]
            .into_iter()
            .flatten()
            .count()
}

pub(super) fn text_style_patch_maximum_growth(patch: &TextStylePatch) -> usize {
    patch
        .font_family
        .as_ref()
        .and_then(Option::as_ref)
        .map_or(0, |value| 4_usize.saturating_add(value.len()))
        + patch.font_size_pt.flatten().map_or(0, |_| 8)
        + patch
            .color
            .as_ref()
            .and_then(Option::as_ref)
            .map_or(0, |value| 4_usize.saturating_add(value.len()))
        + [patch.bold, patch.italic, patch.underline, patch.strike]
            .into_iter()
            .filter(|value| value.is_some_and(|inner| inner.is_some()))
            .count()
}

pub(super) fn encode_command(
    encoder: &mut Encoder,
    command: &DocumentCommand,
) -> Result<(), BindingError> {
    match command {
        DocumentCommand::SetDocumentFlags {
            even_and_odd_headers,
            track_revisions,
        } => {
            encoder.u8(0)?;
            encoder.optional_optional_bool(*even_and_odd_headers)?;
            encoder.optional_optional_bool(*track_revisions)
        }
        DocumentCommand::AddParagraph {
            target,
            id,
            runs,
            style,
        } => {
            ensure_document_id_kind(*id, DocumentIdKind::Paragraph)?;
            encoder.u8(1)?;
            encoder.story_target(*target)?;
            encoder.document_id(*id)?;
            encoder.runs(runs)?;
            encoder.paragraph_style(style)
        }
        DocumentCommand::EditParagraph {
            id,
            range,
            replacement,
            style,
        } => {
            ensure_document_id_kind(*id, DocumentIdKind::Paragraph)?;
            encoder.u8(2)?;
            encoder.document_id(*id)?;
            encoder.text_range(*range)?;
            encoder.content_string(replacement)?;
            encoder.optional_text_style(style.as_ref())
        }
        DocumentCommand::FormatParagraph { id, range, style } => {
            ensure_document_id_kind(*id, DocumentIdKind::Paragraph)?;
            encoder.u8(3)?;
            encoder.document_id(*id)?;
            encoder.text_range(*range)?;
            encoder.text_style_patch(style)
        }
        DocumentCommand::SetParagraphStyle { id, style } => {
            ensure_document_id_kind(*id, DocumentIdKind::Paragraph)?;
            encoder.u8(4)?;
            encoder.document_id(*id)?;
            encoder.paragraph_style(style)
        }
        DocumentCommand::AddTable {
            target,
            id,
            rows,
            style,
        } => {
            ensure_document_id_kind(*id, DocumentIdKind::Table)?;
            encoder.u8(5)?;
            encoder.story_target(*target)?;
            encoder.document_id(*id)?;
            encoder.table_rows(rows)?;
            encoder.table_style(style)
        }
        DocumentCommand::SetTableStyle { id, style } => {
            ensure_document_id_kind(*id, DocumentIdKind::Table)?;
            encoder.u8(6)?;
            encoder.document_id(*id)?;
            encoder.table_style(style)
        }
        DocumentCommand::AddPageBreak { id } => {
            ensure_document_id_kind(*id, DocumentIdKind::PageBreak)?;
            encoder.u8(7)?;
            encoder.document_id(*id)
        }
        DocumentCommand::AddSection {
            ids,
            page,
            title_page,
        } => {
            ensure_default_page_extras(*page)?;
            for (id, kind) in ids.all().into_iter().zip([
                DocumentIdKind::Section,
                DocumentIdKind::Header,
                DocumentIdKind::Header,
                DocumentIdKind::Header,
                DocumentIdKind::Footer,
                DocumentIdKind::Footer,
                DocumentIdKind::Footer,
            ]) {
                ensure_document_id_kind(id, kind)?;
            }
            encoder.u8(8)?;
            for id in ids.all() {
                encoder.document_id(id)?;
            }
            encoder.page(*page)?;
            encoder.optional_bool(*title_page)
        }
        DocumentCommand::SetSectionTitlePage { id, title_page } => {
            ensure_document_id_kind(*id, DocumentIdKind::Section)?;
            encoder.u8(9)?;
            encoder.document_id(*id)?;
            encoder.optional_bool(*title_page)
        }
        DocumentCommand::AddComment {
            id,
            paragraph_id,
            range,
            resolved,
            root,
        } => {
            ensure_document_id_kind(*id, DocumentIdKind::Comment)?;
            ensure_document_id_kind(*paragraph_id, DocumentIdKind::Paragraph)?;
            encoder.u8(10)?;
            encoder.document_id(*id)?;
            encoder.document_id(*paragraph_id)?;
            encoder.text_range(*range)?;
            encoder.bool(*resolved)?;
            encoder.comment_reply(root)
        }
        DocumentCommand::AddCommentReply { id, reply } => {
            ensure_document_id_kind(*id, DocumentIdKind::Comment)?;
            encoder.u8(11)?;
            encoder.document_id(*id)?;
            encoder.comment_reply(reply)
        }
        DocumentCommand::SetCommentResolved { id, resolved } => {
            ensure_document_id_kind(*id, DocumentIdKind::Comment)?;
            encoder.u8(12)?;
            encoder.document_id(*id)?;
            encoder.bool(*resolved)
        }
        DocumentCommand::AddTrackedChange {
            id,
            paragraph_id,
            range,
            kind,
            author,
            created_at,
        } => {
            ensure_document_id_kind(*id, DocumentIdKind::TrackedChange)?;
            ensure_document_id_kind(*paragraph_id, DocumentIdKind::Paragraph)?;
            encoder.u8(13)?;
            encoder.document_id(*id)?;
            encoder.document_id(*paragraph_id)?;
            encoder.text_range(*range)?;
            encoder.u8(match kind {
                TrackedChangeKind::Insert => 1,
                TrackedChangeKind::Delete => 2,
            })?;
            encoder.string(author)?;
            encoder.string(created_at)
        }
        DocumentCommand::SetSectionPage { id, page } => {
            ensure_document_id_kind(*id, DocumentIdKind::Section)?;
            encoder.u8(14)?;
            encoder.document_id(*id)?;
            encoder.page_with_extras(*page)
        }
    }
}

pub(super) fn ensure_default_page_extras(page: PageGeometry) -> Result<(), BindingError> {
    if page.header_pt != 36.0 || page.footer_pt != 36.0 || page.gutter_pt != 0.0 {
        return Err(BindingError::NonCanonical(
            "section.add page extras require section.page.set",
        ));
    }
    Ok(())
}

pub(super) fn decode_command(decoder: &mut Decoder<'_>) -> Result<DocumentCommand, BindingError> {
    match decoder.u8()? {
        0 => Ok(DocumentCommand::SetDocumentFlags {
            even_and_odd_headers: decoder.optional_optional_bool()?,
            track_revisions: decoder.optional_optional_bool()?,
        }),
        1 => Ok(DocumentCommand::AddParagraph {
            target: decoder.story_target()?,
            id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            runs: decoder.runs()?,
            style: decoder.paragraph_style()?,
        }),
        2 => Ok(DocumentCommand::EditParagraph {
            id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            range: decoder.text_range()?,
            replacement: decoder.content_string()?,
            style: decoder.optional_text_style()?,
        }),
        3 => Ok(DocumentCommand::FormatParagraph {
            id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            range: decoder.text_range()?,
            style: decoder.text_style_patch()?,
        }),
        4 => Ok(DocumentCommand::SetParagraphStyle {
            id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            style: decoder.paragraph_style()?,
        }),
        5 => Ok(DocumentCommand::AddTable {
            target: decoder.story_target()?,
            id: decoder.document_id_of_kind(DocumentIdKind::Table)?,
            rows: decoder.table_rows()?,
            style: decoder.table_style()?,
        }),
        6 => Ok(DocumentCommand::SetTableStyle {
            id: decoder.document_id_of_kind(DocumentIdKind::Table)?,
            style: decoder.table_style()?,
        }),
        7 => Ok(DocumentCommand::AddPageBreak {
            id: decoder.document_id_of_kind(DocumentIdKind::PageBreak)?,
        }),
        8 => Ok(DocumentCommand::AddSection {
            ids: SectionIds {
                section: decoder.document_id_of_kind(DocumentIdKind::Section)?,
                header_default: decoder.document_id_of_kind(DocumentIdKind::Header)?,
                header_first: decoder.document_id_of_kind(DocumentIdKind::Header)?,
                header_even: decoder.document_id_of_kind(DocumentIdKind::Header)?,
                footer_default: decoder.document_id_of_kind(DocumentIdKind::Footer)?,
                footer_first: decoder.document_id_of_kind(DocumentIdKind::Footer)?,
                footer_even: decoder.document_id_of_kind(DocumentIdKind::Footer)?,
            },
            page: decoder.page()?,
            title_page: decoder.optional_bool()?,
        }),
        9 => Ok(DocumentCommand::SetSectionTitlePage {
            id: decoder.document_id_of_kind(DocumentIdKind::Section)?,
            title_page: decoder.optional_bool()?,
        }),
        10 => Ok(DocumentCommand::AddComment {
            id: decoder.document_id_of_kind(DocumentIdKind::Comment)?,
            paragraph_id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            range: decoder.text_range()?,
            resolved: decoder.bool()?,
            root: decoder.comment_reply()?,
        }),
        11 => Ok(DocumentCommand::AddCommentReply {
            id: decoder.document_id_of_kind(DocumentIdKind::Comment)?,
            reply: decoder.comment_reply()?,
        }),
        12 => Ok(DocumentCommand::SetCommentResolved {
            id: decoder.document_id_of_kind(DocumentIdKind::Comment)?,
            resolved: decoder.bool()?,
        }),
        13 => Ok(DocumentCommand::AddTrackedChange {
            id: decoder.document_id_of_kind(DocumentIdKind::TrackedChange)?,
            paragraph_id: decoder.document_id_of_kind(DocumentIdKind::Paragraph)?,
            range: decoder.text_range()?,
            kind: match decoder.u8()? {
                1 => TrackedChangeKind::Insert,
                2 => TrackedChangeKind::Delete,
                tag => return Err(BindingError::InvalidTag(tag)),
            },
            author: decoder.string()?,
            created_at: decoder.string()?,
        }),
        14 => Ok(DocumentCommand::SetSectionPage {
            id: decoder.document_id_of_kind(DocumentIdKind::Section)?,
            page: decoder.page_with_extras()?,
        }),
        tag => Err(BindingError::InvalidTag(tag)),
    }
}
