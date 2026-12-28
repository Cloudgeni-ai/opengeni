use std::io::Cursor;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use opengeni_agent_proto::v1;
use serde_json::json;
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncRead, AsyncWriteExt as _};
use tokio::sync::{mpsc, oneshot};

#[cfg(test)]
use super::framing::read_native_frame_sync;
#[cfg(test)]
use super::framing::write_native_frame_sync;
use super::framing::{
    read_native_frame_sync_bounded, write_authority, write_native_frame_sync_bounded,
};
#[cfg(windows)]
use super::host_manifests::native_host_config_path;
use super::host_manifests::{
    install_native_host_manifests_in, install_registered_native_host, native_hosts,
    ordinary_windows_path, read_native_host_config, remove_native_host_manifests_for_in,
    remove_registered_native_host_for, update_native_host_config, windows_host_key,
    NativeHostRegistry, WINDOWS_BROWSER_KEYS,
};
use super::inventory::{ControllerReply, InventoryState};
use super::messages::{BridgeAuthority, ExtensionMessage, ExtensionProfileMetadata};
use super::native_host::{
    connect_native_host, extension_origin, hello_version_refusal, is_extension_origin,
    parse_extension_ids, relay_native_host, AgentUnavailableReason,
};
use super::server::{accept_peer, serve_extension};
use super::*;
use crate::uploads::update_drain::UpdateDrain;

/// Running out of file handles for a moment must not leave Chrome disconnected
/// until the agent restarts.
#[tokio::test(start_paused = true)]
async fn a_failed_accept_does_not_end_the_bridge() {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let address = listener.local_addr().unwrap();
    let client = std::net::TcpStream::connect(address).unwrap();
    let mut failures = 3;
    let (_socket, peer) = accept_peer(|| {
        let fails = failures > 0;
        failures -= i32::from(fails);
        let listener = &listener;
        async move {
            if fails {
                return Err(std::io::Error::other("Too many open files"));
            }
            listener.accept().await
        }
    })
    .await;
    assert_eq!(peer, client.local_addr().unwrap());
}

#[test]
fn lost_controller_reply_keeps_physical_work_but_does_not_poison_updates() {
    use crate::uploads::update_drain::{UpdateDrain, UpdateReservation};
    let drain = std::sync::Arc::new(UpdateDrain::default());
    let physical = drain.reserve_work(None).unwrap();
    drop(ControllerReply {
        bytes: b"reply".to_vec(),
        _reservation: Some(physical.clone()),
    });
    assert_eq!(drain.reserve_update("update"), UpdateReservation::Started);
    assert!(!drain.seal_update("update"));
    drop(physical);
    assert!(drain.seal_update("update"));
}

struct SignalledReader<R> {
    inner: R,
    remaining: usize,
    consumed: Option<oneshot::Sender<()>>,
}

impl<R: AsyncRead + Unpin> AsyncRead for SignalledReader<R> {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        let before = buf.filled().len();
        let result = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        self.remaining = self.remaining.saturating_sub(buf.filled().len() - before);
        if self.remaining == 0 {
            if let Some(consumed) = self.consumed.take() {
                let _ = consumed.send(());
            }
        }
        result
    }
}

#[tokio::test]
async fn outbound_command_preserves_partial_incoming_header() {
    assert_partial_extension_frame_survives_command(2).await;
}

#[tokio::test]
async fn outbound_command_preserves_partial_incoming_payload() {
    assert_partial_extension_frame_survives_command(40).await;
}

async fn assert_partial_extension_frame_survives_command(prefix_length: usize) {
    tokio::time::timeout(Duration::from_secs(5), async {
        let device_id = "11111111-1111-4111-8111-111111111111";
        let request_id = "22222222-2222-4222-8222-222222222222";
        let generation = "connection-1";
        let inventory = BrowserBridgeInventory {
            state: Arc::new(RwLock::new(InventoryState::new("test-bridge".to_string()))),
            update_drain: Arc::new(UpdateDrain::default()),
        };
        let greeting = hello(device_id, generation, 1);
        let update = serde_json::to_vec(&json!({
            "type": "inventory", "deviceId": device_id,
            "connectionGeneration": generation, "inventoryRevision": 2,
            "profile": { "profileLabel": "Work browser" },
            "tabs": [tab("11")]
        }))
        .expect("inventory");
        let mut frame = u32::try_from(update.len())
            .expect("length")
            .to_ne_bytes()
            .to_vec();
        frame.extend_from_slice(&update);
        let (client, server) = tokio::io::duplex(4096);
        let (reader, writer) = tokio::io::split(server);
        let (consumed, prefix_consumed) = oneshot::channel();
        let reader = SignalledReader {
            inner: reader,
            remaining: 4 + greeting.len() + prefix_length,
            consumed: Some(consumed),
        };
        let connection = tokio::spawn(serve_extension(reader, writer, inventory.clone()));
        let mut client = client;
        write_native_frame(&mut client, &greeting)
            .await
            .expect("hello");
        let ready = read_native_frame(&mut client)
            .await
            .expect("ready")
            .expect("open");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&ready).unwrap()["type"],
            "ready"
        );

        client
            .write_all(&frame[..prefix_length])
            .await
            .expect("prefix");
        // The receiver has consumed the prefix before an outbound command
        // becomes ready. No timing or TCP packet-boundary assumption.
        prefix_consumed.await.expect("prefix consumed");
        let request_inventory = inventory.clone();
        let pending = tokio::spawn(async move {
            request_inventory
                .request(request_id, device_id, generation, json!({ "type": "ping" }))
                .await
        });
        let command = read_native_frame(&mut client)
            .await
            .expect("command")
            .expect("open");
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&command).unwrap()["requestId"],
            request_id
        );
        client
            .write_all(&frame[prefix_length..])
            .await
            .expect("rest of frame");
        write_native_frame(
            &mut client,
            &serde_json::to_vec(&json!({
                "type": "command_result", "requestId": request_id,
                "deviceId": device_id, "connectionGeneration": generation,
                "ok": true, "payload": { "pong": true }, "error": null
            }))
            .expect("result"),
        )
        .await
        .expect("write result");
        let result = pending
            .await
            .expect("request task")
            .expect("command settled");
        assert_eq!(result.payload, Some(json!({ "pong": true })));
        assert!(result.error.is_none());
        assert_renamed_profile(&inventory.snapshot(), generation);
        drop(client);
        connection
            .await
            .expect("connection task")
            .expect("clean EOF");
    })
    .await
    .expect("bounded partial-frame regression");
}

fn assert_renamed_profile(snapshot: &v1::AttachedBrowserInventorySnapshot, generation: &str) {
    assert_eq!(snapshot.devices.len(), 1);
    assert_eq!(snapshot.devices[0].connection_generation, generation);
    assert_eq!(snapshot.devices[0].inventory_revision, 2);
    assert_eq!(snapshot.devices[0].name, "Work browser");
    assert_eq!(snapshot.devices[0].profile_label, "Work browser");
}

#[test]
fn inventory_metadata_is_optional_and_can_clear_a_profile_label() {
    let inventory = BrowserBridgeInventory {
        state: Arc::new(RwLock::new(InventoryState::new("test-bridge".to_string()))),
        update_drain: Arc::new(UpdateDrain::default()),
    };
    let id = "11111111-1111-4111-8111-111111111111";
    let generation = "connection-1";
    let ExtensionMessage::Hello { device, tabs, .. } =
        serde_json::from_slice(&hello(id, generation, 1)).unwrap()
    else {
        panic!("hello fixture");
    };
    let (outbound, _receiver) = mpsc::channel(1);
    inventory.register(device, tabs.clone(), outbound).unwrap();
    inventory
        .update(id, generation, 2, None, tabs.clone())
        .unwrap();
    assert_eq!(
        inventory.snapshot().devices[0].profile_label,
        "example.test"
    );
    inventory
        .update(
            id,
            generation,
            3,
            Some(ExtensionProfileMetadata {
                profile_label: None,
            }),
            tabs.clone(),
        )
        .unwrap();
    let snapshot = inventory.snapshot();
    assert_eq!(snapshot.devices[0].name, "Chrome profile");
    assert_eq!(snapshot.devices[0].profile_label, "");
    assert_eq!(snapshot.devices[0].connection_generation, generation);
    inventory
        .update(
            id,
            generation,
            2,
            Some(ExtensionProfileMetadata {
                profile_label: Some("Stale name".to_string()),
            }),
            tabs.clone(),
        )
        .unwrap();
    assert_eq!(inventory.snapshot().devices[0].profile_label, "");
    assert!(inventory
        .update(
            id,
            "old-connection",
            4,
            Some(ExtensionProfileMetadata {
                profile_label: Some("Stale connection".to_string())
            }),
            tabs.clone()
        )
        .is_err());
    assert_eq!(inventory.snapshot().devices[0].profile_label, "");
    assert!(inventory
        .update(
            id,
            generation,
            4,
            Some(ExtensionProfileMetadata {
                profile_label: Some("x".repeat(201))
            }),
            tabs
        )
        .is_err());
    assert_eq!(inventory.snapshot().devices[0].inventory_revision, 3);
}

