use super::*;
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};

#[tokio::test]
async fn waiting_returns_a_compact_receipt_without_polling_or_resubmitting() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server =
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("catalog");
            read_request(&mut stream).await;
            write_response(&mut stream, &json!({
                "attemptId": "11111111-1111-4111-8111-111111111111", "digest": "b".repeat(64),
                "entries": [{ "identity": { "serverId": "mail", "toolName": "change" },
                    "modelName": "mail__change", "codemodePath": ["mail", "change"],
                    "inputSchema": { "type": "object" }, "source": "mcp", "approval": "policy" }]
            })).await;
            let (mut stream, _) = listener.accept().await.expect("call");
            let request = read_request(&mut stream).await;
            write_response(
                &mut stream,
                &json!({"operation": {"state": "waiting_for_approval"}}),
            )
            .await;
            request
        });
    let client = CodemodeClient::new(
        &format!("http://{address}/codemode"),
        "fixture-bearer".to_string(),
    )
    .expect("client");
    let error = tokio::time::timeout(
        Duration::from_secs(2),
        client.call(CodemodeCallArgs {
            tool: "mail.change".to_string(),
            arguments: "{}".to_string(),
            full: false,
            save_image: None,
        }),
    )
    .await
    .expect("waiting must exit promptly")
    .expect_err("pending receipt");
    let receipt = error.receipt();
    assert_eq!(receipt["error"]["state"], "waiting_for_approval");
    assert_eq!(receipt["error"]["code"], "codemode_approval_pending");
    assert!(!receipt.to_string().contains("\"arguments\":"));
    let request = server.await.expect("server");
    assert!(request.contains("\"durableApproval\":true"));
}

#[test]
fn images_are_written_to_files_instead_of_printed_as_base64() {
    // A 1x1 PNG signature-prefixed payload; the client does not re-encode it.
    let png = [0x89u8, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3];
    let data = {
        use base64::Engine as _;
        base64::engine::general_purpose::STANDARD.encode(png)
    };
    let screenshot = json!({
        "content": [
            { "type": "text", "text": "frame" },
            { "type": "image", "data": data, "mimeType": "image/png" }
        ],
        "structuredContent": { "kind": "browser_screenshot" }
    });

    // Default: a private temporary file, and the printed block names it.
    let printed = materialize_images(screenshot.clone(), None, true).expect("temp image");
    let block = &printed["content"][1];
    assert_eq!(block["sizeBytes"], json!(png.len()));
    assert!(block.get("data").is_none());
    let path = std::path::PathBuf::from(block["path"].as_str().expect("path"));
    assert!(path.ends_with("frame.png"));
    assert_eq!(std::fs::read(&path).expect("written"), png);
    assert_eq!(
        printed["content"][0],
        json!({ "type": "text", "text": "frame" })
    );
    std::fs::remove_dir_all(path.parent().expect("dir")).expect("cleanup");

    // --save-image: the exact path, parents created, never overwritten.
    let directory = tempfile::tempdir().expect("tempdir");
    let target = directory.path().join("shots").join("home.png");
    let saved = materialize_images(screenshot.clone(), Some(&target), true).expect("saved");
    assert_eq!(std::fs::read(&target).expect("saved file"), png);
    assert_eq!(
        saved["content"][1]["path"].as_str(),
        Some(target.to_string_lossy().as_ref())
    );
    let again = materialize_images(screenshot.clone(), Some(&target), true);
    assert!(again.is_err());

    // --full with --save-image keeps the exact base64 and still saves.
    let full_target = directory.path().join("full.png");
    let full = materialize_images(screenshot.clone(), Some(&full_target), false).expect("full");
    assert_eq!(full, screenshot);
    assert!(full_target.exists());

    // --save-image on a result without exactly one image is refused.
    let text_only = json!({ "content": [{ "type": "text", "text": "no image" }] });
    assert!(materialize_images(
        text_only.clone(),
        Some(&directory.path().join("x.png")),
        true
    )
    .is_err());
    assert_eq!(
        materialize_images(text_only.clone(), None, true).expect("unchanged"),
        text_only
    );
}

#[cfg(unix)]
#[test]
fn image_pruning_removes_only_expired_private_directories() {
    use std::os::unix::fs::PermissionsExt as _;
    // A root of its own: tests writing temporary images prune the shared
    // temporary directory concurrently. One midway through removing this
    // test's private directory has unlinked its file, which makes the
    // directory look new, so this prune skips it and the assertion runs
    // before that removal finishes.
    let root = tempfile::Builder::new()
        .prefix("opengeni-prune-root-")
        .tempdir()
        .expect("root");
    let aged = |mode: u32| {
        let suffix: String = Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(6)
            .collect();
        let path = root.path().join(format!("{TEMP_IMAGE_PREFIX}{suffix}"));
        std::fs::create_dir(&path).expect("create");
        std::fs::write(path.join("frame.png"), b"x").expect("file");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(mode)).expect("mode");
        let old = std::time::SystemTime::now() - Duration::from_secs(25 * 60 * 60);
        std::fs::File::open(&path)
            .expect("open dir")
            .set_modified(old)
            .expect("age");
        path
    };
    let shared = aged(0o755);
    let private = aged(0o700);
    let own = tempfile::Builder::new()
        .prefix("opengeni-prune-owner-")
        .tempdir_in(root.path())
        .expect("own");
    prune_expired_private_images(root.path(), own.path());
    assert!(shared.exists(), "a non-private directory is never pruned");
    assert!(!private.exists(), "an expired private directory is pruned");
    std::fs::remove_dir_all(&shared).expect("cleanup");
}

#[test]
fn save_image_preflight_refuses_an_existing_path_before_calling() {
    let directory = tempfile::tempdir().expect("tempdir");
    let existing = directory.path().join("taken.png");
    std::fs::write(&existing, b"x").expect("file");
    let error = preflight_image_path(&existing).expect_err("refused");
    assert!(error.to_string().contains("already exists"));
    let nested = directory.path().join("a/b/new.png");
    preflight_image_path(&nested).expect("allowed");
    assert!(nested.parent().expect("parent").is_dir());
    assert!(!nested.exists());
}

#[tokio::test]
async fn an_error_result_with_save_image_is_the_answer_not_an_image_save_failure() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("catalog");
        read_request(&mut stream).await;
        write_response(&mut stream, &json!({
                "attemptId": "11111111-1111-4111-8111-111111111111", "digest": "b".repeat(64),
                "entries": [{ "identity": { "serverId": "interaction", "toolName": "browser_screenshot" },
                    "modelName": "interaction__browser_screenshot",
                    "codemodePath": ["interaction", "browser", "screenshot"],
                    "inputSchema": { "type": "object" }, "source": "mcp", "approval": "policy" }]
            })).await;
        let (mut stream, _) = listener.accept().await.expect("call");
        read_request(&mut stream).await;
        write_response(
            &mut stream,
            &json!({"operation": {"state": "completed", "result": {
                "isError": true,
                "content": [{ "type": "text", "text": "API 404: browser target does not exist" }]
            }}}),
        )
        .await;
    });
    let client = CodemodeClient::new(
        &format!("http://{address}/codemode"),
        "fixture-bearer".to_string(),
    )
    .expect("client");
    let directory = tempfile::tempdir().expect("tempdir");
    let target = directory.path().join("shot.png");
    // Before the fix this branch reported an image-save failure and exited
    // the process with status 4.
    tokio::time::timeout(
        Duration::from_secs(5),
        run_call(
            &client,
            CodemodeCallArgs {
                tool: "interaction.browser.screenshot".to_string(),
                arguments: "{}".to_string(),
                full: false,
                save_image: Some(target.clone()),
            },
        ),
    )
    .await
    .expect("the call finishes")
    .expect("an error result is printed as the answer");
    assert!(!target.exists(), "an error result saves no image");
    server.await.expect("server");
}

