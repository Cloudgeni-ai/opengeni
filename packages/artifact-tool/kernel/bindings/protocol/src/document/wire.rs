//! Writing and reading the bounded byte format of document values.

use super::super::{checksum, BindingError};
use opengeni_artifact_kernel::document::{
    CommentReply, DocumentId, DocumentIdKind, DocumentQueryLimits, ListKind, ListStyle,
    PageGeometry, PageGeometryProjection, ParagraphAlignment, ParagraphStyle, StoryKind,
    StoryTarget, StoryVariant, TableStyle, TextRange, TextRun, TextStyle, TextStylePatch,
    MAX_TABLE_CELLS, MAX_TEXT_RUNS, MAX_TEXT_UTF16,
};

use super::queries::validate_document_query_limits;
use super::{map_document_error, CHECKSUM_BYTES, HEADER_BYTES, MAX_DOCUMENT_COMMAND_STRING_BYTES};

pub(super) fn ensure_document_id_kind(
    id: DocumentId,
    expected: DocumentIdKind,
) -> Result<(), BindingError> {
    if id.kind() != expected {
        return Err(BindingError::NonCanonical("document id kind mismatch"));
    }
    Ok(())
}

pub(super) fn document_id_kind_tag(kind: DocumentIdKind) -> u8 {
    match kind {
        DocumentIdKind::Paragraph => 1,
        DocumentIdKind::Table => 2,
        DocumentIdKind::PageBreak => 3,
        DocumentIdKind::Section => 4,
        DocumentIdKind::Header => 5,
        DocumentIdKind::Footer => 6,
        DocumentIdKind::Comment => 7,
        DocumentIdKind::TrackedChange => 8,
    }
}

pub(super) fn document_id_kind_from_tag(tag: u8) -> Result<DocumentIdKind, BindingError> {
    match tag {
        1 => Ok(DocumentIdKind::Paragraph),
        2 => Ok(DocumentIdKind::Table),
        3 => Ok(DocumentIdKind::PageBreak),
        4 => Ok(DocumentIdKind::Section),
        5 => Ok(DocumentIdKind::Header),
        6 => Ok(DocumentIdKind::Footer),
        7 => Ok(DocumentIdKind::Comment),
        8 => Ok(DocumentIdKind::TrackedChange),
        tag => Err(BindingError::InvalidTag(tag)),
    }
}

pub(super) fn story_kind_tag(kind: StoryKind) -> u8 {
    match kind {
        StoryKind::Header => 1,
        StoryKind::Footer => 2,
    }
}

pub(super) fn story_variant_tag(variant: StoryVariant) -> u8 {
    match variant {
        StoryVariant::Default => 1,
        StoryVariant::First => 2,
        StoryVariant::Even => 3,
    }
}

pub(super) fn paragraph_alignment_tag(alignment: ParagraphAlignment) -> u8 {
    match alignment {
        ParagraphAlignment::Left => 1,
        ParagraphAlignment::Center => 2,
        ParagraphAlignment::Right => 3,
        ParagraphAlignment::Justify => 4,
    }
}

pub(super) struct Encoder {
    pub(super) bytes: Vec<u8>,
    pub(super) maximum: usize,
    pub(super) total_runs: usize,
    pub(super) total_text_utf16: usize,
    pub(super) total_table_cells: usize,
}

impl Encoder {
    pub(super) fn new(maximum: usize) -> Self {
        Self {
            bytes: Vec::new(),
            maximum,
            total_runs: 0,
            total_text_utf16: 0,
            total_table_cells: 0,
        }
    }

    pub(super) fn reserve(&mut self, additional: usize) -> Result<(), BindingError> {
        let next = self
            .bytes
            .len()
            .checked_add(additional)
            .ok_or(BindingError::Limit("document payload"))?;
        if next > self.maximum {
            return Err(BindingError::Limit("document payload"));
        }
        self.bytes
            .try_reserve(additional)
            .map_err(|_| BindingError::Limit("document payload"))?;
        Ok(())
    }

    pub(super) fn bytes(&mut self, bytes: &[u8]) -> Result<(), BindingError> {
        self.reserve(bytes.len())?;
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }

    pub(super) fn u8(&mut self, value: u8) -> Result<(), BindingError> {
        self.bytes(&[value])
    }

    pub(super) fn u16(&mut self, value: u16) -> Result<(), BindingError> {
        self.bytes(&value.to_le_bytes())
    }

    pub(super) fn u32(&mut self, value: u32) -> Result<(), BindingError> {
        self.bytes(&value.to_le_bytes())
    }