#[test]
fn native_host_accepts_only_well_formed_extension_origins() {
    for origin in native_hosts(&[], true).remove(0).origins {
        assert!(is_extension_origin(&origin));
        assert!(!is_extension_origin(origin.trim_end_matches('/')));
        assert!(!is_extension_origin(&format!("{origin}extra")));
    }
    // A product's own extension: Chrome only starts the host for origins the
    // manifest allows, so the agent recognizes any extension origin.
    assert!(is_extension_origin(
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/"
    ));
    for malformed in [
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        "chrome-extension://qaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        "chrome-extension://Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
        "chrome-extension:///",
        "--help",
        "run",
    ] {
        assert!(!is_extension_origin(malformed), "{malformed}");
    }
    assert!(!is_extension_origin(
        "https://phpmmcbeelfkcinjfbbggegjdcdmnnch/"
    ));
}

/// Chrome updates an installed extension on its own schedule, so a new
/// agent meets extensions released before it. Every protocol in the
/// extension's compatibility record that is not retired must still reach
/// this agent: registered under the host name it calls, with its origin
/// allowed, and with its bridge version accepted. Retiring one follows
/// the rule in that file.
#[test]
fn installed_extension_protocols_stay_supported() {
    let record: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../../apps/browser-extension/bridge-compat.json"
    ))
    .expect("bridge-compat.json");
    let protocols = record["protocols"].as_array().expect("protocols");
    let branded = "d".repeat(32);
    let mut checked = 0;
    for protocol in protocols {
        if protocol.get("retiredOn").is_some() {
            continue;
        }
        let id = protocol["id"].as_str().expect("id");
        let version = u32::try_from(protocol["bridgeProtocolVersion"].as_u64().expect("version"))
            .expect("version");
        let hello = serde_json::json!({ "type": "hello", "protocolVersion": version });
        assert_eq!(
            hello_version_refusal(hello.to_string().as_bytes()),
            None,
            "{id}: bridge version {version} is refused"
        );
        let (extension, registered_by) = match protocol["build"].as_str() {
            // Opengeni Browser reaches a standalone agent, the store and
            // the unpacked build alike.
            Some("opengeni") => (
                STORE_EXTENSION_ID.to_string(),
                vec![native_hosts(&[], true), native_hosts(&[], false)],
            ),
            // A product's own extension reaches the agent its app installs.
            Some("branded") => (
                branded.clone(),
                vec![
                    native_hosts(std::slice::from_ref(&branded), false),
                    native_hosts(std::slice::from_ref(&branded), true),
                ],
            ),
            other => panic!("{id}: unknown build {other:?}"),
        };
        let name = match protocol["nativeHost"].as_str() {
            Some("shared") => NATIVE_HOST_NAME.to_string(),
            Some("per-extension") => format!("{NATIVE_HOST_NAME}.{extension}"),
            other => panic!("{id}: unknown nativeHost {other:?}"),
        };
        let origin = format!("chrome-extension://{extension}/");
        for hosts in registered_by {
            assert!(
                hosts
                    .iter()
                    .any(|host| host.name == name && host.origins.contains(&origin)),
                "{id}: no native host {name} allows {origin}"
            );
        }
        checked += 1;
    }
    assert!(checked > 0, "the record lists no current protocol");
}

#[test]
fn extra_extension_ids_are_validated_deduplicated_and_kept_in_order() {
    let ids = parse_extension_ids(&format!(
            " bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, not-an-id,,{EXTENSION_ID},cccccccccccccccccccccccccccccccc,bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb "
        ));
    assert_eq!(
        ids,
        vec!["b".repeat(32), EXTENSION_ID.to_string(), "c".repeat(32)]
    );
    let hosted = native_hosts(&ids, false);
    assert_eq!(hosted.len(), 2);
    for (host, id) in hosted.iter().zip(["b".repeat(32), "c".repeat(32)]) {
        assert_eq!(host.name, format!("{NATIVE_HOST_NAME}.{id}"));
        assert_eq!(host.origins, vec![format!("chrome-extension://{id}/")]);
    }
    let service = native_hosts(&ids, true);
    assert_eq!(service.len(), 3);
    assert_eq!(service[2].name, NATIVE_HOST_NAME);
    assert_eq!(parse_extension_ids(""), Vec::<String>::new());
}

#[test]
fn migrating_a_branded_install_removes_its_legacy_manifest() {
    let directory = tempfile::tempdir().expect("tempdir");
    let binary = directory.path().join("opengeni-agent");
    std::fs::write(&binary, b"fixture").expect("binary");
    let own = "d".repeat(32);
    let legacy =
        install_native_host_manifests_in(&binary, directory.path(), &native_hosts(&[], true))
            .expect("legacy install");
    let hosts = native_hosts(std::slice::from_ref(&own), false);
    let manifests = install_native_host_manifests_in(&binary, directory.path(), &hosts)
        .expect("branded install");
    assert!(legacy.iter().all(|path| !path.exists()));
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    assert_ne!(manifests, [] as [std::path::PathBuf; 0]);
    for path in &manifests {
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).expect("manifest")).expect("json");
        assert_eq!(manifest["name"], format!("{NATIVE_HOST_NAME}.{own}"));
        assert_eq!(
            manifest["allowed_origins"],
            json!([format!("chrome-extension://{own}/")])
        );
    }
    assert_eq!(
        remove_native_host_manifests_for_in(&binary, directory.path()).expect("remove"),
        manifests
    );
}

#[test]
fn native_host_origin_matches_the_extension_manifest_key() {
    let manifest: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../apps/browser-extension/manifest.json"
    )))
    .expect("extension manifest");
    let public_key = manifest
        .get("key")
        .and_then(serde_json::Value::as_str)
        .expect("extension manifest key");
    let digest = Sha256::digest(STANDARD.decode(public_key).expect("extension public key"));
    let id = digest[..16]
        .iter()
        .flat_map(|byte| [byte >> 4, byte & 0x0f])
        .map(|nibble| char::from(b'a' + nibble))
        .collect::<String>();
    assert_eq!(id, EXTENSION_ID);
    assert_eq!(extension_origin(), format!("chrome-extension://{id}/"));
}

fn tab(id: &str) -> serde_json::Value {
    json!({
        "id": id,
        "windowId": 1,
        "index": 0,
        "title": "Example",
        "url": "https://example.test/",
        "active": true,
        "pinned": false,
        "incognito": false,
        "audible": false,
        "discarded": false,
        "controllable": true,
        "unavailableReason": null
    })
}

fn hello(device_id: &str, generation: &str, revision: u64) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "type": "hello",
        "protocolVersion": 1,
        "device": {
            "id": device_id,
            "name": "Primary Chrome",
            "profileLabel": "example.test",
            "browserName": "Chrome",
            "browserVersion": "151.0.0.0",
            "extensionVersion": "1.0.0",
            "platform": "macos",
            "architecture": "arm64",
            "connectionGeneration": generation,
            "inventoryRevision": revision,
            "capabilities": {
                "tabInventory": true,
                "debuggerAttachment": true,
                "semanticObservation": true,
                "screenshots": true,
                "liveFrames": true,
                "humanInput": true,
                "diagnostics": true,
                "rawCdp": false,
                "linkedComputer": true
            }
        },
        "tabs": [tab("11")]
    }))
    .expect("hello json")
}

async fn read_json(socket: &mut TcpStream) -> serde_json::Value {
    let frame = tokio::time::timeout(Duration::from_secs(1), read_native_frame(socket))
        .await
        .expect("native frame timeout")
        .expect("native frame read")
        .expect("native frame missing");
    serde_json::from_slice(&frame).expect("native frame json")
}

