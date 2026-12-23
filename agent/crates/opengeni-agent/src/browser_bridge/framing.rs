//! Length-prefixed JSON frames, and the authority file both ends read.

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::{rngs::OsRng, RngCore as _};
use serde::Deserialize;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

use super::messages::BridgeAuthority;
#[cfg(test)]
use super::MAX_RESPONSE_MESSAGE_BYTES;
use super::{BrowserBridgeError, AUTHORITY_FILE, NATIVE_HOST_NAME};

pub(super) async fn read_json_frame<R, T>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<T, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
    T: for<'de> Deserialize<'de>,
{
    let bytes = read_native_frame_bounded(reader, max_bytes)
        .await?
        .ok_or_else(|| {
            BrowserBridgeError::Protocol("native host closed before auth".to_string())
        })?;
    Ok(serde_json::from_slice(&bytes)?)
}

#[cfg(test)]
pub(super) async fn read_native_frame<R>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
{
    read_native_frame_bounded(reader, MAX_RESPONSE_MESSAGE_BYTES).await
}

pub(super) async fn read_native_frame_bounded<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: AsyncRead + Unpin,
{
    let mut header = [0_u8; 4];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(error) => return Err(error.into()),
    }
    let length = u32::from_ne_bytes(header) as usize;
    if length == 0 || length > max_bytes {
        return Err(BrowserBridgeError::Protocol(format!(
            "native message length {length} is invalid"
        )));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes).await?;
    Ok(Some(bytes))
}

#[cfg(test)]
pub(super) async fn write_native_frame<W>(
    writer: &mut W,
    bytes: &[u8],
) -> Result<(), BrowserBridgeError>
where
    W: AsyncWrite + Unpin,
{
    write_native_frame_bounded(writer, bytes, MAX_RESPONSE_MESSAGE_BYTES).await
}

pub(super) async fn write_native_frame_bounded<W>(
    writer: &mut W,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), BrowserBridgeError>
where
    W: AsyncWrite + Unpin,
{
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(BrowserBridgeError::Protocol(
            "outbound native message length is invalid".to_string(),
        ));
    }
    let length = u32::try_from(bytes.len())
        .map_err(|_| BrowserBridgeError::Protocol("native message is too large".to_string()))?;
    writer.write_all(&length.to_ne_bytes()).await?;
    writer.write_all(bytes).await?;
    writer.flush().await?;
    Ok(())
}

#[cfg(test)]
pub(super) fn read_native_frame_sync<R>(
    reader: &mut R,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: std::io::Read,
{
    read_native_frame_sync_bounded(reader, MAX_RESPONSE_MESSAGE_BYTES)
}

pub(super) fn read_native_frame_sync_bounded<R>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<Vec<u8>>, BrowserBridgeError>
where
    R: std::io::Read,
{
    let mut header = [0_u8; 4];
    let mut read = 0;
    while read < header.len() {
        let count = reader.read(&mut header[read..])?;
        if count == 0 {
            if read == 0 {
                return Ok(None);
            }
            return Err(BrowserBridgeError::Protocol(
                "native message ended inside its length header".to_string(),
            ));
        }
        read += count;
    }
    let length = u32::from_ne_bytes(header) as usize;
    if length == 0 || length > max_bytes {
        return Err(BrowserBridgeError::Protocol(format!(
            "native message length {length} is invalid"
        )));
    }
    let mut bytes = vec![0; length];
    reader.read_exact(&mut bytes)?;
    Ok(Some(bytes))
}

#[cfg(test)]
pub(super) fn write_native_frame_sync<W>(
    writer: &mut W,
    bytes: &[u8],
) -> Result<(), BrowserBridgeError>
where
    W: std::io::Write,
{
    write_native_frame_sync_bounded(writer, bytes, MAX_RESPONSE_MESSAGE_BYTES)
}

pub(super) fn write_native_frame_sync_bounded<W>(
    writer: &mut W,
    bytes: &[u8],
    max_bytes: usize,
) -> Result<(), BrowserBridgeError>
where
    W: std::io::Write,
{
    if bytes.is_empty() || bytes.len() > max_bytes {
        return Err(BrowserBridgeError::Protocol(
            "outbound native message length is invalid".to_string(),
        ));
    }
    let length = u32::try_from(bytes.len())
        .map_err(|_| BrowserBridgeError::Protocol("native message is too large".to_string()))?;
    writer.write_all(&length.to_ne_bytes())?;
    writer.write_all(bytes)?;
    writer.flush()?;
    Ok(())
}

pub(super) fn random_opaque(bytes: usize) -> String {
    let mut value = vec![0_u8; bytes];
    OsRng.fill_bytes(&mut value);
    URL_SAFE_NO_PAD.encode(value)
}

pub(super) fn authority_path(config_dir: &Path) -> PathBuf {
    config_dir.join(AUTHORITY_FILE)
}

pub(super) fn write_authority(
    config_dir: &Path,
    authority: &BridgeAuthority,
) -> Result<PathBuf, BrowserBridgeError> {
    std::fs::create_dir_all(config_dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::set_permissions(config_dir, std::fs::Permissions::from_mode(0o700))?;
    }
    let destination = authority_path(config_dir);
    let temporary = config_dir.join(format!(".{AUTHORITY_FILE}.{}.tmp", random_opaque(8)));
    let body = serde_json::to_vec(authority)?;
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(&body)?;
    file.sync_all()?;
    #[cfg(windows)]
    if destination.exists() {
        std::fs::remove_file(&destination)?;
    }
    std::fs::rename(&temporary, &destination)?;
    Ok(destination)
}

pub(super) fn write_public_atomic(
    destination: &Path,
    body: &[u8],
) -> Result<(), BrowserBridgeError> {
    let parent = destination.parent().ok_or_else(|| {
        BrowserBridgeError::Protocol("native-host manifest has no parent directory".to_string())
    })?;
    let temporary = parent.join(format!(".{NATIVE_HOST_NAME}.{}.tmp", random_opaque(8)));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o644);
    }
    let mut file = options.open(&temporary)?;
    let result = file.write_all(body).and_then(|()| file.sync_all());
    drop(file);
    let result = result.and_then(|()| std::fs::rename(&temporary, destination));
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result.map_err(Into::into)
}

pub(super) fn read_authority(path: &Path) -> Result<BridgeAuthority, BrowserBridgeError> {
    Ok(serde_json::from_slice(&std::fs::read(path)?)?)
}
