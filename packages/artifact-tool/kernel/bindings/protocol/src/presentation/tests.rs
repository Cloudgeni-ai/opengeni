use opengeni_artifact_kernel::presentation::{
    Chart, ChartSeries, ChartType, Color, Connector, ConnectorEndpoint, ConnectorKind, Emu, Fill,
    Group, HorizontalAlignment, LineDash, LineStyle, MediaFit, MediaReference, NewSceneNode,
    NodeKind, Placeholder, PresentationCommand, PresentationTextStyle, Rect, RichText, SceneOwner,
    Shape, ShapeGeometry, Table, TableCell, TextParagraph, TextRun, Transform, VerticalAlignment,
    EMU_PER_CSS_PIXEL,
};
use opengeni_artifact_kernel::{Number, StableId};

use super::queries::decode_query_envelope;
use super::*;
use crate::{encode_namespace, MAX_CELLS_PER_BATCH, MAX_COMMAND_ENVELOPE_BYTES};

const NAMESPACE: u64 = 77;

fn id(counter: u64) -> StableId {
    StableId::from_parts(NAMESPACE, counter)
}

fn rect(x: i64, y: i64, width: i64, height: i64) -> Rect {
    Rect::new(
        x * EMU_PER_CSS_PIXEL,
        y * EMU_PER_CSS_PIXEL,
        width * EMU_PER_CSS_PIXEL,
        height * EMU_PER_CSS_PIXEL,
    )
    .expect("rect")
}

fn shape(node_id: StableId, text: &str) -> NewSceneNode {
    NewSceneNode {
        id: node_id,
        name: format!("Shape {}", node_id.counter()),
        bounds: rect(10, 10, 100, 40),
        transform: Transform::default(),
        kind: NodeKind::Shape(Shape {
            geometry: ShapeGeometry::TextBox,
            fill: Fill::None,
            line: LineStyle::default(),
            text: Some(RichText::plain(text)),
            placeholder: None,
        }),
    }
}

fn initial_batch() -> PresentationBatch {
    PresentationBatch::from_commands(vec![
        PresentationCommand::CreateMaster {
            id: id(2),
            name: "Master".to_owned(),
            background: Fill::Solid(Color::WHITE),
        },
        PresentationCommand::CreateLayout {
            id: id(3),
            name: "Layout".to_owned(),
            master_id: Some(id(2)),
            background: Fill::Solid(Color::WHITE),
        },
        PresentationCommand::CreateSlide {
            id: id(4),
            index: 0,
            title: "Slide".to_owned(),
            layout_id: Some(id(3)),
            background: Fill::Solid(Color::WHITE),
        },
        PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(4)),
            parent: None,
            index: 0,
            node: shape(id(5), "Hello"),
        },
        PresentationCommand::SetSlideNotes {
            id: id(4),
            notes: RichText {
                paragraphs: vec![TextParagraph {
                    runs: vec![TextRun {
                        text: "Speaker notes".to_owned(),
                        style: PresentationTextStyle::default(),
                    }],
                    alignment: HorizontalAlignment::Left,
                }],
                vertical_alignment: VerticalAlignment::Top,
            },
        },
    ])
}

fn populated_session() -> PresentationBindingSession {
    let mut session =
        PresentationBindingSession::create(&encode_namespace(NAMESPACE)).expect("create");
    session
        .apply_commands(&encode_presentation_command_batch(&initial_batch()).expect("encode"))
        .expect("apply");
    session
}

#[test]
fn command_codec_and_stateful_session_round_trip() {
    let batch = initial_batch();
    let bytes = encode_presentation_command_batch(&batch).expect("encode");
    assert_eq!(
        decode_presentation_command_batch(&bytes).expect("decode"),
        batch
    );
    let mut session = populated_session();
    assert_eq!(session.revision().expect("revision"), 1);
    let snapshot = session.snapshot().expect("snapshot");
    assert_eq!(
        canonicalize_presentation_snapshot(&snapshot).expect("canonical"),
        snapshot
    );
    let reopened = PresentationBindingSession::open(&snapshot).expect("reopen");
    assert_eq!(
        session.state_hash().expect("hash"),
        reopened.state_hash().expect("hash")
    );
    let fork_hash = session
        .fork()
        .expect("fork")
        .state_hash()
        .expect("fork hash");
    assert_eq!(fork_hash, session.state_hash().expect("session hash"));
    session.close();
    assert_eq!(
        session.snapshot().unwrap_err().code(),
        "ARTIFACT_SESSION_CLOSED"
    );
}

