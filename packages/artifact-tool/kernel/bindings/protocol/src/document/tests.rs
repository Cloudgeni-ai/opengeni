use opengeni_artifact_kernel::document::{
    CommentReply, DocumentBatch, DocumentCommand, DocumentIdKind, DocumentProjectionItem,
    DocumentQuery, DocumentQueryLimits, ListKind, ListStyle, PageGeometry, PageGeometryProjection,
    ParagraphAlignment, ParagraphStyle, SectionIds, StoryKind, StoryTarget, StoryVariant,
    TableStyle, TextRange, TextRun, TextStyle, TextStylePatch, TrackedChangeKind,
};

use super::super::checksum;
use super::wire::document_id_kind_tag;
use super::*;

const NS: u64 = 0x444f_4355_4d45_4e54;
const NOW: &str = "2026-01-02T03:04:05.000Z";

fn id(kind: DocumentIdKind, counter: u64) -> DocumentId {
    DocumentId::new(kind, NS, counter).expect("document id")
}

fn full_style() -> TextStyle {
    TextStyle {
        font_family: Some("Inter".into()),
        font_size_pt: Some(11.5),
        color: Some("#102030".into()),
        bold: Some(true),
        italic: Some(false),
        underline: Some(true),
        strike: Some(false),
    }
}

fn paragraph_style() -> ParagraphStyle {
    ParagraphStyle {
        heading_level: Some(2),
        alignment: Some(ParagraphAlignment::Justify),
        space_before_pt: Some(4.5),
        space_after_pt: Some(8.0),
        line_height: Some(1.25),
        keep_next: Some(true),
        page_break_before: Some(false),
        list: Some(ListStyle {
            kind: ListKind::Number,
            level: Some(2),
            instance_id: Some("list-a".into()),
        }),
    }
}

fn table_style() -> TableStyle {
    TableStyle {
        width_pt: Some(420.0),
        column_widths_pt: Some(vec![120.0, 300.0]),
        header_rows: Some(1),
        cell_padding_pt: Some(4.0),
        border_color: Some("#111827".into()),
        header_fill: Some("#e5e7eb".into()),
        allow_row_split: Some(false),
    }
}