#[test]
fn document_ids_preserve_namespace_and_sdk_counter_contract() {
    for (kind, prefix) in [
        (DocumentIdKind::Paragraph, "p"),
        (DocumentIdKind::Table, "dt"),
        (DocumentIdKind::PageBreak, "pb"),
        (DocumentIdKind::Section, "sec"),
        (DocumentIdKind::Header, "hdr"),
        (DocumentIdKind::Footer, "ftr"),
        (DocumentIdKind::Comment, "dc"),
        (DocumentIdKind::TrackedChange, "chg"),
    ] {
        for namespace in [0, 1, 9_007_199_254_740_993, u64::MAX] {
            let mut ids = std::collections::HashSet::new();
            for _ in 0..100 {
                let id = document_id(kind, namespace);
                let (actual_prefix, payload) = id.split_once('/').unwrap();
                assert_eq!(actual_prefix, prefix);
                assert_eq!(payload.len(), 32);
                assert_eq!(u64::from_str_radix(&payload[..16], 16).unwrap(), namespace);
                let counter = u64::from_str_radix(&payload[16..], 16).unwrap();
                assert!((1..((1_u64 << 53) - 1)).contains(&counter));
                assert!(ids.insert(id));
            }
        }
    }
}

#[tokio::test]
async fn document_id_is_an_offline_operation() {
    // No client construction, catalog fetch, enrollment or mutation.
    run(CodemodeArgs {
        action: CodemodeAction::DocumentId {
            kind: DocumentIdKind::Paragraph,
            namespace: u64::MAX,
        },
    })
    .await
    .unwrap();
}

fn catalog(entries: Vec<CatalogEntry>) -> Catalog {
    Catalog {
        attempt_id: "11111111-1111-4111-8111-111111111111".to_string(),
        digest: "a".repeat(64),
        entries,
    }
}

fn entry(server: &str, tool: &str, model: &str, path: &[&str]) -> CatalogEntry {
    CatalogEntry {
        identity: ToolIdentity {
            server_id: server.to_string(),
            tool_name: tool.to_string(),
        },
        model_name: model.to_string(),
        codemode_path: path.iter().map(|value| (*value).to_string()).collect(),
        title: None,
        description: None,
        input_schema: json!({"type": "object"}),
        output_schema: None,
        annotations: None,
        source: "mcp".to_string(),
        approval: "none".to_string(),
    }
}

#[test]
fn resolves_each_public_name_without_parsing_authority() {
    let catalog = catalog(vec![entry(
        "server",
        "tool-name",
        "server__tool_name",
        &["server", "tool_name"],
    )]);
    for name in ["server__tool_name", "server.tool_name", "server.tool-name"] {
        assert_eq!(
            catalog.resolve(name).expect("resolve").identity.tool_name,
            "tool-name"
        );
    }
}

#[test]
fn shows_several_tools_by_short_reference_names_and_suggests_on_a_miss() {
    let catalog = catalog(vec![
        entry("docs", "search", "docs__search", &["docs", "search"]),
        entry(
            "account-0123abcd",
            "records_get-line",
            "records_0123ab__records_get_line",
            &["records_0123ab", "records_get_line_9f00aa11"],
        ),
        entry(
            "account-0123abcd",
            "records_swap",
            "records_0123ab__records_swap",
            &["records_0123ab", "records_swap"],
        ),
    ]);
    let names = [
        "docs.search",
        "records_0123ab.records_get-line",
        "records_swap",
    ]
    .map(str::to_string);
    let shown: Value = serde_json::from_str(&catalog.show_output(&names).unwrap()).unwrap();
    let paths: Vec<_> = shown
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["path"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        paths,
        [
            "docs.search",
            "records_0123ab.records_get_line_9f00aa11",
            "records_0123ab.records_swap"
        ]
    );
    assert_eq!(
        catalog
            .resolve("records_0123ab__records_swap")
            .unwrap()
            .identity
            .tool_name,
        "records_swap"
    );
    let plain_call = catalog
        .resolve_for_call("records_swap")
        .unwrap_err()
        .to_string();
    assert!(
        plain_call.contains("by its path") && plain_call.contains("records_0123ab.records_swap"),
        "{plain_call}"
    );
    assert_eq!(
        catalog
            .resolve_for_call("records_0123ab.records_swap")
            .unwrap()
            .identity
            .tool_name,
        "records_swap"
    );
    let miss = catalog
        .resolve("records_swap_line")
        .unwrap_err()
        .to_string();
    assert!(
        miss.contains("Closest: ") && miss.contains("records_0123ab.records_swap"),
        "{miss}"
    );
}

#[test]
fn call_output_omits_only_exact_structured_content_text_duplicates() {
    let structured = json!({ "items": [{ "id": 1, "title": "Bug \"quoted\"" }], "total": 1 });
    let pretty = serde_json::to_string_pretty(&structured).expect("pretty");
    let reordered = r#"{"total":1.0,"items":[{"title":"Bug \"quoted\"","id":1}]}"#;
    let result = json!({
        "content": [
            { "type": "text", "text": pretty },
            { "type": "text", "text": reordered },
            { "type": "text", "text": "Found 1 issue." },
            { "type": "text", "text": "{\"total\":2}" },
            { "type": "text", "text": structured.to_string(), "annotations": { "audience": ["user"] } },
            { "type": "image", "data": "/9j/2Q==", "mimeType": "image/jpeg" }
        ],
        "structuredContent": structured,
        "isError": false
    });
    let printed = omit_structured_content_text_duplicates(result.clone());
    assert_eq!(
        printed["content"],
        json!([
            result["content"][2],
            result["content"][3],
            result["content"][4],
            result["content"][5]
        ])
    );
    assert_eq!(printed["structuredContent"], result["structuredContent"]);
    assert_eq!(printed["isError"], false);

    let unsafe_text = r#"{"id":12345678901234567000}"#;
    let unsafe_result = json!({
        "content": [{ "type": "text", "text": unsafe_text }],
        "structuredContent": serde_json::from_str::<Value>(unsafe_text).expect("json")
    });
    assert_eq!(
        omit_structured_content_text_duplicates(unsafe_result.clone()),
        unsafe_result
    );
    let unstructured = json!({ "content": [{ "type": "text", "text": "{}" }] });
    assert_eq!(
        omit_structured_content_text_duplicates(unstructured.clone()),
        unstructured
    );
}