#[test]
fn presentation_size_is_authoritative_queryable_and_atomic() {
    let mut session = PresentationBindingSession::create(&encode_namespace(NAMESPACE))
        .expect("create presentation");
    let custom_size =
        SlideSize::new(960 * EMU_PER_CSS_PIXEL, 540 * EMU_PER_CSS_PIXEL).expect("custom size");
    let command = encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
        PresentationCommand::SetPresentationSize { size: custom_size },
    ]))
    .expect("size command");
    assert_eq!(command[COMMAND_HEADER_BYTES], 15);
    session.apply_commands(&command).expect("apply size");

    let metadata_query =
        encode_presentation_metadata_query(PresentationMetadataQuery { max_bytes: 1_024 })
            .expect("metadata query");
    let PresentationQueryResponse::Metadata(metadata) = decode_presentation_query_response(
        &session.query(&metadata_query).expect("metadata response"),
    )
    .expect("decode metadata") else {
        panic!("metadata response")
    };
    assert_eq!(metadata.slide_size, custom_size);

    let authoritative = session.snapshot().expect("custom snapshot");
    let authoritative_hash = session.state_hash().expect("custom hash");
    let reopened = PresentationBindingSession::open(&authoritative).expect("reopen custom size");
    assert_eq!(
        reopened.snapshot().expect("reopened snapshot"),
        authoritative
    );
    assert_eq!(
        reopened.state_hash().expect("reopened hash"),
        authoritative_hash
    );

    let rollback = encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
        PresentationCommand::SetPresentationSize {
            size: SlideSize::widescreen(),
        },
        PresentationCommand::SetSlideTitle {
            id: id(999),
            title: "invalid".to_owned(),
        },
    ]))
    .expect("rollback command");
    assert!(session.apply_commands(&rollback).is_err());
    assert_eq!(
        session.snapshot().expect("rollback snapshot"),
        authoritative
    );
    assert_eq!(
        session.state_hash().expect("rollback hash"),
        authoritative_hash
    );

    let mut malformed = command;
    malformed[COMMAND_HEADER_BYTES + 1..COMMAND_HEADER_BYTES + 9]
        .copy_from_slice(&0_i64.to_le_bytes());
    let checksum_offset = malformed.len() - CHECKSUM_BYTES;
    let corrected_checksum = checksum(&malformed[..checksum_offset]);
    malformed[checksum_offset..].copy_from_slice(&corrected_checksum.to_le_bytes());
    assert!(session.apply_commands(&malformed).is_err());
    assert_eq!(
        session.snapshot().expect("malformed snapshot"),
        authoritative
    );
    assert_eq!(
        session.state_hash().expect("malformed hash"),
        authoritative_hash
    );
}

