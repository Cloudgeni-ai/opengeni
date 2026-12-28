//! The update path against a server whose root only the system trusts. Such a root
//! may carry the download, and never replaces the release signature.

use std::fs;
use std::path::Path;

use opengeni_agent_tls::testing;
use opengeni_agent_update::{
    check_update, CheckOutcome, HttpSource, Source, UpdateConfig, UpdateError, UpdateResult,
};

/// The agent's HTTP source. The committed manifest names its artifact without the
/// server, which a published one never does.
struct Served<'a>(&'a UpdateConfig);

impl Source for Served<'_> {
    fn fetch(&self, url: &str) -> UpdateResult<Vec<u8>> {
        let http = HttpSource::new()?;
        if url.starts_with("https://") {
            http.fetch(url)
        } else {
            http.fetch(&format!("{}/{url}", self.0.base_url))
        }
    }
}

fn check(config: &UpdateConfig) -> UpdateResult<CheckOutcome> {
    check_update(&Served(config), config)
}

/// Serves the committed release tree over HTTPS, with `replace(path, file)` in
/// place of each file; `None` leaves the file out.
fn config_for(
    replace: impl Fn(&str, Vec<u8>) -> Option<Vec<u8>> + Send + Sync + 'static,
) -> UpdateConfig {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let release = fixtures.join("release");
    let base = testing::serve_https(move |path, _| {
        let file = fs::read(release.join(path.trim_start_matches('/')));
        match file.ok().and_then(|file| replace(path, file)) {
            Some(file) => (200, file),
            None => (404, Vec::new()),
        }
    });
    let mut config = UpdateConfig::new(base, "stable", "agent-test-1", "1.0.0");
    config.target = "x86_64-unknown-linux-musl".to_string();
    config.pubkey = fs::read_to_string(fixtures.join("test-key.pub")).expect("test key");
    config
}

#[test]
fn an_update_comes_through_a_system_root_and_still_needs_our_signature() {
    let Some(trusted) = testing::in_processes_with_and_without_the_root(
        "an_update_comes_through_a_system_root_and_still_needs_our_signature",
    ) else {
        return;
    };
    let signed = check(&config_for(|_, file| Some(file)));
    if !trusted {
        let error = signed.expect_err("nobody trusts this root");
        assert!(matches!(error, UpdateError::Download { .. }), "{error:?}");
        return;
    }
    let Ok(CheckOutcome::Available(update)) = signed else {
        panic!("expected the signed update: {signed:?}");
    };
    assert_eq!(update.version, "1.0.1");

    // The server can send what it likes. Nothing it sends without our signature
    // becomes an update that can be installed.
    let changed = |suffix: &'static str| {
        config_for(move |path, mut file| {
            if path.ends_with(suffix) {
                file.push(b'\n');
            }
            Some(file)
        })
    };
    let without = |suffix: &'static str| {
        config_for(move |path, file| (!path.ends_with(suffix)).then_some(file))
    };
    for (what, config) in [
        ("another artifact", changed("/agent-v1.0.1")),
        ("another manifest", changed("/manifest.json")),
    ] {
        let error = check(&config).expect_err(what);
        assert!(
            matches!(error, UpdateError::Signature(_)),
            "{what}: {error:?}"
        );
    }
    for (what, config) in [
        ("no artifact signature", without("/agent-v1.0.1.minisig")),
        ("no manifest signature", without("/manifest.json.minisig")),
    ] {
        let error = check(&config).expect_err(what);
        assert!(
            matches!(error, UpdateError::Download { .. }),
            "{what}: {error:?}"
        );
    }
    // Signed, but by a key that isn't the one built into the agent.
    let mut release_key = config_for(|_, file| Some(file));
    release_key.pubkey = opengeni_agent_update::PINNED_MINISIGN_PUBKEY.to_string();
    let error = check(&release_key).expect_err("another key");
    assert!(matches!(error, UpdateError::Signature(_)), "{error:?}");
}