#[test]
fn rejects_non_object_arguments() {
    assert!(matches!(
        parse_arguments("[]"),
        Err(CodemodeError::InvalidArguments(_))
    ));
    assert_eq!(parse_arguments(r#"{"x":1}"#).expect("object")["x"], 1);
}

#[tokio::test]
async fn reads_argument_files_with_the_existing_json_parser() {
    let directory = tempfile::tempdir().expect("input directory");
    let path = directory.path().join("arguments with spaces.json");
    let source = format!("@{}", path.display());
    let content = "UTF-8 ø🙂\n".repeat(100_000);
    std::fs::write(&path, json!({ "content": content }).to_string()).expect("input file");
    assert_eq!(
        read_arguments(&source).await.expect("arguments")["content"],
        content
    );
    for invalid in [
        "[]",
        "null",
        "@another-file",
        "synthetic-sensitive-content",
        "",
    ] {
        std::fs::write(&path, invalid).expect("invalid input file");
        let error = read_arguments(&source)
            .await
            .expect_err("invalid arguments");
        assert!(matches!(error, CodemodeError::InvalidArguments(_)));
        assert!(!error.to_string().contains("synthetic-sensitive-content"));
    }
    std::fs::write(&path, [0xff]).expect("invalid UTF-8");
    assert_eq!(
        read_arguments(&source).await.unwrap_err().to_string(),
        "tool arguments file could not be read as UTF-8"
    );
    std::fs::remove_file(&path).expect("remove synthetic file");
    assert_eq!(
        read_arguments(&source).await.unwrap_err().to_string(),
        "tool arguments file could not be read as UTF-8"
    );
    assert_eq!(
        read_arguments("@").await.unwrap_err().to_string(),
        "tool arguments file path is required after @"
    );
}

#[test]
fn reads_a_halved_reference_escape_as_the_literal_reference() {
    let parsed = parse_arguments(r#"{"token":"\{{secret:Linear/token}}"}"#).expect("object");
    assert_eq!(parsed["token"], "{{secret:Linear/token}}");
    // A valid escaped backslash stays a backslash.
    let kept = parse_arguments(r#"{"token":"\\{{secret:X}}"}"#).expect("object");
    assert_eq!(kept["token"], "\\{{secret:X}}");
    assert!(matches!(
        parse_arguments(r#"{"token":"\q{{secret:X}}"}"#),
        Err(CodemodeError::InvalidArguments(message)) if message.contains("one backslash")
    ));
}

#[test]
fn compact_discovery_is_closed_and_unicode_safe() {
    let mut tool = entry("server", "tool", "server__tool", &["server", "tool"]);
    tool.title = Some("Fallback title".to_string());
    for (description, expected) in [
        (
            "  Search\n\t docs\u{2003}now  ".to_string(),
            "Search docs now".to_string(),
        ),
        ("😀".repeat(160), "😀".repeat(160)),
        ("界😀".repeat(81), format!("{}界…", "界😀".repeat(79))),
        (String::new(), "Fallback title".to_string()),
    ] {
        tool.description = Some(description);
        assert_eq!(short_description(&tool), expected);
        let catalog = catalog(vec![tool.clone()]);
        let output = catalog
            .compact_output(&CodemodeListArgs {
                json: true,
                ..Default::default()
            })
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&output).unwrap(),
            json!({"catalogDigest": catalog.digest, "total": 1, "offset": 0, "nextOffset": null,
                    "tools": [{"path": "server.tool", "description": expected}]})
        );
        assert_eq!(
            catalog
                .compact_output(&CodemodeListArgs::default())
                .unwrap(),
            format!("server.tool — {expected}\n# total: 1; offset: 0; nextOffset: none\n")
        );
    }
    tool.description = None;
    tool.title = None;
    assert_eq!(
        catalog(vec![tool])
            .compact_output(&CodemodeListArgs::default())
            .unwrap(),
        "server.tool\n# total: 1; offset: 0; nextOffset: none\n"
    );
    assert_eq!(
        catalog(vec![])
            .compact_output(&CodemodeListArgs::default())
            .unwrap(),
        "# total: 0; offset: 0; nextOffset: none\n"
    );
}

#[test]
fn terminal_controls_are_escaped_only_in_text_not_catalog_json_or_queries() {
    let controls: String = (0_u8..=31).chain(127..=159).map(char::from).collect();
    let payload = format!(
        "Search\u{1b}]52;c;VEVTVA==\u{7} CSI\u{1b}[2J Back\u{8} DEL\u{7f} C1\u{9b}{controls}"
    );
    for title_fallback in [false, true] {
        let mut tool = entry("docs", "tool", "docs__tool", &["docs", "tool"]);
        if title_fallback {
            tool.title = Some(payload.clone());
        } else {
            tool.description = Some(payload.clone());
        }
        let frozen = catalog(vec![tool]);
        let before = frozen.list_projection();
        let json_args = CodemodeListArgs {
            json: true,
            ..Default::default()
        };
        let json_before = frozen.compact_output(&json_args).unwrap();
        let output = frozen.compact_output(&CodemodeListArgs::default()).unwrap();
        assert!(output.chars().all(|character| character == '\n'
            || !matches!(character, '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}')));
        assert!(output.contains("Search\\u001b]52;c;VEVTVA==\\u0007"));
        assert!(output.contains("CSI\\u001b[2J Back\\u0008 DEL\\u007f C1\\u009b"));
        for character in controls
            .chars()
            .filter(|character| !character.is_whitespace())
        {
            assert!(output.contains(&format!("\\u{:04x}", u32::from(character))));
        }
        assert_eq!(frozen.list_projection(), before);
        assert_eq!(frozen.compact_output(&json_args).unwrap(), json_before);
        for (query, total) in [("\u{1b}]52", 1), ("\\u001b]52", 0)] {
            let output = frozen
                .compact_output(&CodemodeListArgs {
                    json: true,
                    query: Some(query.to_string()),
                    ..Default::default()
                })
                .unwrap();
            let page: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(page["total"], total);
            if total == 1 {
                assert_eq!(
                    page["tools"][0]["description"],
                    short_description(&frozen.entries[0])
                );
            }
        }
    }
}

#[test]
fn terminal_escape_expansion_does_not_drop_tools() {
    let frozen = catalog(
        (0..100)
            .map(|index| {
                let name = format!("tool{index}");
                let mut tool = entry("docs", &name, &name, &["docs", &name]);
                tool.description = Some("\u{1b}".repeat(160));
                tool
            })
            .collect(),
    );
    let output = frozen
        .compact_output(&CodemodeListArgs {
            limit: Some(100),
            ..Default::default()
        })
        .unwrap();
    assert!(output.len() > 16_384);
    assert!(!output.contains('\u{1b}'));
    let count = output
        .lines()
        .filter(|line| line.starts_with("docs."))
        .count();
    assert_eq!(count, 100);
    assert!(output.contains("nextOffset: none\n"));
    assert!(output.contains(&"\\u001b".repeat(160)));
    let next = frozen
        .compact_output(&CodemodeListArgs {
            offset: Some(count),
            ..Default::default()
        })
        .unwrap();
    assert!(!next.contains("docs.tool"));
}

#[test]
fn compact_output_lists_all_4096_tools_with_maximum_paths_without_skips() {
    for extreme in [false, true] {
        let tools = (0..4096)
            .map(|index| {
                let name = format!("tool{index}");
                let mut tool = entry("docs", &name, &name, &["docs", &name]);
                if extreme {
                    tool.codemode_path = vec!["x".repeat(128); 8];
                    tool.codemode_path[7] = format!("{name:x<128}");
                    tool.description = Some(if index % 2 == 0 { "\0" } else { "😀" }.repeat(160));
                }
                tool
            })
            .collect();
        let frozen = catalog(tools);
        let expected: Vec<_> = frozen
            .entries
            .iter()
            .map(|tool| tool.codemode_path.join("."))
            .collect();
        for json in [false, true] {
            let mut seen = Vec::new();
            let mut offset = 0;
            loop {
                let output = frozen
                    .compact_output(&CodemodeListArgs {
                        json,
                        offset: Some(offset),
                        ..Default::default()
                    })
                    .unwrap();
                assert!(output.len() > 16_384);
                let (paths, next): (Vec<String>, Option<usize>) = if json {
                    let page: Value = serde_json::from_str(&output).unwrap();
                    assert_eq!(page["total"], 4096);
                    assert_eq!(page["offset"], offset);
                    assert_eq!(page["catalogDigest"], frozen.digest);
                    (
                        page["tools"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .map(|tool| tool["path"].as_str().unwrap().to_string())
                            .collect(),
                        page["nextOffset"]
                            .as_u64()
                            .map(|value| usize::try_from(value).unwrap()),
                    )
                } else {
                    assert!(output.chars().all(|character| character == '\n' || !matches!(character, '\u{0000}'..='\u{001f}' | '\u{007f}'..='\u{009f}')));
                    let paths = output
                        .lines()
                        .filter(|line| !line.starts_with('#'))
                        .map(|line| line.split(" — ").next().unwrap().to_string())
                        .collect();
                    let footer = output
                        .lines()
                        .find(|line| line.starts_with("# total:"))
                        .unwrap();
                    let next = footer.rsplit(": ").next().unwrap();
                    let next = if next == "none" {
                        None
                    } else {
                        Some(next.parse().unwrap())
                    };
                    if let Some(next) = next {
                        assert!(output.contains(&format!("# Continue with --offset {next}")));
                    }
                    (paths, next)
                };
                assert_eq!(paths.len(), 4096);
                let count = paths.len();
                seen.extend(paths);
                match next {
                    Some(next) => {
                        assert_eq!(next, offset + count);
                        offset = next;
                    }
                    None => break,
                }
            }
            assert_eq!(seen, expected);
        }
    }
}

#[test]
fn compact_queries_and_offsets_are_literal_filtered_and_bounded() {
    let mut frozen = catalog(
        (0..101)
            .map(|index| {
                let name = format!("tool{index}");
                entry("docs", &name, &name, &["docs", &name])
            })
            .collect(),
    );
    frozen.entries[0].description = Some(format!("{} Needle\n\t界", "x".repeat(200)));
    frozen.entries[1].description = Some("Needle 界 and more".to_string());
    frozen.entries[2].title = Some("Fallback".to_string());
    for (query, expected) in [
        ("Needle 界", vec!["docs.tool0", "docs.tool1"]),
        ("docs.tool99", vec!["docs.tool99"]),
        ("Fallback", vec!["docs.tool2"]),
        ("needle", vec![]),
        (".*", vec![]),
    ] {
        let output = frozen
            .compact_output(&CodemodeListArgs {
                json: true,
                query: Some(query.to_string()),
                ..Default::default()
            })
            .unwrap();
        let page: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(page["total"], expected.len());
        assert_eq!(page["nextOffset"], Value::Null);
        assert_eq!(
            page["tools"]
                .as_array()
                .unwrap()
                .iter()
                .map(|tool| tool["path"].as_str().unwrap())
                .collect::<Vec<_>>(),
            expected
        );
    }
    let output = frozen
        .compact_output(&CodemodeListArgs {
            json: true,
            query: Some("Needle 界".to_string()),
            limit: Some(1),
            offset: Some(1),
            ..Default::default()
        })
        .unwrap();
    let page: Value = serde_json::from_str(&output).unwrap();
    assert_eq!(page["total"], 2);
    assert_eq!(page["tools"][0]["path"], "docs.tool1");
    assert_eq!(page["nextOffset"], Value::Null);
    let maximum = frozen
        .compact_output(&CodemodeListArgs {
            json: true,
            limit: Some(100),
            ..Default::default()
        })
        .unwrap();
    let maximum: Value = serde_json::from_str(&maximum).unwrap();
    assert_eq!(maximum["tools"].as_array().unwrap().len(), 100);
    assert_eq!(maximum["nextOffset"], 100);
    for offset in [101, 102, 9_007_199_254_740_991] {
        let output = frozen
            .compact_output(&CodemodeListArgs {
                json: true,
                offset: Some(offset),
                ..Default::default()
            })
            .unwrap();
        let page: Value = serde_json::from_str(&output).unwrap();
        assert_eq!(page["offset"], offset);
        assert_eq!(page["tools"], json!([]));
        assert_eq!(page["nextOffset"], Value::Null);
    }
    frozen.entries[0].codemode_path = vec!["x".repeat(20_000), "tool".to_string()];
    for json in [false, true] {
        assert!(frozen
            .compact_output(&CodemodeListArgs {
                json,
                ..Default::default()
            })
            .unwrap()
            .contains(&format!("{}.tool", "x".repeat(20_000))));
    }
}

#[test]
fn show_is_single_tool_lossless_and_fails_closed_for_names() {
    let tool = entry("server", "tool", "server__tool", &["server", "tool"]);
    let mut catalog = catalog(vec![
        tool,
        entry("other", "tool", "other__tool", &["other", "tool"]),
    ]);
    for name in ["server.tool", "server__tool"] {
        let shown: Value =
            serde_json::from_str(&catalog.show_output(&[name.to_string()]).unwrap()).unwrap();
        assert_eq!(shown, catalog.list_projection()["tools"][0]);
    }
    assert!(catalog.show_output(&["missing".to_string()]).is_err());
    catalog
        .entries
        .push(entry("alias", "tool", "server.tool", &["alias", "tool"]));
    assert!(catalog
        .show_output(&["server.tool".to_string()])
        .unwrap_err()
        .to_string()
        .contains("Ambiguous"));
    catalog.entries.pop();
    catalog.entries[0].input_schema = json!({"type": "object", "description": ""});
    catalog.entries[0].input_schema = json!({"type": "object", "description": "😀".repeat(17_000)});
    let output = catalog.show_output(&["server.tool".to_string()]).unwrap();
    assert!(output.len() > 65_536);
    let shown: Value = serde_json::from_str(&output).unwrap();
    assert_eq!(shown["inputSchema"], catalog.entries[0].input_schema);
}

#[test]
fn list_projection_matches_the_public_cli_shape() {
    let projection = catalog(vec![entry(
        "server",
        "tool",
        "server__tool",
        &["server", "tool"],
    )])
    .list_projection();
    assert_eq!(projection["catalogDigest"], "a".repeat(64));
    assert_eq!(projection["tools"][0]["path"], "server.tool");
    assert_eq!(projection["tools"][0]["identity"]["serverId"], "server");
}

#[test]
fn operation_error_never_includes_client_credentials() {
    let operation = Operation {
        state: OperationState::Failed,
        result: None,
        error_code: Some("tool_failed".to_string()),
        error_message: None,
        ignored_arguments: None,
    };
    assert_eq!(operation.error_summary(), "tool_failed");
}

#[test]
fn native_client_path_is_only_added_to_attempt_scoped_execs() {
    let mut ordinary = ExecRequest::default();
    expose_native_client(&mut ordinary);
    assert!(!ordinary.env.contains_key(NATIVE_CLIENT_ENV));

    ordinary.env.insert(
        URL_ENV.to_string(),
        "https://example.test/codemode".to_string(),
    );
    ordinary
        .env
        .insert(TOKEN_ENV.to_string(), "attempt-secret".to_string());
    expose_native_client(&mut ordinary);
    let executable = ordinary.env.get(NATIVE_CLIENT_ENV).expect("native client");
    assert!(std::path::Path::new(executable).is_absolute());
    assert!(!executable.contains("attempt-secret"));
    #[cfg(target_os = "linux")]
    {
        assert_eq!(executable, &format!("/proc/{}/exe", std::process::id()));
        assert!(std::process::Command::new(executable)
            // Unit tests execute the Rust test harness, which accepts
            // --list; the production CLI accepts --version instead.
            .arg("--list")
            .output()
            .expect("execute the proc link")
            .status
            .success());
    }
}

#[test]
fn connected_machine_origin_is_not_projected_without_attempt_authority() {
    let mut exec = ExecRequest::default();
    exec.env.insert(
        URL_ENV.to_string(),
        "https://worker.example.test/codemode".to_string(),
    );
    let mut request = ControlRequest {
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::Exec(exec)),
            ..v1::OpStart::default()
        })),
        ..ControlRequest::default()
    };

    bind_connection_origin(&mut request, "https://machine.example.test", "workspace-1");

    let Some(v1::control_request::Op::OpStart(start)) = request.op else {
        panic!("op start request");
    };
    let Some(v1::op_start::Op::Exec(exec)) = start.op else {
        panic!("streamed exec request");
    };
    assert_eq!(
        exec.env.get(URL_ENV).map(String::as_str),
        Some("https://worker.example.test/codemode")
    );
}