fn every_command_shape() -> DocumentBatch {
    DocumentBatch::from_commands(vec![
        DocumentCommand::SetDocumentFlags {
            even_and_odd_headers: Some(Some(true)),
            track_revisions: Some(None),
        },
        DocumentCommand::AddParagraph {
            target: StoryTarget::Section {
                section_id: id(DocumentIdKind::Section, 1),
                kind: StoryKind::Header,
                variant: StoryVariant::Even,
            },
            id: id(DocumentIdKind::Paragraph, 8),
            runs: vec![TextRun {
                text: "Hello 🌍".into(),
                style: full_style(),
            }],
            style: paragraph_style(),
        },
        DocumentCommand::EditParagraph {
            id: id(DocumentIdKind::Paragraph, 8),
            range: TextRange { start: 1, end: 3 },
            replacement: "x".into(),
            style: Some(full_style()),
        },
        DocumentCommand::FormatParagraph {
            id: id(DocumentIdKind::Paragraph, 8),
            range: TextRange { start: 0, end: 1 },
            style: TextStylePatch {
                font_family: Some(Some("Aptos".into())),
                font_size_pt: Some(None),
                color: None,
                bold: Some(Some(false)),
                italic: Some(None),
                underline: Some(Some(true)),
                strike: None,
            },
        },
        DocumentCommand::SetParagraphStyle {
            id: id(DocumentIdKind::Paragraph, 8),
            style: paragraph_style(),
        },
        DocumentCommand::AddTable {
            target: StoryTarget::Body,
            id: id(DocumentIdKind::Table, 9),
            rows: vec![
                vec![vec![TextRun::plain("A")], vec![TextRun::plain("B")]],
                vec![vec![TextRun::plain("1")], vec![TextRun::plain("2")]],
            ],
            style: table_style(),
        },
        DocumentCommand::SetTableStyle {
            id: id(DocumentIdKind::Table, 9),
            style: table_style(),
        },
        DocumentCommand::AddPageBreak {
            id: id(DocumentIdKind::PageBreak, 10),
        },
        DocumentCommand::AddSection {
            ids: SectionIds {
                section: id(DocumentIdKind::Section, 11),
                header_default: id(DocumentIdKind::Header, 12),
                header_first: id(DocumentIdKind::Header, 13),
                header_even: id(DocumentIdKind::Header, 14),
                footer_default: id(DocumentIdKind::Footer, 15),
                footer_first: id(DocumentIdKind::Footer, 16),
                footer_even: id(DocumentIdKind::Footer, 17),
            },
            page: PageGeometry {
                width_pt: 792.0,
                height_pt: 612.0,
                margin_top_pt: 36.0,
                margin_right_pt: 42.0,
                margin_bottom_pt: 48.0,
                margin_left_pt: 54.0,
                ..PageGeometry::default()
            },
            title_page: Some(true),
        },
        DocumentCommand::SetSectionTitlePage {
            id: id(DocumentIdKind::Section, 11),
            title_page: None,
        },
        DocumentCommand::SetSectionPage {
            id: id(DocumentIdKind::Section, 11),
            page: PageGeometry {
                width_pt: 612.0,
                height_pt: 792.0,
                margin_top_pt: 72.0,
                margin_right_pt: 72.0,
                margin_bottom_pt: 72.0,
                margin_left_pt: 72.0,
                header_pt: 27.5,
                footer_pt: 31.25,
                gutter_pt: 9.5,
            },
        },
        DocumentCommand::AddComment {
            id: id(DocumentIdKind::Comment, 18),
            paragraph_id: id(DocumentIdKind::Paragraph, 8),
            range: TextRange { start: 0, end: 1 },
            resolved: false,
            root: CommentReply {
                author: "Reviewer".into(),
                text: "Check".into(),
                created_at: NOW.into(),
            },
        },
        DocumentCommand::AddCommentReply {
            id: id(DocumentIdKind::Comment, 18),
            reply: CommentReply {
                author: "Author".into(),
                text: "Done".into(),
                created_at: NOW.into(),
            },
        },
        DocumentCommand::SetCommentResolved {
            id: id(DocumentIdKind::Comment, 18),
            resolved: true,
        },
        DocumentCommand::AddTrackedChange {
            id: id(DocumentIdKind::TrackedChange, 19),
            paragraph_id: id(DocumentIdKind::Paragraph, 8),
            range: TextRange { start: 0, end: 1 },
            kind: TrackedChangeKind::Delete,
            author: "Author".into(),
            created_at: NOW.into(),
        },
    ])
}

fn paragraph_command(text_bytes: usize) -> Vec<u8> {
    encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::AddParagraph {
            target: StoryTarget::Body,
            id: id(DocumentIdKind::Paragraph, 8),
            runs: vec![TextRun::plain("x".repeat(text_bytes))],
            style: ParagraphStyle::default(),
        },
    ]))
    .expect("paragraph command")
}

fn rewrite_checksum(bytes: &mut [u8]) {
    let checksum_offset = bytes.len() - CHECKSUM_BYTES;
    let value = checksum(&bytes[..checksum_offset]);
    bytes[checksum_offset..].copy_from_slice(&value.to_le_bytes());
}