#[test]
fn command_codec_covers_every_command_and_scene_node_variant() {
    let styled_text = RichText {
        paragraphs: [
            HorizontalAlignment::Left,
            HorizontalAlignment::Center,
            HorizontalAlignment::Right,
            HorizontalAlignment::Justify,
        ]
        .into_iter()
        .enumerate()
        .map(|(index, alignment)| TextParagraph {
            runs: vec![TextRun {
                text: if index == 0 {
                    String::new()
                } else {
                    format!("paragraph {index}")
                },
                style: PresentationTextStyle {
                    font_family: "Inter".to_owned(),
                    font_size_centipoints: 2_125,
                    color: Color(0x1234_56ff),
                    bold: index == 1,
                    italic: index == 2,
                    underline: index == 3,
                    language: Some("en-US".to_owned()),
                },
            }],
            alignment,
        })
        .collect(),
        vertical_alignment: VerticalAlignment::Bottom,
    };
    let line = LineStyle {
        fill: Fill::Solid(Color::BLACK),
        width: Emu::new(2 * EMU_PER_CSS_PIXEL).expect("line width"),
        dash: LineDash::Dot,
    };
    let mut commands = vec![
        PresentationCommand::CreateMaster {
            id: id(10),
            name: "Codec master".to_owned(),
            background: Fill::None,
        },
        PresentationCommand::CreateLayout {
            id: id(11),
            name: "Codec layout".to_owned(),
            master_id: Some(id(10)),
            background: Fill::Solid(Color::WHITE),
        },
        PresentationCommand::CreateSlide {
            id: id(12),
            index: 7,
            title: String::new(),
            layout_id: Some(id(11)),
            background: Fill::None,
        },
        PresentationCommand::DeleteMaster { id: id(10) },
        PresentationCommand::DeleteLayout { id: id(11) },
        PresentationCommand::DeleteSlide { id: id(12) },
        PresentationCommand::SetSlideTitle {
            id: id(12),
            title: "Renamed".to_owned(),
        },
        PresentationCommand::SetSlideLayout {
            id: id(12),
            layout_id: None,
        },
        PresentationCommand::SetSlideNotes {
            id: id(12),
            notes: styled_text.clone(),
        },
        PresentationCommand::DeleteNode { id: id(20) },
        PresentationCommand::MoveNode {
            id: id(20),
            new_parent: Some(id(21)),
            index: 3,
        },
        PresentationCommand::SetNodeBounds {
            id: id(20),
            bounds: rect(-2, 3, 40, 50),
        },
        PresentationCommand::SetNodeTransform {
            id: id(20),
            transform: Transform {
                rotation: -90 * 60_000,
                flip_horizontal: true,
                flip_vertical: true,
            },
        },
        PresentationCommand::SetNodeContent {
            id: id(20),
            kind: NodeKind::Shape(Shape {
                geometry: ShapeGeometry::RoundedRectangle,
                fill: Fill::Solid(Color(0xabcd_efff)),
                line,
                text: Some(styled_text.clone()),
                placeholder: Some(Placeholder {
                    kind: "body".to_owned(),
                    index: Some(2),
                }),
            }),
        },
        PresentationCommand::SetPresentationSize {
            size: SlideSize::new(960 * EMU_PER_CSS_PIXEL, 540 * EMU_PER_CSS_PIXEL)
                .expect("custom slide size"),
        },
    ];
    let mut next_id = 30u64;
    for geometry in [
        ShapeGeometry::TextBox,
        ShapeGeometry::Rectangle,
        ShapeGeometry::RoundedRectangle,
        ShapeGeometry::Ellipse,
        ShapeGeometry::Triangle,
        ShapeGeometry::RightArrow,
        ShapeGeometry::Line,
    ] {
        commands.push(PresentationCommand::InsertNode {
            owner: SceneOwner::Master(id(10)),
            parent: None,
            index: 0,
            node: NewSceneNode {
                id: id(next_id),
                name: format!("Shape {next_id}"),
                bounds: rect(1, 2, 30, 40),
                transform: Transform::default(),
                kind: NodeKind::Shape(Shape {
                    geometry,
                    fill: Fill::None,
                    line,
                    text: Some(styled_text.clone()),
                    placeholder: None,
                }),
            },
        });
        next_id += 1;
    }
    commands.push(PresentationCommand::InsertNode {
        owner: SceneOwner::Layout(id(11)),
        parent: None,
        index: 0,
        node: NewSceneNode {
            id: id(next_id),
            name: "Group".to_owned(),
            bounds: rect(0, 0, 100, 100),
            transform: Transform::default(),
            kind: NodeKind::Group(Group {
                child_offset_x: Emu::new(-EMU_PER_CSS_PIXEL).expect("offset"),
                child_offset_y: Emu::new(EMU_PER_CSS_PIXEL).expect("offset"),
                child_extent_width: Emu::new(100 * EMU_PER_CSS_PIXEL).expect("extent"),
                child_extent_height: Emu::new(50 * EMU_PER_CSS_PIXEL).expect("extent"),
                children: vec![id(next_id + 1)],
            }),
        },
    });
    next_id += 2;
    for kind in [
        ConnectorKind::Straight,
        ConnectorKind::Elbow,
        ConnectorKind::Curved,
    ] {
        commands.push(PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(12)),
            parent: None,
            index: 0,
            node: NewSceneNode {
                id: id(next_id),
                name: format!("Connector {next_id}"),
                bounds: rect(0, 0, 100, 1),
                transform: Transform::default(),
                kind: NodeKind::Connector(Connector {
                    kind,
                    start: ConnectorEndpoint {
                        node_id: Some(id(30)),
                        x: Emu::new(-EMU_PER_CSS_PIXEL).expect("x"),
                        y: Emu::ZERO,
                    },
                    end: ConnectorEndpoint {
                        node_id: None,
                        x: Emu::new(100 * EMU_PER_CSS_PIXEL).expect("x"),
                        y: Emu::new(EMU_PER_CSS_PIXEL).expect("y"),
                    },
                    line,
                }),
            },
        });
        next_id += 1;
    }
    for chart_type in [
        ChartType::Bar,
        ChartType::Line,
        ChartType::Area,
        ChartType::Pie,
        ChartType::Doughnut,
        ChartType::Scatter,
        ChartType::Bubble,
        ChartType::Radar,
    ] {
        commands.push(PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(12)),
            parent: None,
            index: 0,
            node: NewSceneNode {
                id: id(next_id),
                name: format!("Chart {next_id}"),
                bounds: rect(0, 0, 100, 80),
                transform: Transform::default(),
                kind: NodeKind::Chart(Chart {
                    chart_type,
                    title: styled_text.clone(),
                    series: vec![ChartSeries {
                        name: "Series".to_owned(),
                        categories: vec!["A".to_owned(), "B".to_owned()],
                        values: vec![Number::new(1.25).unwrap(), Number::new(-2.5).unwrap()],
                        x_values: vec![Number::new(3.0).unwrap()],
                        bubble_sizes: vec![Number::new(4.0).unwrap()],
                    }],
                    has_legend: true,
                }),
            },
        });
        next_id += 1;
    }
    commands.push(PresentationCommand::InsertNode {
        owner: SceneOwner::Slide(id(12)),
        parent: None,
        index: 0,
        node: NewSceneNode {
            id: id(next_id),
            name: "Table".to_owned(),
            bounds: rect(0, 0, 100, 80),
            transform: Transform::default(),
            kind: NodeKind::Table(Table {
                rows: vec![
                    vec![
                        Some(TableCell {
                            text: styled_text.clone(),
                            fill: Fill::Solid(Color::WHITE),
                            row_span: 1,
                            column_span: 2,
                        }),
                        None,
                    ],
                    vec![
                        Some(TableCell {
                            text: RichText::plain("A"),
                            fill: Fill::None,
                            row_span: 1,
                            column_span: 1,
                        }),
                        Some(TableCell {
                            text: RichText::plain("B"),
                            fill: Fill::None,
                            row_span: 1,
                            column_span: 1,
                        }),
                    ],
                ],
                column_widths: vec![
                    Emu::new(50 * EMU_PER_CSS_PIXEL).unwrap(),
                    Emu::new(50 * EMU_PER_CSS_PIXEL).unwrap(),
                ],
                row_heights: vec![
                    Emu::new(40 * EMU_PER_CSS_PIXEL).unwrap(),
                    Emu::new(40 * EMU_PER_CSS_PIXEL).unwrap(),
                ],
                line: LineStyle {
                    dash: LineDash::Dash,
                    ..line
                },
            }),
        },
    });
    next_id += 1;
    for fit in [MediaFit::Contain, MediaFit::Cover] {
        commands.push(PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(12)),
            parent: None,
            index: 0,
            node: NewSceneNode {
                id: id(next_id),
                name: format!("Media {next_id}"),
                bounds: rect(0, 0, 100, 80),
                transform: Transform::default(),
                kind: NodeKind::Media(MediaReference {
                    digest: [u8::from(fit == MediaFit::Cover) + 1; 32],
                    content_type: "image/png".to_owned(),
                    alt_text: "Accessible image".to_owned(),
                    fit,
                    intrinsic_width: 1_920,
                    intrinsic_height: 1_080,
                }),
            },
        });
        next_id += 1;
    }

    let batch = PresentationBatch::from_commands(commands);
    let bytes = encode_presentation_command_batch(&batch).expect("encode all variants");
    let decoded = decode_presentation_command_batch(&bytes).expect("decode all variants");
    assert_eq!(decoded, batch);
    assert_eq!(
        encode_presentation_command_batch(&decoded).expect("canonical re-encode"),
        bytes
    );
    assert_eq!(
        encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
            PresentationCommand::Unsupported {
                feature: "animation"
            },
        ]))
        .unwrap_err()
        .code(),
        "ARTIFACT_NON_CANONICAL"
    );
}