#[test]
fn connected_machine_streamed_exec_uses_the_exact_link_origin() {
    let mut exec = ExecRequest::default();
    exec.env
        .insert(TOKEN_ENV.to_string(), "attempt-secret".to_string());
    let mut request = ControlRequest {
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::Exec(exec)),
            ..v1::OpStart::default()
        })),
        ..ControlRequest::default()
    };

    bind_connection_origin(
        &mut request,
        "https://machine.example.test/opengeni",
        "workspace-1",
    );

    let Some(v1::control_request::Op::OpStart(start)) = request.op else {
        panic!("op start request");
    };
    let Some(v1::op_start::Op::Exec(exec)) = start.op else {
        panic!("streamed exec request");
    };
    assert_eq!(
        exec.env.get(URL_ENV).map(String::as_str),
        Some("https://machine.example.test/opengeni/v1/workspaces/workspace-1/codemode")
    );
}

fn bind_on_link(requested_url: &str) -> Option<String> {
    let mut exec = ExecRequest::default();
    exec.env
        .insert(TOKEN_ENV.to_string(), "attempt-secret".to_string());
    exec.env
        .insert(URL_ENV.to_string(), requested_url.to_string());
    let mut request = ControlRequest {
        op: Some(v1::control_request::Op::OpStart(v1::OpStart {
            op: Some(v1::op_start::Op::Exec(exec)),
            ..v1::OpStart::default()
        })),
        ..ControlRequest::default()
    };
    bind_connection_origin(
        &mut request,
        "https://machine.example.test/opengeni",
        "home-workspace",
    );
    let Some(v1::control_request::Op::OpStart(start)) = request.op else {
        panic!("op start request");
    };
    let Some(v1::op_start::Op::Exec(exec)) = start.op else {
        panic!("streamed exec request");
    };
    exec.env.get(URL_ENV).cloned()
}

