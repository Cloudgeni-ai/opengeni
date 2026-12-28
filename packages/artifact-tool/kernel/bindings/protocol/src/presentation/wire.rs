//! Writing and reading the bounded byte format of presentation values.

use super::super::{read_u16, read_u32, read_u64, BindingError};
use opengeni_artifact_kernel::presentation::{
    Chart, ChartSeries, ChartType, Color, Connector, ConnectorEndpoint, ConnectorKind, Emu, Fill,
    Group, HorizontalAlignment, LineDash, LineStyle, MediaFit, MediaReference, NewSceneNode,
    NodeKind, NodeKindTag, Placeholder, PresentationCommand, PresentationTextStyle, Rect, RichText,
    SceneOwner, Shape, ShapeGeometry, SlideSize, Table, TableCell, TextParagraph, TextRun,
    Transform, VerticalAlignment, MAX_CHART_POINTS, MAX_CHART_SERIES, MAX_GROUP_CHILDREN,
    MAX_MEDIA_TYPE_BYTES, MAX_NAME_BYTES, MAX_TABLE_CELLS, MAX_TABLE_COLUMNS, MAX_TABLE_ROWS,
    MAX_TEXT_BYTES, MAX_TEXT_PARAGRAPHS, MAX_TEXT_RUNS,
};
use opengeni_artifact_kernel::{Number, StableId};

use super::map_presentation_error;

pub(super) struct WireEncoder {
    pub(super) bytes: Vec<u8>,
    pub(super) maximum: usize,
}

