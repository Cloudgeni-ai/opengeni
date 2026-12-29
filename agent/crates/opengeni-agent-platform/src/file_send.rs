//! Reading one file on this machine, and uploading it to signed addresses.
//!
//! The upload hashes the bytes it hands to storage. The last of them are held
//! back until the content is known to be the one that was asked for, so storage
//! never receives all of a file that changed.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{ErrorKind, Read as _, Seek as _, SeekFrom};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};

use bytes::Bytes;
use http_body::{Frame, SizeHint};
use opengeni_agent_proto::v1;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH};
use sha2::{Digest as _, Sha256};

use crate::transfer::{self, failure, io_failure, Attempt, Patience, Transfer};
use crate::{PlatformError, PlatformResult};

/// How much of the file is read and handed on at a time.
const CHUNK: usize = 64 * 1024;

/// How many times the ordinary silence storage may take to answer once it has
/// all of a part: a slow line still drains what the system buffered.
const ANSWER: u32 = 5;

/// The content of a file, as it was read or sent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileContent {
    /// Its length in bytes.
    pub size: u64,
    /// Its SHA-256.
    pub sha256: [u8; 32],
}

/// A send whose request is well formed, ready to run on the thread that may
/// touch its file.
pub(crate) struct FileSend {
    path: PathBuf,
    within: Option<PathBuf>,
    upload: Option<Upload>,
    transfer: Arc<Transfer>,
    patience: Patience,
}

struct Upload {
    content: FileContent,
    parts: Vec<Part>,
}

struct Part {
    address: reqwest::Url,
    headers: HeaderMap,
    size: u64,
}

impl FileSend {
    pub(crate) fn new(
        request: &v1::FileSend,
        path: PathBuf,
        within: Option<PathBuf>,
        transfer: Arc<Transfer>,
    ) -> PlatformResult<Self> {
        // `resolve_path` reads an empty path as the workspace folder itself.
        if request.path.is_empty() {
            return Err(failure(transfer::REQUEST, "the path is missing"));
        }
        Ok(Self {
            path,
            within,
            upload: request.upload.as_ref().map(Upload::new).transpose()?,
            transfer,
            patience: Patience::STORAGE,
        })
    }

    /// Runs the whole operation on this thread.
    pub(crate) fn run(self) -> PlatformResult<FileContent> {
        let file = self.open()?;
        let content = match &self.upload {
            None => self.read(file)?,
            Some(upload) => {
                // This thread belongs to the transfer, so its reads may block.
                tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .map_err(|error| io_failure("start the transfer", &error))?
                    .block_on(self.send(upload, file))?;
                upload.content
            }
        };
        if !self.transfer.publish() {
            return Err(transfer::cancelled());
        }
        Ok(content)
    }

    fn open(&self) -> PlatformResult<File> {
        let shown = self.path.display();
        if !self.path.file_name().is_some_and(transfer::valid_name) {
            return Err(failure(
                transfer::PATH,
                format!("{shown} does not name a file on this system"),
            ));
        }
        let failed = |error: &std::io::Error| match error.kind() {
            ErrorKind::NotFound => {
                failure(transfer::NOT_FOUND, format!("there is no file {shown}"))
            }
            _ => io_failure(&self.shown("open"), error),
        };
        let path = std::fs::canonicalize(&self.path).map_err(|error| failed(&error))?;
        transfer::check_within(&path, self.within.as_deref(), &self.path)?;
        let not_a_file = || {
            failure(
                transfer::NOT_A_FILE,
                format!("{shown} is not a regular file"),
            )
        };
        // Known before it is opened: opening a pipe waits for its other end.
        let found = std::fs::metadata(&path).map_err(|error| failed(&error))?;
        if !found.is_file() {
            return Err(not_a_file());
        }
        let file = OpenOptions::new()
            .read(true)
            .open(&path)
            .map_err(|error| failed(&error))?;
        let opened = file.metadata().map_err(|error| failed(&error))?;
        if !opened.is_file() {
            return Err(not_a_file());
        }
        // Some systems' virtual files say they are empty, so zero proves nothing.
        if let Some(upload) = &self.upload {
            if opened.len() != 0 && opened.len() != upload.content.size {
                return Err(changed(&self.path));
            }
        }
        Ok(file)
    }