#[test]
fn personal_machine_keeps_the_chat_workspace_the_token_was_minted_for() {
    // A personal machine enrolled in its owner's home workspace, used from
    // a chat in another workspace: only the origin follows the link.
    assert_eq!(
        bind_on_link("https://public.example.test/v1/workspaces/chat-workspace/codemode")
            .as_deref(),
        Some("https://machine.example.test/opengeni/v1/workspaces/chat-workspace/codemode")
    );
}

#[test]
fn unrecognised_codemode_routes_fall_back_to_the_link_workspace() {
    for requested in [
        "https://public.example.test/custom/codemode",
        "https://public.example.test/v1/workspaces/a%2Fb/codemode",
        "https://public.example.test/v1/workspaces/chat-workspace/mcp",
        "not a url",
    ] {
        assert_eq!(
            bind_on_link(requested).as_deref(),
            Some("https://machine.example.test/opengeni/v1/workspaces/home-workspace/codemode"),
            "{requested}"
        );
    }
}

#[tokio::test]
async fn native_client_calls_the_public_attempt_journal_once() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let mut requests = Vec::new();
        for response in [
            json!({
                "attemptId": "11111111-1111-4111-8111-111111111111",
                "digest": "a".repeat(64),
                "entries": [{
                    "identity": { "serverId": "demo", "toolName": "lookup" },
                    "modelName": "demo__lookup",
                    "codemodePath": ["demo", "lookup"],
                    "inputSchema": { "type": "object" },
                    "source": "mcp",
                    "approval": "none"
                }]
            }),
            json!({
                "dispatch": "terminal",
                "operation": {
                    "state": "completed",
                    "result": {
                        "content": [{ "type": "text", "text": "found" }],
                        "_meta": {}
                    }
                }
            }),
        ] {
            let (mut stream, _) = listener.accept().await.expect("accept");
            requests.push(read_request(&mut stream).await);
            write_response(&mut stream, &response).await;
        }
        requests
    });

    let client = CodemodeClient::new(
        &format!("http://{address}/v1/workspaces/ws/codemode"),
        "attempt-bearer".to_string(),
    )
    .expect("client");
    let result = client
        .call(CodemodeCallArgs {
            tool: "demo.lookup".to_string(),
            arguments: r#"{"query":"hello"}"#.to_string(),
            full: false,
            save_image: None,
        })
        .await
        .expect("call");
    assert_eq!(result["content"][0]["text"], "found");

    let requests = server.await.expect("server");
    assert_eq!(requests.len(), 2);
    assert!(requests[0].starts_with("GET /v1/workspaces/ws/codemode/catalog?tool=demo.lookup "));
    assert!(requests[1].starts_with("POST /v1/workspaces/ws/codemode/calls "));
    for request in &requests {
        assert!(request.contains("authorization: Bearer attempt-bearer"));
        assert!(request.contains(&format!("{API_CONTRACT_HEADER}: {API_CONTRACT_REVISION}")));
    }
    let body = requests[1].split("\r\n\r\n").nth(1).expect("request body");
    let body: Value = serde_json::from_str(body).expect("json request");
    assert_eq!(body["catalogDigest"], "a".repeat(64));
    assert_eq!(body["identity"]["serverId"], "demo");
    assert_eq!(body["arguments"]["query"], "hello");
    assert!(Uuid::parse_str(body["operationId"].as_str().expect("operation id")).is_ok());
}