impl WireEncoder {
    pub(super) fn new(maximum: usize) -> Self {
        Self {
            bytes: Vec::new(),
            maximum,
        }
    }
    pub(super) fn finish(self) -> Vec<u8> {
        self.bytes
    }
    pub(super) fn len(&self) -> usize {
        self.bytes.len()
    }
    pub(super) fn append(&mut self, bytes: &[u8]) -> Result<(), BindingError> {
        let next = self
            .bytes
            .len()
            .checked_add(bytes.len())
            .ok_or(BindingError::Limit("presentation command payload"))?;
        if next > self.maximum {
            return Err(BindingError::Limit("presentation command payload"));
        }
        self.bytes.extend_from_slice(bytes);
        Ok(())
    }
    pub(super) fn u8(&mut self, value: u8) -> Result<(), BindingError> {
        self.append(&[value])
    }
    pub(super) fn bool(&mut self, value: bool) -> Result<(), BindingError> {
        self.u8(u8::from(value))
    }
    pub(super) fn u16(&mut self, value: u16) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn u32(&mut self, value: u32) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn i32(&mut self, value: i32) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn u64(&mut self, value: u64) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn i64(&mut self, value: i64) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn id(&mut self, value: StableId) -> Result<(), BindingError> {
        self.append(&value.to_le_bytes())
    }
    pub(super) fn count(&mut self, value: usize, maximum: usize) -> Result<(), BindingError> {
        if value > maximum {
            return Err(BindingError::Limit("presentation collection"));
        }
        self.u32(u32::try_from(value).map_err(|_| BindingError::Limit("presentation collection"))?)
    }
    pub(super) fn index(&mut self, value: usize) -> Result<(), BindingError> {
        self.u32(u32::try_from(value).map_err(|_| BindingError::Limit("presentation index"))?)
    }
    pub(super) fn string(&mut self, value: &str, maximum: usize) -> Result<(), BindingError> {
        if value.len() > maximum {
            return Err(BindingError::Limit("presentation string"));
        }
        self.count(value.len(), maximum)?;
        self.append(value.as_bytes())
    }
    pub(super) fn optional_id(&mut self, value: Option<StableId>) -> Result<(), BindingError> {
        self.bool(value.is_some())?;
        if let Some(id) = value {
            self.id(id)?;
        }
        Ok(())
    }
    pub(super) fn owner(&mut self, owner: SceneOwner) -> Result<(), BindingError> {
        match owner {
            SceneOwner::Master(id) => {
                self.u8(0)?;
                self.id(id)
            }
            SceneOwner::Layout(id) => {
                self.u8(1)?;
                self.id(id)
            }
            SceneOwner::Slide(id) => {
                self.u8(2)?;
                self.id(id)
            }
        }
    }
    pub(super) fn fill(&mut self, fill: Fill) -> Result<(), BindingError> {
        match fill {
            Fill::None => self.u8(0),
            Fill::Solid(color) => {
                self.u8(1)?;
                self.u32(color.0)
            }
        }
    }
    pub(super) fn line(&mut self, line: LineStyle) -> Result<(), BindingError> {
        self.fill(line.fill)?;
        self.i64(line.width.raw())?;
        self.u8(match line.dash {
            LineDash::Solid => 0,
            LineDash::Dash => 1,
            LineDash::Dot => 2,
        })
    }
    pub(super) fn rect(&mut self, rect: Rect) -> Result<(), BindingError> {
        self.i64(rect.x.raw())?;
        self.i64(rect.y.raw())?;
        self.i64(rect.width.raw())?;
        self.i64(rect.height.raw())
    }
    pub(super) fn transform(&mut self, transform: Transform) -> Result<(), BindingError> {
        self.i32(transform.rotation)?;
        self.bool(transform.flip_horizontal)?;
        self.bool(transform.flip_vertical)
    }
    pub(super) fn rich_text(&mut self, text: &RichText) -> Result<(), BindingError> {
        self.u8(match text.vertical_alignment {
            VerticalAlignment::Top => 0,
            VerticalAlignment::Middle => 1,
            VerticalAlignment::Bottom => 2,
        })?;
        self.count(text.paragraphs.len(), MAX_TEXT_PARAGRAPHS)?;
        let mut total_runs = 0usize;
        let mut total_bytes = 0usize;
        for paragraph in &text.paragraphs {
            self.u8(match paragraph.alignment {
                HorizontalAlignment::Left => 0,
                HorizontalAlignment::Center => 1,
                HorizontalAlignment::Right => 2,
                HorizontalAlignment::Justify => 3,
            })?;
            total_runs = total_runs
                .checked_add(paragraph.runs.len())
                .ok_or(BindingError::Limit("presentation text runs"))?;
            if total_runs > MAX_TEXT_RUNS {
                return Err(BindingError::Limit("presentation text runs"));
            }
            self.count(paragraph.runs.len(), MAX_TEXT_RUNS)?;
            for run in &paragraph.runs {
                total_bytes = total_bytes
                    .checked_add(run.text.len())
                    .ok_or(BindingError::Limit("presentation text bytes"))?;
                if total_bytes > MAX_TEXT_BYTES {
                    return Err(BindingError::Limit("presentation text bytes"));
                }
                self.string(&run.text, MAX_TEXT_BYTES)?;
                self.text_style(&run.style)?;
            }
        }
        Ok(())
    }
    pub(super) fn text_style(&mut self, style: &PresentationTextStyle) -> Result<(), BindingError> {
        self.string(&style.font_family, MAX_NAME_BYTES)?;
        self.u32(style.font_size_centipoints)?;
        self.u32(style.color.0)?;
        self.bool(style.bold)?;
        self.bool(style.italic)?;
        self.bool(style.underline)?;
        self.bool(style.language.is_some())?;
        if let Some(language) = &style.language {
            self.string(language, 128)?;
        }
        Ok(())
    }
    pub(super) fn command(&mut self, command: &PresentationCommand) -> Result<(), BindingError> {
        match command {
            PresentationCommand::CreateMaster {
                id,
                name,
                background,
            } => {
                self.u8(0)?;
                self.id(*id)?;
                self.string(name, MAX_NAME_BYTES)?;
                self.fill(*background)
            }
            PresentationCommand::CreateLayout {
                id,
                name,
                master_id,
                background,
            } => {
                self.u8(1)?;
                self.id(*id)?;
                self.string(name, MAX_NAME_BYTES)?;
                self.optional_id(*master_id)?;
                self.fill(*background)
            }
            PresentationCommand::CreateSlide {
                id,
                index,
                title,
                layout_id,
                background,
            } => {
                self.u8(2)?;
                self.id(*id)?;
                self.index(*index)?;
                self.string(title, MAX_NAME_BYTES)?;
                self.optional_id(*layout_id)?;
                self.fill(*background)
            }
            PresentationCommand::DeleteMaster { id } => {
                self.u8(3)?;
                self.id(*id)
            }
            PresentationCommand::DeleteLayout { id } => {
                self.u8(4)?;
                self.id(*id)
            }
            PresentationCommand::DeleteSlide { id } => {
                self.u8(5)?;
                self.id(*id)
            }
            PresentationCommand::SetSlideTitle { id, title } => {
                self.u8(6)?;
                self.id(*id)?;
                self.string(title, MAX_NAME_BYTES)
            }
            PresentationCommand::SetSlideLayout { id, layout_id } => {
                self.u8(7)?;
                self.id(*id)?;
                self.optional_id(*layout_id)
            }
            PresentationCommand::SetSlideNotes { id, notes } => {
                self.u8(8)?;
                self.id(*id)?;
                self.rich_text(notes)
            }
            PresentationCommand::InsertNode {
                owner,
                parent,
                index,
                node,
            } => {
                self.u8(9)?;
                self.owner(*owner)?;
                self.optional_id(*parent)?;
                self.index(*index)?;
                self.new_node(node)
            }
            PresentationCommand::DeleteNode { id } => {
                self.u8(10)?;
                self.id(*id)
            }
            PresentationCommand::MoveNode {
                id,
                new_parent,
                index,
            } => {
                self.u8(11)?;
                self.id(*id)?;
                self.optional_id(*new_parent)?;
                self.index(*index)
            }
            PresentationCommand::SetNodeBounds { id, bounds } => {
                self.u8(12)?;
                self.id(*id)?;
                self.rect(*bounds)
            }
            PresentationCommand::SetNodeTransform { id, transform } => {
                self.u8(13)?;
                self.id(*id)?;
                self.transform(*transform)
            }
            PresentationCommand::SetNodeContent { id, kind } => {
                self.u8(14)?;
                self.id(*id)?;
                self.node_kind(kind)
            }
            PresentationCommand::SetPresentationSize { size } => {
                self.u8(15)?;
                self.i64(size.width.raw())?;
                self.i64(size.height.raw())
            }
            PresentationCommand::Unsupported { .. } => Err(BindingError::NonCanonical(
                "unsupported commands are not encodable",
            )),
        }
    }
    pub(super) fn new_node(&mut self, node: &NewSceneNode) -> Result<(), BindingError> {
        self.id(node.id)?;
        self.string(&node.name, MAX_NAME_BYTES)?;
        self.rect(node.bounds)?;
        self.transform(node.transform)?;
        self.node_kind(&node.kind)
    }
    pub(super) fn node_kind(&mut self, kind: &NodeKind) -> Result<(), BindingError> {
        match kind {
            NodeKind::Shape(shape) => {
                self.u8(0)?;
                self.u8(match shape.geometry {
                    ShapeGeometry::TextBox => 0,
                    ShapeGeometry::Rectangle => 1,
                    ShapeGeometry::RoundedRectangle => 2,
                    ShapeGeometry::Ellipse => 3,
                    ShapeGeometry::Triangle => 4,
                    ShapeGeometry::RightArrow => 5,
                    ShapeGeometry::Line => 6,
                })?;
                self.fill(shape.fill)?;
                self.line(shape.line)?;
                self.bool(shape.text.is_some())?;
                if let Some(text) = &shape.text {
                    self.rich_text(text)?;
                }
                self.bool(shape.placeholder.is_some())?;
                if let Some(placeholder) = &shape.placeholder {
                    self.string(&placeholder.kind, MAX_NAME_BYTES)?;
                    self.bool(placeholder.index.is_some())?;
                    if let Some(index) = placeholder.index {
                        self.u32(index)?;
                    }
                }
                Ok(())
            }
            NodeKind::Group(group) => {
                self.u8(1)?;
                self.i64(group.child_offset_x.raw())?;
                self.i64(group.child_offset_y.raw())?;
                self.i64(group.child_extent_width.raw())?;
                self.i64(group.child_extent_height.raw())?;
                self.count(group.children.len(), MAX_GROUP_CHILDREN)?;
                for id in &group.children {
                    self.id(*id)?;
                }
                Ok(())
            }
            NodeKind::Connector(connector) => {
                self.u8(2)?;
                self.u8(match connector.kind {
                    ConnectorKind::Straight => 0,
                    ConnectorKind::Elbow => 1,
                    ConnectorKind::Curved => 2,
                })?;
                self.connector_endpoint(connector.start)?;
                self.connector_endpoint(connector.end)?;
                self.line(connector.line)
            }
            NodeKind::Chart(chart) => {
                self.u8(3)?;
                self.u8(match chart.chart_type {
                    ChartType::Bar => 0,
                    ChartType::Line => 1,
                    ChartType::Area => 2,
                    ChartType::Pie => 3,
                    ChartType::Doughnut => 4,
                    ChartType::Scatter => 5,
                    ChartType::Bubble => 6,
                    ChartType::Radar => 7,
                })?;
                self.rich_text(&chart.title)?;
                self.count(chart.series.len(), MAX_CHART_SERIES)?;
                let mut points = 0usize;
                for series in &chart.series {
                    self.string(&series.name, MAX_NAME_BYTES)?;
                    points = points
                        .checked_add(series.categories.len())
                        .and_then(|value| value.checked_add(series.values.len()))
                        .and_then(|value| value.checked_add(series.x_values.len()))
                        .and_then(|value| value.checked_add(series.bubble_sizes.len()))
                        .ok_or(BindingError::Limit("presentation chart points"))?;
                    if points > MAX_CHART_POINTS {
                        return Err(BindingError::Limit("presentation chart points"));
                    }
                    self.string_vec(&series.categories)?;
                    self.number_vec(&series.values)?;
                    self.number_vec(&series.x_values)?;
                    self.number_vec(&series.bubble_sizes)?;
                }
                self.bool(chart.has_legend)
            }
            NodeKind::Table(table) => {
                self.u8(4)?;
                let columns = table.rows.first().map_or(0, Vec::len);
                self.count(table.rows.len(), MAX_TABLE_ROWS)?;
                self.count(columns, MAX_TABLE_COLUMNS)?;
                for row in &table.rows {
                    for cell in row {
                        self.bool(cell.is_some())?;
                        if let Some(cell) = cell {
                            self.rich_text(&cell.text)?;
                            self.fill(cell.fill)?;
                            self.u16(cell.row_span)?;
                            self.u16(cell.column_span)?;
                        }
                    }
                }
                self.count(table.column_widths.len(), MAX_TABLE_COLUMNS)?;
                for width in &table.column_widths {
                    self.i64(width.raw())?;
                }
                self.count(table.row_heights.len(), MAX_TABLE_ROWS)?;
                for height in &table.row_heights {
                    self.i64(height.raw())?;
                }
                self.line(table.line)
            }
            NodeKind::Media(media) => {
                self.u8(5)?;
                self.append(&media.digest)?;
                self.string(&media.content_type, MAX_MEDIA_TYPE_BYTES)?;
                self.string(&media.alt_text, MAX_TEXT_BYTES)?;
                self.u8(match media.fit {
                    MediaFit::Contain => 0,
                    MediaFit::Cover => 1,
                })?;
                self.u32(media.intrinsic_width)?;
                self.u32(media.intrinsic_height)
            }
        }
    }
    pub(super) fn connector_endpoint(
        &mut self,
        endpoint: ConnectorEndpoint,
    ) -> Result<(), BindingError> {
        self.optional_id(endpoint.node_id)?;
        self.i64(endpoint.x.raw())?;
        self.i64(endpoint.y.raw())
    }
    pub(super) fn string_vec(&mut self, values: &[String]) -> Result<(), BindingError> {
        self.count(values.len(), MAX_CHART_POINTS)?;
        for value in values {
            self.string(value, MAX_NAME_BYTES)?;
        }
        Ok(())
    }
    pub(super) fn number_vec(&mut self, values: &[Number]) -> Result<(), BindingError> {
        self.count(values.len(), MAX_CHART_POINTS)?;
        for value in values {
            self.u64(value.get().to_bits())?;
        }
        Ok(())
    }
}