#[test]
fn editor_projection_preserves_complete_scene_content_and_bounds() {
    let styled_text = RichText {
        paragraphs: vec![TextParagraph {
            runs: vec![TextRun {
                text: "Styled 🦀".to_owned(),
                style: PresentationTextStyle {
                    font_family: "Inter".to_owned(),
                    font_size_centipoints: 1_800,
                    color: Color(0x1234_56ff),
                    bold: true,
                    italic: true,
                    underline: false,
                    language: Some("en-US".to_owned()),
                },
            }],
            alignment: HorizontalAlignment::Center,
        }],
        vertical_alignment: VerticalAlignment::Middle,
    };
    let chart = NodeKind::Chart(Chart {
        chart_type: ChartType::Line,
        title: styled_text.clone(),
        series: vec![ChartSeries {
            name: "Revenue".to_owned(),
            categories: vec!["Q1".to_owned(), "Q2".to_owned()],
            values: vec![Number::new(1.5).unwrap(), Number::new(2.5).unwrap()],
            x_values: vec![],
            bubble_sizes: vec![],
        }],
        has_legend: true,
    });
    let table = NodeKind::Table(Table {
        rows: vec![vec![Some(TableCell {
            text: styled_text.clone(),
            fill: Fill::Solid(Color::WHITE),
            row_span: 1,
            column_span: 1,
        })]],
        column_widths: vec![Emu::new(100 * EMU_PER_CSS_PIXEL).unwrap()],
        row_heights: vec![Emu::new(40 * EMU_PER_CSS_PIXEL).unwrap()],
        line: LineStyle::default(),
    });
    let media = NodeKind::Media(MediaReference {
        digest: [7; 32],
        content_type: "image/webp".to_owned(),
        alt_text: "Diagram".to_owned(),
        fit: MediaFit::Cover,
        intrinsic_width: 1_920,
        intrinsic_height: 1_080,
    });
    let connector = NodeKind::Connector(Connector {
        kind: ConnectorKind::Curved,
        start: ConnectorEndpoint {
            node_id: Some(id(106)),
            x: Emu::ZERO,
            y: Emu::ZERO,
        },
        end: ConnectorEndpoint {
            node_id: None,
            x: Emu::new(100 * EMU_PER_CSS_PIXEL).unwrap(),
            y: Emu::new(40 * EMU_PER_CSS_PIXEL).unwrap(),
        },
        line: LineStyle::default(),
    });
    let group = NodeKind::Group(Group {
        child_offset_x: Emu::ZERO,
        child_offset_y: Emu::ZERO,
        child_extent_width: Emu::new(100 * EMU_PER_CSS_PIXEL).unwrap(),
        child_extent_height: Emu::new(50 * EMU_PER_CSS_PIXEL).unwrap(),
        children: vec![],
    });
    let mut commands = vec![
        PresentationCommand::CreateMaster {
            id: id(100),
            name: "Projection master".to_owned(),
            background: Fill::None,
        },
        PresentationCommand::InsertNode {
            owner: SceneOwner::Master(id(100)),
            parent: None,
            index: 0,
            node: shape(id(101), "Master content"),
        },
        PresentationCommand::CreateLayout {
            id: id(102),
            name: "Projection layout".to_owned(),
            master_id: Some(id(100)),
            background: Fill::Solid(Color::WHITE),
        },
        PresentationCommand::InsertNode {
            owner: SceneOwner::Layout(id(102)),
            parent: None,
            index: 0,
            node: NewSceneNode {
                id: id(103),
                name: "Inherited group".to_owned(),
                bounds: rect(0, 0, 100, 50),
                transform: Transform::default(),
                kind: group,
            },
        },
        PresentationCommand::InsertNode {
            owner: SceneOwner::Layout(id(102)),
            parent: Some(id(103)),
            index: 0,
            node: shape(id(104), "Group child"),
        },
        PresentationCommand::CreateSlide {
            id: id(105),
            index: 0,
            title: "Projection slide".to_owned(),
            layout_id: Some(id(102)),
            background: Fill::None,
        },
        PresentationCommand::SetSlideNotes {
            id: id(105),
            notes: styled_text.clone(),
        },
        PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(105)),
            parent: None,
            index: 0,
            node: shape(id(106), "Anchor"),
        },
    ];
    for (index, (node_id, name, kind)) in [
        (id(107), "Connector", connector.clone()),
        (id(108), "Chart", chart.clone()),
        (id(109), "Table", table.clone()),
        (id(110), "Media", media.clone()),
    ]
    .into_iter()
    .enumerate()
    {
        commands.push(PresentationCommand::InsertNode {
            owner: SceneOwner::Slide(id(105)),
            parent: None,
            index: index + 1,
            node: NewSceneNode {
                id: node_id,
                name: name.to_owned(),
                bounds: rect(10, 10, 100, 50),
                transform: Transform {
                    rotation: 60_000,
                    flip_horizontal: index == 3,
                    flip_vertical: false,
                },
                kind,
            },
        });
    }
    commands.push(PresentationCommand::CreateSlide {
        id: id(111),
        index: 1,
        title: "Second".to_owned(),
        layout_id: None,
        background: Fill::None,
    });
    let mut session = PresentationBindingSession::create(&encode_namespace(NAMESPACE)).unwrap();
    session
        .apply_commands(
            &encode_presentation_command_batch(&PresentationBatch::from_commands(commands))
                .unwrap(),
        )
        .unwrap();

    let catalog_query = encode_presentation_slide_catalog_query(PresentationSlideCatalogQuery {
        start_slide: 0,
        max_slides: 1,
        max_text_bytes: 1_024,
        max_bytes: 4_096,
    })
    .unwrap();
    let PresentationQueryResponse::SlideCatalog(first_page) =
        decode_presentation_query_response(&session.query(&catalog_query).unwrap()).unwrap()
    else {
        panic!("slide catalog")
    };
    assert_eq!(first_page.slides[0].id, id(105));
    assert_eq!(first_page.next_slide, Some(1));
    assert!(first_page.truncated);

    let editor_query = encode_presentation_editor_slide_query(PresentationEditorSlideQuery {
        slide_id: id(105),
        max_nodes: 32,
        max_text_bytes: 32_768,
        max_bytes: 64 * 1024,
    })
    .unwrap();
    let encoded = session.query(&editor_query).unwrap();
    let PresentationQueryResponse::EditorSlide(editor) =
        decode_presentation_query_response(&encoded).unwrap()
    else {
        panic!("editor slide")
    };
    assert_eq!(editor.nodes.len(), 8);
    assert_eq!(editor.notes, Some(styled_text));
    let inherited_group = editor.nodes.iter().find(|node| node.id == id(103)).unwrap();
    assert_eq!(inherited_group.source, SceneOwner::Layout(id(102)));
    assert!(inherited_group.inherited);
    let child = editor.nodes.iter().find(|node| node.id == id(104)).unwrap();
    assert_eq!(child.parent, Some(id(103)));
    assert_eq!(child.order, 0);
    assert_eq!(
        editor
            .nodes
            .iter()
            .find(|node| node.id == id(107))
            .unwrap()
            .kind,
        connector
    );
    assert_eq!(
        editor
            .nodes
            .iter()
            .find(|node| node.id == id(108))
            .unwrap()
            .kind,
        chart
    );
    assert_eq!(
        editor
            .nodes
            .iter()
            .find(|node| node.id == id(109))
            .unwrap()
            .kind,
        table
    );
    assert_eq!(
        editor
            .nodes
            .iter()
            .find(|node| node.id == id(110))
            .unwrap()
            .kind,
        media
    );
    assert_eq!(
        decode_presentation_query_response(&encoded).unwrap(),
        PresentationQueryResponse::EditorSlide(editor)
    );

    let bounded_query = encode_presentation_editor_slide_query(PresentationEditorSlideQuery {
        slide_id: id(105),
        max_nodes: 1,
        max_text_bytes: 32_768,
        max_bytes: 64 * 1024,
    })
    .unwrap();
    let PresentationQueryResponse::EditorSlide(bounded) =
        decode_presentation_query_response(&session.query(&bounded_query).unwrap()).unwrap()
    else {
        panic!("bounded editor slide")
    };
    assert_eq!(bounded.nodes.len(), 1);
    assert!(bounded.truncated);
}