#[test]
fn document_command_codec_round_trips_every_variant_canonically() {
    let batch = every_command_shape();
    let bytes = encode_document_command_batch(&batch).expect("encode");
    let decoded = decode_document_command_batch(&bytes).expect("decode");
    assert_eq!(decoded, batch);
    assert_eq!(
        encode_document_command_batch(&decoded).expect("re-encode"),
        bytes
    );

    let mut add_section = batch
        .commands()
        .iter()
        .find(|command| matches!(command, DocumentCommand::AddSection { .. }))
        .expect("section command")
        .clone();
    let DocumentCommand::AddSection { page, .. } = &mut add_section else {
        unreachable!("filtered section command")
    };
    page.header_pt = 27.5;
    assert!(matches!(
        encode_document_command_batch(&DocumentBatch::from_commands(vec![add_section])),
        Err(BindingError::NonCanonical(
            "section.add page extras require section.page.set"
        ))
    ));
}

#[test]
fn section_page_command_applies_queries_and_rolls_back_atomically() {
    let namespace = super::super::encode_namespace(NS);
    let mut session = DocumentBindingSession::create(&namespace).expect("session");
    let section_id = id(DocumentIdKind::Section, 1);
    let landscape = PageGeometry {
        width_pt: 792.0,
        height_pt: 612.0,
        margin_top_pt: 36.0,
        margin_right_pt: 42.0,
        margin_bottom_pt: 48.0,
        margin_left_pt: 54.0,
        header_pt: 27.5,
        footer_pt: 31.25,
        gutter_pt: 9.5,
    };
    let set_landscape = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::SetSectionPage {
            id: section_id,
            page: landscape,
        },
    ]))
    .expect("section page command");
    let receipt = decode_document_receipt(
        &session
            .apply_commands(&set_landscape)
            .expect("apply section page"),
    )
    .expect("receipt");
    assert_eq!(receipt.revision, 1);
    assert_eq!(receipt.command_count, 1);
    assert!(receipt.created_ids.is_empty());

    let sections_response = session
        .query(
            &encode_document_query(DocumentQuery::Sections {
                start_section: 0,
                limits: DocumentQueryLimits::default(),
            })
            .expect("sections query"),
        )
        .expect("sections response");
    let sections =
        decode_document_query_response(&sections_response).expect("decode sections response");
    assert!(matches!(
        sections.items.as_slice(),
        [DocumentProjectionItem::Section(section)]
            if section.id == section_id
                && section.page == PageGeometryProjection::from(landscape)
    ));
    let mut unknown_extension = sections_response;
    let extension_offset = unknown_extension.len() - CHECKSUM_BYTES - (1 + 1 + 4 + 4 + 24);
    unknown_extension[extension_offset] = 0xfe;
    rewrite_checksum(&mut unknown_extension);
    assert!(matches!(
        decode_document_query_response(&unknown_extension),
        Err(BindingError::NonCanonical(
            "unknown document query response extension"
        ))
    ));
    let summary = decode_document_query_response(
        &session
            .query(&encode_document_query(DocumentQuery::Summary).expect("summary query"))
            .expect("summary response"),
    )
    .expect("decode summary response");
    assert!(matches!(
        summary.items.as_slice(),
        [DocumentProjectionItem::Summary(item)]
            if item.page == PageGeometryProjection::from(landscape)
                && item.page.header_millipoints == 27_500
                && item.page.footer_millipoints == 31_250
                && item.page.gutter_millipoints == 9_500
    ));

    let before = session.snapshot().expect("before failed transaction");
    assert_eq!(u16::from_le_bytes([before[10], before[11]]), 1);
    let hydrated = DocumentBindingSession::open(&before).expect("hydrate page extras");
    assert_eq!(hydrated.snapshot().expect("hydrated snapshot"), before);
    assert_eq!(
        hydrated.state_hash().expect("hydrated hash"),
        session.state_hash().expect("hash")
    );
    let invalid_transaction = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::SetSectionPage {
            id: section_id,
            page: PageGeometry::default(),
        },
        DocumentCommand::SetSectionPage {
            id: section_id,
            page: PageGeometry {
                width_pt: 100.0,
                height_pt: 612.0,
                margin_top_pt: 36.0,
                margin_right_pt: 54.0,
                margin_bottom_pt: 48.0,
                margin_left_pt: 54.0,
                ..PageGeometry::default()
            },
        },
    ]))
    .expect("encodable invalid transaction");
    assert!(session.apply_commands(&invalid_transaction).is_err());
    assert_eq!(session.snapshot().expect("exact rollback"), before);
    assert_eq!(session.revision().expect("rollback revision"), 1);
}