#[tokio::test]
async fn authenticates_and_fences_complete_profile_inventories() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let authority = read_authority(&authority_path(directory.path())).expect("authority");
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("connect");
    write_native_frame(
        &mut socket,
        &serde_json::to_vec(&json!({
            "type": "authenticate",
            "protocolVersion": 1,
            "role": "extension",
            "token": authority.token
        }))
        .expect("auth"),
    )
    .await
    .expect("write auth");
    let device_id = "11111111-1111-4111-8111-111111111111";
    write_native_frame(&mut socket, &hello(device_id, "connection-1", 1))
        .await
        .expect("write hello");
    for _ in 0..20 {
        if server.inventory().snapshot().devices.len() == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    let snapshot = server.inventory().snapshot();
    assert_eq!(snapshot.devices.len(), 1);
    assert_eq!(snapshot.devices[0].id, device_id);
    assert_eq!(snapshot.devices[0].tab_count, 1);
    write_native_frame(
        &mut socket,
        &serde_json::to_vec(&json!({
            "type": "inventory",
            "deviceId": device_id,
            "connectionGeneration": "connection-1",
            "inventoryRevision": 2,
            "tabs": [tab("11"), tab("12")]
        }))
        .expect("inventory"),
    )
    .await
    .expect("write inventory");
    for _ in 0..20 {
        if server.inventory().snapshot().devices[0].tab_count == 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(server.inventory().snapshot().devices[0].tab_count, 2);

    drop(socket);
    for _ in 0..20 {
        if server.inventory().snapshot().devices.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(
        server.inventory().snapshot().devices,
        Vec::<opengeni_agent_proto::v1::AttachedBrowserDeviceAnnouncement>::new()
    );
    server.shutdown().await.expect("shutdown");
    assert!(!authority_path(directory.path()).exists());
}

#[tokio::test]
async fn rejects_a_native_host_without_the_local_authority() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let authority = read_authority(&authority_path(directory.path())).expect("authority");
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("connect");
    write_native_frame(
        &mut socket,
        &serde_json::to_vec(&json!({
            "type": "authenticate",
            "protocolVersion": 1,
            "role": "extension",
            "token": "wrong"
        }))
        .expect("auth"),
    )
    .await
    .expect("write auth");
    write_native_frame(
        &mut socket,
        &hello("11111111-1111-4111-8111-111111111111", "connection-1", 1),
    )
    .await
    .ok();
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    assert_eq!(
        server.inventory().snapshot().devices,
        Vec::<opengeni_agent_proto::v1::AttachedBrowserDeviceAnnouncement>::new()
    );
    server.shutdown().await.expect("shutdown");
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // authenticated transport, cancellation, late result, and new-work refusal
async fn routes_controller_commands_through_one_exact_extension_generation() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let authority = read_authority(&authority_path(directory.path())).expect("authority");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let generation = "connection-1";

    let mut extension = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("extension connect");
    write_native_frame(
        &mut extension,
        &serde_json::to_vec(&json!({
            "type": "authenticate",
            "protocolVersion": 1,
            "role": "extension",
            "token": authority.token
        }))
        .expect("extension auth"),
    )
    .await
    .expect("write extension auth");
    write_native_frame(&mut extension, &hello(device_id, generation, 1))
        .await
        .expect("write hello");
    let ready = read_json(&mut extension).await;
    assert_eq!(ready["type"], "ready");
    assert_eq!(ready["deviceId"], device_id);
    assert_eq!(ready["connectionGeneration"], generation);
    for _ in 0..20 {
        if server.inventory().snapshot().devices.len() == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }

    let mut controller = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("controller connect");
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type": "authenticate",
            "protocolVersion": 1,
            "role": "controller",
            "token": authority.token
        }))
        .expect("controller auth"),
    )
    .await
    .expect("write controller auth");
    let request_id = "22222222-2222-4222-8222-222222222222";
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type": "request",
            "protocolVersion": 1,
            "requestId": request_id,
            "deviceId": device_id,
            "expectedConnectionGeneration": generation,
            "payload": { "type": "ping" }
        }))
        .expect("request"),
    )
    .await
    .expect("write request");

    let command = read_json(&mut extension).await;
    assert_eq!(command["type"], "command");
    assert_eq!(command["requestId"], request_id);
    assert_eq!(command["payload"]["type"], "ping");
    write_native_frame(
        &mut extension,
        &serde_json::to_vec(&json!({
            "type": "command_result",
            "requestId": request_id,
            "deviceId": device_id,
            "connectionGeneration": generation,
            "ok": true,
            "payload": { "pong": true },
            "error": null
        }))
        .expect("result"),
    )
    .await
    .expect("write result");

    let response = read_json(&mut controller).await;
    assert_eq!(response["type"], "response");
    assert_eq!(response["ok"], true);
    assert_eq!(response["payload"]["pong"], true);

    // The actual extension still owns a command after its caller stops
    // waiting. New routed work is refused without erasing that obligation.
    let inventory = server.inventory();
    let drain = inventory.update_drain.clone();
    let late_id = "33333333-3333-4333-8333-333333333333";
    let reservation = drain.reserve_work(None).unwrap();
    let waiter = tokio::spawn(opengeni_agent_platform::with_work_reservation(
        Some(reservation),
        async move {
            inventory
                .request(late_id, device_id, generation, json!({"type":"ping"}))
                .await
        },
    ));
    let late_command = read_json(&mut extension).await;
    assert_eq!(late_command["requestId"], late_id);
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    assert_eq!(
        drain.reserve_update("other-link-update"),
        crate::uploads::update_drain::UpdateReservation::Started
    );
    assert!(!drain.seal_update("other-link-update"));
    let refused_id = "44444444-4444-4444-8444-444444444444";
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type":"request", "protocolVersion":1, "requestId":refused_id, "deviceId":device_id,
            "expectedConnectionGeneration":generation, "payload":{"type":"ping"}
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    let refused = read_json(&mut controller).await;
    assert_eq!(refused["requestId"], refused_id);
    assert_eq!(refused["error"]["code"], "update_draining");
    assert_eq!(drain.snapshot().unwrap().routed, 1);

    // An event poll behind the same fence is still served and is not
    // counted as work that holds the update back.
    let poll_id = "55555555-5555-4555-8555-555555555555";
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type":"request", "protocolVersion":1, "requestId":poll_id, "deviceId":device_id,
            "expectedConnectionGeneration":generation,
            "payload":{"type":"debugger.poll", "afterSequence":0, "limit":100}
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    let poll_command = read_json(&mut extension).await;
    assert_eq!(poll_command["requestId"], poll_id);
    assert_eq!(poll_command["payload"]["type"], "debugger.poll");
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    write_native_frame(
        &mut extension,
        &serde_json::to_vec(&json!({
            "type":"command_result", "requestId":poll_id, "deviceId":device_id,
            "connectionGeneration":generation, "ok":true,
            "payload":{"events":[], "cursor":0, "truncated":false}, "error":null
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    let polled = read_json(&mut controller).await;
    assert_eq!(polled["requestId"], poll_id);
    assert_eq!(polled["ok"], true);
    assert_eq!(drain.snapshot().unwrap().routed, 1);

    write_native_frame(
        &mut extension,
        &serde_json::to_vec(&json!({
            "type":"command_result", "requestId":late_id, "deviceId":device_id,
            "connectionGeneration":generation, "ok":true, "payload":{"pong":true}, "error":null
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while drain.snapshot().unwrap().routed != 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert!(drain.seal_update("other-link-update"));
    drain.release_update("other-link-update");

    drop(controller);
    drop(extension);
    server.shutdown().await.expect("shutdown");
}

#[test]
fn native_frames_are_bounded_and_byte_exact() {
    let message = br#"{"type":"hello"}"#;
    let mut encoded = Vec::new();
    write_native_frame_sync(&mut encoded, message).expect("write");
    assert_eq!(
        read_native_frame_sync(&mut Cursor::new(encoded)).expect("read"),
        Some(message.to_vec())
    );

    let oversized = vec![0_u8; MAX_RESPONSE_MESSAGE_BYTES + 1];
    assert!(write_native_frame_sync(&mut Vec::new(), &oversized).is_err());
    let screenshot_response = vec![0_u8; MAX_COMMAND_MESSAGE_BYTES + 1];
    assert!(write_native_frame_sync(&mut Vec::new(), &screenshot_response).is_ok());
    assert!(write_native_frame_sync_bounded(
        &mut Vec::new(),
        &screenshot_response,
        MAX_COMMAND_MESSAGE_BYTES,
    )
    .is_err());
}

// The manifest tests pass a temporary browser data directory directly. Going
// through the public functions would resolve `$XDG_CONFIG_HOME`, which CI
// runners and many desktops set, so parallel tests would share, and remove,
// the real user's manifests.
#[test]
fn installs_a_pinned_origin_manifest_and_removes_it_cleanly() {
    let directory = tempfile::tempdir().expect("tempdir");
    let binary = directory.path().join("opengeni-agent");
    std::fs::write(&binary, b"fixture").expect("binary");
    let hosts = native_hosts(&[], true);
    let manifests =
        install_native_host_manifests_in(&binary, directory.path(), &hosts).expect("install");
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    assert_ne!(manifests, Vec::<std::path::PathBuf>::new());
    for path in &manifests {
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).expect("manifest")).expect("json");
        assert_eq!(manifest["name"], NATIVE_HOST_NAME);
        assert_eq!(manifest["path"], binary.to_str().expect("path"));
        assert_eq!(manifest["allowed_origins"][0], extension_origin());
        assert_eq!(manifest["allowed_origins"], json!(hosts[0].origins));
    }
    remove_native_host_manifests_for_in(&binary, directory.path()).expect("remove");
    assert!(manifests.iter().all(|path| !path.exists()));
}

#[test]
fn removes_only_the_manifests_that_point_at_this_agent() {
    let directory = tempfile::tempdir().expect("tempdir");
    let other = directory.path().join("other-agent");
    let this = directory.path().join("this-agent");
    std::fs::write(&other, b"fixture").expect("other binary");
    let hosts = native_hosts(&[], true);
    let manifests =
        install_native_host_manifests_in(&other, directory.path(), &hosts).expect("install");
    assert_eq!(
        remove_native_host_manifests_for_in(&this, directory.path()).expect("keep"),
        Vec::<std::path::PathBuf>::new()
    );
    assert!(manifests.iter().all(|path| path.exists()));
    install_native_host_manifests_in(&this, directory.path(), &hosts).expect("overwrite");
    assert_eq!(
        remove_native_host_manifests_for_in(&this, directory.path()).expect("remove"),
        manifests
    );
    assert!(manifests.iter().all(|path| !path.exists()));
}

#[test]
fn removes_a_leftover_manifest_from_before_this_agent_was_renamed() {
    let directory = tempfile::tempdir().expect("tempdir");
    let install = directory.path().join("install");
    std::fs::create_dir_all(&install).expect("install dir");
    let old_name = install.join("old-agent");
    let this = install.join("This Agent");
    let manifests =
        install_native_host_manifests_in(&old_name, directory.path(), &native_hosts(&[], true))
            .expect("install");
    assert_eq!(
        remove_native_host_manifests_for_in(&this, directory.path()).expect("remove"),
        manifests
    );
    assert!(manifests.iter().all(|path| !path.exists()));
}

/// An in-memory `HKEY_CURRENT_USER`: key path to its default value (`None`
/// for a key without one).
#[derive(Default)]
struct FakeRegistry(std::sync::Mutex<std::collections::BTreeMap<String, Option<String>>>);

impl FakeRegistry {
    fn with_keys(keys: &[&str]) -> Self {
        let registry = Self::default();
        for key in keys {
            registry
                .0
                .lock()
                .expect("registry")
                .insert((*key).to_string(), None);
        }
        registry
    }
    fn value(&self, key: &str) -> Option<String> {
        self.0.lock().expect("registry").get(key).cloned().flatten()
    }
}

impl NativeHostRegistry for FakeRegistry {
    fn key_exists(&self, key: &str) -> std::io::Result<bool> {
        Ok(self.0.lock().expect("registry").contains_key(key))
    }
    fn default_value(&self, key: &str) -> std::io::Result<Option<String>> {
        Ok(self.value(key))
    }
    fn set_default_value(&self, key: &str, value: &str) -> std::io::Result<()> {
        self.0
            .lock()
            .expect("registry")
            .insert(key.to_string(), Some(value.to_string()));
        Ok(())
    }
    fn delete_key(&self, key: &str) -> std::io::Result<()> {
        self.0.lock().expect("registry").remove(key);
        Ok(())
    }
}

const CHROME_HOST_KEY: &str = r"Software\Google\Chrome\NativeMessagingHosts\ai.opengeni.browser";
const EDGE_HOST_KEY: &str = r"Software\Microsoft\Edge\NativeMessagingHosts\ai.opengeni.browser";
const BRAVE_HOST_KEY: &str =
    r"Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\ai.opengeni.browser";

#[test]
fn windows_registers_chrome_and_present_browsers_through_the_registry() {
    let directory = tempfile::tempdir().expect("tempdir");
    let binary = directory.path().join("opengeni-agent.exe");
    std::fs::write(&binary, b"fixture").expect("binary");
    let manifests_dir = directory.path().join("NativeMessagingHosts");
    // Edge is installed; Chrome has never run (its key is absent).
    let registry = FakeRegistry::with_keys(&[r"Software\Microsoft\Edge"]);

    let hosts = native_hosts(&[], true);
    let installed = install_registered_native_host(&binary, &manifests_dir, &hosts, &registry)
        .expect("install");

    let manifest = manifests_dir.join("ai.opengeni.browser.json");
    assert_eq!(installed, vec![manifest.clone()]);
    let body: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest).expect("manifest")).expect("json");
    assert_eq!(body["name"], NATIVE_HOST_NAME);
    assert_eq!(body["path"], binary.to_str().expect("path"));
    assert_eq!(body["type"], "stdio");
    assert_eq!(body["allowed_origins"], json!(hosts[0].origins));
    let named = Some(manifest.to_str().expect("path").to_string());
    assert_eq!(registry.value(CHROME_HOST_KEY), named);
    assert_eq!(registry.value(EDGE_HOST_KEY), named);
    assert!(!registry.key_exists(BRAVE_HOST_KEY).expect("query"));

    remove_registered_native_host_for(&binary, &manifests_dir, &registry).expect("remove");
    assert!(!manifest.exists());
    assert!(!registry.key_exists(CHROME_HOST_KEY).expect("query"));
    assert!(!registry.key_exists(EDGE_HOST_KEY).expect("query"));
    assert!(registry
        .key_exists(r"Software\Microsoft\Edge")
        .expect("query"));
}

#[test]
fn windows_registrations_and_cleanup_keep_the_other_runtime() {
    let directory = tempfile::tempdir().expect("tempdir");
    let standalone = directory.path().join("standalone.exe");
    let branded = directory.path().join("branded.exe");
    for binary in [&standalone, &branded] {
        std::fs::write(binary, b"fixture").expect("binary");
    }
    let manifests = directory.path().join("NativeMessagingHosts");
    let registry = FakeRegistry::default();
    let standard_hosts = native_hosts(&[], true);
    let branded_hosts = native_hosts(&["d".repeat(32)], false);
    let branded_key = windows_host_key(WINDOWS_BROWSER_KEYS[0].0, &branded_hosts[0].name);
    // The old branded install previously claimed the shared registration.
    install_registered_native_host(&branded, &manifests, &standard_hosts, &registry)
        .expect("legacy");
    install_registered_native_host(&branded, &manifests, &branded_hosts, &registry)
        .expect("migrate");
    assert!(registry.value(CHROME_HOST_KEY).is_none());
    let branded_value = registry.value(&branded_key).expect("branded key");

    install_registered_native_host(&standalone, &manifests, &standard_hosts, &registry)
        .expect("standalone");
    assert_eq!(
        registry.value(&branded_key).as_deref(),
        Some(branded_value.as_str())
    );
    let standalone_value = registry.value(CHROME_HOST_KEY).expect("standalone key");
    remove_registered_native_host_for(&branded, &manifests, &registry).expect("remove branded");
    assert!(registry.value(&branded_key).is_none());
    assert_eq!(
        registry.value(CHROME_HOST_KEY).as_deref(),
        Some(standalone_value.as_str())
    );
}

#[test]
fn windows_removes_only_its_own_registration() {
    let directory = tempfile::tempdir().expect("tempdir");
    let other = directory.path().join("other").join("opengeni-agent.exe");
    let this = directory.path().join("this").join("opengeni-agent.exe");
    for binary in [&other, &this] {
        std::fs::create_dir_all(binary.parent().expect("parent")).expect("dir");
        std::fs::write(binary, b"fixture").expect("binary");
    }
    let manifests_dir = directory.path().join("NativeMessagingHosts");
    let registry = FakeRegistry::default();
    // Another product's host under the same name stays untouched.
    registry
        .set_default_value(EDGE_HOST_KEY, r"C:\Elsewhere\host.json")
        .expect("seed");

    let hosts = native_hosts(&[], true);
    install_registered_native_host(&other, &manifests_dir, &hosts, &registry).expect("install");
    assert_eq!(
        remove_registered_native_host_for(&this, &manifests_dir, &registry).expect("keep"),
        Vec::<PathBuf>::new()
    );
    assert!(registry.value(CHROME_HOST_KEY).is_some());

    install_registered_native_host(&this, &manifests_dir, &hosts, &registry).expect("overwrite");
    let manifest = manifests_dir.join("ai.opengeni.browser.json");
    assert_eq!(
        remove_registered_native_host_for(&this, &manifests_dir, &registry).expect("remove"),
        vec![manifest.clone()]
    );
    assert!(!manifest.exists());
    assert!(!registry.key_exists(CHROME_HOST_KEY).expect("query"));
    assert_eq!(
        registry.value(EDGE_HOST_KEY).as_deref(),
        Some(r"C:\Elsewhere\host.json")
    );
}

#[test]
fn windows_verbatim_paths_have_an_ordinary_form() {
    assert_eq!(
        ordinary_windows_path(r"\\?\C:\Users\person\AppData\Local\Opengeni\bin\agent.exe")
            .as_deref(),
        Some(r"C:\Users\person\AppData\Local\Opengeni\bin\agent.exe")
    );
    assert_eq!(
        ordinary_windows_path(r"\\?\UNC\server\share\agent.exe").as_deref(),
        Some(r"\\server\share\agent.exe")
    );
    assert_eq!(ordinary_windows_path(r"C:\bin\agent.exe"), None);
    assert_eq!(ordinary_windows_path(r"\\server\share\agent.exe"), None);
    assert_eq!(ordinary_windows_path(r"\\?\Volume{0}\agent.exe"), None);
}

#[test]
fn native_host_config_is_kept_per_executable_and_cleared_for_a_service_install() {
    let directory = tempfile::tempdir().expect("tempdir");
    let home = directory.path();
    let branded = home.join("Desktop App/Runner");
    let standalone = home.join("standalone/runner");
    let original = home.join("original config");
    let successor = home.join("successor config");

    update_native_host_config(&branded, home, Some(&original)).expect("first install");
    update_native_host_config(&branded, home, Some(&successor)).expect("reinstall");
    assert_eq!(
        read_native_host_config(&branded, home).expect("binding"),
        Some(successor)
    );
    assert_eq!(
        read_native_host_config(&standalone, home).expect("standalone"),
        None
    );

    update_native_host_config(&branded, home, None).expect("service install");
    assert_eq!(
        read_native_host_config(&branded, home).expect("binding"),
        None
    );
}

/// Chrome starts the host through `cmd.exe`, which cannot run a verbatim
/// path, so a manifest written from the canonical binary path names the
/// ordinary form, and still counts as this agent's when removing it.
#[cfg(windows)]
#[test]
fn windows_manifest_names_a_program_cmd_can_start() {
    let directory = tempfile::tempdir().expect("tempdir");
    let binary = directory.path().join("opengeni-agent.exe");
    std::fs::write(&binary, b"fixture").expect("binary");
    let canonical = binary.canonicalize().expect("canonical");
    assert!(canonical.to_str().expect("path").starts_with(r"\\?\"));
    let manifests_dir = directory.path().join("NativeMessagingHosts");
    let registry = FakeRegistry::default();

    install_registered_native_host(
        &canonical,
        &manifests_dir,
        &native_hosts(&[], true),
        &registry,
    )
    .expect("install");

    let manifest = manifests_dir.join("ai.opengeni.browser.json");
    let body: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&manifest).expect("manifest")).expect("json");
    let named = body["path"].as_str().expect("path");
    assert!(!named.starts_with(r"\\?\"), "{named}");
    assert_eq!(Path::new(named).canonicalize().expect("named"), canonical);
    assert_eq!(
        native_host_config_path(&canonical, directory.path()),
        native_host_config_path(Path::new(named), directory.path())
    );
    assert_eq!(
        remove_registered_native_host_for(&canonical, &manifests_dir, &registry).expect("remove"),
        vec![manifest]
    );
}

fn authentication(token: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "type": "authenticate",
        "protocolVersion": 1,
        "role": "extension",
        "token": token
    }))
    .expect("auth")
}

async fn extension_socket(config_dir: &Path) -> TcpStream {
    let authority = read_authority(&authority_path(config_dir)).expect("authority");
    let mut socket = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("connect");
    write_native_frame(&mut socket, &authentication(&authority.token))
        .await
        .expect("write auth");
    socket
}

async fn connection_end(server: &BrowserBridgeServer) -> v1::AttachedBrowserConnectionEnd {
    for _ in 0..400 {
        if let Some(end) = server.inventory().snapshot().connection_ends.pop() {
            return end;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("the bridge recorded no connection end");
}

fn hello_with(
    device_id: &str,
    generation: &str,
    edit: impl FnOnce(&mut serde_json::Value),
) -> Vec<u8> {
    let mut value: serde_json::Value =
        serde_json::from_slice(&hello(device_id, generation, 1)).expect("hello");
    edit(&mut value);
    serde_json::to_vec(&value).expect("hello")
}

async fn wait_until_no_routed_work(drain: &crate::uploads::update_drain::UpdateDrain) {
    tokio::time::timeout(Duration::from_secs(2), async {
        while drain.snapshot().unwrap().routed != 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the ended port's command no longer holds work");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_command_on_an_ended_port_does_not_hold_self_updates() {
    use super::test_support::connect_extension;
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let inventory = server.inventory();
    let drain = inventory.update_drain.clone();

    // A command whose caller stopped waiting (a timeout) is still owned by
    // the extension while its port lives.
    let mut first = connect_extension(directory.path(), device_id, "connection-1", None).await;
    let sent = |request_id: &'static str, generation: &'static str| {
        let inventory = inventory.clone();
        let reservation = drain.reserve_work(None).unwrap();
        tokio::spawn(opengeni_agent_platform::with_work_reservation(
            Some(reservation),
            async move {
                inventory
                    .request(request_id, device_id, generation, json!({"type":"ping"}))
                    .await
            },
        ))
    };
    let waiter = sent("22222222-2222-4222-8222-222222222222", "connection-1");
    assert_eq!(read_json(&mut first).await["type"], "command");
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    assert_eq!(drain.snapshot().unwrap().routed, 1);

    // The profile reconnects on a new port: the old port's result can
    // never arrive, so its command must stop holding updates.
    let mut second = connect_extension(directory.path(), device_id, "connection-2", None).await;
    wait_until_no_routed_work(&drain).await;

    // The same when the live port closes with a command outstanding.
    let waiter = sent("33333333-3333-4333-8333-333333333333", "connection-2");
    assert_eq!(read_json(&mut second).await["type"], "command");
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    drop(second);
    wait_until_no_routed_work(&drain).await;
    assert_eq!(
        drain.reserve_update("update"),
        crate::uploads::update_drain::UpdateReservation::Started
    );
    assert!(drain.seal_update("update"));
    drain.release_update("update");

    // A command the extension never answers on a live port stops holding
    // updates after its grace period, and its late result is still taken.
    let mut third = connect_extension(directory.path(), device_id, "connection-3", None).await;
    let late_id = "44444444-4444-4444-8444-444444444444";
    let waiter = sent(late_id, "connection-3");
    assert_eq!(read_json(&mut third).await["type"], "command");
    waiter.abort();
    assert!(waiter.await.unwrap_err().is_cancelled());
    assert_eq!(drain.snapshot().unwrap().routed, 1);
    inventory.stop_counting_late_command(late_id, "connection-2");
    assert_eq!(
        drain.snapshot().unwrap().routed,
        1,
        "only the exact port's command"
    );
    inventory.stop_counting_late_command(late_id, "connection-3");
    assert_eq!(drain.snapshot().unwrap().routed, 0);
    write_native_frame(
        &mut third,
        &serde_json::to_vec(&json!({
            "type":"command_result", "requestId":late_id, "deviceId":device_id,
            "connectionGeneration":"connection-3", "ok":true, "payload":{"pong":true},
            "error":null
        }))
        .unwrap(),
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        while inventory
            .state
            .read()
            .unwrap()
            .pending
            .contains_key(late_id)
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("the late result settles the command");
    assert_eq!(server.inventory().snapshot().devices.len(), 1);

    drop(third);
    drop(first);
    server.shutdown().await.expect("shutdown");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_native_host_reports_when_chrome_closes_its_port() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let authority = read_authority(&authority_path(directory.path())).expect("authority");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let mut chrome_output = Vec::new();
    write_native_frame_sync(&mut chrome_output, &hello(device_id, "connection-1", 1))
        .expect("hello");
    let relay = std::thread::spawn(move || {
        let mut socket =
            std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
                .expect("connect");
        write_native_frame_sync(&mut socket, &authentication(&authority.token)).expect("auth");
        // Chrome sends the hello, then closes the port (EOF).
        relay_native_host(socket, Cursor::new(chrome_output), std::io::sink())
    });

    let end = connection_end(&server).await;
    assert_eq!(end.device_id, device_id);
    assert_eq!(end.connection_generation, "connection-1");
    assert_eq!(
        end.reason,
        v1::AttachedBrowserConnectionEndReason::BrowserClosedPort as i32
    );
    assert!(end.ended_at_unix_ms > 0);
    relay.join().expect("relay thread").expect("relay");
    assert_eq!(server.inventory().snapshot().devices.len(), 0);
    server.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn a_native_host_that_vanishes_is_reported_lost() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let mut socket = extension_socket(directory.path()).await;
    write_native_frame(&mut socket, &hello(device_id, "connection-1", 1))
        .await
        .expect("hello");
    for _ in 0..200 {
        if !server.inventory().snapshot().devices.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // No closing report: the host process crashed or was killed.
    drop(socket);

    let end = connection_end(&server).await;
    assert_eq!(end.connection_generation, "connection-1");
    assert_eq!(
        end.reason,
        v1::AttachedBrowserConnectionEndReason::NativeHostLost as i32
    );
    server.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn a_rejected_hello_is_reported_with_the_agents_reason() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let mut socket = extension_socket(directory.path()).await;
    let invalid = hello_with(
        "11111111-1111-4111-8111-111111111111",
        "connection-1",
        |hello| {
            hello["tabs"][0]["unavailableReason"] = json!("contradicts controllable");
        },
    );
    write_native_frame(&mut socket, &invalid)
        .await
        .expect("hello");

    let end = connection_end(&server).await;
    assert_eq!(
        end.reason,
        v1::AttachedBrowserConnectionEndReason::AgentRejected as i32
    );
    assert!(end.detail.contains("unavailable reason"), "{}", end.detail);
    // The extension is told why before the connection closes.
    let refusal = read_json(&mut socket).await;
    assert_eq!(refusal["type"], "unavailable");
    assert_eq!(refusal["reason"], "agent_error");
    assert_eq!(refusal["agentVersion"], env!("CARGO_PKG_VERSION"));
    assert!(
        refusal["detail"]
            .as_str()
            .is_some_and(|detail| detail.contains("unavailable reason")),
        "{refusal}"
    );
    assert_eq!(server.inventory().snapshot().devices.len(), 0);
    server.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn a_hello_from_another_bridge_version_says_which_side_is_outdated() {
    for (version, reason) in [(0, "extension_outdated"), (2, "agent_outdated")] {
        let directory = tempfile::tempdir().expect("tempdir");
        let server = BrowserBridgeServer::start(directory.path())
            .await
            .expect("start");
        let mut socket = extension_socket(directory.path()).await;
        let other_version = hello_with(
            "11111111-1111-4111-8111-111111111111",
            "connection-1",
            |hello| {
                hello["protocolVersion"] = json!(version);
                // Another version's hello need not parse as this one's.
                hello.as_object_mut().expect("hello").remove("device");
            },
        );
        write_native_frame(&mut socket, &other_version)
            .await
            .expect("hello");

        let refusal = read_json(&mut socket).await;
        assert_eq!(refusal["type"], "unavailable", "{refusal}");
        assert_eq!(refusal["reason"], reason, "{refusal}");
        assert_eq!(refusal["agentVersion"], env!("CARGO_PKG_VERSION"));
        assert_eq!(server.inventory().snapshot().devices.len(), 0);
        server.shutdown().await.expect("shutdown");
    }
}

#[test]
fn the_native_host_tells_chrome_when_the_agent_closes_without_answering() {
    let listener = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).expect("bind");
    let port = listener.local_addr().expect("address").port();
    let agent = std::thread::spawn(move || drop(listener.accept().expect("accept")));
    let socket =
        std::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)).expect("connect");
    agent.join().expect("agent thread");

    let mut chrome_input = Vec::new();
    // Ignore the result: a reset connection is as silent as a closed one.
    let _ = relay_native_host(socket, std::io::empty(), &mut chrome_input);

    let frame =
        read_native_frame_sync_bounded(&mut Cursor::new(chrome_input), MAX_COMMAND_MESSAGE_BYTES)
            .expect("frame")
            .expect("an unavailable frame for Chrome");
    let refusal: serde_json::Value = serde_json::from_slice(&frame).expect("json");
    assert_eq!(refusal["type"], "unavailable");
    assert_eq!(refusal["reason"], "agent_error");
    // The host is the installed program, not the running agent.
    assert!(refusal.get("agentVersion").is_none(), "{refusal}");
}

#[test]
fn a_hello_version_probe_reads_only_hellos() {
    assert_eq!(
        hello_version_refusal(br#"{"type":"hello","protocolVersion":0}"#),
        Some(AgentUnavailableReason::ExtensionOutdated)
    );
    assert_eq!(
        hello_version_refusal(br#"{"type":"hello","protocolVersion":7,"device":"new shape"}"#),
        Some(AgentUnavailableReason::AgentOutdated)
    );
    assert_eq!(
        hello_version_refusal(&hello("11111111-1111-4111-8111-111111111111", "c", 1)),
        None
    );
    assert_eq!(
        hello_version_refusal(br#"{"type":"native_host_closing","protocolVersion":7}"#),
        None
    );
}

#[test]
fn a_native_host_says_when_no_agent_is_running() {
    let directory = tempfile::tempdir().expect("tempdir");
    let (reason, _) = connect_native_host(directory.path()).expect_err("no authority");
    assert_eq!(reason, AgentUnavailableReason::AgentNotRunning);

    // An agent that exited without removing its authority file.
    let port = std::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
        .expect("bind")
        .local_addr()
        .expect("address")
        .port();
    let authority = |protocol_version| BridgeAuthority {
        protocol_version,
        port,
        token: "token".to_string(),
        pid: 1,
    };
    write_authority(directory.path(), &authority(BRIDGE_PROTOCOL_VERSION)).expect("write");
    let (reason, _) = connect_native_host(directory.path()).expect_err("stale authority");
    assert_eq!(reason, AgentUnavailableReason::AgentNotRunning);

    // A running agent from before its installed program was updated.
    write_authority(directory.path(), &authority(BRIDGE_PROTOCOL_VERSION - 1)).expect("write");
    let (reason, _) = connect_native_host(directory.path()).expect_err("older agent");
    assert_eq!(reason, AgentUnavailableReason::AgentOutdated);
}

#[tokio::test]
async fn oversized_page_metadata_cannot_disconnect_a_profile() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let mut socket = extension_socket(directory.path()).await;
    let oversized = hello_with(device_id, "connection-1", |hello| {
        hello["tabs"][0]["title"] = json!("é".repeat(5_000));
        hello["tabs"][0]["url"] = json!(format!("https://example.test/{}", "a".repeat(70_000)));
    });
    write_native_frame(&mut socket, &oversized)
        .await
        .expect("hello");
    let ready = read_native_frame(&mut socket)
        .await
        .expect("ready")
        .expect("ready frame");
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&ready).expect("ready")["type"],
        "ready"
    );
    let state = server.inventory().state;
    let tab = state.read().expect("state").profiles[device_id].tabs[0].clone();
    assert!(tab.title.len() <= MAX_TAB_TITLE_BYTES);
    assert!(tab.title.chars().all(|character| character == 'é'));
    assert_eq!(tab.url, None);
    assert!(!tab.controllable);
    assert_eq!(tab.unavailable_reason.as_deref(), Some(TAB_URL_TOO_LONG));
    drop(socket);
    server.shutdown().await.expect("shutdown");
}

#[tokio::test]
async fn a_newer_extensions_extra_fields_are_ignored() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let mut socket = extension_socket(directory.path()).await;
    let newer = hello_with(
        "11111111-1111-4111-8111-111111111111",
        "connection-1",
        |hello| {
            hello["device"]["previousConnection"] = json!({ "reason": "service_worker_restart" });
            hello["device"]["capabilities"]["futureCapability"] = json!(true);
            hello["tabs"][0]["groupId"] = json!(4);
        },
    );
    write_native_frame(&mut socket, &newer)
        .await
        .expect("hello");
    let ready = read_native_frame(&mut socket)
        .await
        .expect("ready")
        .expect("ready frame");
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&ready).expect("ready")["type"],
        "ready"
    );
    assert_eq!(server.inventory().snapshot().devices.len(), 1);
    drop(socket);
    server.shutdown().await.expect("shutdown");
}

async fn wait_for_placement(server: &BrowserBridgeServer, expected: Option<&str>) {
    for _ in 0..400 {
        let snapshot = server.inventory().snapshot();
        let current = snapshot
            .devices
            .first()
            .map(|device| device.connection_generation.clone());
        if current.as_deref() == expected {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!(
        "placement never became {expected:?}: {:?}",
        server.inventory().snapshot().devices
    );
}

async fn controller_ping(
    controller: &mut TcpStream,
    request_id: &str,
    device_id: &str,
    placement: &str,
) {
    write_native_frame(
        controller,
        &serde_json::to_vec(&json!({
            "type": "request",
            "protocolVersion": 1,
            "requestId": request_id,
            "deviceId": device_id,
            "expectedConnectionGeneration": placement,
            "payload": { "type": "ping" }
        }))
        .expect("request"),
    )
    .await
    .expect("write request");
}

async fn answer_ping(extension: &mut TcpStream, device_id: &str, transport: &str) -> String {
    let command = read_json(extension).await;
    assert_eq!(command["type"], "command");
    // The extension fences on its exact live port, never on the placement.
    assert_eq!(command["connectionGeneration"], transport);
    let request_id = command["requestId"]
        .as_str()
        .expect("request id")
        .to_string();
    write_native_frame(
        extension,
        &serde_json::to_vec(&json!({
            "type": "command_result",
            "requestId": request_id,
            "deviceId": device_id,
            "connectionGeneration": transport,
            "ok": true,
            "payload": { "pong": true },
            "error": null
        }))
        .expect("result"),
    )
    .await
    .expect("write result");
    request_id
}

async fn wait_for_device(server: &BrowserBridgeServer) -> v1::AttachedBrowserDeviceAnnouncement {
    for _ in 0..600 {
        if let Some(device) = server.inventory().snapshot().devices.pop() {
            return device;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("Chromium's extension never connected to the bridge");
}

async fn controller_tab_count(config_dir: &Path, device_id: &str, placement: &str) -> usize {
    let authority = read_authority(&authority_path(config_dir)).expect("authority");
    let mut controller = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("controller connect");
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type": "authenticate", "protocolVersion": 1, "role": "controller",
            "token": authority.token
        }))
        .expect("auth"),
    )
    .await
    .expect("auth");
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type": "request", "protocolVersion": 1,
            "requestId": uuid::Uuid::new_v4().to_string(), "deviceId": device_id,
            "expectedConnectionGeneration": placement, "payload": { "type": "tabs.list" }
        }))
        .expect("request"),
    )
    .await
    .expect("request");
    let frame = tokio::time::timeout(Duration::from_secs(10), read_native_frame(&mut controller))
        .await
        .expect("controller response timeout")
        .expect("controller response")
        .expect("controller frame");
    let response: serde_json::Value = serde_json::from_slice(&frame).expect("response");
    assert_eq!(response["ok"], true, "{response}");
    response["payload"]["tabs"].as_array().expect("tabs").len()
}

