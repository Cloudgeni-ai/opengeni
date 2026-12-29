use super::*;
use std::io::{BufRead as _, BufReader};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::PlatformError;

/// What the storage under test does with one request. It gets the connection
/// and the offset the request resumes from.
type Answer = Box<dyn Fn(&mut TcpStream, usize) + Send + Sync>;

struct Storage {
    url: String,
    requests: Arc<AtomicUsize>,
}

/// Serves the n-th request with the n-th answer, and the last one from then on.
fn storage(answers: Vec<Answer>) -> Storage {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!(
        "http://{}/file?signature=secret-token",
        listener.local_addr().unwrap()
    );
    let requests = Arc::new(AtomicUsize::new(0));
    let served = requests.clone();
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let mut offset = 0;
            for line in BufReader::new(stream.try_clone().unwrap()).lines() {
                let line = line.unwrap_or_default().to_ascii_lowercase();
                if let Some(range) = line.strip_prefix("range: bytes=") {
                    offset = range.trim_end_matches('-').parse().unwrap();
                }
                if line.is_empty() {
                    break;
                }
            }
            let request = served.fetch_add(1, Ordering::SeqCst);
            answers[request.min(answers.len() - 1)](&mut stream, offset);
        }
    });
    Storage { url, requests }
}

fn status(line: &'static str) -> Answer {
    Box::new(move |stream, _| {
        let _ = write!(
            stream,
            "HTTP/1.1 {line}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
        );
    })
}

/// Serves `content`, honoring a range, and breaks the connection after `limit`
/// bytes of it.
fn content(content: &[u8], limit: usize) -> Answer {
    let content = content.to_vec();
    Box::new(move |stream, offset| {
        let rest = &content[offset..];
        let head = if offset == 0 {
            "200 OK".to_string()
        } else {
            format!(
                "206 Partial Content\r\ncontent-range: bytes {offset}-{}/{}",
                content.len() - 1,
                content.len()
            )
        };
        let _ = write!(
            stream,
            "HTTP/1.1 {head}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            rest.len()
        );
        let _ = stream.write_all(&rest[..limit.min(rest.len())]);
    })
}

struct Rig {
    dir: tempfile::TempDir,
    request: v1::FileFetch,
    transfer: Arc<Transfer>,
}

impl Rig {
    fn new(url: &str, content: &[u8]) -> Self {
        Self {
            dir: tempfile::tempdir().unwrap(),
            request: v1::FileFetch {
                url: url.into(),
                path: "file.bin".into(),
                size: Some(content.len() as u64),
                sha256: hex::encode(Sha256::digest(content)),
                ..Default::default()
            },
            transfer: Arc::default(),
        }
    }

    fn path(&self) -> PathBuf {
        self.dir.path().join(&self.request.path)
    }

    fn fetch(&self) -> PlatformResult<FileFetch> {
        let within = (!self.request.within.is_empty()).then(|| self.request.within.clone().into());
        let mut fetch = FileFetch::new(
            "xfer-test",
            &self.request,
            self.path(),
            within,
            self.transfer.clone(),
        )?;
        fetch.patience = Patience {
            attempts: 3,
            first_wait: Duration::from_millis(5),
            silence: Duration::from_millis(300),
        };
        Ok(fetch)
    }

    fn run(&self) -> PlatformResult<FileFetchOutcome> {
        self.fetch()?.run()
    }

    fn fails(&self, code: &str) -> PlatformError {
        let error = self.run().unwrap_err();
        assert_eq!(failure_code(&error), code, "{error}");
        assert!(!error.to_string().contains("secret-token"), "{error}");
        self.nothing_staged();
        error
    }

    fn nothing_staged(&self) {
        let left: Vec<_> = files(self.dir.path())
            .into_iter()
            .filter(|path| path.to_string_lossy().contains(".opengeni-"))
            .collect();
        assert!(left.is_empty(), "{left:?}");
    }
}

fn files(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .flat_map(|path| {
            if path.is_dir() {
                files(&path)
            } else {
                vec![path]
            }
        })
        .collect()
}

fn failure_code(error: &PlatformError) -> String {
    error.to_agent_error().detail["failure_code"].clone()
}

fn large() -> Vec<u8> {
    (0..3_000_000_u32)
        .map(|n| (n * 7 % 251).try_into().unwrap())
        .collect()
}

#[test]
fn a_new_file_appears_verified_and_repeating_the_fetch_downloads_nothing() {
    let body = large();
    let storage = storage(vec![content(&body, usize::MAX)]);
    let rig = Rig::new(&storage.url, &body);
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert_eq!(std::fs::read(rig.path()).unwrap(), body);
    assert_eq!(rig.transfer.bytes(), body.len() as u64);
    rig.nothing_staged();

    assert_eq!(rig.run().unwrap(), FileFetchOutcome::AlreadyPresent);
    assert_eq!(storage.requests.load(Ordering::SeqCst), 1);
}