#[test]
fn viewport_hit_resolved_and_metadata_queries_are_canonical() {
    let mut session = populated_session();
    session
        .apply_commands(
            &encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
                PresentationCommand::InsertNode {
                    owner: SceneOwner::Slide(id(4)),
                    parent: None,
                    index: 1,
                    node: shape(id(6), "Front"),
                },
            ]))
            .expect("front shape command"),
        )
        .expect("front shape");
    let viewport_query = encode_presentation_viewport_query(PresentationViewportQuery {
        owner: SceneOwner::Slide(id(4)),
        viewport: rect(0, 0, 200, 100),
        max_nodes: 16,
        max_bytes: 16_384,
    })
    .expect("viewport query");
    let viewport = decode_presentation_query_response(
        &session.query(&viewport_query).expect("viewport response"),
    )
    .expect("decode viewport");
    let PresentationQueryResponse::Viewport(viewport) = viewport else {
        panic!("viewport response")
    };
    assert_eq!(viewport.nodes[0].id, id(5));

    let byte_bounded_viewport = encode_presentation_viewport_query(PresentationViewportQuery {
        owner: SceneOwner::Slide(id(4)),
        viewport: rect(0, 0, 200, 100),
        max_nodes: 16,
        max_bytes: 160,
    })
    .expect("byte-bounded viewport query");
    let PresentationQueryResponse::Viewport(byte_bounded_viewport) =
        decode_presentation_query_response(
            &session
                .query(&byte_bounded_viewport)
                .expect("byte-bounded viewport response"),
        )
        .expect("decode byte-bounded viewport")
    else {
        panic!("viewport response")
    };
    assert_eq!(byte_bounded_viewport.nodes.len(), 1);
    assert_eq!(byte_bounded_viewport.nodes[0].id, id(5));
    assert!(byte_bounded_viewport.truncated);

    let hit_query = encode_presentation_hit_test_query(PresentationHitTestQuery {
        owner: SceneOwner::Slide(id(4)),
        x: Emu::new(20 * EMU_PER_CSS_PIXEL).unwrap(),
        y: Emu::new(20 * EMU_PER_CSS_PIXEL).unwrap(),
        max_nodes: 16,
        max_bytes: 16_384,
    })
    .expect("hit query");
    assert!(matches!(
        decode_presentation_query_response(&session.query(&hit_query).expect("hit response")),
        Ok(PresentationQueryResponse::HitTest(_))
    ));

    let bounded_hit_query = encode_presentation_hit_test_query(PresentationHitTestQuery {
        owner: SceneOwner::Slide(id(4)),
        x: Emu::new(20 * EMU_PER_CSS_PIXEL).unwrap(),
        y: Emu::new(20 * EMU_PER_CSS_PIXEL).unwrap(),
        max_nodes: 1,
        max_bytes: 16_384,
    })
    .expect("bounded hit query");
    let PresentationQueryResponse::HitTest(bounded_hit) = decode_presentation_query_response(
        &session
            .query(&bounded_hit_query)
            .expect("bounded hit response"),
    )
    .expect("decode bounded hit") else {
        panic!("hit response")
    };
    assert_eq!(bounded_hit.nodes.len(), 1);
    assert_eq!(bounded_hit.nodes[0].id, id(6));
    assert!(bounded_hit.truncated);

    let resolved_query = encode_resolved_slide_query(ResolvedSlideQuery {
        slide_id: id(4),
        max_nodes: 16,
        max_bytes: 16_384,
    })
    .expect("resolved query");
    let resolved = decode_presentation_query_response(
        &session.query(&resolved_query).expect("resolved response"),
    )
    .expect("decode resolved");
    assert!(matches!(
        resolved,
        PresentationQueryResponse::ResolvedSlide(_)
    ));

    let byte_bounded_resolved = encode_resolved_slide_query(ResolvedSlideQuery {
        slide_id: id(4),
        max_nodes: 16,
        max_bytes: 90,
    })
    .expect("byte-bounded resolved query");
    let PresentationQueryResponse::ResolvedSlide(byte_bounded_resolved) =
        decode_presentation_query_response(
            &session
                .query(&byte_bounded_resolved)
                .expect("byte-bounded resolved response"),
        )
        .expect("decode byte-bounded resolved")
    else {
        panic!("resolved response")
    };
    assert_eq!(byte_bounded_resolved.nodes.len(), 1);
    assert!(byte_bounded_resolved.truncated);

    let metadata_query =
        encode_presentation_metadata_query(PresentationMetadataQuery { max_bytes: 1_024 })
            .expect("metadata query");
    let metadata = decode_presentation_query_response(
        &session.query(&metadata_query).expect("metadata response"),
    )
    .expect("decode metadata");
    let PresentationQueryResponse::Metadata(metadata) = metadata else {
        panic!("metadata")
    };
    assert_eq!(
        (metadata.masters, metadata.layouts, metadata.slides),
        (1, 1, 1)
    );

    let catalog_query = encode_presentation_slide_catalog_query(PresentationSlideCatalogQuery {
        start_slide: 0,
        max_slides: 8,
        max_text_bytes: 1_024,
        max_bytes: 16_384,
    })
    .expect("slide catalog query");
    let PresentationQueryResponse::SlideCatalog(catalog) = decode_presentation_query_response(
        &session
            .query(&catalog_query)
            .expect("slide catalog response"),
    )
    .expect("decode slide catalog") else {
        panic!("slide catalog response")
    };
    assert_eq!(catalog.slides.len(), 1);
    assert_eq!(catalog.slides[0].id, id(4));
    assert_eq!(catalog.slides[0].title, "Slide");
    assert_eq!(catalog.slides[0].layout.as_ref().unwrap().id, id(3));
    assert_eq!(catalog.next_slide, None);
    assert!(!catalog.truncated);

    let editor_query = encode_presentation_editor_slide_query(PresentationEditorSlideQuery {
        slide_id: id(4),
        max_nodes: 16,
        max_text_bytes: 4_096,
        max_bytes: 16_384,
    })
    .expect("editor slide query");
    let PresentationQueryResponse::EditorSlide(editor) = decode_presentation_query_response(
        &session.query(&editor_query).expect("editor slide response"),
    )
    .expect("decode editor slide") else {
        panic!("editor slide response")
    };
    assert_eq!(editor.slide.id, id(4));
    assert_eq!(
        editor.notes.as_ref().unwrap().paragraphs[0].runs[0].text,
        "Speaker notes"
    );
    assert_eq!(editor.nodes.len(), 2);
    assert_eq!(editor.nodes[0].id, id(5));
    assert_eq!(editor.nodes[0].order, 0);
    assert!(!editor.nodes[0].inherited);
    assert_eq!(editor.nodes[1].id, id(6));
    assert!(!editor.truncated);
}