struct RealChromium {
    root: tempfile::TempDir,
    config_dir: PathBuf,
    process: tokio::process::Child,
}

/// Real Chromium with the unpacked extension, and this agent binary
/// installed as its native messaging host.
fn launch_real_chromium() -> RealChromium {
    let binary = std::env::var("OPENGENI_REAL_CHROME_AGENT_BINARY").expect("agent binary");
    let extension = std::env::var("OPENGENI_REAL_CHROME_EXTENSION").expect("extension");
    let root = tempfile::tempdir().expect("tempdir");
    let config_dir = root.path().join("agent");
    let xdg = root.path().join("config");
    std::fs::create_dir_all(&config_dir).expect("config dir");
    std::fs::create_dir_all(xdg.join("chromium")).expect("xdg");
    // These ignored tests run alone; the variable only steers where the
    // manifest installer writes.
    std::env::set_var("XDG_CONFIG_HOME", &xdg);
    install_native_host_manifests(Path::new(&binary), root.path(), &[], Some(&config_dir))
        .expect("manifest");
    let process = tokio::process::Command::new(
        std::env::var("CHROMIUM").unwrap_or_else(|_| "chromium".to_string()),
    )
    // Chromium reads user-level native-host manifests from its user-data
    // directory; the installer writes the default one.
    .arg(format!(
        "--user-data-dir={}",
        xdg.join("chromium").display()
    ))
    .arg(format!("--load-extension={extension}"))
    // Chromium 137+ ignores --load-extension unless this is disabled.
    .arg("--disable-features=DisableLoadExtensionCommandLineSwitch")
    .args([
        "--no-first-run",
        "--no-default-browser-check",
        "--password-store=basic",
    ])
    .arg("data:text/html,<title>user page</title>")
    .env("HOME", root.path())
    .env("XDG_CONFIG_HOME", &xdg)
    .env_remove("OPENGENI_CONFIG_DIR")
    .kill_on_drop(true)
    .stdout(std::process::Stdio::null())
    .stderr(std::process::Stdio::null())
    .spawn()
    .expect("chromium");
    RealChromium {
        root,
        config_dir,
        process,
    }
}