    pub(super) fn u64(&mut self, value: u64) -> Result<(), BindingError> {
        self.bytes(&value.to_le_bytes())
    }

    pub(super) fn usize(&mut self, value: usize) -> Result<(), BindingError> {
        self.u64(u64::try_from(value).map_err(|_| BindingError::Limit("document count"))?)
    }

    pub(super) fn optional_usize(&mut self, value: Option<usize>) -> Result<(), BindingError> {
        match value {
            None => self.u8(0),
            Some(value) => {
                self.u8(1)?;
                self.usize(value)
            }
        }
    }

    pub(super) fn i64(&mut self, value: i64) -> Result<(), BindingError> {
        self.bytes(&value.to_le_bytes())
    }

    pub(super) fn f64(&mut self, value: f64) -> Result<(), BindingError> {
        if !value.is_finite() || (value == 0.0 && value.is_sign_negative()) {
            return Err(BindingError::NonCanonical(
                "document numbers must be finite and encode zero with a positive sign",
            ));
        }
        self.u64(value.to_bits())
    }

    pub(super) fn bool(&mut self, value: bool) -> Result<(), BindingError> {
        self.u8(u8::from(value))
    }

    pub(super) fn optional_bool(&mut self, value: Option<bool>) -> Result<(), BindingError> {
        self.u8(match value {
            None => 0,
            Some(false) => 1,
            Some(true) => 2,
        })
    }

    pub(super) fn optional_optional_bool(
        &mut self,
        value: Option<Option<bool>>,
    ) -> Result<(), BindingError> {
        self.u8(match value {
            None => 0,
            Some(None) => 1,
            Some(Some(false)) => 2,
            Some(Some(true)) => 3,
        })
    }

    pub(super) fn count(&mut self, value: usize) -> Result<(), BindingError> {
        self.u32(u32::try_from(value).map_err(|_| BindingError::Limit("document count"))?)
    }

    pub(super) fn query_limits(&mut self, limits: DocumentQueryLimits) -> Result<(), BindingError> {
        validate_document_query_limits(limits)?;
        self.u32(
            u32::try_from(limits.max_items)
                .map_err(|_| BindingError::Limit("document query items"))?,
        )?;
        self.u32(
            u32::try_from(limits.max_text_utf16)
                .map_err(|_| BindingError::Limit("document query text"))?,
        )?;
        self.u32(
            u32::try_from(limits.max_table_cells)
                .map_err(|_| BindingError::Limit("document query table cells"))?,
        )
    }

    pub(super) fn string(&mut self, value: &str) -> Result<(), BindingError> {
        if value.len() > MAX_DOCUMENT_COMMAND_STRING_BYTES
            || value.encode_utf16().count() > MAX_TEXT_UTF16
        {
            return Err(BindingError::Limit("document string"));
        }
        self.count(value.len())?;
        self.bytes(value.as_bytes())
    }

    pub(super) fn content_string(&mut self, value: &str) -> Result<(), BindingError> {
        self.total_text_utf16 = self
            .total_text_utf16
            .checked_add(value.encode_utf16().count())
            .ok_or(BindingError::Limit("document text"))?;
        if self.total_text_utf16 > MAX_TEXT_UTF16 {
            return Err(BindingError::Limit("document text"));
        }
        self.string(value)
    }

    pub(super) fn optional_string(&mut self, value: Option<&str>) -> Result<(), BindingError> {
        match value {
            None => self.u8(0),
            Some(value) => {
                self.u8(1)?;
                self.string(value)
            }
        }
    }

    pub(super) fn document_id(&mut self, id: DocumentId) -> Result<(), BindingError> {
        self.u8(document_id_kind_tag(id.kind()))?;
        self.u64(id.namespace())?;
        self.u64(id.counter())
    }

    pub(super) fn text_range(&mut self, range: TextRange) -> Result<(), BindingError> {
        self.u32(range.start)?;
        self.u32(range.end)
    }

    pub(super) fn story_target(&mut self, target: StoryTarget) -> Result<(), BindingError> {
        match target {
            StoryTarget::Body => self.u8(0),
            StoryTarget::Section {
                section_id,
                kind,
                variant,
            } => {
                ensure_document_id_kind(section_id, DocumentIdKind::Section)?;
                self.u8(1)?;
                self.document_id(section_id)?;
                self.u8(story_kind_tag(kind))?;
                self.u8(story_variant_tag(variant))
            }
        }
    }

    pub(super) fn page(&mut self, page: PageGeometry) -> Result<(), BindingError> {
        self.f64(page.width_pt)?;
        self.f64(page.height_pt)?;
        self.f64(page.margin_top_pt)?;
        self.f64(page.margin_right_pt)?;
        self.f64(page.margin_bottom_pt)?;
        self.f64(page.margin_left_pt)
    }