#[test]
fn document_commands_are_not_accidentally_capped_at_query_size() {
    let command = paragraph_command(240);
    assert!(command.len() > MAX_DOCUMENT_QUERY_BYTES);
    let namespace = super::super::encode_namespace(NS);
    let mut session = DocumentBindingSession::create(&namespace).expect("session");
    session
        .apply_commands(&command)
        .expect("large valid command");
    assert_eq!(session.revision().expect("revision"), 1);

    let max_command_bytes = 512;
    let exact_max_plus_one = paragraph_command(451);
    assert_eq!(exact_max_plus_one.len(), max_command_bytes + 1);
    let limits = BindingLimits {
        max_command_bytes,
        ..NATIVE_LIMITS
    };
    let initial = create_document(&namespace).expect("initial");
    let mut bounded = DocumentBindingSession::open_with_limits(&initial, limits).expect("bounded");
    assert!(matches!(
        bounded.apply_commands(&exact_max_plus_one),
        Err(BindingError::Limit("document command envelope"))
    ));
    assert_eq!(bounded.snapshot().expect("unchanged"), initial);
}

#[test]
fn document_session_and_stateless_paths_are_identical_and_atomic() {
    let namespace = super::super::encode_namespace(NS);
    let initial = create_document(&namespace).expect("initial");
    let seed = paragraph_command(16);
    let expected = apply_document_commands(&initial, &seed).expect("stateless");
    let mut session = DocumentBindingSession::open(&initial).expect("session");
    let receipt =
        decode_document_receipt(&session.apply_commands(&seed).expect("session transaction"))
            .expect("receipt");
    assert_eq!(receipt.revision, 1);
    assert_eq!(receipt.command_count, 1);
    assert_eq!(receipt.created_ids, vec![id(DocumentIdKind::Paragraph, 8)]);
    assert_eq!(session.snapshot().expect("session snapshot"), expected);

    let before = session.snapshot().expect("before failed batch");
    let invalid = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::AddPageBreak {
            id: id(DocumentIdKind::PageBreak, 9),
        },
        DocumentCommand::EditParagraph {
            id: id(DocumentIdKind::Paragraph, 999),
            range: TextRange { start: 0, end: 0 },
            replacement: "never".into(),
            style: None,
        },
    ]))
    .expect("invalid semantic batch");
    assert!(session.apply_commands(&invalid).is_err());
    assert_eq!(session.snapshot().expect("exact rollback"), before);
    assert_eq!(session.revision().expect("revision"), 1);
}

#[test]
fn exact_snapshot_boundary_probe_rolls_back_without_a_clone() {
    let namespace = super::super::encode_namespace(NS);
    let initial = create_document(&namespace).expect("initial");
    let limits = BindingLimits {
        max_snapshot_bytes: initial.len(),
        allow_boundary_probe: true,
        ..NATIVE_LIMITS
    };
    let mut session = DocumentBindingSession::open_with_limits(&initial, limits).expect("session");
    assert!(matches!(
        session.apply_commands(&paragraph_command(1)),
        Err(BindingError::Limit("document snapshot envelope"))
    ));
    assert_eq!(session.snapshot().expect("rollback snapshot"), initial);
    assert_eq!(session.revision().expect("rollback revision"), 0);
}