#[test]
fn an_empty_file_and_a_path_with_spaces_and_norwegian_letters_work() {
    let storage = storage(vec![content(b"", usize::MAX)]);
    let mut rig = Rig::new(&storage.url, b"");
    rig.request.path = "Mine filer/Tegning æøå 1.pdf".into();
    rig.fails(transfer::NO_FOLDER);
    rig.request.create_parents = true;
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"");
}

#[test]
fn another_file_is_replaced_only_with_permission() {
    let storage = storage(vec![content(b"new", usize::MAX)]);
    let mut rig = Rig::new(&storage.url, b"new");
    std::fs::write(rig.path(), "old").unwrap();
    rig.fails(transfer::EXISTS);
    assert_eq!(storage.requests.load(Ordering::SeqCst), 0);
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"old");

    rig.request.replace = true;
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Replaced);
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"new");
}

#[test]
fn a_file_that_appears_during_the_download_is_not_replaced() {
    let rig_path = Arc::new(std::sync::Mutex::new(PathBuf::new()));
    let appears = rig_path.clone();
    let serve = content(b"new", usize::MAX);
    let storage = storage(vec![Box::new(move |stream, offset| {
        std::fs::write(&*appears.lock().unwrap(), "theirs").unwrap();
        serve(stream, offset);
    })]);
    let rig = Rig::new(&storage.url, b"new");
    *rig_path.lock().unwrap() = rig.path();
    rig.fails(transfer::EXISTS);
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"theirs");
}

#[test]
fn a_broken_connection_continues_where_it_stopped() {
    let body = large();
    let storage = storage(vec![
        content(&body, 1_000_000),
        status("503 Slow Down"),
        content(&body, 1_000_000),
        content(&body, usize::MAX),
    ]);
    let rig = Rig::new(&storage.url, &body);
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert_eq!(std::fs::read(rig.path()).unwrap(), body);
}

#[test]
fn content_without_a_length_that_ends_early_continues() {
    let body = large();
    let start = body[..1_000_000].to_vec();
    let storage = storage(vec![
        Box::new(move |stream, _| {
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n");
            let _ = stream.write_all(&start);
        }),
        content(&body, usize::MAX),
    ]);
    let rig = Rig::new(&storage.url, &body);
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert_eq!(std::fs::read(rig.path()).unwrap(), body);
}

#[test]
fn storage_without_ranges_is_read_again_but_not_for_ever() {
    let body = large();
    let whole = |limit| -> Answer {
        let serve = content(&body, limit);
        Box::new(move |stream, _| serve(stream, 0))
    };
    let recovers = storage(vec![whole(1_000_000), whole(usize::MAX)]);
    let rig = Rig::new(&recovers.url, &body);
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert_eq!(std::fs::read(rig.path()).unwrap(), body);

    let never = storage(vec![whole(1_000_000)]);
    let rig = Rig::new(&never.url, &body);
    rig.fails(transfer::STORAGE_UNREACHABLE);
    assert!(!rig.path().exists());
}

#[test]
fn storage_that_goes_silent_or_away_is_given_up_after_several_attempts() {
    let silent = storage(vec![Box::new(|stream, _| {
        let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-length: 5\r\n\r\nab");
        let stream = stream.try_clone().unwrap();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs(5));
            drop(stream);
        });
    })]);
    let rig = Rig::new(&silent.url, b"abcde");
    rig.fails(transfer::STORAGE_UNREACHABLE);
    assert!(!rig.path().exists());

    let rig = Rig::new("http://127.0.0.1:1/file?signature=secret-token", b"abcde");
    rig.fails(transfer::STORAGE_UNREACHABLE);
}

#[test]
fn a_refused_address_fails_at_once() {
    let storage = storage(vec![status("403 Forbidden")]);
    let rig = Rig::new(&storage.url, b"abc");
    let error = rig.fails(transfer::ADDRESS_REFUSED);
    assert_eq!(error.to_agent_error().detail["http_status"], "403");
    assert_eq!(storage.requests.load(Ordering::SeqCst), 1);
}

#[test]
fn an_address_that_expires_midway_leaves_the_previous_file() {
    let storage = storage(vec![content(b"abcdef", 3), status("403 Forbidden")]);
    let mut rig = Rig::new(&storage.url, b"abcdef");
    rig.request.replace = true;
    std::fs::write(rig.path(), "old").unwrap();
    rig.fails(transfer::ADDRESS_REFUSED);
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"old");
}