    pub(super) fn page_with_extras(&mut self, page: PageGeometry) -> Result<(), BindingError> {
        self.page(page)?;
        self.f64(page.header_pt)?;
        self.f64(page.footer_pt)?;
        self.f64(page.gutter_pt)
    }

    pub(super) fn page_projection(
        &mut self,
        page: PageGeometryProjection,
    ) -> Result<(), BindingError> {
        self.i64(page.width_millipoints)?;
        self.i64(page.height_millipoints)?;
        self.i64(page.margin_top_millipoints)?;
        self.i64(page.margin_right_millipoints)?;
        self.i64(page.margin_bottom_millipoints)?;
        self.i64(page.margin_left_millipoints)
    }

    pub(super) fn runs(&mut self, runs: &[TextRun]) -> Result<(), BindingError> {
        self.total_runs = self
            .total_runs
            .checked_add(runs.len())
            .ok_or(BindingError::Limit("document text runs"))?;
        if self.total_runs > MAX_TEXT_RUNS {
            return Err(BindingError::Limit("document text runs"));
        }
        self.count(runs.len())?;
        for run in runs {
            self.content_string(&run.text)?;
            self.text_style(&run.style)?;
        }
        Ok(())
    }

    pub(super) fn text_style(&mut self, style: &TextStyle) -> Result<(), BindingError> {
        let mask = u8::from(style.font_family.is_some())
            | (u8::from(style.font_size_pt.is_some()) << 1)
            | (u8::from(style.color.is_some()) << 2)
            | (u8::from(style.bold.is_some()) << 3)
            | (u8::from(style.italic.is_some()) << 4)
            | (u8::from(style.underline.is_some()) << 5)
            | (u8::from(style.strike.is_some()) << 6);
        self.u8(mask)?;
        if let Some(value) = &style.font_family {
            self.string(value)?;
        }
        if let Some(value) = style.font_size_pt {
            self.f64(value)?;
        }
        if let Some(value) = &style.color {
            self.string(value)?;
        }
        for value in [style.bold, style.italic, style.underline, style.strike]
            .into_iter()
            .flatten()
        {
            self.bool(value)?;
        }
        Ok(())
    }

    pub(super) fn optional_text_style(
        &mut self,
        style: Option<&TextStyle>,
    ) -> Result<(), BindingError> {
        match style {
            None => self.u8(0),
            Some(style) => {
                self.u8(1)?;
                self.text_style(style)
            }
        }
    }

    pub(super) fn text_style_patch(&mut self, patch: &TextStylePatch) -> Result<(), BindingError> {
        self.patch_string(patch.font_family.as_ref())?;
        self.patch_f64(patch.font_size_pt)?;
        self.patch_string(patch.color.as_ref())?;
        self.patch_bool(patch.bold)?;
        self.patch_bool(patch.italic)?;
        self.patch_bool(patch.underline)?;
        self.patch_bool(patch.strike)
    }

    pub(super) fn patch_string(
        &mut self,
        value: Option<&Option<String>>,
    ) -> Result<(), BindingError> {
        match value {
            None => self.u8(0),
            Some(None) => self.u8(1),
            Some(Some(value)) => {
                self.u8(2)?;
                self.string(value)
            }
        }
    }

    pub(super) fn patch_f64(&mut self, value: Option<Option<f64>>) -> Result<(), BindingError> {
        match value {
            None => self.u8(0),
            Some(None) => self.u8(1),
            Some(Some(value)) => {
                self.u8(2)?;
                self.f64(value)
            }
        }
    }

    pub(super) fn patch_bool(&mut self, value: Option<Option<bool>>) -> Result<(), BindingError> {
        self.u8(match value {
            None => 0,
            Some(None) => 1,
            Some(Some(false)) => 2,
            Some(Some(true)) => 3,
        })
    }

