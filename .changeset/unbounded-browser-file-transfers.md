---
"@opengeni/storage": minor
"@opengeni/contracts": minor
"@opengeni/core": minor
"@opengeni/sdk": minor
"@opengeni/runtime": minor
"@opengeni/browserd": minor
"@opengeni/api-router": minor
"@opengeni/worker-bundle": patch
"@opengeni/browser-extension": patch
---

Files move in and out of browsers and file storage without Opengeni size caps. Only the limits of the systems underneath remain: disk space, the storage backend's largest object, and Chrome's one-megabyte native messaging message.

- Uploading into the person's own Chrome without the extension's file access has no 32 MiB limit. Bytes still go in chunks that fit Chrome's message limit, and the page now decodes them into one reused buffer and keeps the file as Blobs, so page memory stays flat however large the file is. The extension popup shows a "File uploads" section with a button to the extension's settings page when file access is off, since direct access is faster.
- Browser downloads have no 5 GiB per file and 10 GiB per session limits. A download that would fill the disk, or that Chrome stops for lack of space, fails with `download_disk_full`.
- Staging workspace files into a browser for upload has no 5 GB total and no fixed 18-minute limit. A transfer now fails only when it stops moving for two minutes, and the client joins it in bounded waits for as long as it moves. Staged files are deleted once the page that received them is gone. Saving a browser download to storage works the same way.
- An upload action's deadline follows the size of its files instead of always allowing the controller's 20-minute maximum.
- Sandbox file transfers (publishing a sandbox file, importing a file into a sandbox) run as jobs inside the sandbox that a repeated request joins, so no single API request is held open for a multi-gigabyte transfer. A job is an internal retained command of the sandbox: it keeps the sandbox in use while it runs, is never shown as a background command, and an abandoned one is stopped by the existing idle command containment. `POST .../artifacts/publish?respondAsync=true` answers 202 with `type: "sandbox_file_upload"` progress until the receipt is ready; the browser download save route answers 202 with state `importing`, and the recording save route with state `saving`, while they wait on such a job. The SDK follows all three.
- The `browser_download_save` tool no longer blocks for the whole transfer. Each step asks the route to wait only as long as the time left allows (the new `waitMs` query with `respondAsync=true`, at most 90 seconds, and the SDK option of the same name), so the call provably returns by its bound. After about 150 seconds it returns the save's progress with a message to call again with the same arguments, which joins the running save, as `sandbox_file_publish` does. The save route accepts `joinRunning=true` (with `respondAsync=true`) to follow a running save of the same request under another operation id, and the SDK's new `saveBrowserDownloadStep` makes one such bounded step.
- File storage takes files beyond one PUT's limit. `createUpload` plans S3 multipart uploads or Azure Blob blocks above a threshold (1 GiB by default) and `completeUpload` finishes them on the server; GCS keeps one signed PUT up to its 5 TiB maximum. Each upload records whether it was planned in parts, so a single-PUT upload makes no extra storage calls. Planning the same upload again reuses its part upload and signs every part again; parts already sent stay, and a part sent again replaces the earlier copy. Server-side streams use parts only above the backend's single-PUT limit, with fixed buffers, so their memory does not grow with size.
- `POST /v1/files/uploads` accepts `multipart: true` and returns `parts` for large files. Clients that do not send `multipart` get one PUT as before, and a 413 that says to send parts when a file is larger than one PUT. The SDK's `uploadFile` sends parts four at a time and resends a failed part after a randomized, growing pause.
- Browser download saves and sandbox file publishing upload in parts when the browser controller says it can send them; older controllers keep one PUT up to the backend's single-PUT limit. The upload reaper aborts the parts of an expired upload and deletes the object even if the abort fails.
- On AWS, the runtime role also needs `s3:ListMultipartUploadParts` and `s3:AbortMultipartUpload`; the Terraform module grants them, and docs/deployment.md lists them for self-managed buckets.

Changes that API consumers must handle:

- The browser download failure code `download_quota_exceeded` is renamed `download_disk_full`, since the only remaining reason is a full disk. Clients that match on the old code must match the new one.
- `GET /v1/config` reports `fileUploads.maxSizeBytes` as the storage backend's largest object (5 TiB on S3-compatible storage and GCS, about 190 TiB on Azure Blob) instead of 5 GB. Files above the backend's single-PUT limit (5 GB on S3, 5000 MiB on Azure) must be uploaded with `multipart: true`.
- `browser_download_save` may now return a progress result (optional `state`, `operationId`, `downloadId`, optional `transferredBytes` and `sizeBytes`, and `message`) instead of the receipt; Code Mode and other tool callers that read `destinationPath` or `fileId` must check for `state` first.

During a rolling deploy, while replicas of the old and new versions both serve. The old version has no transfer jobs: it publishes a sandbox file and imports a browser download synchronously inside one request.

- Old replicas publish sandbox files with one PUT up to 5 GB and refuse larger files. A publish that lands on an old replica uploads the whole file again from the start under the same object key; the result is the same bytes.
- An upload planned in parts by a new replica cannot be completed by an old one; the next request on a new replica completes it.
- The old save route ignores `waitMs` and `joinRunning`. It imports synchronously, holding the request for the whole import, so a `browser_download_save` step that lands on an old replica can outlast the tool's bound, and a step that follows a running save under a new operation id starts a fresh save there instead of joining it.
- The old import writes its own temporary file (`.opengeni-download-<operation>-<frame>.tmp`) and commits it from the API, while a new replica's job writes `.opengeni-download-<operation>.tmp` and commits inside the job. If both run for the same save, the destination checks let only one write the file, and the other fails as if something else had created the destination.
- Old replicas and workers do not read the new `purpose` column. On Connected Machines and compute sandboxes they may list an internal transfer job as a background command, and an old worker may report its end like one and wake the session. Old workers also do not run a settled job's cleanup, so its job directory and any partial import file stay until a new replica's next launch or settle on that sandbox removes them.
- Migration 2073 adds `purpose` to retained processes and background commands, `internal_output_tail` to background commands, `transfer_partial_path` to retained processes, and the upload plan columns; old replicas ignore them.