pub(super) struct WireDecoder<'a> {
    pub(super) bytes: &'a [u8],
    pub(super) offset: usize,
}

impl<'a> WireDecoder<'a> {
    pub(super) const fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, offset: 0 }
    }
    pub(super) fn is_empty(&self) -> bool {
        self.offset == self.bytes.len()
    }
    pub(super) fn remaining(&self) -> usize {
        self.bytes.len().saturating_sub(self.offset)
    }
    pub(super) fn take(&mut self, count: usize) -> Result<&'a [u8], BindingError> {
        let end = self
            .offset
            .checked_add(count)
            .ok_or(BindingError::Limit("presentation payload offset"))?;
        let output = self
            .bytes
            .get(self.offset..end)
            .ok_or(BindingError::Truncated)?;
        self.offset = end;
        Ok(output)
    }
    pub(super) fn u8(&mut self) -> Result<u8, BindingError> {
        Ok(self.take(1)?[0])
    }
    pub(super) fn bool(&mut self) -> Result<bool, BindingError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(BindingError::NonCanonical("invalid presentation boolean")),
        }
    }
    pub(super) fn u16(&mut self) -> Result<u16, BindingError> {
        read_u16(self.take(2)?)
    }
    pub(super) fn u32(&mut self) -> Result<u32, BindingError> {
        read_u32(self.take(4)?)
    }
    pub(super) fn i32(&mut self) -> Result<i32, BindingError> {
        Ok(i32::from_le_bytes(
            self.take(4)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }
    pub(super) fn u64(&mut self) -> Result<u64, BindingError> {
        read_u64(self.take(8)?)
    }
    pub(super) fn i64(&mut self) -> Result<i64, BindingError> {
        Ok(i64::from_le_bytes(
            self.take(8)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }
    pub(super) fn id(&mut self) -> Result<StableId, BindingError> {
        Ok(StableId::from_le_bytes(
            self.take(16)?
                .try_into()
                .map_err(|_| BindingError::Truncated)?,
        ))
    }
    pub(super) fn count(
        &mut self,
        maximum: usize,
        minimum_bytes: usize,
    ) -> Result<usize, BindingError> {
        let count = usize::try_from(self.u32()?)
            .map_err(|_| BindingError::Limit("presentation collection"))?;
        if count > maximum {
            return Err(BindingError::Limit("presentation collection"));
        }
        if minimum_bytes > 0 && count > self.remaining() / minimum_bytes {
            return Err(BindingError::Truncated);
        }
        Ok(count)
    }
    pub(super) fn index(&mut self) -> Result<usize, BindingError> {
        usize::try_from(self.u32()?).map_err(|_| BindingError::Limit("presentation index"))
    }
    pub(super) fn string(&mut self, maximum: usize) -> Result<String, BindingError> {
        let length = self.count(maximum, 1)?;
        let value =
            core::str::from_utf8(self.take(length)?).map_err(|_| BindingError::InvalidUtf8)?;
        Ok(value.to_owned())
    }
    pub(super) fn optional_id(&mut self) -> Result<Option<StableId>, BindingError> {
        if self.bool()? {
            Ok(Some(self.id()?))
        } else {
            Ok(None)
        }
    }
    pub(super) fn owner(&mut self) -> Result<SceneOwner, BindingError> {
        let tag = self.u8()?;
        let id = self.id()?;
        match tag {
            0 => Ok(SceneOwner::Master(id)),
            1 => Ok(SceneOwner::Layout(id)),
            2 => Ok(SceneOwner::Slide(id)),
            _ => Err(BindingError::InvalidTag(tag)),
        }
    }
    pub(super) fn fill(&mut self) -> Result<Fill, BindingError> {
        match self.u8()? {
            0 => Ok(Fill::None),
            1 => Ok(Fill::Solid(Color(self.u32()?))),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }
    pub(super) fn line(&mut self) -> Result<LineStyle, BindingError> {
        let fill = self.fill()?;
        let width = Emu::new(self.i64()?).map_err(map_presentation_error)?;
        let dash = match self.u8()? {
            0 => LineDash::Solid,
            1 => LineDash::Dash,
            2 => LineDash::Dot,
            tag => return Err(BindingError::InvalidTag(tag)),
        };
        Ok(LineStyle { fill, width, dash })
    }
    pub(super) fn rect(&mut self) -> Result<Rect, BindingError> {
        Rect::new(self.i64()?, self.i64()?, self.i64()?, self.i64()?)
            .map_err(map_presentation_error)
    }
    pub(super) fn transform(&mut self) -> Result<Transform, BindingError> {
        let transform = Transform {
            rotation: self.i32()?,
            flip_horizontal: self.bool()?,
            flip_vertical: self.bool()?,
        };
        transform.validate().map_err(map_presentation_error)?;
        Ok(transform)
    }
    pub(super) fn text_style(&mut self) -> Result<PresentationTextStyle, BindingError> {
        Ok(PresentationTextStyle {
            font_family: self.string(MAX_NAME_BYTES)?,
            font_size_centipoints: self.u32()?,
            color: Color(self.u32()?),
            bold: self.bool()?,
            italic: self.bool()?,
            underline: self.bool()?,
            language: if self.bool()? {
                Some(self.string(128)?)
            } else {
                None
            },
        })
    }
    pub(super) fn rich_text(&mut self) -> Result<RichText, BindingError> {
        let vertical_alignment = match self.u8()? {
            0 => VerticalAlignment::Top,
            1 => VerticalAlignment::Middle,
            2 => VerticalAlignment::Bottom,
            tag => return Err(BindingError::InvalidTag(tag)),
        };
        let paragraph_count = self.count(MAX_TEXT_PARAGRAPHS, 5)?;
        let mut paragraphs = reserve(paragraph_count, "presentation text paragraphs")?;
        let mut total_runs = 0usize;
        let mut total_bytes = 0usize;
        for _ in 0..paragraph_count {
            let alignment = match self.u8()? {
                0 => HorizontalAlignment::Left,
                1 => HorizontalAlignment::Center,
                2 => HorizontalAlignment::Right,
                3 => HorizontalAlignment::Justify,
                tag => return Err(BindingError::InvalidTag(tag)),
            };
            let run_count = self.count(MAX_TEXT_RUNS, 21)?;
            total_runs = total_runs
                .checked_add(run_count)
                .ok_or(BindingError::Limit("presentation text runs"))?;
            if total_runs > MAX_TEXT_RUNS {
                return Err(BindingError::Limit("presentation text runs"));
            }
            let mut runs = reserve(run_count, "presentation text runs")?;
            for _ in 0..run_count {
                let text = self.string(MAX_TEXT_BYTES)?;
                total_bytes = total_bytes
                    .checked_add(text.len())
                    .ok_or(BindingError::Limit("presentation text bytes"))?;
                if total_bytes > MAX_TEXT_BYTES {
                    return Err(BindingError::Limit("presentation text bytes"));
                }
                runs.push(TextRun {
                    text,
                    style: self.text_style()?,
                });
            }
            paragraphs.push(TextParagraph { runs, alignment });
        }
        Ok(RichText {
            paragraphs,
            vertical_alignment,
        })
    }
    pub(super) fn command(&mut self) -> Result<PresentationCommand, BindingError> {
        match self.u8()? {
            0 => Ok(PresentationCommand::CreateMaster {
                id: self.id()?,
                name: self.string(MAX_NAME_BYTES)?,
                background: self.fill()?,
            }),
            1 => Ok(PresentationCommand::CreateLayout {
                id: self.id()?,
                name: self.string(MAX_NAME_BYTES)?,
                master_id: self.optional_id()?,
                background: self.fill()?,
            }),
            2 => Ok(PresentationCommand::CreateSlide {
                id: self.id()?,
                index: self.index()?,
                title: self.string(MAX_NAME_BYTES)?,
                layout_id: self.optional_id()?,
                background: self.fill()?,
            }),
            3 => Ok(PresentationCommand::DeleteMaster { id: self.id()? }),
            4 => Ok(PresentationCommand::DeleteLayout { id: self.id()? }),
            5 => Ok(PresentationCommand::DeleteSlide { id: self.id()? }),
            6 => Ok(PresentationCommand::SetSlideTitle {
                id: self.id()?,
                title: self.string(MAX_NAME_BYTES)?,
            }),
            7 => Ok(PresentationCommand::SetSlideLayout {
                id: self.id()?,
                layout_id: self.optional_id()?,
            }),
            8 => Ok(PresentationCommand::SetSlideNotes {
                id: self.id()?,
                notes: self.rich_text()?,
            }),
            9 => Ok(PresentationCommand::InsertNode {
                owner: self.owner()?,
                parent: self.optional_id()?,
                index: self.index()?,
                node: self.new_node()?,
            }),
            10 => Ok(PresentationCommand::DeleteNode { id: self.id()? }),
            11 => Ok(PresentationCommand::MoveNode {
                id: self.id()?,
                new_parent: self.optional_id()?,
                index: self.index()?,
            }),
            12 => Ok(PresentationCommand::SetNodeBounds {
                id: self.id()?,
                bounds: self.rect()?,
            }),
            13 => Ok(PresentationCommand::SetNodeTransform {
                id: self.id()?,
                transform: self.transform()?,
            }),
            14 => Ok(PresentationCommand::SetNodeContent {
                id: self.id()?,
                kind: self.node_kind()?,
            }),
            15 => Ok(PresentationCommand::SetPresentationSize {
                size: SlideSize::new(self.i64()?, self.i64()?).map_err(map_presentation_error)?,
            }),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }
    pub(super) fn new_node(&mut self) -> Result<NewSceneNode, BindingError> {
        Ok(NewSceneNode {
            id: self.id()?,
            name: self.string(MAX_NAME_BYTES)?,
            bounds: self.rect()?,
            transform: self.transform()?,
            kind: self.node_kind()?,
        })
    }
    pub(super) fn node_kind(&mut self) -> Result<NodeKind, BindingError> {
        match self.u8()? {
            0 => {
                let geometry = match self.u8()? {
                    0 => ShapeGeometry::TextBox,
                    1 => ShapeGeometry::Rectangle,
                    2 => ShapeGeometry::RoundedRectangle,
                    3 => ShapeGeometry::Ellipse,
                    4 => ShapeGeometry::Triangle,
                    5 => ShapeGeometry::RightArrow,
                    6 => ShapeGeometry::Line,
                    tag => return Err(BindingError::InvalidTag(tag)),
                };
                let fill = self.fill()?;
                let line = self.line()?;
                let text = if self.bool()? {
                    Some(self.rich_text()?)
                } else {
                    None
                };
                let placeholder = if self.bool()? {
                    Some(Placeholder {
                        kind: self.string(MAX_NAME_BYTES)?,
                        index: if self.bool()? {
                            Some(self.u32()?)
                        } else {
                            None
                        },
                    })
                } else {
                    None
                };
                Ok(NodeKind::Shape(Shape {
                    geometry,
                    fill,
                    line,
                    text,
                    placeholder,
                }))
            }
            1 => {
                let child_offset_x = Emu::new(self.i64()?).map_err(map_presentation_error)?;
                let child_offset_y = Emu::new(self.i64()?).map_err(map_presentation_error)?;
                let child_extent_width = Emu::new(self.i64()?).map_err(map_presentation_error)?;
                let child_extent_height = Emu::new(self.i64()?).map_err(map_presentation_error)?;
                let count = self.count(MAX_GROUP_CHILDREN, 16)?;
                let mut children = reserve(count, "presentation group children")?;
                for _ in 0..count {
                    children.push(self.id()?);
                }
                Ok(NodeKind::Group(Group {
                    child_offset_x,
                    child_offset_y,
                    child_extent_width,
                    child_extent_height,
                    children,
                }))
            }
            2 => {
                let kind = match self.u8()? {
                    0 => ConnectorKind::Straight,
                    1 => ConnectorKind::Elbow,
                    2 => ConnectorKind::Curved,
                    tag => return Err(BindingError::InvalidTag(tag)),
                };
                Ok(NodeKind::Connector(Connector {
                    kind,
                    start: self.connector_endpoint()?,
                    end: self.connector_endpoint()?,
                    line: self.line()?,
                }))
            }
            3 => {
                let chart_type = match self.u8()? {
                    0 => ChartType::Bar,
                    1 => ChartType::Line,
                    2 => ChartType::Area,
                    3 => ChartType::Pie,
                    4 => ChartType::Doughnut,
                    5 => ChartType::Scatter,
                    6 => ChartType::Bubble,
                    7 => ChartType::Radar,
                    tag => return Err(BindingError::InvalidTag(tag)),
                };
                let title = self.rich_text()?;
                let count = self.count(MAX_CHART_SERIES, 21)?;
                let mut series = reserve(count, "presentation chart series")?;
                let mut points = 0usize;
                for _ in 0..count {
                    let item = ChartSeries {
                        name: self.string(MAX_NAME_BYTES)?,
                        categories: self.string_vec()?,
                        values: self.number_vec()?,
                        x_values: self.number_vec()?,
                        bubble_sizes: self.number_vec()?,
                    };
                    points = points
                        .checked_add(item.categories.len())
                        .and_then(|value| value.checked_add(item.values.len()))
                        .and_then(|value| value.checked_add(item.x_values.len()))
                        .and_then(|value| value.checked_add(item.bubble_sizes.len()))
                        .ok_or(BindingError::Limit("presentation chart points"))?;
                    if points > MAX_CHART_POINTS {
                        return Err(BindingError::Limit("presentation chart points"));
                    }
                    series.push(item);
                }
                Ok(NodeKind::Chart(Chart {
                    chart_type,
                    title,
                    series,
                    has_legend: self.bool()?,
                }))
            }
            4 => {
                let rows_count = self.count(MAX_TABLE_ROWS, 0)?;
                let columns_count = self.count(MAX_TABLE_COLUMNS, 0)?;
                let cells = rows_count
                    .checked_mul(columns_count)
                    .ok_or(BindingError::Limit("presentation table cells"))?;
                if rows_count == 0 || columns_count == 0 || cells > MAX_TABLE_CELLS {
                    return Err(BindingError::Limit("presentation table cells"));
                }
                if cells > self.remaining() {
                    return Err(BindingError::Truncated);
                }
                let mut rows = reserve(rows_count, "presentation table rows")?;
                for _ in 0..rows_count {
                    let mut row = reserve(columns_count, "presentation table columns")?;
                    for _ in 0..columns_count {
                        row.push(if self.bool()? {
                            Some(TableCell {
                                text: self.rich_text()?,
                                fill: self.fill()?,
                                row_span: self.u16()?,
                                column_span: self.u16()?,
                            })
                        } else {
                            None
                        });
                    }
                    rows.push(row);
                }
                let width_count = self.count(MAX_TABLE_COLUMNS, 8)?;
                let mut column_widths = reserve(width_count, "presentation table widths")?;
                for _ in 0..width_count {
                    column_widths.push(Emu::new(self.i64()?).map_err(map_presentation_error)?);
                }
                let height_count = self.count(MAX_TABLE_ROWS, 8)?;
                let mut row_heights = reserve(height_count, "presentation table heights")?;
                for _ in 0..height_count {
                    row_heights.push(Emu::new(self.i64()?).map_err(map_presentation_error)?);
                }
                Ok(NodeKind::Table(Table {
                    rows,
                    column_widths,
                    row_heights,
                    line: self.line()?,
                }))
            }
            5 => Ok(NodeKind::Media(MediaReference {
                digest: self
                    .take(32)?
                    .try_into()
                    .map_err(|_| BindingError::Truncated)?,
                content_type: self.string(MAX_MEDIA_TYPE_BYTES)?,
                alt_text: self.string(MAX_TEXT_BYTES)?,
                fit: match self.u8()? {
                    0 => MediaFit::Contain,
                    1 => MediaFit::Cover,
                    tag => return Err(BindingError::InvalidTag(tag)),
                },
                intrinsic_width: self.u32()?,
                intrinsic_height: self.u32()?,
            })),
            tag => Err(BindingError::InvalidTag(tag)),
        }
    }
    pub(super) fn connector_endpoint(&mut self) -> Result<ConnectorEndpoint, BindingError> {
        Ok(ConnectorEndpoint {
            node_id: self.optional_id()?,
            x: Emu::new(self.i64()?).map_err(map_presentation_error)?,
            y: Emu::new(self.i64()?).map_err(map_presentation_error)?,
        })
    }
    pub(super) fn string_vec(&mut self) -> Result<Vec<String>, BindingError> {
        let count = self.count(MAX_CHART_POINTS, 4)?;
        let mut values = reserve(count, "presentation chart categories")?;
        for _ in 0..count {
            values.push(self.string(MAX_NAME_BYTES)?);
        }
        Ok(values)
    }
    pub(super) fn number_vec(&mut self) -> Result<Vec<Number>, BindingError> {
        let count = self.count(MAX_CHART_POINTS, 8)?;
        let mut values = reserve(count, "presentation chart values")?;
        for _ in 0..count {
            let bits = self.u64()?;
            let value = f64::from_bits(bits);
            if value == 0.0 && bits != 0 {
                return Err(BindingError::NonCanonical(
                    "negative zero presentation chart value",
                ));
            }
            values.push(
                Number::new(value)
                    .map_err(|_| BindingError::NonCanonical("non-finite chart value"))?,
            );
        }
        Ok(values)
    }
}

pub(super) fn reserve<T>(count: usize, label: &'static str) -> Result<Vec<T>, BindingError> {
    let mut output = Vec::new();
    output
        .try_reserve_exact(count)
        .map_err(|_| BindingError::Limit(label))?;
    Ok(output)
}

pub(super) fn node_kind_tag(kind: NodeKindTag) -> u8 {
    match kind {
        NodeKindTag::Shape => 0,
        NodeKindTag::Group => 1,
        NodeKindTag::Connector => 2,
        NodeKindTag::Chart => 3,
        NodeKindTag::Table => 4,
        NodeKindTag::Media => 5,
    }
}

pub(super) fn decode_node_kind_tag(tag: u8) -> Result<NodeKindTag, BindingError> {
    match tag {
        0 => Ok(NodeKindTag::Shape),
        1 => Ok(NodeKindTag::Group),
        2 => Ok(NodeKindTag::Connector),
        3 => Ok(NodeKindTag::Chart),
        4 => Ok(NodeKindTag::Table),
        5 => Ok(NodeKindTag::Media),
        _ => Err(BindingError::InvalidTag(tag)),
    }
}