#[test]
fn repeated_style_growth_is_bounded_before_commit() {
    let namespace = super::super::encode_namespace(NS);
    let runs = (0..1_024)
        .map(|index| TextRun {
            text: "x".into(),
            style: TextStyle {
                bold: Some(index % 2 == 0),
                ..TextStyle::default()
            },
        })
        .collect();
    let seed = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::AddParagraph {
            target: StoryTarget::Body,
            id: id(DocumentIdKind::Paragraph, 8),
            runs,
            style: ParagraphStyle::default(),
        },
    ]))
    .expect("seed");
    let seeded = apply_document_commands(&create_document(&namespace).expect("initial"), &seed)
        .expect("seeded");
    let format = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::FormatParagraph {
            id: id(DocumentIdKind::Paragraph, 8),
            range: TextRange {
                start: 0,
                end: 1_024,
            },
            style: TextStylePatch {
                font_family: Some(Some("LongRepeatedFamily".into())),
                ..TextStylePatch::default()
            },
        },
    ]))
    .expect("format");
    let maximum = seeded.len() + 100;
    for allow_boundary_probe in [true, false] {
        let limits = BindingLimits {
            max_snapshot_bytes: maximum,
            allow_boundary_probe,
            ..if allow_boundary_probe {
                NATIVE_LIMITS
            } else {
                super::super::WASM_LIMITS
            }
        };
        let mut session =
            DocumentBindingSession::open_with_limits(&seeded, limits).expect("session");
        assert!(matches!(
            session.apply_commands(&format),
            Err(BindingError::Limit(_))
        ));
        assert_eq!(session.snapshot().expect("unchanged"), seeded);
        assert_eq!(session.revision().expect("revision"), 1);
    }
}

#[test]
fn every_document_query_and_response_round_trips_exact_bytes() {
    let namespace = super::super::encode_namespace(NS);
    let mut session = DocumentBindingSession::create(&namespace).expect("session");
    session
        .apply_commands(&paragraph_command(12))
        .expect("paragraph");
    let section = id(DocumentIdKind::Section, 1);
    let queries = [
        DocumentQuery::Summary,
        DocumentQuery::Body {
            start_block: 0,
            limits: DocumentQueryLimits::default(),
        },
        DocumentQuery::Story {
            section_id: section,
            kind: StoryKind::Header,
            variant: StoryVariant::Default,
            start_block: 0,
            limits: DocumentQueryLimits::default(),
        },
        DocumentQuery::Sections {
            start_section: 0,
            limits: DocumentQueryLimits::default(),
        },
        DocumentQuery::Review {
            start_item: 0,
            limits: DocumentQueryLimits::default(),
        },
    ];
    for query in queries {
        let request = encode_document_query(query).expect("encode query");
        assert_eq!(
            decode_document_query(&request).expect("decode query"),
            query
        );
        assert_eq!(
            encode_document_query(decode_document_query(&request).expect("decode"))
                .expect("re-encode"),
            request
        );
        let response = session.query(&request).expect("query response");
        let decoded = decode_document_query_response(&response).expect("decode response");
        assert_eq!(
            encode_document_query_response(&decoded).expect("re-encode response"),
            response
        );
    }
}

