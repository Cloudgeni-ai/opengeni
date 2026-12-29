use super::*;
use std::io::{BufRead as _, BufReader, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::time::{Duration, Instant};

/// One request as storage received it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Put {
    line: String,
    headers: Vec<String>,
    /// What `content-length` promised.
    length: usize,
    body: Vec<u8>,
}

impl Put {
    fn is_complete(&self) -> bool {
        self.body.len() == self.length
    }
}

#[derive(Clone, Copy)]
enum Answer {
    Status(&'static str),
    /// Breaks the connection once this much of the body has arrived.
    BreakAfter(usize),
    /// Takes all of the body and breaks the connection instead of answering.
    DropAfterBody,
    /// Accepts the upload once this much of the body has arrived.
    AcceptAfter(usize),
    /// Takes this much of the body and then neither reads nor answers.
    StallAfter(usize),
}

struct Storage {
    url: String,
    received: Arc<Mutex<Vec<Put>>>,
}

impl Storage {
    /// Serves the n-th request with the n-th answer, and the last one from then
    /// on. `meanwhile` runs when the first 64 KiB of a body have arrived.
    fn with(answers: &'static [Answer], meanwhile: impl Fn() + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let received = Arc::new(Mutex::new(Vec::new()));
        let log = received.clone();
        let meanwhile = Arc::new(meanwhile);
        std::thread::spawn(move || {
            for (request, stream) in listener.incoming().flatten().enumerate() {
                let answer = answers[request.min(answers.len() - 1)];
                let (log, meanwhile) = (log.clone(), meanwhile.clone());
                std::thread::spawn(move || serve(stream, answer, &log, &*meanwhile));
            }
        });
        Self { url, received }
    }

    fn new(answers: &'static [Answer]) -> Self {
        Self::with(answers, || {})
    }

    fn received(&self) -> Vec<Put> {
        self.received.lock().unwrap().clone()
    }