#[test]
fn malformed_command_and_query_envelopes_fail_closed() {
    let command = encode_presentation_command_batch(&initial_batch()).expect("command");
    let mut corrupt = command.clone();
    corrupt[COMMAND_HEADER_BYTES] ^= 1;
    assert_eq!(
        decode_presentation_command_batch(&corrupt)
            .unwrap_err()
            .code(),
        "ARTIFACT_CHECKSUM_MISMATCH"
    );
    let mut trailing = command;
    trailing.push(0);
    assert_eq!(
        decode_presentation_command_batch(&trailing)
            .unwrap_err()
            .code(),
        "ARTIFACT_TRAILING_BYTES"
    );
    let mut query =
        encode_presentation_metadata_query(PresentationMetadataQuery { max_bytes: 1_024 })
            .expect("query");
    query[13] = 1;
    assert_eq!(
        decode_query_envelope(&query).unwrap_err().code(),
        "ARTIFACT_NON_CANONICAL"
    );
    assert_eq!(
        encode_presentation_viewport_query(PresentationViewportQuery {
            owner: SceneOwner::Slide(id(4)),
            viewport: rect(0, 0, 10, 10),
            max_nodes: 1,
            max_bytes: 88,
        })
        .unwrap_err()
        .code(),
        "ARTIFACT_LIMIT"
    );
    assert_eq!(
        encode_resolved_slide_query(ResolvedSlideQuery {
            slide_id: id(4),
            max_nodes: 1,
            max_bytes: 55,
        })
        .unwrap_err()
        .code(),
        "ARTIFACT_LIMIT"
    );
    assert_eq!(
        encode_presentation_metadata_query(PresentationMetadataQuery { max_bytes: 83 })
            .unwrap_err()
            .code(),
        "ARTIFACT_LIMIT"
    );
    assert_eq!(
        encode_presentation_slide_catalog_query(PresentationSlideCatalogQuery {
            start_slide: 0,
            max_slides: (MAX_PRESENTATION_SLIDES + 1) as u32,
            max_text_bytes: 1,
            max_bytes: 1_024,
        })
        .unwrap_err()
        .code(),
        "ARTIFACT_LIMIT"
    );
    assert_eq!(
        encode_presentation_editor_slide_query(PresentationEditorSlideQuery {
            slide_id: id(4),
            max_nodes: 1,
            max_text_bytes: 0,
            max_bytes: 1_024,
        })
        .unwrap_err()
        .code(),
        "ARTIFACT_LIMIT"
    );

    let session = populated_session();
    let no_progress_query =
        encode_presentation_slide_catalog_query(PresentationSlideCatalogQuery {
            start_slide: 0,
            max_slides: 8,
            max_text_bytes: 1,
            max_bytes: 4_096,
        })
        .unwrap();
    assert_eq!(
        session.query(&no_progress_query).unwrap_err().code(),
        "ARTIFACT_LIMIT"
    );
    let catalog_query = encode_presentation_slide_catalog_query(PresentationSlideCatalogQuery {
        start_slide: 0,
        max_slides: 8,
        max_text_bytes: 1_024,
        max_bytes: 4_096,
    })
    .unwrap();
    let response = session.query(&catalog_query).unwrap();
    let mut item_bomb = response.clone();
    item_bomb[24..28].copy_from_slice(&((MAX_PRESENTATION_SLIDES + 1) as u32).to_le_bytes());
    let checksum_offset = item_bomb.len() - CHECKSUM_BYTES;
    let corrected_checksum = checksum(&item_bomb[..checksum_offset]);
    item_bomb[checksum_offset..].copy_from_slice(&corrected_checksum.to_le_bytes());
    assert_eq!(
        decode_presentation_query_response(&item_bomb)
            .unwrap_err()
            .code(),
        "ARTIFACT_LIMIT"
    );

    let mut false_text_accounting = response;
    false_text_accounting[37..41].copy_from_slice(&0_u32.to_le_bytes());
    let checksum_offset = false_text_accounting.len() - CHECKSUM_BYTES;
    let corrected_checksum = checksum(&false_text_accounting[..checksum_offset]);
    false_text_accounting[checksum_offset..].copy_from_slice(&corrected_checksum.to_le_bytes());
    assert_eq!(
        decode_presentation_query_response(&false_text_accounting)
            .unwrap_err()
            .code(),
        "ARTIFACT_NON_CANONICAL"
    );
}