#[test]
fn content_of_another_size_or_digest_is_refused() {
    for served in [&b"abcx"[..], b"abc", b"abcde"] {
        let known = storage(vec![content(served, usize::MAX)]);
        let served = served.to_vec();
        let unknown = storage(vec![Box::new(move |stream, _| {
            let _ = write!(stream, "HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n");
            let _ = stream.write_all(&served);
        })]);
        for storage in [known, unknown] {
            let rig = Rig::new(&storage.url, b"abcd");
            rig.fails(transfer::CONTENT);
            assert!(!rig.path().exists());
        }
    }
}

#[test]
fn cancelling_stops_the_download_and_leaves_nothing() {
    let storage = storage(vec![Box::new(|stream, _| {
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\ncontent-length: 1000000\r\n\r\nab"
        );
        for _ in 0..200 {
            if stream.write_all(b"c").is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    })]);
    let mut rig = Rig::new(&storage.url, b"");
    rig.request.size = Some(1_000_000);
    let transfer = rig.transfer.clone();
    let cancel = std::thread::spawn(move || {
        while transfer.bytes() == 0 {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(transfer.cancel());
        std::time::Instant::now()
    });
    rig.fails(transfer::CANCELLED);
    assert!(cancel.join().unwrap().elapsed() < Duration::from_secs(2));
    assert!(!rig.path().exists());
}

#[test]
fn a_fetch_cancelled_before_it_publishes_never_does() {
    let storage = storage(vec![content(b"abc", usize::MAX)]);
    let rig = Rig::new(&storage.url, b"abc");
    let fetch = rig.fetch().unwrap();
    let mut staged = Staged::create(rig.dir.path().join("staged"), &rig.path(), &fetch).unwrap();
    staged.append(b"abc").unwrap();
    assert!(rig.transfer.cancel());
    assert_eq!(
        failure_code(&staged.publish(&rig.path()).unwrap_err()),
        transfer::CANCELLED
    );
    assert_eq!(files(rig.dir.path()), Vec::<PathBuf>::new());
}

#[test]
fn a_new_attempt_clears_what_a_dead_agent_left() {
    let storage = storage(vec![content(b"abc", usize::MAX)]);
    let rig = Rig::new(&storage.url, b"abc");
    std::fs::write(rig.dir.path().join(".opengeni-xfer-test.part"), "half").unwrap();
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    rig.nothing_staged();
}

#[test]
fn unusable_targets_fail_before_anything_is_downloaded() {
    let storage = storage(vec![content(b"abc", usize::MAX)]);
    let mut rig = Rig::new(&storage.url, b"abc");
    std::fs::write(rig.dir.path().join("file"), "").unwrap();
    std::fs::create_dir(rig.dir.path().join("folder")).unwrap();
    rig.request.replace = true;
    rig.request.create_parents = true;
    for (path, code) in [
        ("folder", transfer::NOT_A_FILE),
        ("folder/", transfer::PATH),
        ("folder/../other", transfer::PATH),
        ("file/below", transfer::NO_FOLDER),
    ] {
        rig.request.path = path.into();
        rig.fails(code);
    }
    #[cfg(windows)]
    for path in ["file:stream", "NUL.txt", "trailing.", "new./file"] {
        rig.request.path = path.into();
        rig.fails(transfer::PATH);
    }
    assert_eq!(storage.requests.load(Ordering::SeqCst), 0);
}

#[test]
fn malformed_requests_are_refused() {
    let good = Rig::new("http://127.0.0.1/", b"abc").request;
    for request in [
        v1::FileFetch {
            url: "secret-token".into(),
            ..good.clone()
        },
        v1::FileFetch {
            size: None,
            ..good.clone()
        },
        v1::FileFetch {
            sha256: "abc".into(),
            ..good.clone()
        },
        v1::FileFetch {
            path: String::new(),
            ..good
        },
    ] {
        let mut rig = Rig::new("", b"");
        rig.request = request;
        rig.fails(transfer::REQUEST);
    }
}

#[cfg(unix)]
#[test]
fn a_target_outside_its_folder_is_refused_also_through_a_symlink() {
    use std::os::unix::fs::symlink;
    let storage = storage(vec![content(b"abc", usize::MAX)]);
    let outside = tempfile::tempdir().unwrap();
    let mut rig = Rig::new(&storage.url, b"abc");
    let root = rig.dir.path().join("root");
    std::fs::create_dir_all(root.join("inside")).unwrap();
    symlink(outside.path(), root.join("out")).unwrap();
    symlink("inside", root.join("in")).unwrap();
    symlink(outside.path().join("nowhere"), root.join("dangling")).unwrap();
    rig.request.within = root.to_string_lossy().into_owned();
    rig.request.create_parents = true;
    for (path, code) in [
        ("sibling/file", transfer::OUTSIDE),
        ("root/out/file", transfer::OUTSIDE),
        ("root/out/new/file", transfer::OUTSIDE),
        ("root/dangling/file", transfer::NO_FOLDER),
        ("root/in", transfer::NOT_A_FILE),
    ] {
        rig.request.path = path.into();
        rig.fails(code);
    }
    assert_eq!(files(outside.path()), Vec::<PathBuf>::new());
    assert!(!outside.path().join("new").exists());
    assert!(!rig.dir.path().join("sibling").exists());

    rig.request.path = "root/in/new/file".into();
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Created);
    assert!(root.join("inside/new/file").exists());
}