/// An API that keeps to the asked names and one that ignores them give the
/// same answers; only the first request line differs from asking for it all.
#[tokio::test]
async fn catalog_requests_name_the_tools_they_are_for() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let entries = ["lookup", "store"].map(|tool| {
        json!({
            "identity": { "serverId": "demo", "toolName": tool },
            "modelName": format!("demo__{tool}"),
            "codemodePath": ["demo", tool],
            "inputSchema": { "type": "object" },
            "source": "mcp",
            "approval": "none"
        })
    });
    let whole = json!({
        "attemptId": "11111111-1111-4111-8111-111111111111",
        "digest": "a".repeat(64),
        "entries": entries
    });
    let server = tokio::spawn(async move {
        let mut lines = Vec::new();
        for _ in 0..5 {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let request = read_request(&mut stream).await;
            lines.push(request.lines().next().unwrap_or_default().to_string());
            write_response(&mut stream, &whole).await;
        }
        lines
    });
    let client = CodemodeClient::new(
        &format!("http://{address}/codemode"),
        "attempt-bearer".to_string(),
    )
    .expect("client");
    let names = |names: &[&str]| -> Vec<String> { names.iter().map(ToString::to_string).collect() };

    let both = names(&["demo.lookup", "demo.store"]);
    let shown = client.catalog_for(&both).await.expect("both");
    assert!(shown
        .show_output(&both)
        .expect("shown")
        .contains("demo.store"));
    let odd = names(&["a&tool=b c/é#"]);
    let missed = client.catalog_for(&odd).await.expect("odd");
    assert!(missed.resolve_for_call(&odd[0]).is_err());
    let longest = names(&[&"x".repeat(MAX_CATALOG_REFERENCE_BYTES)]);
    client.catalog_for(&longest).await.expect("longest");
    let too_long = names(&[&"x".repeat(MAX_CATALOG_REFERENCE_BYTES), "y"]);
    client.catalog_for(&too_long).await.expect("too long");
    client.catalog().await.expect("all");

    assert_eq!(
        server.await.expect("server"),
        [
            "GET /codemode/catalog?tool=demo.lookup&tool=demo.store HTTP/1.1".to_string(),
            "GET /codemode/catalog?tool=a%26tool%3Db+c%2F%C3%A9%23 HTTP/1.1".to_string(),
            format!("GET /codemode/catalog?tool={} HTTP/1.1", longest[0]),
            "GET /codemode/catalog HTTP/1.1".to_string(),
            "GET /codemode/catalog HTTP/1.1".to_string(),
        ]
    );
}

#[test]
fn names_ignored_arguments_from_the_response_header_only() {
    let mut headers = reqwest::header::HeaderMap::new();
    assert_eq!(ignored_arguments_note(&headers), None);
    headers.insert(
        IGNORED_ARGUMENTS_HEADER,
        r#""Ignored, not arguments of this tool: st\u00f8rrelse.""#
            .parse()
            .expect("header"),
    );
    assert_eq!(
        ignored_arguments_note(&headers).as_deref(),
        Some("Ignored, not arguments of this tool: størrelse.")
    );
    headers.insert(
        IGNORED_ARGUMENTS_HEADER,
        "not json".parse().expect("header"),
    );
    assert_eq!(ignored_arguments_note(&headers), None);
    // The warning is never part of what `codemode read` prints.
    let operation: Operation =
        serde_json::from_value(json!({ "state": "completed" })).expect("operation");
    let printed = serde_json::to_value(Operation {
        ignored_arguments: Some("Ignored".to_string()),
        ..operation
    })
    .expect("json");
    assert!(printed.get("ignoredArguments").is_none());
}

#[tokio::test]
async fn native_client_explains_a_contract_mismatch_without_retrying() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("accept");
        read_request(&mut stream).await;
        let body = r#"{"code":"API_CONTRACT_CHANGED","message":"Reload this client before changing state."}"#;
        stream.write_all(format!(
                "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ).as_bytes()).await.expect("response");
    });
    let client = CodemodeClient::new(
        &format!("http://{address}/v1/workspaces/ws/codemode"),
        "attempt-bearer".to_string(),
    )
    .expect("client");
    let error = client.catalog().await.expect_err("contract mismatch");
    assert!(error
        .to_string()
        .contains("Reload this client before changing state."));
    server.await.expect("server");
}

/// packages/codemode/test/client.test.ts pins the same vector.
#[test]
fn refused_bearer_markers_share_the_javascript_key() {
    let expected = "13e7038274c51ab79fbb2cb6d04668e68bd7ffbb177d983532b526691d4ae784";
    for base in [
        "https://api.example.test/v1/workspaces/ws/codemode",
        "https://api.example.test/v1/workspaces/ws/codemode/",
        " https://api.example.test/v1/workspaces/ws/codemode// ",
    ] {
        assert_eq!(refused_bearer_key(base, "attempt-bearer"), expected);
    }
    assert_ne!(
        refused_bearer_key(
            "https://api.example.test/v1/workspaces/ws/codemode",
            "other"
        ),
        expected
    );
}

async fn refuse_once(
    status_line: &'static str,
    body: &'static str,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("accept");
        read_request(&mut stream).await;
        stream
                .write_all(
                    format!(
                        "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                )
                .await
                .expect("response");
        // The listener closes here: any later request cannot reach a server.
    });
    (
        format!("http://{address}/v1/workspaces/ws/codemode"),
        server,
    )
}

#[tokio::test]
async fn a_dead_bearer_reaches_the_api_once_across_processes() {
    for (status_line, body, code) in [
        (
            "401 Unauthorized",
            r#"{"error":{"code":"unauthenticated","message":"authentication required","details":{"code":"credential_invalid"}}}"#,
            "credential_invalid",
        ),
        (
            "403 Forbidden",
            r#"{"error":{"code":"forbidden","message":"This process's tool access belongs to a turn attempt that is no longer active.","details":{"code":"agent_attempt_caller_stale"}}}"#,
            "agent_attempt_caller_stale",
        ),
    ] {
        let root = tempfile::tempdir().expect("temporary directory");
        let (url, server) = refuse_once(status_line, body).await;
        // Each client stands for a separate `codemode` process.
        let process = || {
            CodemodeClient::new(&url, "dead-bearer".to_string())
                .expect("client")
                .with_refused_bearers(RefusedBearers::in_root(root.path()))
        };
        let refused = process().catalog().await.expect_err("refused");
        server.await.expect("server");
        assert!(
            matches!(&refused, CodemodeError::Http { code: Some(c), .. } if c == code),
            "{refused:?}"
        );
        for again in [
            process().catalog().await.expect_err("refused locally"),
            process()
                .read("operation")
                .await
                .expect_err("refused locally"),
            process()
                .call(CodemodeCallArgs {
                    tool: "demo.lookup".to_string(),
                    arguments: "{}".to_string(),
                    full: false,
                    save_image: None,
                })
                .await
                .expect_err("refused locally"),
        ] {
            // The same refusal, not a connection failure: nothing was sent.
            assert_eq!(again.to_string(), refused.to_string());
        }
        let store = RefusedBearers::in_root(root.path());
        for entry in std::fs::read_dir(&store.directory)
            .expect("markers")
            .flatten()
        {
            let marker = std::fs::read_to_string(entry.path()).expect("marker");
            assert!(!marker.contains("dead-bearer"));
        }
        // A renewed bearer is not refused.
        assert!(store
            .read(&refused_bearer_key(&url, "renewed-bearer"))
            .is_none());
    }
}

