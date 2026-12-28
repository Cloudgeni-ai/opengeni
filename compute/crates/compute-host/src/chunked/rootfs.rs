//! Sandbox images in the store: root file systems built from OCI images.
//!
//! An image is known by its id, the BLAKE3 digest of its file. It is stored
//! like any disk, as content-named chunks and a manifest, and a pointer
//! named [`rootfs_pointer`] holds a stored copy with only that disk, which
//! keeps it from sweeps (a sweep already reads such a copy). Like an
//! archive, a store begins its pointer before it stores anything and
//! publishes only if no sweep took stock meanwhile; otherwise it starts
//! again, finding what it stored, which it carries into each new hour
//! meanwhile. An image belongs to no host: every store of it uses the same
//! [`IMAGE_STAMP`], so the second store of an image finds it done and
//! uploads nothing. An image built over another (ADR 40) names what that
//! one's stored copy holds at the same offsets, as an archive names its
//! earlier copy, so only the chunks that changed are uploaded. A fetch
//! checks every chunk, then the whole file against the id.

use std::fs::File;
use std::path::Path;
use std::sync::Arc;

use compute_engine::{CancellationToken, EngineError, ErrorKind};
use compute_storage::Error as StorageError;
use compute_storage::manifest::ExtentSource;
use compute_storage::store::{Begun, Held};

use super::files::{Earlier, Known, reusable};
use super::{Chunked, Head, OwnerEpoch, Stamp, copy_version, parse_head, storage_error};
use crate::protocol::ImageId;
use crate::store::ImageSize;

/// The stamp every image pointer is published under. Images are named by
/// their content and never change, so no owner fences them: one stamp
/// lets a store tell a stored image (done) from one still in flight
/// (the empty pointer under number 0, which it may publish over).
const IMAGE_STAMP: Stamp = Stamp {
    epoch: OwnerEpoch::FIRST,
    save: 1,
};

/// The pointer that keeps the image `image`.
#[must_use]
pub fn rootfs_pointer(image: ImageId) -> String {
    image.pointer()
}

/// The id of the file at `path`: the BLAKE3 digest of its bytes.
pub async fn file_id(path: &Path) -> Result<ImageId, EngineError> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut hasher = blake3::Hasher::new();
        hasher.update_reader(std::io::BufReader::with_capacity(
            1 << 20,
            File::open(&path)?,
        ))?;
        Ok(ImageId(*hasher.finalize().as_bytes()))
    })
    .await
    .map_err(|error| EngineError::caused_by(ErrorKind::Fatal, "hash image", error))?
    .map_err(|error: std::io::Error| EngineError::io("hash image", error))
}

/// Stores refused because a sweep took stock meanwhile, before giving up.
const TRIES: u32 = 3;

impl Chunked {
    /// Stores the image at `path` and returns its id. With `over`, the
    /// image it was built over, the chunks of `over`'s stored copy that
    /// match at the same offset are named rather than uploaded again.
    pub async fn put_rootfs(
        &self,
        path: &Path,
        over: Option<ImageId>,
    ) -> Result<ImageId, EngineError> {
        let held = Arc::new(Held::new());
        let holding = self.holding(&held);
        self.chunks
            .keeping(&held, holding.store_rootfs(path, over))
            .await
            .0
    }