/// Real Chromium + the unpacked extension + this agent binary as its native
/// host. The bridge is restarted, as an agent restart or update does, and
/// the profile must keep its placement so live sessions stay bound.
///
/// OPENGENI_REAL_CHROME_AGENT_BINARY=<built opengeni-agent>
/// OPENGENI_REAL_CHROME_EXTENSION=<apps/browser-extension/dist> DISPLAY=:N
/// cargo test ... attached_chrome_keeps_its_placement_across_a_bridge_restart -- --ignored
#[tokio::test]
#[ignore = "needs Chromium, a display, a built agent binary and the unpacked extension"]
async fn attached_chrome_keeps_its_placement_across_a_bridge_restart() {
    let RealChromium {
        root: _root,
        config_dir,
        process: mut chromium,
    } = launch_real_chromium();
    let server = BrowserBridgeServer::start(&config_dir)
        .await
        .expect("bridge");

    let before = wait_for_device(&server).await;
    let tabs = controller_tab_count(&config_dir, &before.id, &before.connection_generation).await;
    assert!(tabs >= 1);

    // Agent restart: the listener, its token and every native host go away;
    // the extension reconnects to the successor's bridge on its own.
    server.shutdown().await.expect("shutdown");
    let server = BrowserBridgeServer::start(&config_dir)
        .await
        .expect("successor bridge");
    let after = wait_for_device(&server).await;
    assert_eq!(after.id, before.id);
    assert_eq!(
        after.connection_generation, before.connection_generation,
        "the restart must not move the profile to a new placement"
    );
    // A re-created controller still drives the same live profile.
    assert_eq!(
        controller_tab_count(&config_dir, &before.id, &before.connection_generation).await,
        tabs
    );
    let _ = chromium.kill().await;
    server.shutdown().await.expect("shutdown");
}

