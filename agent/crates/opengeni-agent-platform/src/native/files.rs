//! Reading, writing and listing files.

use crate::error::{PlatformError, PlatformResult};
use opengeni_agent_proto::v1;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use tokio::io::AsyncWriteExt;

pub(super) async fn fs_read_at(
    path: PathBuf,
    offset: u64,
    length: u64,
) -> PlatformResult<v1::FsReadResponse> {
    let (content, total_size) = crate::spawn_blocking_reserved(move || {
        use std::io::{copy, sink, Read};

        let read = || -> std::io::Result<(Vec<u8>, u64)> {
            let mut file = std::fs::File::open(&path)?;
            // Drain unrequested bytes without retaining them. Metadata is
            // not the byte count for procfs/sysfs and other virtual files;
            // keep the existing actual-stream total_size contract.
            let skipped = copy(&mut file.by_ref().take(offset), &mut sink())?;
            let mut content = Vec::new();
            let selected = if length == 0 {
                file.read_to_end(&mut content)?
            } else {
                file.by_ref().take(length).read_to_end(&mut content)?
            };
            let remaining = copy(&mut file, &mut sink())?;
            Ok((content, skipped + selected as u64 + remaining))
        };
        read().map_err(|e| PlatformError::from_io(&format!("read {}", path.display()), &e))
    })
    .await
    .map_err(|e| PlatformError::os(format!("file read task failed: {e}")))??;

    Ok(v1::FsReadResponse {
        content: prost::bytes::Bytes::from(content),
        total_size,
    })
}

pub(super) async fn fs_write_at(
    path: PathBuf,
    req: v1::FsWriteRequest,
) -> PlatformResult<v1::FsWriteResponse> {
    if req.create_parents {
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await.map_err(|e| {
                PlatformError::from_io(&format!("mkdir -p {}", parent.display()), &e)
            })?;
        }
    }

    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create(true);
    if req.append {
        opts.append(true);
    } else {
        opts.truncate(true);
    }
    apply_mode(&mut opts, req.mode);

    let mut file = opts
        .open(&path)
        .await
        .map_err(|e| PlatformError::from_io(&format!("open {}", path.display()), &e))?;
    file.write_all(&req.content)
        .await
        .map_err(|e| PlatformError::from_io(&format!("write {}", path.display()), &e))?;
    file.flush()
        .await
        .map_err(|e| PlatformError::from_io(&format!("flush {}", path.display()), &e))?;

    Ok(v1::FsWriteResponse {
        bytes_written: req.content.len() as u64,
    })
}

pub(super) async fn fs_mkdir_at(
    path: PathBuf,
    parents: bool,
    mode: u32,
) -> PlatformResult<v1::FsMkdirResponse> {
    let result = if parents {
        tokio::fs::create_dir_all(&path).await
    } else {
        tokio::fs::create_dir(&path).await
    };
    result.map_err(|e| PlatformError::from_io(&format!("mkdir {}", path.display()), &e))?;
    set_mode(&path, mode).await?;
    Ok(v1::FsMkdirResponse {})
}

pub(super) async fn fs_move_at(
    from: PathBuf,
    to: PathBuf,
    overwrite: bool,
) -> PlatformResult<v1::FsMoveResponse> {
    if !overwrite && tokio::fs::try_exists(&to).await.unwrap_or(false) {
        return Err(PlatformError::Os {
            message: format!("move: destination exists: {}", to.display()),
            detail: BTreeMap::new(),
        });
    }
    tokio::fs::rename(&from, &to).await.map_err(|e| {
        PlatformError::from_io(&format!("move {} -> {}", from.display(), to.display()), &e)
    })?;
    Ok(v1::FsMoveResponse {})
}

