---
"@opengeni/contracts": patch
"@opengeni/storage": patch
"@opengeni/runtime": patch
"@opengeni/db": patch
"@opengeni/worker-bundle": patch
---

A drain, drain retry or warm checkpoint of a box whose workspace has not changed since its last saved archive no longer downloads that whole archive from object storage to re-verify it. The archive locator now records the provider version that its upload readback verified (`versionTokenSha256` on `WorkspaceArchiveObjectRef`). When the box's in-place tar hash matches, one HEAD that shows the same version and size proves the stored object. Older locators are read and hashed once without a local copy, then record their version. `uploadWorkspaceArchiveSpool` returns the verified version, and the new `verifyStoredWorkspaceArchiveObject` proves a stored object. An unchanged capture is now a `StoredWorkspaceArchive` (`kind: "stored_object"`) in `VerifiedWorkspaceArchivePayload`, and `VerifiedHostWorkspaceArchive` loses its `revalidated` field. New metrics count archive bytes moved per storage backend and purpose (`opengeni_workspace_archive_object_bytes_total`) and the bytes each drain or checkpoint capture moved (`opengeni_workspace_capture_transfer_bytes`).