    pub(super) fn paragraph_style(&mut self, style: &ParagraphStyle) -> Result<(), BindingError> {
        let mask = u16::from(style.heading_level.is_some())
            | (u16::from(style.alignment.is_some()) << 1)
            | (u16::from(style.space_before_pt.is_some()) << 2)
            | (u16::from(style.space_after_pt.is_some()) << 3)
            | (u16::from(style.line_height.is_some()) << 4)
            | (u16::from(style.keep_next.is_some()) << 5)
            | (u16::from(style.page_break_before.is_some()) << 6)
            | (u16::from(style.list.is_some()) << 7);
        self.u16(mask)?;
        if let Some(value) = style.heading_level {
            self.u8(value)?;
        }
        if let Some(value) = style.alignment {
            self.u8(paragraph_alignment_tag(value))?;
        }
        for value in [
            style.space_before_pt,
            style.space_after_pt,
            style.line_height,
        ]
        .into_iter()
        .flatten()
        {
            self.f64(value)?;
        }
        for value in [style.keep_next, style.page_break_before]
            .into_iter()
            .flatten()
        {
            self.bool(value)?;
        }
        if let Some(list) = &style.list {
            self.u8(match list.kind {
                ListKind::Bullet => 1,
                ListKind::Number => 2,
            })?;
            match list.level {
                None => self.u8(0)?,
                Some(level) => {
                    self.u8(1)?;
                    self.u8(level)?;
                }
            }
            self.optional_string(list.instance_id.as_deref())?;
        }
        Ok(())
    }

    pub(super) fn table_style(&mut self, style: &TableStyle) -> Result<(), BindingError> {
        let mask = u8::from(style.width_pt.is_some())
            | (u8::from(style.column_widths_pt.is_some()) << 1)
            | (u8::from(style.header_rows.is_some()) << 2)
            | (u8::from(style.cell_padding_pt.is_some()) << 3)
            | (u8::from(style.border_color.is_some()) << 4)
            | (u8::from(style.header_fill.is_some()) << 5)
            | (u8::from(style.allow_row_split.is_some()) << 6);
        self.u8(mask)?;
        if let Some(value) = style.width_pt {
            self.f64(value)?;
        }
        if let Some(widths) = &style.column_widths_pt {
            self.count(widths.len())?;
            for width in widths {
                self.f64(*width)?;
            }
        }
        if let Some(value) = style.header_rows {
            self.u32(value)?;
        }
        if let Some(value) = style.cell_padding_pt {
            self.f64(value)?;
        }
        if let Some(value) = &style.border_color {
            self.string(value)?;
        }
        if let Some(value) = &style.header_fill {
            self.string(value)?;
        }
        if let Some(value) = style.allow_row_split {
            self.bool(value)?;
        }
        Ok(())
    }

    pub(super) fn table_rows(&mut self, rows: &[Vec<Vec<TextRun>>]) -> Result<(), BindingError> {
        self.count(rows.len())?;
        for row in rows {
            self.total_table_cells = self
                .total_table_cells
                .checked_add(row.len())
                .ok_or(BindingError::Limit("document table cells"))?;
            if self.total_table_cells > MAX_TABLE_CELLS {
                return Err(BindingError::Limit("document table cells"));
            }
            self.count(row.len())?;
            for cell in row {
                self.runs(cell)?;
            }
        }
        Ok(())
    }

    pub(super) fn comment_reply(&mut self, reply: &CommentReply) -> Result<(), BindingError> {
        self.string(&reply.author)?;
        self.content_string(&reply.text)?;
        self.string(&reply.created_at)
    }

    pub(super) fn finish(self) -> Vec<u8> {
        self.bytes
    }
}

pub(super) struct Decoder<'a> {
    pub(super) bytes: &'a [u8],
    pub(super) offset: usize,
    pub(super) total_runs: usize,
    pub(super) total_text_utf16: usize,
    pub(super) total_table_cells: usize,
}