pub(super) async fn fs_stat_at(
    path: PathBuf,
    requested: String,
) -> PlatformResult<v1::FsStatResponse> {
    match tokio::fs::symlink_metadata(&path).await {
        Ok(meta) => {
            let name = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_default();
            Ok(v1::FsStatResponse {
                exists: true,
                entry: Some(metadata_to_entry(&name, &requested, &meta)),
            })
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(v1::FsStatResponse {
            exists: false,
            entry: None,
        }),
        Err(e) => Err(PlatformError::from_io(
            &format!("stat {}", path.display()),
            &e,
        )),
    }
}

pub(super) async fn fs_remove_at(
    path: PathBuf,
    recursive: bool,
) -> PlatformResult<v1::FsRemoveResponse> {
    let meta = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|e| PlatformError::from_io(&format!("stat {}", path.display()), &e))?;
    let result = if meta.is_dir() {
        if recursive {
            tokio::fs::remove_dir_all(&path).await
        } else {
            tokio::fs::remove_dir(&path).await
        }
    } else {
        tokio::fs::remove_file(&path).await
    };
    result.map_err(|e| PlatformError::from_io(&format!("remove {}", path.display()), &e))?;
    Ok(v1::FsRemoveResponse {})
}

/// Recursively (or shallowly) lists a directory into `entries`, with each
/// entry's `path` relative to `root`.
///
/// A listing is not atomic: another process may remove an entry after the
/// directory read returned its name (Git's short-lived `.gitconfig.lock`, a
/// build's temp file). Such an entry no longer exists, so it is left out, as
/// is a subdirectory removed before or while it is read. Only the directory
/// the caller asked for (`root`) reports its own absence as not found.
///
/// On Windows an entry's metadata comes with the directory read, so a removed
/// file cannot fail the listing; a subdirectory still being deleted, though,
/// cannot be opened and reports access denied, which stays an error because
/// it cannot be told apart from a real permission problem.
///
/// Some targets (musl) stat an entry by its full path rather than through the
/// open directory, so a directory renamed or removed mid-listing makes every
/// later entry look removed. When anything was left out, the directory itself
/// is checked again: if it is gone, `root` reports not found and a nested
/// directory is left out whole, its own entry included, rather than listed
/// partly or empty. A directory replaced by a file is treated the same way,
/// except that `root` then reports that it is no longer a directory.
pub(super) fn list_dir<'a>(
    root: &'a Path,
    dir: &'a Path,
    recursive: bool,
    entries: &'a mut Vec<v1::FsEntry>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = PlatformResult<Listed>> + Send + 'a>> {
    Box::pin(async move {
        let nested = dir != root;
        let start = entries.len();
        let mut left_out = false;
        let mut rd = match tokio::fs::read_dir(dir).await {
            Ok(rd) => rd,
            Err(e) if nested && (is_not_found(&e) || is_not_a_directory(&e)) => {
                return Ok(Listed::Gone)
            }
            Err(e) => {
                return Err(PlatformError::from_io(
                    &format!("readdir {}", dir.display()),
                    &e,
                ))
            }
        };
        loop {
            let de = match rd.next_entry().await {
                Ok(Some(de)) => de,
                Ok(None) => break,
                Err(e) if nested && is_not_found(&e) => {
                    left_out = true;
                    break;
                }
                Err(e) => {
                    return Err(PlatformError::from_io(
                        &format!("readdir {}", dir.display()),
                        &e,
                    ))
                }
            };
            let full = de.path();
            let meta = match de.metadata().await {
                Ok(meta) => meta,
                // Not a directory: the directory being listed was replaced by
                // a file, so this entry is gone too (musl stats by path).
                Err(e) if is_not_found(&e) || is_not_a_directory(&e) => {
                    left_out = true;
                    continue;
                }
                Err(e) => {
                    return Err(PlatformError::from_io(
                        &format!("stat {}", full.display()),
                        &e,
                    ))
                }
            };
            let rel = full
                .strip_prefix(root)
                .unwrap_or(&full)
                .to_string_lossy()
                .into_owned();
            let name = de.file_name().to_string_lossy().into_owned();
            let at = entries.len();
            entries.push(metadata_to_entry(&name, &rel, &meta));
            if recursive && meta.is_dir() {
                match list_dir(root, &full, recursive, entries).await? {
                    Listed::Complete => {}
                    Listed::LeftOut => left_out = true,
                    Listed::Gone => {
                        entries.truncate(at);
                        left_out = true;
                    }
                }
            }
        }
        if !left_out {
            return Ok(Listed::Complete);
        }
        // A nested directory was entered as a real directory, never through a
        // symlink; the listed directory itself may be reached through one.
        let now = if nested {
            tokio::fs::symlink_metadata(dir).await
        } else {
            tokio::fs::metadata(dir).await
        };
        let gone = match now {
            Err(e) if is_not_found(&e) => e,
            Ok(meta) if !meta.is_dir() => {
                std::io::Error::other(format!("{} is no longer a directory", dir.display()))
            }
            _ => return Ok(Listed::LeftOut),
        };
        if !nested {
            return Err(PlatformError::from_io(
                &format!("readdir {}", dir.display()),
                &gone,
            ));
        }
        entries.truncate(start);
        Ok(Listed::Gone)
    })
}