    /// Reads all of the file for its size and SHA-256.
    fn read(&self, mut file: File) -> PlatformResult<FileContent> {
        let mut hash = Sha256::new();
        let mut size = 0;
        let mut buffer = vec![0; 4 * CHUNK];
        loop {
            self.transfer.check()?;
            match file.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    hash.update(&buffer[..count]);
                    size += count as u64;
                    self.transfer.set_bytes(size);
                }
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                Err(error) => return Err(io_failure(&self.shown("read"), &error)),
            }
        }
        Ok(FileContent {
            size,
            sha256: hash.finalize().into(),
        })
    }

    async fn send(&self, upload: &Upload, file: File) -> PlatformResult<()> {
        let client = transfer::upload_client(&self.patience)?;
        let mut source = Source {
            file,
            path: self.path.clone(),
            expected: upload.content,
            hash: Sha256::new(),
            bytes: 0,
            attempt: 0,
            failure: None,
            transfer: self.transfer.clone(),
        };
        if upload.content.size == 0 {
            // An empty part is never read, so nothing else would check it.
            source.verify()?;
        }
        let source = Arc::new(Mutex::new(source));
        for part in &upload.parts {
            let start = lock(&source).position();
            let mut failed = 0;
            loop {
                lock(&source).begin(&start)?;
                let attempt = tokio::select! {
                    biased;
                    () = self.transfer.cancelled() => return Err(transfer::cancelled()),
                    attempt = self.attempt(&client, part, &source) => attempt,
                };
                let error = match attempt {
                    Ok(()) => break,
                    Err(Attempt::Final(error)) => return Err(error),
                    Err(Attempt::Retry(error)) => error,
                };
                failed += 1;
                let Some(wait) = self.patience.wait_after(failed) else {
                    return Err(error);
                };
                tracing::debug!(%error, "file send will repeat a part");
                tokio::select! {
                    () = self.transfer.cancelled() => return Err(transfer::cancelled()),
                    () = tokio::time::sleep(wait) => {}
                }
            }
        }
        Ok(())
    }

    /// Sends one part from its start.
    async fn attempt(
        &self,
        client: &reqwest::Client,
        part: &Part,
        source: &Arc<Mutex<Source>>,
    ) -> Result<(), Attempt> {
        let (start, attempt) = {
            let source = lock(source);
            (source.bytes, source.attempt)
        };
        let end = start + part.size;
        let sending = opengeni_agent_tls::retry_untrusted(|| {
            client
                .put(part.address.clone())
                .headers(part.headers.clone())
                .body(reqwest::Body::wrap(PartBody {
                    source: source.clone(),
                    attempt,
                    left: part.size,
                }))
                .send()
        });
        tokio::pin!(sending);
        let mut reached = start;
        let answer = loop {
            let silence = if reached == end {
                self.patience.silence * ANSWER
            } else {
                self.patience.silence
            };
            tokio::select! {
                answer = &mut sending => break answer,
                () = tokio::time::sleep(silence) => {
                    let now = lock(source).bytes;
                    if now == reached {
                        return Err(Attempt::Retry(failure(
                            transfer::STORAGE_UNREACHABLE,
                            "storage stopped receiving the file",
                        )));
                    }
                    reached = now;
                }
            }
        };
        let sent = {
            let mut source = lock(source);
            // What stopped the reading, not the broken request it caused.
            if let Some(error) = source.failure.take() {
                return Err(error.into());
            }
            source.bytes
        };
        let response = answer.map_err(transfer::unreachable)?;
        if !response.status().is_success() {
            return Err(transfer::refused(response.status()));
        }
        // The rest was neither sent nor checked.
        if sent != end {
            return Err(Attempt::Retry(failure(
                transfer::STORAGE_UNREACHABLE,
                "storage answered before it had all of the content",
            )));
        }
        Ok(())
    }

    fn shown(&self, action: &str) -> String {
        format!("{action} {}", self.path.display())
    }
}

impl Upload {
    fn new(request: &v1::FileUpload) -> PlatformResult<Self> {
        let malformed = |message: &str| failure(transfer::REQUEST, message);
        let size = request
            .size
            .ok_or_else(|| malformed("the size of the content is missing"))?;
        let sha256 = transfer::sha256(&request.sha256)?;
        let parts = request
            .parts
            .iter()
            .map(Part::new)
            .collect::<PlatformResult<Vec<_>>>()?;
        let covered = parts
            .iter()
            .try_fold(0_u64, |sum, part| sum.checked_add(part.size));
        let empty_part = parts.iter().any(|part| part.size == 0);
        if parts.is_empty() || covered != Some(size) || (empty_part && parts.len() > 1) {
            return Err(malformed("the parts do not cover the content"));
        }
        Ok(Self {
            content: FileContent { size, sha256 },
            parts,
        })
    }
}