#[tokio::test]
async fn a_refusal_that_can_clear_is_not_remembered() {
    let root = tempfile::tempdir().expect("temporary directory");
    let body = r#"{"error":{"code":"forbidden","message":"missing permission","details":{"code":"missing_permission"}}}"#;
    let (url, server) = refuse_once("403 Forbidden", body).await;
    let client = CodemodeClient::new(&url, "live-bearer".to_string())
        .expect("client")
        .with_refused_bearers(RefusedBearers::in_root(root.path()));
    client.catalog().await.expect_err("refused");
    server.await.expect("server");
    assert!(RefusedBearers::in_root(root.path())
        .read(&refused_bearer_key(&url, "live-bearer"))
        .is_none());
}

#[cfg(unix)]
#[test]
fn refusal_memory_trusts_only_its_own_private_directory() {
    use std::os::unix::fs::PermissionsExt as _;
    let root = tempfile::tempdir().expect("temporary directory");
    let store = RefusedBearers::in_root(root.path());
    let key = refused_bearer_key("https://api.example.test", "bearer");
    let refusal = BearerRefusal {
        status: 401,
        code: None,
        message: "authentication required".to_string(),
    };
    store.record(&key, &refusal);
    assert_eq!(store.read(&key), Some(refusal.clone()));
    let mode = |path: &std::path::Path| {
        std::fs::metadata(path)
            .expect("metadata")
            .permissions()
            .mode()
            & 0o777
    };
    assert_eq!(mode(&store.directory), 0o700);
    assert_eq!(mode(&store.directory.join(&key)), 0o600);
    std::fs::set_permissions(&store.directory, std::fs::Permissions::from_mode(0o755))
        .expect("chmod");
    assert_eq!(store.read(&key), None);
    std::fs::set_permissions(&store.directory, std::fs::Permissions::from_mode(0o700))
        .expect("chmod");
    // A refusal that can clear is never written.
    let other = refused_bearer_key("https://api.example.test", "other");
    store.record(
        &other,
        &BearerRefusal {
            status: 403,
            code: Some("missing_permission".to_string()),
            message: "missing permission".to_string(),
        },
    );
    assert!(!store.directory.join(&other).exists());
    // A symlink in the directory's place is never followed.
    let linked_root = tempfile::tempdir().expect("temporary directory");
    let target = tempfile::tempdir().expect("temporary directory");
    std::fs::set_permissions(target.path(), std::fs::Permissions::from_mode(0o700)).expect("chmod");
    let linked = RefusedBearers::in_root(linked_root.path());
    std::os::unix::fs::symlink(target.path(), &linked.directory).expect("symlink");
    linked.record(&key, &refusal);
    assert_eq!(std::fs::read_dir(target.path()).expect("target").count(), 0);
    assert_eq!(linked.read(&key), None);
}

#[tokio::test]
async fn native_client_recovers_a_committed_post_by_operation_id() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut catalog_stream, _) = listener.accept().await.expect("catalog accept");
        let catalog_request = read_request(&mut catalog_stream).await;
        write_response(
            &mut catalog_stream,
            &json!({
                "attemptId": "11111111-1111-4111-8111-111111111111",
                "digest": "b".repeat(64),
                "entries": [{
                    "identity": { "serverId": "demo", "toolName": "mutate" },
                    "modelName": "demo__mutate",
                    "codemodePath": ["demo", "mutate"],
                    "inputSchema": { "type": "object" },
                    "source": "mcp",
                    "approval": "none"
                }]
            }),
        )
        .await;

        // Simulate the classic ambiguous transport boundary: the server has
        // committed the POST but its response disappears.
        let (mut post_stream, _) = listener.accept().await.expect("post accept");
        let post_request = read_request(&mut post_stream).await;
        post_stream.shutdown().await.expect("drop post response");

        let (mut read_stream, _) = listener.accept().await.expect("read accept");
        let read_request_value = read_request(&mut read_stream).await;
        write_response(
            &mut read_stream,
            &json!({
                "state": "completed",
                "result": {
                    "content": [{ "type": "text", "text": "recovered" }],
                    "_meta": {}
                }
            }),
        )
        .await;
        [catalog_request, post_request, read_request_value]
    });

    let client = CodemodeClient::new(
        &format!("http://{address}/v1/workspaces/ws/codemode"),
        "attempt-bearer".to_string(),
    )
    .expect("client");
    let result = client
        .call(CodemodeCallArgs {
            tool: "demo.mutate".to_string(),
            arguments: "{}".to_string(),
            full: false,
            save_image: None,
        })
        .await
        .expect("recovered call");
    assert_eq!(result["content"][0]["text"], "recovered");

    let requests = server.await.expect("server");
    assert!(requests[1].starts_with("POST /v1/workspaces/ws/codemode/calls "));
    let operation_id =
        serde_json::from_str::<Value>(requests[1].split("\r\n\r\n").nth(1).expect("post body"))
            .expect("post json")["operationId"]
            .as_str()
            .expect("operation id")
            .to_string();
    assert!(requests[2].starts_with(&format!(
        "GET /v1/workspaces/ws/codemode/calls/{operation_id} "
    )));
}

#[tokio::test]
async fn native_terminal_receipts_keep_identity_without_resubmission() {
    for state in ["outcome_unknown", "failed", "cancelled"] {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
        let address = listener.local_addr().expect("address");
        let state_owned = state.to_string();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("catalog");
            read_request(&mut stream).await;
            write_response(
                &mut stream,
                &json!({
                    "attemptId": "11111111-1111-4111-8111-111111111111",
                    "digest": "c".repeat(64), "entries": [{
                        "identity": {"serverId":"demo","toolName":"write"},
                        "modelName":"demo__write", "codemodePath":["demo","write"],
                        "inputSchema":{"type":"object"}, "source":"mcp", "approval":"none"
                    }]
                }),
            )
            .await;
            let (mut stream, _) = listener.accept().await.expect("post");
            let request = read_request(&mut stream).await;
            let body: Value =
                serde_json::from_str(request.split("\r\n\r\n").nth(1).unwrap()).unwrap();
            write_response(&mut stream, &json!({"operation": {
                    "state":state_owned,"errorCode":"fixture_failure","errorMessage":"inspect actual state"
                }})).await;
            assert!(
                tokio::time::timeout(Duration::from_millis(100), listener.accept())
                    .await
                    .is_err(),
                "must not resubmit"
            );
            body["operationId"].clone()
        });
        let client =
            CodemodeClient::new(&format!("http://{address}/codemode"), "fixture".into()).unwrap();
        let error = client
            .call(CodemodeCallArgs {
                tool: "demo.write".into(),
                arguments: "{}".into(),
                full: false,
                save_image: None,
            })
            .await
            .unwrap_err();
        let receipt = error.receipt();
        assert_eq!(receipt["error"]["operationId"], server.await.unwrap());
        assert_eq!(receipt["error"]["state"], state);
        assert_eq!(receipt["error"]["code"], "fixture_failure");
    }
}

