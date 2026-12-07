//! The host group and the archive against real Google Cloud, through one
//! token source, as the service reaches them: a zonal or regional instance
//! group, and optionally a bucket. They skip unless `COMPUTE_TEST_GCP_GROUP`
//! names a group's resource path (and fail instead when
//! `COMPUTE_TEST_REQUIRE` has `gcp`). The rest of their environment:
//!
//! - `COMPUTE_TEST_GCP_CREDENTIALS`: a credentials file, a service account
//!   key or a workload identity federation (`external_account`) file;
//!   without it, the metadata server's account.
//! - `COMPUTE_TEST_GCP_ARCHIVE`: a `gs://bucket/prefix` the account may
//!   write, read and delete objects in; without it the archive is skipped.
//! - `COMPUTE_TEST_GCP_MUTATE`: when set, the group is changed: one
//!   instance is reset, one removed, and the group resized back. Use a
//!   group of throwaway instances only.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use compute_control::gcp_auth::{self, Credentials, METADATA, Tokens};
use compute_control::group::{COMPUTE_API, Fenced, GcpGroup};
use compute_storage::chunk::EncodedChunk;

fn from_env() -> Option<String> {
    let group = std::env::var("COMPUTE_TEST_GCP_GROUP").ok();
    if group.is_none() {
        let required = std::env::var("COMPUTE_TEST_REQUIRE").unwrap_or_default();
        assert!(
            !required.split(',').any(|item| item.trim() == "gcp"),
            "COMPUTE_TEST_REQUIRE has gcp: set COMPUTE_TEST_GCP_GROUP"
        );
        eprintln!("skipped: no COMPUTE_TEST_GCP_GROUP");
    }
    group
}

fn tokens() -> Arc<Tokens> {
    let credentials = match std::env::var("COMPUTE_TEST_GCP_CREDENTIALS") {
        Ok(path) => Credentials::from_file(Path::new(&path)).expect("the credentials file"),
        Err(_) => Credentials::Metadata(METADATA.to_owned()),
    };
    Arc::new(Tokens::new(credentials).expect("a token source"))
}

/// The group is described, listed and each member's state read, in its own
/// zone; with `COMPUTE_TEST_GCP_MUTATE`, a member is reset and another
/// removed in their zones, and the group resized back. The archive, when
/// named, stores, reads and deletes a chunk with the same tokens.
#[tokio::test(flavor = "multi_thread")]
async fn the_group_and_the_archive_answer_through_one_token_source() {
    let Some(path) = from_env() else {
        return;
    };
    let tokens = tokens();
    let group = GcpGroup::with_tokens(&path, COMPUTE_API, tokens.clone()).expect("the group");

    let described = group.describe().await.expect("the group's description");
    let members = group.members().await.expect("the group's members");
    eprintln!(
        "{path}: target {}, {} members: {:?}",
        described.target_size,
        members.len(),
        members
            .iter()
            .map(|member| &member.name)
            .collect::<Vec<_>>()
    );
    assert!(!members.is_empty(), "the group has no instances to read");
    for member in &members {
        let holds = group
            .may_hold_memory(&member.name, None)
            .await
            .expect("an instance's state");
        eprintln!("{}: may hold memory {holds}", member.name);
    }
    assert!(
        !group
            .may_hold_memory("compute-test-no-such-instance", None)
            .await
            .expect("an absent instance's state"),
        "an instance in no zone holds nothing"
    );

    if std::env::var_os("COMPUTE_TEST_GCP_MUTATE").is_some() {
        let running: Vec<_> = members
            .iter()
            .filter(|member| member.idle && !member.stopped)
            .collect();
        assert!(running.len() >= 2, "two running members are needed");
        let fenced = group
            .fence(&running[0].name, None, Duration::from_secs(180))
            .await
            .expect("a fence");
        eprintln!("{}: {fenced:?}", running[0].name);
        assert_eq!(fenced, Fenced::Reset);
        group.remove(&running[1].name).await.expect("a removal");
        let smaller = group.describe().await.expect("the group's description");
        assert_eq!(smaller.target_size, described.target_size - 1);
        group
            .remove(&running[1].name)
            .await
            .expect("removing again");
        group
            .resize(described.target_size)
            .await
            .expect("a resize back");
        assert_eq!(
            group.describe().await.expect("the group").target_size,
            described.target_size
        );
        eprintln!(
            "reset {}, removed {}, resized back",
            running[0].name, running[1].name
        );
    }

    if let Ok(url) = std::env::var("COMPUTE_TEST_GCP_ARCHIVE") {
        let store = gcp_auth::chunk_store(&url, Some(&tokens)).expect("the archive");
        let plain = format!("compute test {:?}", std::time::SystemTime::now()).repeat(64);
        let chunk = EncodedChunk::encode(plain.as_bytes(), 3).expect("a chunk");
        let put = store.put_chunk(&chunk).await.expect("a stored chunk");
        assert_eq!(
            store
                .get_chunk(&put.reference)
                .await
                .expect("the chunk back"),
            plain.as_bytes()
        );
        assert!(store.delete(&put.reference.key()).await.expect("a delete"));
        eprintln!("{url}: stored, read and deleted {}", put.reference.key());
    }
}