impl<'a> Decoder<'a> {
    pub(super) const fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            offset: 0,
            total_runs: 0,
            total_text_utf16: 0,
            total_table_cells: 0,
        }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.offset == self.bytes.len()
    }

    pub(super) fn take(&mut self, length: usize) -> Result<&'a [u8], BindingError> {
        let end = self
            .offset
            .checked_add(length)
            .ok_or(BindingError::Limit("document payload"))?;
        let value = self
            .bytes
            .get(self.offset..end)
            .ok_or(BindingError::Truncated)?;
        self.offset = end;
        Ok(value)
    }

    pub(super) fn u8(&mut self) -> Result<u8, BindingError> {
        Ok(self.take(1)?[0])
    }

    pub(super) fn u16(&mut self) -> Result<u16, BindingError> {
        Ok(u16::from_le_bytes(
            self.take(2)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }

    pub(super) fn u32(&mut self) -> Result<u32, BindingError> {
        Ok(u32::from_le_bytes(
            self.take(4)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }

    pub(super) fn u64(&mut self) -> Result<u64, BindingError> {
        Ok(u64::from_le_bytes(
            self.take(8)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }

    pub(super) fn usize(&mut self) -> Result<usize, BindingError> {
        usize::try_from(self.u64()?).map_err(|_| BindingError::Limit("document count"))
    }

    pub(super) fn usize_bounded(
        &mut self,
        maximum: usize,
        target: &'static str,
    ) -> Result<usize, BindingError> {
        let value = self.usize()?;
        if value > maximum {
            return Err(BindingError::Limit(target));
        }
        Ok(value)
    }

    pub(super) fn optional_usize(&mut self) -> Result<Option<usize>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.usize()?)),
            _ => Err(BindingError::NonCanonical(
                "invalid optional document cursor",
            )),
        }
    }

    pub(super) fn i64(&mut self) -> Result<i64, BindingError> {
        Ok(i64::from_le_bytes(
            self.take(8)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }

    pub(super) fn f64(&mut self) -> Result<f64, BindingError> {
        let value = f64::from_bits(self.u64()?);
        if !value.is_finite() || (value == 0.0 && value.is_sign_negative()) {
            return Err(BindingError::NonCanonical(
                "document numbers must be finite and encode zero with a positive sign",
            ));
        }
        Ok(value)
    }

    pub(super) fn bool(&mut self) -> Result<bool, BindingError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(BindingError::NonCanonical("invalid document boolean")),
        }
    }

    pub(super) fn optional_bool(&mut self) -> Result<Option<bool>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(false)),
            2 => Ok(Some(true)),
            _ => Err(BindingError::NonCanonical(
                "invalid optional document boolean",
            )),
        }
    }

    pub(super) fn optional_optional_bool(&mut self) -> Result<Option<Option<bool>>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(None)),
            2 => Ok(Some(Some(false))),
            3 => Ok(Some(Some(true))),
            _ => Err(BindingError::NonCanonical("invalid document flag patch")),
        }
    }

    pub(super) fn count(&mut self, maximum: usize) -> Result<usize, BindingError> {
        let value =
            usize::try_from(self.u32()?).map_err(|_| BindingError::Limit("document count"))?;
        if value > maximum {
            return Err(BindingError::Limit("document count"));
        }
        Ok(value)
    }

    pub(super) fn query_limits(&mut self) -> Result<DocumentQueryLimits, BindingError> {
        let limits = DocumentQueryLimits {
            max_items: usize::try_from(self.u32()?)
                .map_err(|_| BindingError::Limit("document query items"))?,
            max_text_utf16: usize::try_from(self.u32()?)
                .map_err(|_| BindingError::Limit("document query text"))?,
            max_table_cells: usize::try_from(self.u32()?)
                .map_err(|_| BindingError::Limit("document query table cells"))?,
        };
        validate_document_query_limits(limits)?;
        Ok(limits)
    }

    pub(super) fn string(&mut self) -> Result<String, BindingError> {
        let length = self.count(MAX_DOCUMENT_COMMAND_STRING_BYTES)?;
        let value =
            core::str::from_utf8(self.take(length)?).map_err(|_| BindingError::InvalidUtf8)?;
        if value.encode_utf16().count() > MAX_TEXT_UTF16 {
            return Err(BindingError::Limit("document string"));
        }
        Ok(value.to_owned())
    }

    pub(super) fn content_string(&mut self) -> Result<String, BindingError> {
        let value = self.string()?;
        self.total_text_utf16 = self
            .total_text_utf16
            .checked_add(value.encode_utf16().count())
            .ok_or(BindingError::Limit("document text"))?;
        if self.total_text_utf16 > MAX_TEXT_UTF16 {
            return Err(BindingError::Limit("document text"));
        }
        Ok(value)
    }

    pub(super) fn optional_string(&mut self) -> Result<Option<String>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.string()?)),
            _ => Err(BindingError::NonCanonical(
                "invalid optional document string",
            )),
        }
    }

    pub(super) fn document_id(&mut self) -> Result<DocumentId, BindingError> {
        let kind = document_id_kind_from_tag(self.u8()?)?;
        let namespace = self.u64()?;
        let counter = self.u64()?;
        DocumentId::new(kind, namespace, counter).map_err(map_document_error)
    }

    pub(super) fn document_id_of_kind(
        &mut self,
        expected: DocumentIdKind,
    ) -> Result<DocumentId, BindingError> {
        let id = self.document_id()?;
        if id.kind() != expected {
            return Err(BindingError::NonCanonical("document id kind mismatch"));
        }
        Ok(id)
    }

    pub(super) fn text_range(&mut self) -> Result<TextRange, BindingError> {
        TextRange::new(self.u32()?, self.u32()?).map_err(map_document_error)
    }

    pub(super) fn story_target(&mut self) -> Result<StoryTarget, BindingError> {
        match self.u8()? {
            0 => Ok(StoryTarget::Body),
            1 => Ok(StoryTarget::Section {
                section_id: self.document_id_of_kind(DocumentIdKind::Section)?,
                kind: match self.u8()? {
                    1 => StoryKind::Header,
                    2 => StoryKind::Footer,
                    tag => return Err(BindingError::InvalidTag(tag)),
                },
                variant: match self.u8()? {
                    1 => StoryVariant::Default,
                    2 => StoryVariant::First,
                    3 => StoryVariant::Even,
                    tag => return Err(BindingError::InvalidTag(tag)),
                },
            }),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }

    pub(super) fn story_kind(&mut self) -> Result<StoryKind, BindingError> {
        match self.u8()? {
            1 => Ok(StoryKind::Header),
            2 => Ok(StoryKind::Footer),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }

    pub(super) fn story_variant(&mut self) -> Result<StoryVariant, BindingError> {
        match self.u8()? {
            1 => Ok(StoryVariant::Default),
            2 => Ok(StoryVariant::First),
            3 => Ok(StoryVariant::Even),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }

    pub(super) fn page(&mut self) -> Result<PageGeometry, BindingError> {
        Ok(PageGeometry {
            width_pt: self.f64()?,
            height_pt: self.f64()?,
            margin_top_pt: self.f64()?,
            margin_right_pt: self.f64()?,
            margin_bottom_pt: self.f64()?,
            margin_left_pt: self.f64()?,
            ..PageGeometry::default()
        })
    }

    pub(super) fn page_with_extras(&mut self) -> Result<PageGeometry, BindingError> {
        let mut page = self.page()?;
        page.header_pt = self.f64()?;
        page.footer_pt = self.f64()?;
        page.gutter_pt = self.f64()?;
        Ok(page)
    }

    pub(super) fn page_projection(&mut self) -> Result<PageGeometryProjection, BindingError> {
        Ok(PageGeometryProjection {
            width_millipoints: self.i64()?,
            height_millipoints: self.i64()?,
            margin_top_millipoints: self.i64()?,
            margin_right_millipoints: self.i64()?,
            margin_bottom_millipoints: self.i64()?,
            margin_left_millipoints: self.i64()?,
            header_millipoints: 36_000,
            footer_millipoints: 36_000,
            gutter_millipoints: 0,
        })
    }

    pub(super) fn runs(&mut self) -> Result<Vec<TextRun>, BindingError> {
        let count = self.count(MAX_TEXT_RUNS)?;
        self.total_runs = self
            .total_runs
            .checked_add(count)
            .ok_or(BindingError::Limit("document text runs"))?;
        if self.total_runs > MAX_TEXT_RUNS {
            return Err(BindingError::Limit("document text runs"));
        }
        let mut runs = Vec::new();
        runs.try_reserve_exact(count)
            .map_err(|_| BindingError::Limit("document text runs"))?;
        for _ in 0..count {
            runs.push(TextRun {
                text: self.content_string()?,
                style: self.text_style()?,
            });
        }
        Ok(runs)
    }

    pub(super) fn text_style(&mut self) -> Result<TextStyle, BindingError> {
        let mask = self.u8()?;
        if mask & !0x7f != 0 {
            return Err(BindingError::NonCanonical(
                "unknown document text-style bits",
            ));
        }
        Ok(TextStyle {
            font_family: if mask & 1 != 0 {
                Some(self.string()?)
            } else {
                None
            },
            font_size_pt: if mask & 2 != 0 {
                Some(self.f64()?)
            } else {
                None
            },
            color: if mask & 4 != 0 {
                Some(self.string()?)
            } else {
                None
            },
            bold: if mask & 8 != 0 {
                Some(self.bool()?)
            } else {
                None
            },
            italic: if mask & 16 != 0 {
                Some(self.bool()?)
            } else {
                None
            },
            underline: if mask & 32 != 0 {
                Some(self.bool()?)
            } else {
                None
            },
            strike: if mask & 64 != 0 {
                Some(self.bool()?)
            } else {
                None
            },
        })
    }

    pub(super) fn optional_text_style(&mut self) -> Result<Option<TextStyle>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(self.text_style()?)),
            _ => Err(BindingError::NonCanonical(
                "invalid optional document text style",
            )),
        }
    }

    pub(super) fn text_style_patch(&mut self) -> Result<TextStylePatch, BindingError> {
        Ok(TextStylePatch {
            font_family: self.patch_string()?,
            font_size_pt: self.patch_f64()?,
            color: self.patch_string()?,
            bold: self.patch_bool()?,
            italic: self.patch_bool()?,
            underline: self.patch_bool()?,
            strike: self.patch_bool()?,
        })
    }

    pub(super) fn patch_string(&mut self) -> Result<Option<Option<String>>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(None)),
            2 => Ok(Some(Some(self.string()?))),
            _ => Err(BindingError::NonCanonical("invalid document string patch")),
        }
    }

    pub(super) fn patch_f64(&mut self) -> Result<Option<Option<f64>>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(None)),
            2 => Ok(Some(Some(self.f64()?))),
            _ => Err(BindingError::NonCanonical("invalid document number patch")),
        }
    }

    pub(super) fn patch_bool(&mut self) -> Result<Option<Option<bool>>, BindingError> {
        match self.u8()? {
            0 => Ok(None),
            1 => Ok(Some(None)),
            2 => Ok(Some(Some(false))),
            3 => Ok(Some(Some(true))),
            _ => Err(BindingError::NonCanonical("invalid document boolean patch")),
        }
    }

    pub(super) fn paragraph_style(&mut self) -> Result<ParagraphStyle, BindingError> {
        let mask = self.u16()?;
        if mask & !0xff != 0 {
            return Err(BindingError::NonCanonical("unknown paragraph-style bits"));
        }
        let heading_level = if mask & 1 != 0 {
            Some(self.u8()?)
        } else {
            None
        };
        let alignment = if mask & 2 != 0 {
            Some(match self.u8()? {
                1 => ParagraphAlignment::Left,
                2 => ParagraphAlignment::Center,
                3 => ParagraphAlignment::Right,
                4 => ParagraphAlignment::Justify,
                tag => return Err(BindingError::InvalidTag(tag)),
            })
        } else {
            None
        };
        let space_before_pt = if mask & 4 != 0 {
            Some(self.f64()?)
        } else {
            None
        };
        let space_after_pt = if mask & 8 != 0 {
            Some(self.f64()?)
        } else {
            None
        };
        let line_height = if mask & 16 != 0 {
            Some(self.f64()?)
        } else {
            None
        };
        let keep_next = if mask & 32 != 0 {
            Some(self.bool()?)
        } else {
            None
        };
        let page_break_before = if mask & 64 != 0 {
            Some(self.bool()?)
        } else {
            None
        };
        let list = if mask & 128 != 0 {
            Some(ListStyle {
                kind: match self.u8()? {
                    1 => ListKind::Bullet,
                    2 => ListKind::Number,
                    tag => return Err(BindingError::InvalidTag(tag)),
                },
                level: match self.u8()? {
                    0 => None,
                    1 => Some(self.u8()?),
                    _ => return Err(BindingError::NonCanonical("invalid document list level")),
                },
                instance_id: self.optional_string()?,
            })
        } else {
            None
        };
        Ok(ParagraphStyle {
            heading_level,
            alignment,
            space_before_pt,
            space_after_pt,
            line_height,
            keep_next,
            page_break_before,
            list,
        })
    }

    pub(super) fn table_style(&mut self) -> Result<TableStyle, BindingError> {
        let mask = self.u8()?;
        if mask & !0x7f != 0 {
            return Err(BindingError::NonCanonical(
                "unknown document table-style bits",
            ));
        }
        let width_pt = if mask & 1 != 0 {
            Some(self.f64()?)
        } else {
            None
        };
        let column_widths_pt = if mask & 2 != 0 {
            let count = self.count(MAX_TABLE_CELLS)?;
            let mut widths = Vec::new();
            widths
                .try_reserve_exact(count)
                .map_err(|_| BindingError::Limit("document table widths"))?;
            for _ in 0..count {
                widths.push(self.f64()?);
            }
            Some(widths)
        } else {
            None
        };
        Ok(TableStyle {
            width_pt,
            column_widths_pt,
            header_rows: if mask & 4 != 0 {
                Some(self.u32()?)
            } else {
                None
            },
            cell_padding_pt: if mask & 8 != 0 {
                Some(self.f64()?)
            } else {
                None
            },
            border_color: if mask & 16 != 0 {
                Some(self.string()?)
            } else {
                None
            },
            header_fill: if mask & 32 != 0 {
                Some(self.string()?)
            } else {
                None
            },
            allow_row_split: if mask & 64 != 0 {
                Some(self.bool()?)
            } else {
                None
            },
        })
    }

    pub(super) fn table_rows(&mut self) -> Result<Vec<Vec<Vec<TextRun>>>, BindingError> {
        let row_count = self.count(MAX_TABLE_CELLS)?;
        let mut rows = Vec::new();
        rows.try_reserve_exact(row_count)
            .map_err(|_| BindingError::Limit("document table rows"))?;
        let mut cells = 0_usize;
        for _ in 0..row_count {
            let column_count = self.count(MAX_TABLE_CELLS)?;
            cells = cells
                .checked_add(column_count)
                .ok_or(BindingError::Limit("document table cells"))?;
            if cells > MAX_TABLE_CELLS {
                return Err(BindingError::Limit("document table cells"));
            }
            self.total_table_cells = self
                .total_table_cells
                .checked_add(column_count)
                .ok_or(BindingError::Limit("document table cells"))?;
            if self.total_table_cells > MAX_TABLE_CELLS {
                return Err(BindingError::Limit("document table cells"));
            }
            let mut row = Vec::new();
            row.try_reserve_exact(column_count)
                .map_err(|_| BindingError::Limit("document table cells"))?;
            for _ in 0..column_count {
                row.push(self.runs()?);
            }
            rows.push(row);
        }
        Ok(rows)
    }

    pub(super) fn comment_reply(&mut self) -> Result<CommentReply, BindingError> {
        Ok(CommentReply {
            author: self.string()?,
            text: self.content_string()?,
            created_at: self.string()?,
        })
    }
}