#[test]
fn exact_boundary_probe_prevents_drift_and_rolls_back_oversize_edit() {
    let session = populated_session();
    let snapshot = session.snapshot().expect("snapshot");
    let limits = BindingLimits {
        max_command_bytes: MAX_COMMAND_ENVELOPE_BYTES,
        max_snapshot_bytes: snapshot.len(),
        max_cells_per_batch: MAX_CELLS_PER_BATCH,
        allow_boundary_probe: true,
    };
    let mut bounded =
        PresentationBindingSession::open_with_limits(&snapshot, limits).expect("bounded open");
    let same_size = encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
        PresentationCommand::SetSlideTitle {
            id: id(4),
            title: "Slide".to_owned(),
        },
    ]))
    .expect("same-size command");
    for _ in 0..128 {
        bounded
            .apply_commands(&same_size)
            .expect("exact probe succeeds");
    }
    assert_eq!(
        bounded.snapshot().expect("bounded snapshot").len(),
        snapshot.len()
    );
    let before_hash = bounded.state_hash().expect("before hash");
    let before_revision = bounded.revision().expect("before revision");
    let oversize = encode_presentation_command_batch(&PresentationBatch::from_commands(vec![
        PresentationCommand::SetSlideTitle {
            id: id(4),
            title: "A title that grows the exact snapshot".to_owned(),
        },
    ]))
    .expect("oversize command");
    assert_eq!(
        bounded.apply_commands(&oversize).unwrap_err().code(),
        "ARTIFACT_LIMIT"
    );
    assert_eq!(bounded.state_hash().expect("after hash"), before_hash);
    assert_eq!(bounded.revision().expect("after revision"), before_revision);
}

#[test]
fn presentation_snapshot_limit_is_negotiated_per_runtime_profile() {
    let native: serde_json::Value =
        serde_json::from_slice(crate::capabilities()).expect("native capabilities");
    let wasm: serde_json::Value =
        serde_json::from_slice(&crate::capabilities_for(crate::WASM_LIMITS))
            .expect("wasm capabilities");
    assert_eq!(native["maxPresentationSnapshotBytes"], 268_435_456_u64);
    assert_eq!(wasm["maxPresentationSnapshotBytes"], 67_108_864_u64);
}