impl Part {
    fn new(part: &v1::FileUploadPart) -> PlatformResult<Self> {
        let mut headers = headers(&part.headers)?;
        // Storage requires it, and an empty body would go without.
        headers.insert(CONTENT_LENGTH, part.size.into());
        Ok(Self {
            address: transfer::address(&part.url)?,
            headers,
            size: part.size,
        })
    }
}

fn headers(asked: &HashMap<String, String>) -> PlatformResult<HeaderMap> {
    asked
        .iter()
        .map(|(name, value)| {
            let name = HeaderName::try_from(name).ok()?;
            Some((name, HeaderValue::try_from(value).ok()?))
        })
        .collect::<Option<_>>()
        .ok_or_else(|| failure(transfer::REQUEST, "a header for storage is malformed"))
}

fn changed(path: &std::path::Path) -> PlatformError {
    failure(
        transfer::CHANGED,
        format!("{} changed after it was first read", path.display()),
    )
}

/// The open file on its way out.
struct Source {
    file: File,
    path: PathBuf,
    expected: FileContent,
    hash: Sha256,
    bytes: u64,
    /// The request that may read on. One that was given up can linger.
    attempt: u64,
    failure: Option<PlatformError>,
    transfer: Arc<Transfer>,
}

/// Where a part starts, to send it again from there.
struct Position {
    bytes: u64,
    hash: Sha256,
}

impl Source {
    fn position(&self) -> Position {
        Position {
            bytes: self.bytes,
            hash: self.hash.clone(),
        }
    }

    /// Starts another attempt at the part that begins at `position`.
    fn begin(&mut self, position: &Position) -> PlatformResult<()> {
        self.attempt += 1;
        self.failure = None;
        self.file
            .seek(SeekFrom::Start(position.bytes))
            .map_err(|error| self.unreadable(&error))?;
        self.bytes = position.bytes;
        self.hash = position.hash.clone();
        self.transfer.set_bytes(self.bytes);
        Ok(())
    }

    /// The next `length` bytes. The last ones of the file are only given out if
    /// all of it is the expected content.
    fn next(&mut self, length: usize) -> PlatformResult<Bytes> {
        let mut chunk = vec![0; length];
        self.file.read_exact(&mut chunk).map_err(|error| {
            if error.kind() == ErrorKind::UnexpectedEof {
                changed(&self.path)
            } else {
                self.unreadable(&error)
            }
        })?;
        self.hash.update(&chunk);
        self.bytes += length as u64;
        if self.bytes == self.expected.size {
            self.verify()?;
        }
        self.transfer.set_bytes(self.bytes);
        Ok(chunk.into())
    }

    /// Checks that the file ends here and that its content is the expected one.
    fn verify(&mut self) -> PlatformResult<()> {
        let more = loop {
            match self.file.read(&mut [0]) {
                Err(error) if error.kind() == ErrorKind::Interrupted => {}
                result => break result.map_err(|error| self.unreadable(&error))?,
            }
        };
        if more != 0 || self.hash.clone().finalize()[..] != self.expected.sha256 {
            return Err(changed(&self.path));
        }
        Ok(())
    }

    fn unreadable(&self, error: &std::io::Error) -> PlatformError {
        io_failure(&format!("read {}", self.path.display()), error)
    }
}

fn lock(source: &Mutex<Source>) -> MutexGuard<'_, Source> {
    source.lock().unwrap_or_else(PoisonError::into_inner)
}

/// One part as the body of a request.
struct PartBody {
    source: Arc<Mutex<Source>>,
    attempt: u64,
    left: u64,
}

impl http_body::Body for PartBody {
    type Data = Bytes;
    type Error = std::io::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        _: &mut Context<'_>,
    ) -> Poll<Option<Result<Frame<Bytes>, Self::Error>>> {
        if self.left == 0 {
            return Poll::Ready(None);
        }
        let length = usize::try_from(self.left).map_or(CHUNK, |left| left.min(CHUNK));
        let chunk = {
            let mut source = lock(&self.source);
            if source.attempt != self.attempt {
                return Poll::Ready(Some(Err(std::io::Error::other("given up"))));
            }
            source.next(length).map_err(|error| {
                source.failure = Some(error);
                std::io::Error::other("the file could not be read")
            })
        };
        self.left -= length as u64;
        Poll::Ready(Some(chunk.map(Frame::data)))
    }

    fn is_end_stream(&self) -> bool {
        self.left == 0
    }

    fn size_hint(&self) -> SizeHint {
        SizeHint::with_exact(self.left)
    }
}

#[cfg(test)]
mod tests;