pub(super) fn encode_envelope(
    magic: [u8; 8],
    version: u16,
    count: usize,
    payload: Vec<u8>,
    maximum: usize,
) -> Result<Vec<u8>, BindingError> {
    let count = u32::try_from(count).map_err(|_| BindingError::Limit("document envelope count"))?;
    let payload_len =
        u64::try_from(payload.len()).map_err(|_| BindingError::Limit("document payload"))?;
    let total = HEADER_BYTES
        .checked_add(payload.len())
        .and_then(|value| value.checked_add(CHECKSUM_BYTES))
        .ok_or(BindingError::Limit("document envelope"))?;
    if total > maximum {
        return Err(BindingError::Limit("document envelope"));
    }
    let mut output = Vec::with_capacity(total);
    output.extend_from_slice(&magic);
    output.extend_from_slice(&version.to_le_bytes());
    output.extend_from_slice(&0_u16.to_le_bytes());
    output.extend_from_slice(&count.to_le_bytes());
    output.extend_from_slice(&payload_len.to_le_bytes());
    output.extend_from_slice(&payload);
    output.extend_from_slice(&checksum(&output).to_le_bytes());
    Ok(output)
}

pub(super) fn decode_envelope(
    bytes: &[u8],
    magic: [u8; 8],
    version: u16,
    maximum: usize,
    max_count: usize,
) -> Result<(usize, &[u8]), BindingError> {
    if bytes.len() > maximum {
        return Err(BindingError::Limit("document envelope"));
    }
    if bytes.len() < HEADER_BYTES + CHECKSUM_BYTES {
        return Err(BindingError::Truncated);
    }
    if bytes[..8] != magic {
        return Err(BindingError::BadMagic("document"));
    }
    let actual_version = u16::from_le_bytes([bytes[8], bytes[9]]);
    if actual_version != version {
        return Err(BindingError::UnsupportedVersion(actual_version));
    }
    if u16::from_le_bytes([bytes[10], bytes[11]]) != 0 {
        return Err(BindingError::NonCanonical(
            "reserved document envelope bits are set",
        ));
    }
    let count = usize::try_from(u32::from_le_bytes(
        bytes[12..16]
            .try_into()
            .map_err(|_| BindingError::Truncated)?,
    ))
    .map_err(|_| BindingError::Limit("document envelope count"))?;
    if count > max_count {
        return Err(BindingError::Limit("document envelope count"));
    }
    let payload_len = usize::try_from(u64::from_le_bytes(
        bytes[16..24]
            .try_into()
            .map_err(|_| BindingError::Truncated)?,
    ))
    .map_err(|_| BindingError::Limit("document payload"))?;
    let payload_end = HEADER_BYTES
        .checked_add(payload_len)
        .ok_or(BindingError::Limit("document payload"))?;
    let expected = payload_end
        .checked_add(CHECKSUM_BYTES)
        .ok_or(BindingError::Limit("document envelope"))?;
    if bytes.len() != expected {
        return Err(if bytes.len() < expected {
            BindingError::Truncated
        } else {
            BindingError::TrailingBytes
        });
    }
    let expected_checksum = u64::from_le_bytes(
        bytes[payload_end..expected]
            .try_into()
            .map_err(|_| BindingError::Truncated)?,
    );
    if checksum(&bytes[..payload_end]) != expected_checksum {
        return Err(BindingError::ChecksumMismatch);
    }
    Ok((count, &bytes[HEADER_BYTES..payload_end]))
}