    async fn store_rootfs(
        &self,
        path: &Path,
        over: Option<ImageId>,
    ) -> Result<ImageId, EngineError> {
        const OP: &str = "store image";
        let digest = file_id(path).await?;
        for _ in 0..TRIES {
            let publication = match self
                .chunks
                .begin(&rootfs_pointer(digest), IMAGE_STAMP)
                .await
                .map_err(|error| storage_error(OP, error))?
            {
                Begun::Publish(publication) => publication,
                // Stored already, by this host or another.
                Begun::Stored(_) => return Ok(digest),
                Begun::Outdated | Begun::Deleted => {
                    return Err(EngineError::new(
                        ErrorKind::Fatal,
                        OP,
                        "the image pointer is not one this store writes",
                    ));
                }
            };
            // Read after the pointer was begun, so a sweep's fence covers
            // what it names, as for an archive's earlier copy.
            let earlier = match over.filter(|over| *over != digest) {
                Some(over) => self.image_over(over).await,
                None => Earlier::new(),
            };
            let packing = self.chunks.writes_packs();
            let disk = self
                .put_file(
                    path,
                    File::open(path),
                    earlier,
                    Known::Nothing,
                    packing,
                    &CancellationToken::new(),
                )
                .await?
                .ok_or_else(|| EngineError::new(ErrorKind::Fatal, OP, "not stored"))?;
            let head = Head {
                version: copy_version(packing),
                disk,
                memory: None,
                profile: None,
                pack: None,
            };
            let bytes = serde_json::to_vec(&head)
                .map_err(|error| EngineError::caused_by(ErrorKind::Fatal, OP, error))?;
            match self.chunks.publish(publication, bytes).await {
                Ok(()) => return Ok(digest),
                Err(StorageError::Superseded) => {
                    tracing::info!(%digest, "a sweep took stock while the image was stored; storing again");
                }
                Err(error) => return Err(storage_error(OP, error)),
            }
        }
        Err(storage_error(OP, StorageError::Superseded))
    }

    /// What an image built over `over` may reuse of its stored copy, by
    /// offset. Not confirmed: the store is asked about each object before
    /// it is named, and what it lacks is uploaded. Nothing if the store no
    /// longer holds `over`.
    async fn image_over(&self, over: ImageId) -> Earlier {
        match self.rootfs_head("store image", over).await {
            Ok(Some(head)) => reusable(self.earlier(Some(&head.disk)).await, false, None),
            Ok(None) => Earlier::new(),
            Err(error) => {
                tracing::debug!(%over, %error, "the image built over is unreadable; storing everything");
                Earlier::new()
            }
        }
    }

    /// The head of the stored image `image`, if the store holds it.
    async fn rootfs_head(
        &self,
        op: &'static str,
        image: ImageId,
    ) -> Result<Option<Head>, EngineError> {
        let Some(pointer) = self
            .chunks
            .get_pointer(&rootfs_pointer(image))
            .await
            .map_err(|error| storage_error(op, error))?
            .filter(|pointer| !pointer.is_empty())
        else {
            return Ok(None);
        };
        parse_head(op, &pointer).map(Some)
    }

    /// How large the stored image `image`'s file is, if the store holds
    /// it: a fetch writes every range its manifest does not call zero, and
    /// leaves the others holes.
    pub async fn rootfs_size(&self, image: ImageId) -> Result<Option<ImageSize>, EngineError> {
        const OP: &str = "image size";
        let Some(head) = self.rootfs_head(OP, image).await? else {
            return Ok(None);
        };
        let manifest = self
            .chunks
            .get_manifest(&head.disk)
            .await
            .map_err(|error| storage_error(OP, error))?;
        let written = manifest
            .extents
            .iter()
            .filter(|extent| extent.source != ExtentSource::Zero)
            .map(|extent| extent.offset..extent.offset.saturating_add(extent.length));
        Ok(Some(ImageSize::of(manifest.disk_len, written)))
    }

    /// Writes the stored image `image` to `path`. False if the store does
    /// not hold it.
    pub(super) async fn get_rootfs(
        &self,
        image: ImageId,
        path: &Path,
        seed: Option<&super::Seed>,
    ) -> Result<bool, EngineError> {
        const OP: &str = "fetch image";
        let Some(head) = self.rootfs_head(OP, image).await? else {
            return Ok(false);
        };
        self.get_file(&head.disk, path, seed).await?;
        let fetched = file_id(path).await?;
        if fetched != image {
            let _ = std::fs::remove_file(path);
            return Err(EngineError::new(
                ErrorKind::Fatal,
                OP,
                format!("image {image} arrived as {fetched}"),
            ));
        }
        Ok(true)
    }
}