#[test]
fn malformed_document_envelopes_fail_closed_before_mutation() {
    let namespace = super::super::encode_namespace(NS);
    let initial = create_document(&namespace).expect("initial");
    let valid = paragraph_command(8);

    let mut reserved = valid.clone();
    reserved[10] = 1;
    rewrite_checksum(&mut reserved);
    assert!(matches!(
        apply_document_commands(&initial, &reserved),
        Err(BindingError::NonCanonical(_))
    ));

    let mut invalid_tag = valid.clone();
    invalid_tag[HEADER_BYTES] = u8::MAX;
    rewrite_checksum(&mut invalid_tag);
    assert!(matches!(
        apply_document_commands(&initial, &invalid_tag),
        Err(BindingError::InvalidTag(u8::MAX))
    ));

    let mut wrong_kind = valid.clone();
    wrong_kind[HEADER_BYTES + 2] = document_id_kind_tag(DocumentIdKind::Table);
    rewrite_checksum(&mut wrong_kind);
    assert!(matches!(
        apply_document_commands(&initial, &wrong_kind),
        Err(BindingError::NonCanonical("document id kind mismatch"))
    ));

    let mut excessive_count = valid.clone();
    excessive_count[12..16].copy_from_slice(&((MAX_DOCUMENT_COMMANDS as u32) + 1).to_le_bytes());
    rewrite_checksum(&mut excessive_count);
    assert!(matches!(
        apply_document_commands(&initial, &excessive_count),
        Err(BindingError::Limit("document envelope count"))
    ));

    let mut trailing = valid.clone();
    trailing.push(0);
    assert!(matches!(
        apply_document_commands(&initial, &trailing),
        Err(BindingError::TrailingBytes)
    ));
    assert!(matches!(
        apply_document_commands(&initial, &valid[..valid.len() - 1]),
        Err(BindingError::Truncated)
    ));

    let mut query = encode_document_query(DocumentQuery::Summary).expect("query");
    query[HEADER_BYTES] = u8::MAX;
    rewrite_checksum(&mut query);
    assert!(matches!(
        query_document(&initial, &query),
        Err(BindingError::InvalidTag(u8::MAX))
    ));

    let summary = DocumentBindingSession::open(&initial)
        .expect("session")
        .query(&encode_document_query(DocumentQuery::Summary).expect("summary query"))
        .expect("summary response");
    let mut false_metrics = summary;
    false_metrics[34..42].copy_from_slice(&1_u64.to_le_bytes());
    rewrite_checksum(&mut false_metrics);
    assert!(matches!(
        decode_document_query_response(&false_metrics),
        Err(BindingError::NonCanonical(_))
    ));

    let negative_zero = DocumentBatch::from_commands(vec![DocumentCommand::SetParagraphStyle {
        id: id(DocumentIdKind::Paragraph, 8),
        style: ParagraphStyle {
            space_before_pt: Some(-0.0),
            ..ParagraphStyle::default()
        },
    }]);
    assert!(matches!(
        encode_document_command_batch(&negative_zero),
        Err(BindingError::NonCanonical(_))
    ));

    let section_id = id(DocumentIdKind::Section, 1);
    let section_page = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::SetSectionPage {
            id: section_id,
            page: PageGeometry::default(),
        },
    ]))
    .expect("section page command");
    assert_eq!(section_page[HEADER_BYTES], 14);
    let mut malformed_section_page = section_page;
    let page_width_offset = HEADER_BYTES + 1 + ENCODED_DOCUMENT_ID_BYTES;
    malformed_section_page[page_width_offset..page_width_offset + 8]
        .copy_from_slice(&(-0.0_f64).to_bits().to_le_bytes());
    rewrite_checksum(&mut malformed_section_page);
    let mut session = DocumentBindingSession::open(&initial).expect("session");
    assert!(matches!(
        session.apply_commands(&malformed_section_page),
        Err(BindingError::NonCanonical(_))
    ));
    assert_eq!(session.snapshot().expect("malformed rollback"), initial);
    assert_eq!(session.revision().expect("malformed revision"), 0);

    assert_eq!(
        canonicalize_document_snapshot(&initial).expect("unchanged"),
        initial
    );
}