#[test]
fn observation_failures_do_not_invent_a_terminal_state() {
    let error = CodemodeError::Transport("connection closed".into()).observing("operation-123");
    assert_eq!(error.receipt()["error"]["operationId"], "operation-123");
    assert!(error.receipt()["error"]["state"].is_null());
    assert!(error.receipt()["error"]["message"]
        .as_str()
        .unwrap()
        .contains("connection closed"));
}

#[tokio::test]
async fn a_failed_connection_names_its_cause_instead_of_a_bare_send_error() {
    // Keep the port reserved without a listener. Linux refuses the dial;
    // macOS can leave it pending until the client's connect timeout.
    let reserved = tokio::net::TcpSocket::new_v4().expect("socket");
    reserved.bind("127.0.0.1:0".parse().unwrap()).expect("bind");
    let address = reserved.local_addr().expect("address");
    let mut client =
        CodemodeClient::new(&format!("http://{address}/codemode"), "fixture".into()).unwrap();
    client.http = Client::builder()
        .connect_timeout(Duration::from_millis(100))
        .timeout(Duration::from_secs(1))
        .build()
        .unwrap();
    let message = client.catalog().await.unwrap_err().to_string();
    drop(reserved);
    assert!(
            ["was refused", "timed out"].iter().any(|cause| message == format!(
                "Can't reach Opengeni: the connection to {address} {cause}. Check this machine's network, firewall and proxy settings."
            )),
            "{message}"
        );
}

#[tokio::test]
async fn a_failed_dns_lookup_names_the_host_and_the_resolver() {
    let client = CodemodeClient::new(
        "http://opengeni-codemode-test.invalid/codemode",
        "fixture".into(),
    )
    .unwrap();
    let message = client.catalog().await.unwrap_err().to_string();
    assert!(
        message.starts_with(
            "Can't reach Opengeni: DNS lookup for opengeni-codemode-test.invalid failed"
        ),
        "{message}"
    );
    let hint = if cfg!(target_os = "linux") {
        "Check /etc/resolv.conf."
    } else {
        "Check this machine's DNS settings."
    };
    assert!(message.ends_with(hint), "{message}");
    assert!(!message.contains("fixture"));
}

#[tokio::test]
async fn a_call_that_loses_opengeni_after_the_catalog_names_the_cause_and_its_operation() {
    // Keep one listener owning the port throughout. Sharing a port with a
    // non-listening SO_REUSEPORT socket is platform-dependent and can keep
    // the catalog from reaching this listener on macOS.
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("listen");
    let address = listener.local_addr().expect("address");
    let server = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.expect("catalog");
        read_request(&mut stream).await;
        write_response(
            &mut stream,
            &json!({
                "attemptId": "11111111-1111-4111-8111-111111111111",
                "digest": "d".repeat(64), "entries": [{
                    "identity": {"serverId":"demo","toolName":"write"},
                    "modelName":"demo__write", "codemodePath":["demo","write"],
                    "inputSchema":{"type":"object"}, "source":"mcp", "approval":"none"
                }]
            }),
        )
        .await;
        drop(stream);
        // Both submission and observation lose their response to a TCP
        // reset. Unlike a graceful HTTP EOF, this has a named I/O cause.
        for _ in 0..2 {
            let (mut stream, _) = listener.accept().await.expect("failed request");
            read_request(&mut stream).await;
            // Zero linger deliberately sends RST on drop. The deprecation
            // warns about blocking with positive linger, which is not used.
            #[allow(deprecated)]
            stream
                .set_linger(Some(Duration::ZERO))
                .expect("reset on drop");
            drop(stream);
        }
    });
    let client =
        CodemodeClient::new(&format!("http://{address}/codemode"), "fixture".into()).unwrap();
    let error = tokio::time::timeout(
        Duration::from_secs(10),
        client.call_as(
            CodemodeCallArgs {
                tool: "demo.write".into(),
                arguments: "{}".into(),
                full: false,
                save_image: None,
            },
            "operation-refused".to_string(),
        ),
    )
    .await
    .expect("connection loss is observed promptly")
    .unwrap_err();
    tokio::time::timeout(Duration::from_secs(10), server)
        .await
        .expect("fixture served submission and observation")
        .unwrap();
    let message = error.to_string();
    let prefix = format!(
        "Codemode operation operation-refused: Can't reach Opengeni: the connection to {address} "
    );
    assert!(
            [
                "was refused. Check this machine's network, firewall and proxy settings.",
                "closed unexpectedly. If it keeps happening, check this machine's network and proxy settings.",
            ]
            .iter()
            .any(|cause| message == format!("{prefix}{cause}")),
            "{message}"
        );
    let receipt = error.receipt();
    assert_eq!(receipt["error"]["operationId"], "operation-refused");
    assert!(receipt["error"]["state"].is_null());
    assert!(receipt["error"]["recovery"]
        .as_str()
        .unwrap()
        .contains("Do not automatically start another call"));
}

async fn read_request(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    let mut buffer = [0_u8; 4096];
    let mut expected = None;
    loop {
        let count = stream.read(&mut buffer).await.expect("read request");
        assert!(count > 0, "request closed before completion");
        bytes.extend_from_slice(&buffer[..count]);
        if expected.is_none() {
            if let Some(header_end) = bytes.windows(4).position(|value| value == b"\r\n\r\n") {
                let headers = String::from_utf8_lossy(&bytes[..header_end]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                expected = Some(header_end + 4 + content_length);
            }
        }
        if expected.is_some_and(|length| bytes.len() >= length) {
            return String::from_utf8(bytes).expect("utf8 request");
        }
    }
}

async fn write_response(stream: &mut TcpStream, body: &Value) {
    let body = serde_json::to_vec(body).expect("response json");
    let headers = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        );
    stream
        .write_all(headers.as_bytes())
        .await
        .expect("write headers");
    stream.write_all(&body).await.expect("write body");
    stream.shutdown().await.expect("close response");
}

#[tokio::test]
async fn codemode_reaches_a_server_whose_root_only_the_system_trusts() {
    use opengeni_agent_tls::testing;

    let Some(trusted) = testing::in_processes_with_and_without_the_root(
        "codemode::tests::codemode_reaches_a_server_whose_root_only_the_system_trusts",
    ) else {
        return;
    };
    let base = testing::serve_https(|_, _| (401, br#"{"error":"refused"}"#.to_vec()));
    let client = CodemodeClient::new(&base, "token".to_string()).unwrap();
    let error = client.catalog().await.expect_err("no catalog");
    if trusted {
        assert!(matches!(error, CodemodeError::Http { .. }), "{error}");
    } else {
        // What an agent reads is unchanged.
        let text = error.to_string();
        assert!(text.contains("UnknownIssuer"), "{text}");
    }
}