/// Browserd refuses pages Chrome will not let the extension control,
/// without leaving tabs behind, against real Chromium, the real extension,
/// this agent binary as native host and this bridge.
///
/// As above, plus OPENGENI_REAL_BROWSERD_PACKAGE=<packages/browserd>
/// cargo test ... attached_chrome_refuses_restricted_pages -- --ignored
#[tokio::test]
#[ignore = "needs Chromium, a display, bun, a built agent binary and the unpacked extension"]
async fn attached_chrome_refuses_restricted_pages() {
    let package = std::env::var("OPENGENI_REAL_BROWSERD_PACKAGE").expect("browserd package");
    let RealChromium {
        root: _root,
        config_dir,
        process: mut chromium,
    } = launch_real_chromium();
    let server = BrowserBridgeServer::start(&config_dir)
        .await
        .expect("bridge");
    let device = wait_for_device(&server).await;
    let status = tokio::process::Command::new("bun")
        .args([
            "test",
            "test/attached-chrome.e2e.test.ts",
            "--test-name-pattern",
            "refuses pages Chrome will not let the extension control",
        ])
        .current_dir(package)
        .env("OPENGENI_ATTACHED_CHROME_E2E", "1")
        .env("OPENGENI_ATTACHED_BROWSER_DEVICE_ID", &device.id)
        .env(
            "OPENGENI_ATTACHED_BROWSER_CONNECTION_GENERATION",
            &device.connection_generation,
        )
        .env("OPENGENI_CONFIG_DIR", &config_dir)
        .status()
        .await
        .expect("bun test");
    let _ = chromium.kill().await;
    server.shutdown().await.expect("shutdown");
    assert!(status.success(), "browserd's restricted-page suite failed");
}