#[test]
fn aggregate_decode_budget_rejects_run_amplification() {
    let commands: Vec<_> = (0..65_u64)
        .map(|index| DocumentCommand::AddParagraph {
            target: StoryTarget::Body,
            id: id(DocumentIdKind::Paragraph, 8 + index),
            runs: (0..4_096).map(|_| TextRun::plain("")).collect(),
            style: ParagraphStyle::default(),
        })
        .collect();
    assert!(matches!(
        encode_document_command_batch(&DocumentBatch::from_commands(commands)),
        Err(BindingError::Limit("document text runs"))
    ));

    let one = encode_document_command_batch(&DocumentBatch::from_commands(vec![
        DocumentCommand::AddParagraph {
            target: StoryTarget::Body,
            id: id(DocumentIdKind::Paragraph, 8),
            runs: (0..4_096).map(|_| TextRun::plain("")).collect(),
            style: ParagraphStyle::default(),
        },
    ]))
    .expect("one bounded command");
    let command_payload = &one[HEADER_BYTES..one.len() - CHECKSUM_BYTES];
    let mut amplified = Vec::with_capacity(command_payload.len() * 65);
    for _ in 0..65 {
        amplified.extend_from_slice(command_payload);
    }
    let bytes = encode_envelope(
        COMMAND_MAGIC,
        DOCUMENT_COMMAND_VERSION,
        65,
        amplified,
        super::super::MAX_COMMAND_ENVELOPE_BYTES,
    )
    .expect("synthetic decode bomb");
    assert!(matches!(
        decode_document_command_batch(&bytes),
        Err(BindingError::Limit("document text runs"))
    ));
}

#[test]
fn generated_document_transactions_are_deterministic_across_profiles() {
    for seed in 1_u64..=64 {
        let namespace_value = NS ^ seed;
        let namespace = super::super::encode_namespace(namespace_value);
        let paragraph_id =
            DocumentId::new(DocumentIdKind::Paragraph, namespace_value, 8).expect("paragraph id");
        let text = format!("seed-{seed}-{}", "x".repeat((seed % 31) as usize));
        let commands = encode_document_command_batch(&DocumentBatch::from_commands(vec![
            DocumentCommand::AddParagraph {
                target: StoryTarget::Body,
                id: paragraph_id,
                runs: vec![TextRun::plain(text.clone())],
                style: ParagraphStyle::default(),
            },
            DocumentCommand::EditParagraph {
                id: paragraph_id,
                range: TextRange { start: 0, end: 0 },
                replacement: "✓".into(),
                style: None,
            },
        ]))
        .expect("generated commands");
        let initial = create_document(&namespace).expect("initial");
        let native = apply_document_commands(&initial, &commands).expect("native");
        let wasm =
            apply_document_commands_with_limits(&initial, &commands, super::super::WASM_LIMITS)
                .expect("wasm profile");
        assert_eq!(native, wasm);
        assert_eq!(
            canonicalize_document_snapshot(&native).expect("canonical"),
            native
        );
    }
}

#[test]
fn capabilities_negotiate_document_and_presentation_profiles_exactly() {
    assert_eq!(
        super::super::capabilities_for(NATIVE_LIMITS),
        super::super::capabilities()
    );
    let native: serde_json::Value =
        serde_json::from_slice(super::super::capabilities()).expect("native capabilities");
    let wasm: serde_json::Value =
        serde_json::from_slice(&super::super::capabilities_for(super::super::WASM_LIMITS))
            .expect("wasm capabilities");
    assert_eq!(native["document"], true);
    assert_eq!(native["documentSnapshotVersion"], 1);
    assert_eq!(native["documentCommandVersion"], DOCUMENT_COMMAND_VERSION);
    assert_eq!(native["documentQueryVersion"], DOCUMENT_QUERY_VERSION);
    assert_eq!(native["maxDocumentCommandBytes"], 67_108_864);
    assert_eq!(native["maxDocumentSnapshotBytes"], 268_435_508_u64);
    assert_eq!(wasm["maxDocumentCommandBytes"], 8_388_608);
    assert_eq!(wasm["maxDocumentSnapshotBytes"], 67_108_864);
    assert_eq!(native["presentation"], true);
    assert_eq!(native["presentationSnapshotVersion"], 1);
    assert_eq!(native["maxPresentationCommandBytes"], 4_194_304);
    assert_eq!(wasm["maxPresentationResponseBytes"], 8_388_608);
    let identity = core::str::from_utf8(super::super::build_identity()).expect("identity");
    assert!(identity.contains(";document-snapshot=1;document-command=1;document-query=1"));
    assert!(
        identity.contains(";presentation-snapshot=1;presentation-command=1;presentation-query=1")
    );
}