#[cfg(unix)]
#[test]
fn a_replaced_file_keeps_its_permissions() {
    use std::os::unix::fs::PermissionsExt as _;
    let storage = storage(vec![content(b"new", usize::MAX)]);
    let mut rig = Rig::new(&storage.url, b"new");
    rig.request.replace = true;
    std::fs::write(rig.path(), "old").unwrap();
    std::fs::set_permissions(rig.path(), std::fs::Permissions::from_mode(0o4750)).unwrap();
    rig.run().unwrap();
    let mode = std::fs::metadata(rig.path()).unwrap().permissions().mode();
    assert_eq!(mode & 0o7777, 0o750);
}

/// As root another account owns the file, as anyone else one of the account's
/// other groups does. An account without one has nothing to test.
#[cfg(unix)]
#[test]
fn a_replaced_file_keeps_its_owner() {
    use std::os::unix::fs::{chown, MetadataExt as _};
    let storage = storage(vec![content(b"new", usize::MAX)]);
    let mut rig = Rig::new(&storage.url, b"new");
    rig.request.replace = true;
    std::fs::write(rig.path(), "old").unwrap();
    let own = std::fs::metadata(rig.path()).unwrap();
    let (user, group) = if own.uid() == 0 {
        (1234, 2345)
    } else {
        let groups = std::process::Command::new("id").arg("-G").output().unwrap();
        let groups = String::from_utf8(groups.stdout).unwrap();
        let mut groups = groups.split_whitespace().map(|id| id.parse().unwrap());
        let Some(group) = groups.find(|group| *group != own.gid()) else {
            return;
        };
        (own.uid(), group)
    };
    chown(rig.path(), Some(user), Some(group)).unwrap();
    assert_eq!(rig.run().unwrap(), FileFetchOutcome::Replaced);
    let found = std::fs::metadata(rig.path()).unwrap();
    assert_eq!((found.uid(), found.gid()), (user, group));
    assert_eq!(std::fs::read(rig.path()).unwrap(), b"new");
}

#[cfg(unix)]
#[test]
fn a_file_whose_owner_cannot_be_kept_is_not_replaced() {
    use std::os::unix::fs::MetadataExt as _;
    let rig = Rig::new("http://storage.invalid/", b"new");
    let file = tempfile::tempfile().unwrap();
    let roots = std::fs::metadata("/").unwrap();
    if file.metadata().unwrap().uid() == roots.uid() {
        return; // Root may give files away.
    }
    let error = rig.fetch().unwrap().take_over(&roots, &file).unwrap_err();
    assert_eq!(failure_code(&error), transfer::DENIED);
}

#[cfg(windows)]
#[test]
fn a_file_another_program_holds_open_is_left_alone() {
    use std::os::windows::fs::OpenOptionsExt as _;
    const SHARE_READ_AND_WRITE: u32 = 3;
    for share in [0, SHARE_READ_AND_WRITE] {
        let storage = storage(vec![content(b"new!", usize::MAX)]);
        let mut rig = Rig::new(&storage.url, b"new!");
        rig.request.replace = true;
        std::fs::write(rig.path(), "old").unwrap();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(share)
            .open(rig.path())
            .unwrap();
        rig.fails(transfer::LOCKED);
        assert_eq!(storage.requests.load(Ordering::SeqCst), 0);
        drop(held);
        assert_eq!(std::fs::read(rig.path()).unwrap(), b"old");
        assert_eq!(rig.run().unwrap(), FileFetchOutcome::Replaced);
    }
}

#[test]
fn windows_file_names_are_checked() {
    for name in ["Tegning æøå 1.pdf", ".env", "COM", "COM10", "console.txt"] {
        assert!(valid_windows_name(name), "{name}");
    }
    for name in [
        "a.", "a ", "a:b", "a?", "a\u{1}", "con", "Nul.txt", "COM1", "lpt9.log", "aux .txt",
    ] {
        assert!(!valid_windows_name(name), "{name}");
    }
}