#[tokio::test]
async fn a_tab_debugger_shared_by_controllers_is_detached_by_its_last_holder() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let mut extension =
        test_support::connect_extension(directory.path(), device_id, "port-1", Some("live-1"))
            .await;
    while server.inventory().snapshot().devices.is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    // The extension answers each command, numbering attachments as it
    // makes them; what it was sent is recorded.
    let (sent_tx, mut sent) = mpsc::unbounded_channel::<serde_json::Value>();
    let attachment = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let answering = Arc::clone(&attachment);
    let answerer = tokio::spawn(async move {
        while let Ok(Some(frame)) = read_native_frame(&mut extension).await {
            let command: serde_json::Value = serde_json::from_slice(&frame).unwrap();
            let payload = command["payload"].clone();
            let result = match payload["type"].as_str() {
                Some("debugger.attach") => json!({
                    "attached": true,
                    "attachment": answering.load(std::sync::atomic::Ordering::SeqCst)
                }),
                _ => json!({ "detached": true }),
            };
            sent_tx.send(payload).unwrap();
            let reply = json!({
                "type": "command_result", "requestId": command["requestId"],
                "deviceId": device_id, "connectionGeneration": "port-1",
                "ok": true, "payload": result, "error": null
            });
            write_native_frame(&mut extension, &serde_json::to_vec(&reply).unwrap())
                .await
                .unwrap();
        }
    });
    let inventory = server.inventory();
    let call = |holder: &'static str, kind: &'static str| {
        let inventory = inventory.clone();
        async move {
            inventory
                .controller_request(
                    &uuid::Uuid::new_v4().to_string(),
                    device_id,
                    "live-1",
                    json!({ "type": kind, "tabId": "5" }),
                    Some(holder),
                )
                .await
                .unwrap()
                .payload
                .unwrap()
        }
    };
    let mut next_sent = || {
        sent.try_recv()
            .ok()
            .map(|payload| payload["type"].as_str().unwrap().to_string())
    };

    // Two controllers use one tab; the first one's release leaves the
    // attachment to the second, and nothing reaches Chrome.
    call("first", "debugger.attach").await;
    call("second", "debugger.attach").await;
    assert_eq!(next_sent().as_deref(), Some("debugger.attach"));
    assert_eq!(next_sent().as_deref(), Some("debugger.attach"));
    let released = call("first", "debugger.detach").await;
    assert_eq!(released["heldElsewhere"], true);
    assert_eq!(next_sent(), None);
    // The last holder's release detaches.
    assert_eq!(call("second", "debugger.detach").await["detached"], true);
    assert_eq!(next_sent().as_deref(), Some("debugger.detach"));

    // A controller that ends without releasing is released for it: the
    // tab is detached once no one else holds it.
    call("first", "debugger.attach").await;
    call("second", "debugger.attach").await;
    next_sent();
    next_sent();
    inventory.release_debugger_holder("second");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(next_sent(), None);
    inventory.release_debugger_holder("first");
    let mut detached = None;
    for _ in 0..100 {
        detached = next_sent();
        if detached.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(detached.as_deref(), Some("debugger.detach"));

    // Chrome ended an attachment and a controller made a new one: holders
    // of the old one no longer keep it.
    call("first", "debugger.attach").await;
    next_sent();
    attachment.store(2, std::sync::atomic::Ordering::SeqCst);
    call("second", "debugger.attach").await;
    next_sent();
    assert_eq!(call("second", "debugger.detach").await["detached"], true);
    assert_eq!(next_sent().as_deref(), Some("debugger.detach"));

    answerer.abort();
    server.shutdown().await.unwrap();
}