    /// How many requests arrived. The server's thread may note the last of the
    /// `expected` ones only after the send has given it up.
    fn count(&self, expected: usize) -> usize {
        let began = Instant::now();
        loop {
            let count = self.received.lock().unwrap().len();
            if count >= expected || began.elapsed() > Duration::from_secs(10) {
                return count;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

fn serve(mut stream: TcpStream, answer: Answer, log: &Mutex<Vec<Put>>, meanwhile: &dyn Fn()) {
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut head = Vec::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            return;
        }
        if line.trim_end().is_empty() {
            break;
        }
        head.push(line.trim_end().to_string());
    }
    let line = head.remove(0);
    let length = head
        .iter()
        .find_map(|header| header.strip_prefix("content-length: ")?.parse().ok())
        .unwrap_or(if line.starts_with("GET") {
            0
        } else {
            usize::MAX
        });
    let limit = match answer {
        Answer::BreakAfter(limit) | Answer::AcceptAfter(limit) | Answer::StallAfter(limit) => {
            limit.min(length)
        }
        _ => length,
    };
    let mut body = Vec::new();
    let mut buffer = vec![0; CHUNK];
    let mut told = false;
    while body.len() < limit {
        let want = buffer.len().min(limit - body.len());
        match reader.read(&mut buffer[..want]) {
            Ok(0) | Err(_) => break,
            Ok(count) => body.extend_from_slice(&buffer[..count]),
        }
        if !told && body.len() >= CHUNK {
            told = true;
            meanwhile();
        }
    }
    log.lock().unwrap().push(Put {
        line,
        headers: head,
        length,
        body,
    });
    match answer {
        Answer::Status(status) => {
            let _ = write!(
                stream,
                "HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
            );
        }
        Answer::AcceptAfter(_) => {
            let _ = write!(stream, "HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n");
            // Closing with content unread could take the answer back.
            std::thread::sleep(Duration::from_secs(1));
        }
        Answer::StallAfter(_) => std::thread::sleep(Duration::from_secs(20)),
        Answer::BreakAfter(_) | Answer::DropAfterBody => {}
    }
}

const OK: &[Answer] = &[Answer::Status("200 OK")];

fn content(size: usize) -> Vec<u8> {
    (0..size)
        .map(|at| ((at / 7 + at / 1000) % 251).to_le_bytes()[0])
        .collect()
}

struct Rig {
    dir: tempfile::TempDir,
    path: PathBuf,
    transfer: Arc<Transfer>,
    /// Long enough that a busy machine doesn't look like silent storage, which
    /// would add a request. Tests of silence shorten it.
    silence: Duration,
}

impl Rig {
    fn new(content: &[u8]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("måling 1 æø.bin");
        std::fs::write(&path, content).unwrap();
        Self {
            dir,
            path,
            transfer: Arc::default(),
            silence: Duration::from_secs(5),
        }
    }

    fn send(
        &self,
        upload: Option<v1::FileUpload>,
        within: Option<&Path>,
    ) -> PlatformResult<FileContent> {
        let request = v1::FileSend {
            path: "asked".into(),
            upload,
            ..Default::default()
        };
        let mut send = FileSend::new(
            &request,
            self.path.clone(),
            within.map(Into::into),
            self.transfer.clone(),
        )?;
        send.patience = Patience {
            attempts: 3,
            first_wait: Duration::from_millis(5),
            silence: self.silence,
        };
        send.run()
    }

    fn read(&self) -> PlatformResult<FileContent> {
        self.send(None, None)
    }

    /// Asks to send `content` in parts of `part` bytes.
    fn upload(
        &self,
        storage: &Storage,
        content: &[u8],
        part: usize,
    ) -> PlatformResult<FileContent> {
        self.send(Some(upload(storage, content, part)), None)
    }
}

fn upload(storage: &Storage, content: &[u8], part: usize) -> v1::FileUpload {
    let sizes: Vec<usize> = if content.is_empty() {
        vec![0]
    } else {
        content.chunks(part).map(<[u8]>::len).collect()
    };
    v1::FileUpload {
        size: Some(content.len() as u64),
        sha256: hex::encode(Sha256::digest(content)),
        parts: sizes
            .iter()
            .enumerate()
            .map(|(at, size)| v1::FileUploadPart {
                url: format!("{}/{}?signature=secret-token", storage.url, at + 1),
                headers: [("x-amz-meta-sha256".to_string(), "abc".to_string())].into(),
                size: *size as u64,
            })
            .collect(),
    }
}

fn code(result: PlatformResult<FileContent>) -> String {
    let error = result.unwrap_err();
    assert!(!error.to_string().contains("secret-token"), "{error}");
    error.to_agent_error().detail["failure_code"].clone()
}

#[test]
fn reading_answers_the_size_and_digest_and_sends_nothing() {
    for size in [0, 1, CHUNK, 5 * CHUNK + 3] {
        let content = content(size);
        let rig = Rig::new(&content);
        let read = rig.read().unwrap();
        assert_eq!(read.size, size as u64);
        assert_eq!(read.sha256[..], Sha256::digest(&content)[..]);
        assert_eq!(rig.transfer.bytes(), size as u64);
    }
}

#[test]
fn a_file_arrives_whole_in_one_request_or_in_parts() {
    for (size, part) in [
        (0, 1),
        (1, 1),
        (CHUNK, CHUNK),
        (3 * CHUNK + 5, usize::MAX),
        (3 * CHUNK + 5, CHUNK + 1),
        (4 * CHUNK, CHUNK),
    ] {
        let content = content(size);
        let rig = Rig::new(&content);
        let storage = Storage::new(OK);
        let sent = rig.upload(&storage, &content, part).unwrap();
        assert_eq!(sent.size, size as u64);
        assert_eq!(rig.transfer.bytes(), size as u64);
        let received = storage.received();
        assert_eq!(received.len(), size.div_ceil(part).max(1));
        for (at, put) in received.iter().enumerate() {
            let line = format!("PUT /{}?signature=secret-token HTTP/1.1", at + 1);
            assert_eq!(put.line, line);
            assert!(put.is_complete(), "{:?}", put.headers);
            assert!(put.headers.contains(&"x-amz-meta-sha256: abc".to_string()));
            assert!(!put
                .headers
                .iter()
                .any(|h| h.starts_with("transfer-encoding")));
        }
        let all: Vec<u8> = received.into_iter().flat_map(|put| put.body).collect();
        assert_eq!(all, content);
    }
}

#[test]
fn only_the_part_that_broke_is_sent_again() {
    let content = content(5 * CHUNK);
    let rig = Rig::new(&content);
    let storage = Storage::new(&[
        Answer::Status("200 OK"),
        Answer::BreakAfter(CHUNK + 10),
        Answer::Status("503 Slow Down"),
        Answer::Status("200 OK"),
    ]);
    rig.upload(&storage, &content, 2 * CHUNK).unwrap();
    let mut parts = std::collections::BTreeMap::new();
    let received = storage.received();
    for put in received.iter().filter(|put| put.is_complete()) {
        parts.insert(put.line.clone(), put.body.clone());
    }
    assert_eq!(received.len(), 5);
    assert_eq!(parts.into_values().flatten().collect::<Vec<u8>>(), content);
}

#[test]
fn a_part_whose_answer_was_lost_is_sent_again_unchanged() {
    let content = content(2 * CHUNK);
    let rig = Rig::new(&content);
    let storage = Storage::new(&[Answer::DropAfterBody, Answer::Status("200 OK")]);
    rig.upload(&storage, &content, usize::MAX).unwrap();
    let received = storage.received();
    assert_eq!(received.len(), 2);
    assert!(received.iter().all(|put| put.body == content));
}

#[test]
fn a_file_that_changed_since_it_was_read_never_arrives_whole() {
    let content = content(4 * CHUNK);
    let mut same_size = content.clone();
    same_size[10] ^= 1;
    let mut last_byte = content.clone();
    *last_byte.last_mut().unwrap() ^= 1;
    let longer = [&content[..], b"x"].concat();
    for (what, now) in [
        ("same size", &same_size[..]),
        ("last byte", &last_byte),
        ("shorter", &content[..CHUNK]),
        ("longer", &longer),
        ("emptied", b""),
    ] {
        for part in [usize::MAX, CHUNK] {
            let rig = Rig::new(&content);
            let modified = rig.path.metadata().unwrap().modified().unwrap();
            std::fs::write(&rig.path, now).unwrap();
            let file = File::options().write(true).open(&rig.path).unwrap();
            file.set_modified(modified).unwrap();
            let storage = Storage::new(OK);
            let result = rig.upload(&storage, &content, part);
            assert_eq!(code(result), transfer::CHANGED, "{what}");
            // The server's thread notes a broken request a moment later.
            std::thread::sleep(Duration::from_millis(50));
            let whole: usize = storage
                .received()
                .iter()
                .filter(|put| put.is_complete())
                .map(|put| put.length)
                .sum();
            assert!(whole < content.len(), "{what}");
        }
    }
}

#[test]
fn a_file_that_changes_while_it_is_sent_never_arrives_whole() {
    // More than the connection's buffers hold, so the end is read afterwards.
    let content = content(48 * 1024 * 1024);
    for part in [usize::MAX, 8 * 1024 * 1024] {
        let rig = Rig::new(&content);
        let path = rig.path.clone();
        let size = content.len() as u64;
        let storage = Storage::with(OK, move || {
            let mut file = File::options().write(true).open(&path).unwrap();
            let modified = file.metadata().unwrap().modified().unwrap();
            file.seek(SeekFrom::Start(size - 5)).unwrap();
            file.write_all(b"other").unwrap();
            file.set_modified(modified).unwrap();
        });
        assert_eq!(
            code(rig.upload(&storage, &content, part)),
            transfer::CHANGED
        );
        std::thread::sleep(Duration::from_millis(100));
        assert!(!storage.received().last().unwrap().is_complete());
    }
}

#[test]
fn an_empty_file_that_got_content_is_not_sent() {
    let rig = Rig::new(b"new");
    let storage = Storage::new(OK);
    assert_eq!(code(rig.upload(&storage, b"", 1)), transfer::CHANGED);
    assert_eq!(storage.received().len(), 0);
}

#[test]
fn a_refused_address_ends_the_send_also_midway() {
    let content = content(3 * CHUNK);
    let rig = Rig::new(&content);
    let storage = Storage::new(&[Answer::Status("200 OK"), Answer::Status("403 Forbidden")]);
    let result = rig.upload(&storage, &content, CHUNK);
    assert_eq!(code(result), transfer::ADDRESS_REFUSED);
    assert_eq!(storage.received().len(), 2);
}

#[test]
fn an_answer_before_all_of_a_part_was_sent_does_not_count() {
    // More than the connection's buffers hold, so the rest is still unread.
    let content = content(48 * 1024 * 1024);
    let rig = Rig::new(&content);
    let early = &[Answer::AcceptAfter(CHUNK), Answer::Status("200 OK")];
    let storage = Storage::new(early);
    rig.upload(&storage, &content, usize::MAX).unwrap();
    let received = storage.received();
    assert_eq!(received.len(), 2);
    assert!(received[1..].iter().all(|put| put.body == content));

    let storage = Storage::new(&[Answer::AcceptAfter(CHUNK)]);
    let result = rig.upload(&storage, &content, usize::MAX);
    assert_eq!(code(result), transfer::STORAGE_UNREACHABLE);
    assert_eq!(storage.count(3), 3);

    let mut changed = content.clone();
    changed[content.len() / 2] ^= 1;
    std::fs::write(&rig.path, changed).unwrap();
    let result = rig.upload(&Storage::new(early), &content, usize::MAX);
    assert_eq!(code(result), transfer::CHANGED);
}

#[test]
fn a_redirect_is_refused_and_not_followed() {
    let content = content(CHUNK);
    let rig = Rig::new(&content);
    for redirect in [
        &[
            Answer::Status("303 See Other\r\nlocation: /page"),
            Answer::Status("200 OK"),
        ],
        &[
            Answer::Status("307 Temporary Redirect\r\nlocation: /page"),
            Answer::Status("200 OK"),
        ],
    ] {
        let storage = Storage::new(redirect);
        let result = rig.upload(&storage, &content, usize::MAX);
        assert_eq!(code(result), transfer::ADDRESS_REFUSED);
        assert_eq!(storage.received().len(), 1);
    }
}

#[test]
fn storage_that_fails_or_stalls_is_given_up_after_several_attempts() {
    let content = content(48 * 1024 * 1024);
    for answers in [
        &[Answer::Status("500 Internal Server Error")][..],
        &[Answer::DropAfterBody],
        &[Answer::StallAfter(CHUNK)],
    ] {
        let mut rig = Rig::new(&content);
        rig.silence = Duration::from_millis(200);
        let storage = Storage::new(answers);
        let result = rig.upload(&storage, &content, usize::MAX);
        assert_eq!(code(result), transfer::STORAGE_UNREACHABLE);
        assert_eq!(storage.count(3), 3);
    }
}

#[test]
fn cancelling_ends_a_send_and_a_read_at_once() {
    let content = content(48 * 1024 * 1024);
    let rig = Rig::new(&content);
    let transfer = rig.transfer.clone();
    let storage = Storage::with(&[Answer::StallAfter(2 * CHUNK)], move || {
        assert!(transfer.cancel());
    });
    let began = Instant::now();
    let result = rig.upload(&storage, &content, usize::MAX);
    assert_eq!(code(result), transfer::CANCELLED);
    assert!(began.elapsed() < Duration::from_secs(5));
    assert_eq!(code(rig.read()), transfer::CANCELLED);
}

#[test]
fn what_is_not_a_readable_file_inside_the_folder_is_refused() {
    let mut rig = Rig::new(b"content");
    let other = tempfile::tempdir().unwrap();
    assert!(rig.send(None, Some(rig.dir.path())).is_ok());
    assert_eq!(code(rig.send(None, Some(other.path()))), transfer::OUTSIDE);
    rig.path = rig.dir.path().join("missing");
    assert_eq!(code(rig.read()), transfer::NOT_FOUND);
    rig.path = rig.dir.path().into();
    assert_eq!(code(rig.read()), transfer::NOT_A_FILE);
}

#[cfg(unix)]
#[test]
fn a_symlink_is_followed_but_not_out_of_the_folder() {
    let mut rig = Rig::new(b"content");
    let other = tempfile::tempdir().unwrap();
    std::fs::write(other.path().join("secret"), "x").unwrap();
    let inside = rig.dir.path().join("inside");
    std::os::unix::fs::symlink(&rig.path, &inside).unwrap();
    let outside = rig.dir.path().join("outside");
    std::os::unix::fs::symlink(other.path().join("secret"), &outside).unwrap();
    rig.path = inside;
    assert_eq!(rig.send(None, Some(rig.dir.path())).unwrap().size, 7);
    rig.path = outside;
    assert_eq!(
        code(rig.send(None, Some(rig.dir.path()))),
        transfer::OUTSIDE
    );
}

#[cfg(windows)]
#[test]
fn a_file_another_program_keeps_to_itself_is_reported_as_locked() {
    use std::os::windows::fs::OpenOptionsExt as _;
    let rig = Rig::new(b"content");
    let _held = OpenOptions::new()
        .read(true)
        .share_mode(0)
        .open(&rig.path)
        .unwrap();
    assert_eq!(code(rig.read()), transfer::LOCKED);
}

#[test]
fn malformed_requests_are_refused() {
    let rig = Rig::new(b"content");
    let storage = Storage::new(OK);
    let good = upload(&storage, b"content", 3);
    let mut bad = vec![good.clone(); 6];
    bad[0].size = None;
    bad[1].sha256 = "abc".into();
    bad[2].parts.pop();
    bad[3].parts.clear();
    bad[4].parts[0].url = "file:///secret-token".into();
    bad[5].parts.push(v1::FileUploadPart {
        size: 0,
        ..good.parts[0].clone()
    });
    for request in bad {
        assert_eq!(code(rig.send(Some(request), None)), transfer::REQUEST);
    }
    assert_eq!(storage.received().len(), 0);
}