/// What [`list_dir`] found while listing one directory.
pub(super) enum Listed {
    /// Every entry it read was listed.
    Complete,
    /// It left out entries that vanished; the directory itself is still there.
    LeftOut,
    /// The nested directory is gone (or no longer a directory) and none of
    /// its entries were listed.
    Gone,
}

pub(super) fn is_not_found(e: &std::io::Error) -> bool {
    e.kind() == std::io::ErrorKind::NotFound
}

/// `ErrorKind::NotADirectory` needs Rust 1.83; the agent supports 1.82.
pub(super) fn is_not_a_directory(e: &std::io::Error) -> bool {
    #[cfg(unix)]
    {
        e.raw_os_error() == Some(nix::errno::Errno::ENOTDIR as i32)
    }
    #[cfg(not(unix))]
    {
        let _ = e;
        false
    }
}

/// Converts filesystem metadata into a wire [`v1::FsEntry`].
pub(super) fn metadata_to_entry(
    name: &str,
    rel_path: &str,
    meta: &std::fs::Metadata,
) -> v1::FsEntry {
    let kind = if meta.file_type().is_symlink() {
        v1::FsEntryKind::Symlink
    } else if meta.is_dir() {
        v1::FsEntryKind::Directory
    } else {
        v1::FsEntryKind::File
    };
    let modified_ms = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX));

    v1::FsEntry {
        name: name.to_string(),
        path: rel_path.to_string(),
        kind: kind as i32,
        size: meta.len(),
        modified_ms,
        mode: file_mode(meta),
    }
}

#[cfg(unix)]
pub(super) fn file_mode(meta: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    meta.permissions().mode()
}

#[cfg(not(unix))]
pub(super) fn file_mode(_meta: &std::fs::Metadata) -> u32 {
    0
}

#[cfg(unix)]
pub(super) fn apply_mode(opts: &mut tokio::fs::OpenOptions, mode: u32) {
    // `tokio::fs::OpenOptions` exposes `mode` as an inherent method on unix, so no
    // `OpenOptionsExt` import is needed (unlike `std::fs::OpenOptions`).
    if mode != 0 {
        opts.mode(mode);
    }
}

#[cfg(not(unix))]
pub(super) fn apply_mode(_opts: &mut tokio::fs::OpenOptions, _mode: u32) {
    // POSIX modes are a no-op on non-unix targets.
}

#[cfg(unix)]
pub(super) async fn set_mode(path: &Path, mode: u32) -> PlatformResult<()> {
    use std::os::unix::fs::PermissionsExt;
    if mode == 0 {
        return Ok(());
    }
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .await
        .map_err(|e| PlatformError::from_io(&format!("chmod {}", path.display()), &e))
}

#[cfg(not(unix))]
pub(super) async fn set_mode(_path: &Path, _mode: u32) -> PlatformResult<()> {
    Ok(())
}