#[tokio::test]
#[allow(clippy::too_many_lines)] // One reconnect story, read top to bottom.
async fn a_reconnected_extension_keeps_its_placement_for_live_controllers() {
    let directory = tempfile::tempdir().expect("tempdir");
    let server = BrowserBridgeServer::start(directory.path())
        .await
        .expect("start");
    let authority = read_authority(&authority_path(directory.path())).expect("authority");
    let device_id = "11111111-1111-4111-8111-111111111111";
    let with_state = |state: &'static str| {
        move |hello: &mut serde_json::Value| {
            hello["device"]["stateGeneration"] = json!(state);
        }
    };

    let mut first = extension_socket(directory.path()).await;
    write_native_frame(
        &mut first,
        &hello_with(device_id, "connection-1", with_state("state-1")),
    )
    .await
    .expect("hello");
    assert_eq!(
        read_json(&mut first).await["connectionGeneration"],
        "connection-1"
    );
    wait_for_placement(&server, Some("state-1")).await;
    assert!(!server.inventory().placement_ends_on_reconnect("state-1"));
    assert!(!server
        .inventory()
        .placement_ends_on_reconnect("connection-1"));

    // One long-lived controller, as a browser controller keeps for its
    // whole session.
    let mut controller = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, authority.port))
        .await
        .expect("controller connect");
    write_native_frame(
        &mut controller,
        &serde_json::to_vec(&json!({
            "type": "authenticate",
            "protocolVersion": 1,
            "role": "controller",
            "token": authority.token
        }))
        .expect("controller auth"),
    )
    .await
    .expect("write controller auth");
    let first_request = "22222222-2222-4222-8222-222222222222";
    controller_ping(&mut controller, first_request, device_id, "state-1").await;
    assert_eq!(
        answer_ping(&mut first, device_id, "connection-1").await,
        first_request
    );
    let response = read_json(&mut controller).await;
    assert_eq!(response["ok"], true);
    assert_eq!(response["connectionGeneration"], "state-1");

    // The native host goes away (agent or host restart, port reconnect)
    // while Chrome and the extension's worker stay alive.
    drop(first);
    wait_for_placement(&server, None).await;
    let mut second = extension_socket(directory.path()).await;
    write_native_frame(
        &mut second,
        &hello_with(device_id, "connection-2", with_state("state-1")),
    )
    .await
    .expect("hello");
    assert_eq!(
        read_json(&mut second).await["connectionGeneration"],
        "connection-2"
    );
    wait_for_placement(&server, Some("state-1")).await;

    let second_request = "33333333-3333-4333-8333-333333333333";
    controller_ping(&mut controller, second_request, device_id, "state-1").await;
    assert_eq!(
        answer_ping(&mut second, device_id, "connection-2").await,
        second_request
    );
    let response = read_json(&mut controller).await;
    assert_eq!(response["ok"], true, "{response}");
    assert_eq!(response["connectionGeneration"], "state-1");

    // A restarted worker lost its live state: that is a new placement and
    // the old one is fenced.
    drop(second);
    wait_for_placement(&server, None).await;
    let mut third = extension_socket(directory.path()).await;
    write_native_frame(
        &mut third,
        &hello_with(device_id, "connection-3", with_state("state-2")),
    )
    .await
    .expect("hello");
    assert_eq!(read_json(&mut third).await["type"], "ready");
    wait_for_placement(&server, Some("state-2")).await;
    controller_ping(
        &mut controller,
        "44444444-4444-4444-8444-444444444444",
        device_id,
        "state-1",
    )
    .await;
    let response = read_json(&mut controller).await;
    assert_eq!(response["ok"], false);
    assert_eq!(response["error"]["code"], "fenced");

    // An older extension's placement is its port: a restart would end it.
    let mut legacy = extension_socket(directory.path()).await;
    write_native_frame(
        &mut legacy,
        &hello("55555555-5555-4555-8555-555555555555", "legacy-1", 1),
    )
    .await
    .expect("legacy hello");
    assert_eq!(read_json(&mut legacy).await["type"], "ready");
    for _ in 0..400 {
        if server.inventory().snapshot().devices.len() == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(server.inventory().placement_ends_on_reconnect("legacy-1"));
    assert!(!server.inventory().placement_ends_on_reconnect("state-2"));

    drop((third, legacy, controller));
    server.shutdown().await.expect("shutdown");
}
