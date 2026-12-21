# @opengeni/runtime

## 6.61.1

### Patch Changes

- @opengeni/agent-proto@6.61.1
- @opengeni/antigravity-subscription@6.61.1
- @opengeni/capabilities@6.61.1
- @opengeni/codemode@6.61.1
- @opengeni/codex@6.61.1
- @opengeni/config@6.61.1
- @opengeni/contracts@6.61.1
- @opengeni/decisions@6.61.1
- @opengeni/interaction@6.61.1
- @opengeni/jev@6.61.1
- @opengeni/network@6.61.1
- @opengeni/observability@6.61.1
- @opengeni/sdk@6.61.1
- @opengeni/tool-gateway@6.61.1
- @opengeni/vaults@6.61.1
- @opengeni/xai-subscription@6.61.1

## 6.61.0

### Minor Changes

- b6c33b5: App collections and an app's SQL database now declare an `audience`: `app` (everyone the app reaches) or `members` (only signed-in, live members of the app's workspace). A target whose audience was never set (every existing one, and one created by a client that sends none) reads as `app` and is left out of `audience` in responses. Data from the workspace's shared accounts, written by a shared app sync or by server code with tools or secrets, can be written only into `members` targets, checked in the write's own transaction (`audience_too_broad`). Clients that never set an audience keep working: a shared sync's first run makes a target never set `members` (under its row lock, right before its first page is stored), as the previous release restricted a shared sync's target, so creating, retargeting and running shared syncs need no audience. Saving a sync narrows nothing, so a failed save or a sync the scheduler refuses leaves its target as it was; a target set to `app` explicitly (by a manager, a package or the API) is refused, never narrowed. A `members` target widens to `app` only while it holds no data (`audience_locked`). The audience is an additional limit: the stored tool data marks in `site_tool_data_sources` and their reader rule (members who may use the connector, `secrets:use` for vault data) still apply to every read, so no one sees more than before. Migration 2088 sets `members` on every target the previous release had marked or a live shared sync fills. See "Data from shared accounts" in docs/app-server-code.md.

  - New first-party tool `app_data_set_audience` (`target`: `sql` or `collection:<name>`, `audience`) changes only a target's audience, under that target's own row lock, so a concurrent edit of its other settings is never overwritten; it never turns the SQL database on or creates it. `app_data_define_collection` and `app_sql_enable` keep their inputs. Over HTTP, `SiteDataCollectionDefinitionRequest` takes an optional `audience`, and `SiteSqlSettingsRequest` takes an optional `audience` beside `enabled`, which stays required; an omitted `audience` keeps the current one, and a settings change sets both together or not at all, including when it creates the database. Collection and Site SQL describe responses report the audience when one was set (absent, from a target never set or an older server, means `app`).
  - App packages export each audience that was set. A package from before audiences installs or upgrades with `members` on each target it fills with shared-account data (a shared sync of a connected tool, or server code with tools or secrets), so its syncs install as before; an audience a package states is set as stated (a stated `app` is explicit, so a shared sync into it is not installed). Limiting an existing target in an upgrade is a destructive change.
  - App server code runs on the app's own principal `server:<appId>`, owned by the workspace. Each version's code (by digest) is granted to it once, by the person who made the version current under the same checks a publish makes (`app_server_grants`); a granted version keeps running when that person leaves. The tool gateway sees the principal as a workspace service, so it reaches only accounts shared with the whole workspace.
  - A data sync of the app's own server code stores the code's answer as the code's own writes: into a `members` target when the version that ran has tools or vault secrets, otherwise into any target the sync may write; migration 2088 also sets `members` on a live server-code sync's target when the app's current code has tools or secrets.
  - The publication readiness warning `site_data_members_only` names `members` targets that hold no connector data; `tool_data_members_only` still names those that do.
  - Rolling deploy: run migration 2088, then roll the API. Older and newer API pods coexist: triggers keep a marker row for each `members` target, which older pods read as vault data (members who may use secrets: stricter, never looser), and a mark an older pod writes makes its target `members`. No secret or configuration changes.
  - `@opengeni/react` labels `app_data_set_audience` steps in the timeline, lists a database audience change in an app package upgrade plan (`plan.sqlAudience.current` is null while none was chosen), and, going back to a saved state that leaves nothing to restore (its audiences are kept) and has no conflict or destructive entry, offers an explicit **Move past it** so going back again reaches the one before, and shows "Version 1.0.0 → without a number" when going back takes a package version away; `@opengeni/runtime`'s bundled sites references describe audiences and shared syncs, with a prompt changelog entry.
  - Widening a `members` target changes only its audience: the target's stored tool data sources (marks, live shared syncs and deleted ones until a reset) still restrict reads to members who may use the connector; a manager resets the data to clear them.
  - `AppPackageUpgradeRequest` takes an optional `skipPrevious` (a saved state id, instead of `package` or `previous`): it moves past a saved state that would change nothing now, rechecked on the server, and only marks it gone back to; it never applies it, and is refused (409) when going back to it would change the app. Older servers refuse it (422).

- e78588c: OpenAI-compatible endpoints (workspace and organization) take two optional request options: `authHeader` (`authorization_bearer`, the default, or `api_key_header` to send the key as `api-key`) and `apiVersion` (a validated `api-version` query parameter on every request). Both are additive; an endpoint without them behaves as before. Migration 2080 adds the two nullable organization endpoint columns.

  The Azure OpenAI connection accepts the resource endpoints Azure AI Foundry shows (`RESOURCE.cognitiveservices.azure.com`, `RESOURCE.services.ai.azure.com`, optionally with a project path) and stores them as the resource's v1 endpoint. A Foundry inference base URL ending in `/models` keeps that path.

  Organization Azure OpenAI accounts can sign in with the host's managed identity: `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (user-assigned through `AZURE_CLIENT_ID`, system-assigned otherwise). There is no fallback to another credential, and startup refuses the setting without `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`. `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` limits the deployment's identity to named Azure OpenAI resources, checked on save and on every request. A managed identity endpoint that refuses the identity (400, 401 or 403, such as a wrong `AZURE_CLIENT_ID`; a 404 stays temporary because the instance metadata service answers 404 while it updates) is now a non-retryable rejection: setup answers 422 and runs fail as unavailable instead of being retried.

### Patch Changes

- 2b3ea24: Update the Codex client to 0.179.0 and let GPT-6.3 Astra on a Codex subscription hear requested excerpts of recorded calls and dictations. This does not change the live voice model or recording settings.
- 6058c5a: Desktop control runs on CUA Driver 0.81.1 on macOS, Linux and Windows. The worker is built from upstream `cua-driver-rs-v0.81.1` merged with the fork's own changes, the SDK is `@trycua/cua-driver` 0.81.1, and the three platform tool catalogs are regenerated from that worker. A Linux host missing `libXtst.so.6`, which the 0.81 SDK now needs, is told to install `libxtst6`.

  A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it: its name offers `select` when its nearest listed ancestor is the column's list, and the driver selects it through that list only for a click on the item, reporting it done only when the list's selected children show it. After a press that failed, only the pressed item itself can be selected, never the row around a button, and when the nearest list refuses an item nothing further up is selected instead. macOS window listings keep floating panels (inspectors, palettes) beside normal windows and modal panels, and a press whose window closes counts as done only when the press reached the app.

  The screen-sharing indicator macOS attaches to a captured app's window is no longer a computer target or the front window; native `list_windows` calls still return it.

  CUA can confirm a written value by the field reading it back while reporting that the app did not take it (`committed: "not_committed"`) or that nothing else shows it did (`"unproven"`, as for every value written into web content). A `set_value` CUA reports so now ends with its outcome unknown and an error saying the app did not keep the value, or that nothing shows it did, with the reading taken after it (of the window it opened, if any), so its receipt keeps that for good: a retried or replayed batch, a lost reply or a restarted controller never reads such a write as done and runs on to submit it. A batch run as one operation sends each action that sets a value before the next action, pausing without reading the window (so later steps keep their tokens), and stops at the first such write: that action's outcome is unknown, the actions before it completed and none after it ran, whether a press, another fill or nothing follows. When it is the batch's last action, the reading after the batch is checked first, so a field that does not show the value says so. Typed text CUA reports so still completes, since many fields take typed text only when the edit ends with Tab or Return: the computer action receipt has an optional `valueCommit` for it (returned to callers that pass `receiptValueCommit=1`), and the model is told to check what the app shows before typing it again.

- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
- Updated dependencies [9409a8e]
- Updated dependencies [c82720a]
  - @opengeni/contracts@6.61.0
  - @opengeni/sdk@6.61.0
  - @opengeni/config@6.61.0
  - @opengeni/network@6.61.0
  - @opengeni/codex@6.61.0
  - @opengeni/interaction@6.61.0
  - @opengeni/capabilities@6.61.0
  - @opengeni/codemode@6.61.0
  - @opengeni/decisions@6.61.0
  - @opengeni/observability@6.61.0
  - @opengeni/tool-gateway@6.61.0
  - @opengeni/vaults@6.61.0
  - @opengeni/xai-subscription@6.61.0
  - @opengeni/jev@6.61.0
  - @opengeni/agent-proto@6.61.0
  - @opengeni/antigravity-subscription@6.61.0

## 6.60.0

### Minor Changes

- 2d6cc67: Add organization instructions: one versioned instruction text that organization owners and admins set for every agent in every workspace of the organization. It is composed after the platform core prompt and before each workspace's own instructions, frozen per accepted turn like workspace governance, and given its own allowance on top of the composed governance size limit. New `GET`/`PUT /v1/organizations/:organizationId/instruction-policy`, `GET .../revisions/:revisionId` and `POST .../rollback` routes with matching SDK methods; agents can read it but never change it, and PostgreSQL refuses a write by anyone but the organization's owners and admins. Saves and rollbacks stay off until `OPENGENI_ORGANIZATION_INSTRUCTIONS_ENABLED=true`, which an operator sets once every turn worker composes organization instructions.
- 7686dd4: Files move in and out of browsers and file storage without Opengeni size caps. Only the limits of the systems underneath remain: disk space, the storage backend's largest object, and Chrome's one-megabyte native messaging message.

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
  - Migration 2075 adds `purpose` to retained processes and background commands, `internal_output_tail` to background commands, `transfer_partial_path` to retained processes, and the upload plan columns; old replicas ignore them.

### Patch Changes

- cb0301b: App packages now carry the app's server code. Export writes the current version's modules as `app.server` (the shape of a server upload, with its listed tools, outside hosts and vault references, never secret values). Install and upgrade publish it with the app's version after the same checks as an ordinary publish. Where it can't be published (no server code on the deployment, or vault secrets only a workspace admin may list), an install leaves it out and reports it in `notInstalled`; an upgrade with changed code stops with a conflict when the app has code, and otherwise upgrades without it, as the install did. An invalid bundle stops an upgrade. Tools the code names by a workspace's own account route are exported with their connector so another workspace can route them; an install keeps the code and its tools as they came and stores which connector each such route runs on there (`accountRoutes` on the version's server manifest), which runs and later exports use, so the installed app exports again with working calls. An install by a caller without a person (a workspace API key) leaves the code out, since its runs need a member who published it, and a replay of an install that already created the app runs no checks. `parseAppPackage` no longer reads `app.server`; the API parses it. The field is optional, so older packages stay valid and the package version stays 1; `installed.server` and `plan.version.server` are new optional response fields.

  The bundled sites Skill gains `references/export-to-repository.md`: how an agent turns an app into its own repository (frontend, a small Node or Bun server for its server code, SQL migrations, Dockerfile, README), what replaces each `site.*` call outside Opengeni, and that it pushes to GitHub only when asked and never copies secret values.

- 23ab07f: On macOS, computer use can now pick a file in a standard Open or Save panel without opening it or sending keystrokes. A list's rows that report whether they are selected (table and outline rows, list items, cells and icon-view icons) offer `select`, and so does a file dialog's file or folder name in such a row; it selects the row in the background, as a click would, and the driver confirms the selection. A selected row now shows as `selected`. An element that offers a press is still pressed, and a column-view item, whose list reports no selection to set, is not offered `select`.

  Three results now say more when a window is read only in part or cannot be pictured, as large file dialogs often are:

  - A click or key press the app did not confirm, on a window whose reading stopped early, says when what could be read of the window is the same as before, as it already did for a whole reading. Before, it read as a plain completed action.
  - An element named by role, label or text that is not in a reading that stopped early is refused with a note that the element may be beyond where the reading stopped.
  - When no usable picture of a window can be taken, the refusal includes the screen capture's own short reason (for example that its image does not fit the window's size), without file paths.

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [e8e86af]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/config@6.60.0
  - @opengeni/sdk@6.60.0
  - @opengeni/observability@6.60.0
  - @opengeni/capabilities@6.60.0
  - @opengeni/codemode@6.60.0
  - @opengeni/codex@6.60.0
  - @opengeni/decisions@6.60.0
  - @opengeni/interaction@6.60.0
  - @opengeni/tool-gateway@6.60.0
  - @opengeni/vaults@6.60.0
  - @opengeni/jev@6.60.0
  - @opengeni/agent-proto@6.60.0
  - @opengeni/antigravity-subscription@6.60.0
  - @opengeni/network@6.60.0
  - @opengeni/xai-subscription@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/agent-proto@6.59.1
- @opengeni/antigravity-subscription@6.59.1
- @opengeni/capabilities@6.59.1
- @opengeni/codemode@6.59.1
- @opengeni/codex@6.59.1
- @opengeni/config@6.59.1
- @opengeni/contracts@6.59.1
- @opengeni/decisions@6.59.1
- @opengeni/interaction@6.59.1
- @opengeni/jev@6.59.1
- @opengeni/network@6.59.1
- @opengeni/observability@6.59.1
- @opengeni/sdk@6.59.1
- @opengeni/tool-gateway@6.59.1
- @opengeni/vaults@6.59.1
- @opengeni/xai-subscription@6.59.1

## 6.59.0

### Minor Changes

- 95fbc4a: Browser diagnostics can now list a tab's finished requests, successful ones included. Ask `browser_debug` (or the diagnostics endpoint) for the new kind `request` to get the tab's page loads, fetch and XHR calls, each with its method, URL and HTTP status, in the order they ended. A request whose response arrived keeps its status even when the page stopped reading the body. Images, fonts, styles, scripts and the browser's own icon fetches are left out, and a failed one is still reported as a failed request. Requests are kept apart from errors and downloads (up to 500 per tab), so a busy page cannot push those out, and they are never returned unless asked for, so existing diagnostics read exactly as before.

### Patch Changes

- adace2c: Portable compaction on Chat Completions routes, including Gemini through Antigravity, now summarizes on the same prepared request as the chat's ordinary requests: the same system instruction, tool declarations, settings (output cap included) and history, with the checkpoint prompt and a text-only instruction appended. The checkpoint reads the prompt cache the chat already warmed instead of re-reading the whole conversation uncached. Its stored summary is held to the compaction output budget, and only a `stop` finish counts as a summary. A checkpoint inside a turn stores the same history as before. An idle or `/compact` checkpoint on these routes now prepares the agent first, as on Responses and Claude, so it stores the same form they do: the turn's current context items stay ahead of the summary.
- 95fbc4a: A release that only widens a tool's parameters (an added enum value, or a looser length, count or numeric bound) no longer rewrites the tool list a live session already sent. The session's prompt epoch keeps the tool's earlier description and parameters, since every call they allow is one the current tool accepts, and the session sees the new values at its next epoch (after compaction or a model switch). Before, any change to the parameters replaced the tool's text in place and the session's whole prompt cache was written again on its next request. Other parameter changes are sent as before.
- 9bc57aa: Under a model route fallback, a turn's model request events now name the route each request was sent on (the fallback route after the chosen route refused it), matching the usage they record. Calls of the same turn now follow the turn's probe of an exhausted route: a call made while the probe is in flight waits for its outcome, and a session title generated by its own workflow is routed after the turn's request instead of before it, so it no longer stays on the fallback route once the probe has switched the turn back.
- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0
  - @opengeni/sdk@6.59.0
  - @opengeni/capabilities@6.59.0
  - @opengeni/codemode@6.59.0
  - @opengeni/codex@6.59.0
  - @opengeni/config@6.59.0
  - @opengeni/decisions@6.59.0
  - @opengeni/interaction@6.59.0
  - @opengeni/observability@6.59.0
  - @opengeni/tool-gateway@6.59.0
  - @opengeni/vaults@6.59.0
  - @opengeni/jev@6.59.0
  - @opengeni/agent-proto@6.59.0
  - @opengeni/antigravity-subscription@6.59.0
  - @opengeni/network@6.59.0
  - @opengeni/xai-subscription@6.59.0

## 6.58.0

### Minor Changes

- fb22da1: Let a chat's agent hear and see what happened in a voice call or a dictated message, when it decides it matters.

  Recording calls is opt-in: off by default in `@opengeni/react` and `@opengeni/react-native`, so upgrading does not start recording anyone's calls. Turn it on with `callRecording: true` (React call controller, `SessionRealtimeControl`) or `recordCalls` on `NativeAgentCallProvider` (or `callRecording: true` on `useNativeSessionRealtime`); on Android also set the config plugin's `call.recordCalls: true`, which writes the manifest flag that lets the module install its recording tap on WebRTC's audio device. Without it the Android audio device is unchanged.

  A recorded call (`purpose: "call"`) holds the caller's microphone for the whole call, including while muted, at about 32 kbit/s, and up to one frame a second of a shared camera or screen (a frame nearly identical to the last one is skipped, with at least one every ten seconds). It is stored in the workspace's object storage, private to the caller, and deleted a day after the server created it, never later than the workspace's `recordings.retention.audioDays` (with `0`, nothing is recorded). Upload is best-effort through `createCallRecorder`; only durations cross the wire (the client sends `startedMillisecondsAgo`, the server answers `{ recording, elapsedMilliseconds, created }`), so a device clock that is off moves nothing. A reload or second tab adopts the server's recording, call clock and chunk numbering. `chunks/complete` answers `refused` for a call's chunks it will never take, which the recorder drops at once; unconfirmed chunks are retried with backoff a few times, and uploads end at the flush deadline after the call. The recorder reports `interrupted` after repeated failed uploads or when an upload request has had no answer for 20 seconds (a request with no answer after a minute counts as a failed attempt), and the call controls in both libraries show a small recording mark, and "Recording interrupted" in words (`snapshot.recording`). The web recorder rotates `MediaRecorder` every two minutes with a one-second overlap and marks each run's first chunk `startsRun`. A call recording's duration and track counts follow its uploaded chunks.

  Hand-off transcript lines carry times on the call's clock. Two unlisted tools, `recording_audio` and `recording_frames`, fetch exact stretches with stated costs and hard limits, offered only when the chat's model takes that input (audio only on routes with evidence, today the OpenAI API). An excerpt is cut once into an immutable file kept with the chat and replayed byte-identically; anyone who can read the chat can see or hear an excerpt the agent fetched, and it is served only through the chat, never as a workspace file, download link, search result or listing. With `audioDays` N it stores an expiry N days after it was fetched; shortening N or setting 0 expires older excerpts at the next reaper pass, while lengthening never extends one already kept, so an excerpt that is gone shows a short "no longer kept" note from then on.

  Rollout window (accepted): an API pod still on the previous release does not know that an excerpt is read only through its chat, so for the few minutes of a rollout it could list or serve an excerpt cut meanwhile to another member of that workspace. It closes when the rollout finishes.

  A dictation taken into a chat (`POST …/recordings/:recordingId/take`, `useVoiceInput`'s `sessionId`) is bound to the message that carries its id (`dictationRecordingIds`), which gets a reference to its audio. With `audioDays` 0 the take deletes the dictation and answers `taken: false`.

  Possibly breaking for exhaustive switches: the SDK's `RetainedOutputKind` union gains `recording_audio` and `recording_frame`. Everything else is additive: new purpose, track source, chunk field `startsRun`, track field `nextChunkNumber`, routes, options and exports.

### Patch Changes

- 41f0038: Wait for a compute sandbox's confirmed remote disk fetch before treating its agent as offline. Concurrent operations share the wake and start only once the agent answers.
- 296c064: A model route fallback now also moves a call when the provider opens a stream (HTTP 200 and its opening events such as `response.created`) and then fails it for exhausted credits or quota before any output, and records the route's exhaustion, as it already did for an HTTP 429. Non-streamed calls and session titles move on the same failures.
- 7dcc7cc: Model provider HTTP calls now share one warm, multiplexed HTTP/2 connection per provider origin on Bun (`modelProviderFetch` and `withModelProviderConnections` in `@opengeni/network`). A cheap unauthenticated `HEAD /` keeps a recently used connection open across quiet spells shorter than the shortest provider idle cutoff, so the first call after a pause no longer pays a new TCP and TLS handshake. Origins that do not negotiate HTTP/2 fall back to pooled HTTP/1.1 before any request byte is sent. Request bodies, headers, streaming, cancellation, retries and error responses are unchanged. `OPENGENI_MODEL_PROVIDER_HTTP2_ENABLED=false` sends every provider call over pooled HTTP/1.1.
- Updated dependencies [fb22da1]
- Updated dependencies [9719678]
- Updated dependencies [41fcff4]
- Updated dependencies [6ff4131]
- Updated dependencies [412fd9f]
- Updated dependencies [7dcc7cc]
  - @opengeni/contracts@6.58.0
  - @opengeni/config@6.58.0
  - @opengeni/sdk@6.58.0
  - @opengeni/network@6.58.0
  - @opengeni/capabilities@6.58.0
  - @opengeni/codemode@6.58.0
  - @opengeni/codex@6.58.0
  - @opengeni/decisions@6.58.0
  - @opengeni/interaction@6.58.0
  - @opengeni/observability@6.58.0
  - @opengeni/tool-gateway@6.58.0
  - @opengeni/vaults@6.58.0
  - @opengeni/xai-subscription@6.58.0
  - @opengeni/jev@6.58.0
  - @opengeni/agent-proto@6.58.0
  - @opengeni/antigravity-subscription@6.58.0

## 6.57.0

### Minor Changes

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- ce08417: Self-hosters can schedule a minimum number of Firecracker hosts, drain idle groups to zero and wait for capacity on create or wake. Compute-control supports dedicated Azure Uniform scale sets and AWS Auto Scaling groups alongside Google managed instance groups. Fixed installations need no changes.
- 65b1206: Let an organization's API-key model route continue on another of its routes when the provider definitively refuses because the account is exhausted. A route entry in the model account fallback order (`"organization-openai/*": ["organization-azure-openai/*"]`) names the routes that serve the same model under the same upstream id. The refused request runs again at once on the next eligible route in the same model call, for the agent, compaction and session titles, and usage is recorded on the route that served it. The exhausted route is skipped for five minutes, then probed, and the first success switches back. State is shared through the new `model_route_exhaustions` table. The session's chosen model never changes, and turns without an eligible fallback behave as before.
- d4f4399: **Breaking, action required for self-hosted deployments that use OpenSandbox.** The OpenSandbox sandbox backend was removed. Opengeni now runs agent sandboxes on Opengeni compute (its own Firecracker microVMs), on Connected Machines, or on the other existing backends. The OpenSandbox code, the chart's OpenSandbox inventory RBAC and alert rules, the OpenSandbox stack wrapper and operator scripts, the observability `--opensandbox` overlay, the Azure Terraform sandbox node pool and the `OPENGENI_OPENSANDBOX_*` settings are gone. Deployments that don't set `OPENGENI_SANDBOX_BACKEND=opensandbox` need no action.

  Switch before you upgrade:

  1. Set `OPENGENI_SANDBOX_BACKEND` wherever you set it today (Helm `config.OPENGENI_SANDBOX_BACKEND`, your runtime Secret, or an `extraEnv` entry) to `compute` for Opengeni compute, whose hosts need `/dev/kvm` (bare metal, or a cloud VM with nested virtualization). Where KVM isn't available, set `selfhosted` and connect machines under Settings → Workspace → Machines. See [Sandboxes](https://github.com/Cloudgeni-ai/opengeni/blob/main/docs/self-hosting.md#sandboxes).
  2. Until you switch, nothing changes: `helm upgrade` stops with this message and the running release keeps working. The same happens for the observability chart with `opengeni.opensandbox.enabled`, a Terraform plan with `sandbox_node_pool.enabled = true`, and a deployment plan contract with `sandbox.backend: opensandbox`. A deployment configured by environment variable refuses to start with the same message.
     - `helm upgrade` reads Secrets you didn't create with the chart (`secret.existingSecret`, a separate migration Secret, or one an `extraEnv` entry references) from the cluster. A render without cluster access (`helm template`, Argo CD) can't see them. There a pre-upgrade hook checks the backend each enabled API, worker and catalog import Job will get, through the same references, and stops before anything changes: the migration Job, or a small `<release>-sandbox-backend-check` Job when the migration Job doesn't run before the upgrade (for example a worker-only release, or migrations disabled or moved to a post-upgrade hook). So you can switch by changing only the Secret: the render doesn't refuse a stale `config` value that a Secret it can't read may override, and the hook reads the live Secret.
     - Set `OPENGENI_SANDBOX_BACKEND` in an `extraEnv` entry as a literal or with `valueFrom` from a ConfigMap or Secret key. A value built with Kubernetes `$(NAME)` expansion or read from a pod field (`fieldRef`, `resourceFieldRef`) can't be checked before the pods start, so the upgrade stops and asks you to change it.
  3. Existing chats keep their history.
     - On `compute`, a chat continues on its next turn from its last saved `/workspace`. Files outside `/workspace` and running processes are not kept. To keep the latest changes, let active chats go idle before you upgrade.
     - On `selfhosted`, a chat runs only after someone picks a Connected Machine for it. It then works in that machine's own folder, not the saved OpenSandbox `/workspace`, so copy over any files it still needs.

  After the upgrade, remove the leftover OpenSandbox components. The Opengeni upgrade itself removes the chart's `<release>-opensandbox-inventory` Role and RoleBinding. Nothing renews the sandboxes this install left on OpenSandbox any more, so OpenSandbox deletes them by itself within 24 hours; you don't need to delete them.

  OpenSandbox itself (its controller and server, CRDs, namespaces and cluster RBAC) belongs to the whole cluster. Remove it only if you run it and nothing else uses it: every Opengeni install and any other app that used this OpenSandbox has switched to another backend or been stopped. An idle install has no sandboxes, so an empty sandbox list alone doesn't prove that. At least 24 hours after the upgrade, run both commands:

  ```bash
  kubectl get deploy,statefulset,daemonset,cronjob -A -o json \
    | jq -r '.items[] | select(.metadata.namespace != "opensandbox-system" and (tostring | test("opensandbox"; "i"))) | "\(.metadata.namespace)/\(.metadata.name)"'
  kubectl get batchsandboxes.sandbox.opensandbox.io,pools.sandbox.opensandbox.io,sandboxsnapshots.sandbox.opensandbox.io -A
  ```

  The first lists workloads outside OpenSandbox's own namespace that still mention it, for example an install with `OPENGENI_SANDBOX_BACKEND=opensandbox` or `OPENGENI_OPENSANDBOX_*` settings in its environment. Settings kept only in a Secret don't show up there, so also check the other installs you know of. If either command prints anything, or you aren't sure who else uses OpenSandbox, leave it in place. Otherwise uninstall it and remove what it leaves behind:

  ```bash
  helm uninstall opensandbox -n opensandbox-system   # if you installed it with kubectl apply, delete those objects instead
  kubectl delete namespace opensandbox opensandbox-system
  kubectl delete crd batchsandboxes.sandbox.opensandbox.io pools.sandbox.opensandbox.io sandboxsnapshots.sandbox.opensandbox.io
  kubectl get clusterrole,clusterrolebinding -o name | grep -i opensandbox   # delete any that remain
  ```

  Deleting the namespaces removes the `opensandbox-api-key` and `opensandbox-secure-access` Secrets, the secure-access ConfigMap and the controller metrics Service. Finally:

  - remove the `OPENGENI_OPENSANDBOX_*` keys from your runtime Secret;
  - drop `--opensandbox` and `values.opensandbox.yaml` from your observability install;
  - set `sandbox_node_pool.enabled = false` in the Azure Terraform. The next apply stops managing the pool but doesn't delete it, because another release on the cluster may still run sandboxes there. Once nothing uses it, delete it in Azure: `az aks nodepool delete --resource-group <resource-group> --cluster-name <cluster> --name <pool>` (the pool is named `sandbox` unless you set `sandbox_node_pool.name`).

### Patch Changes

- 32664c5: A command or file transfer whose machine agent reconnected on a new connection after it was admitted, before it was sent, is now reported as the agent replacement it is rather than as a changed route or policy. The command is admitted again to the new connection, a setup file write is retried in place, and sandbox setup retries other steps as an agent liveness failure instead of failing the turn. A transfer whose agent reconnected after its begin says its outcome is unknown.
- 425c5e6: Agent steps, tool calls and routed sandbox operations now report where their time goes, by phase, so the work between one model response and the next request can be attributed.
- 46a15d5: Automatic context compaction now runs only when it can shrink the request. When the part of a request compaction cannot shrink (instructions, tool schemas, kept messages, the current turn) was already above a model's automatic limit, the worker used to compact after every model step, replacing the model's newest tool results with a summary each time, until a repeated checkpoint failed the turn with `context_compaction_failed`. An automatic checkpoint now waits until the history since the previous checkpoint is at least the summary budget (20,000 tokens on ordinary windows); one that cannot shrink the request no longer fails a turn whose request still fits the model's real window. An idle checkpoint request with too little new history is skipped with the new `too_little_new_history` reason. Overflow, request-size, stored-size and image triggers and `/compact` are unchanged.
- ee2dcc8: Self-hosted deployments can transcribe meetings, dictation and the live transcript with Amazon Transcribe in their own AWS account, signed with the deployment's AWS identity. `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; nothing changes without it.

  Recorders name the live protocols they speak, so a client from before Amazon Transcribe gets a clear "update the app" refusal instead of a live transcript it cannot open. The console now allows the live transcript connections of ElevenLabs, OpenAI and Azure OpenAI as well.

- f7081ae: When an agent is refused for a missing card (opening a browser or a computer on the Free plan), the chat now shows Add a card at that step right away, and still shows it when the chat is opened again later: the refusal is recorded as a new session event, `sandbox.card_required`. Back from adding the card it is verified without another step, and the chat it was added from continues by itself. A chat embedded in another product opens the card page in the person's browser instead, which confirms the card on the Billing page; the embedded chat says so up front, watches for the card, and is continued with a message once the card is added. The agent is told to point to that prompt instead of starting card setup itself or sending the person to payment settings.

  Verifying a card for the Free plan now works from a chat and from Billing. An agent acting as the organization's owner can start card verification and hand over the Stripe page; before, its call was refused with "Only the organization owner can add its card" even for the owner. Billing shows Verify your card while the organization still needs one, since a card saved under Payment details does not count.

- 53e31d0: Claude no longer reads Opengeni's inert search text as its own earlier words. A Claude web search that can no longer continue never ran and is left out of later requests, and a search result that cannot be sent back natively becomes a labelled search record in the next user message instead of text in Claude's reply. Claude had copied that text into its next visible message. Searches stored before this change keep exactly what their earlier requests sent, so no conversation loses its prompt cache.

  A Claude message that only copies that older text is now hidden from the chat transcript, counts as an empty reply, and is replayed as a short note. Copies stored before this change keep their bytes.

- be2aba5: Parked turns now come back in order and at a pace instead of all at once. A turn that cannot get a sandbox because every host is full waits for room instead of failing after five retries: it parks as recovering with no retry budget in its backend's release line (a box created large has its own line; the refused box, not the session, decides). A line starts slowly and doubles its pace only after each 180 s probe window that passes with nothing refused; a released turn that is refused pauses it and halves its pace, and rejoins at the back; one turn's refusals slow its line at most once per 15 minutes (doubling with each further slow, up to 2 hours), and meanwhile that turn backs off on its own (its refusal still pauses a moving line, keeping the pace), so a single box that cannot be placed never holds the line at its floor. Turns waiting for subscription capacity are released through their pool's line the same way when capacity returns, and slow the line when released turns find the pool exhausted again, park on it again, or find the sandbox fleet full. New table `capacity_release_lines` (migration 2056). The two turn-metadata keys that hold a place in line are left out of the public turn list. The compute client asks again after a `no_capacity` create or wake at most once, and only when the answer came at once (the service did not wait for elastic capacity).
- f17a642: Credential profile variables now reach commands on Opengeni compute sandboxes. Before, a command got them only when it also used a secret reference.
- 078fba8: Large shell outputs are truncated faster on compute sandboxes, Connected Machines, Modal and durable Docker and local shells. Set `OPENGENI_SANDBOX_SDK_OUTPUT_TRUNCATION=1` to switch back to the previous implementation.

  Compute and Connected Machine file reads wait for each chunk before checking access for the next one, restoring the original timing of permission checks.

- 15e973a: On model routes that load tools through `tool_search` and `tool_invoke`, the agent is now told to call a loaded tool through `tool_invoke` only. Before, it could also call the tool by its own name, and a provider that accepts only declared tool names ran a different tool instead, which left the agent repeating that tool.
- e8e5cdf: When Git in a managed sandbox needs credentials for a github.com repository the chat doesn't have, it prints a short plain message (the repository isn't attached to this chat, and how to attach it) instead of Git's "could not read Username" prompt failure.

  The message prints only when nothing else can answer. When another credential helper, a terminal or a non-chat askpass is present, nothing is printed. When the chat's own askpass holds an older token, one line says that if Git is refused, the repository can be attached with `github_repository_attach`.

- e8af5f1: Agents can reach the right passage of a long Knowledge source. A `knowledge_search` card now says where its passage starts (`at`, the character offset `knowledge_get` accepts) and lists up to two further matching passages of the same entry in `more`. A card with an offset also names the revision that was searched (`revisionId`), which the reader passes to `knowledge_get` with the offset, so an entry republished between the search and the read cannot shift the text under it; a revision that is no longer readable is refused (`found: false`, `reason: "revision_not_readable"`) and never answered from another revision. `knowledge_get` takes `find`, a phrase or a few words, and returns where they occur in the entry and a page that starts at the first match; it reads the stored text, so it also works while the vector index is pending or search has fallen back to keywords. When the phrase occurs nowhere in the entry, `find` lists the places where the most of its words occur close together as whole words, in reading order, and `more` with an `offset` past the last match continues with exactly the matches one long listing would show next. A page opened by `find` leads with at most a quarter of `maxChars`, so the match starts inside even a short page, and no page starts or ends inside a surrogate pair. Reads without `find` return what they returned before.

  Both agent search tools ask for up to three matching passages per entry (migration 2035, rolling); index chunks that share text with a passage already chosen do not count towards the three. HTTP and SDK lists and `knowledge_prepare_save` still return one excerpt per entry. `@opengeni/db` exports `KNOWLEDGE_SEARCH_MAX_PASSAGES` and the `passages` option of `listKnowledgeEntries`; `@opengeni/core` exports `readKnowledgeContent`, `findKnowledgePassages` and `knowledgeEntryNotFound`.

- 8218d98: A model request's SDK-prefix context capture is recorded only when its transport does not capture the wire body, so its instructions and tools are no longer stored, collected and stored again on later requests.
- fbd901b: Start the first model request sooner on sandbox turns: a warm box's Codemode client is checked with a shell hash instead of starting Node, and file-download directories the worker already delivered are not created again before the request.
- ee9a6ad: Realtime voice calls get three fixes. Messages from other agents and finished-worker results that wait for the session agent during a call now reach the voice as labelled, silent context it must not say as its own status. A turn that ends with `wait_for_input` now gives the call its `reply` as the turn's answer even when no person's message started the turn, such as the turn that placed an agent call; `turn.completed` still records `reply` only for a turn that answers a person's message. A delegation that repeats the call's latest delegation word for word, while that work is still running and the person has said nothing new, no longer restarts the work: the running turn answers through the newest delegation instead. A call now starts with only the earlier conversation (the person's words and the assistant's replies): the compaction checkpoint summary is no longer replayed as if the person said it, the agent's developer context items are no longer replayed as voice instructions, and the voice instructions say that history may be out of date rather than calling it authoritative.
- 9d28b33: Record the usage a provider bills for Responses requests that do not complete. A failed or incomplete response's reported usage was dropped because the request failed before its usage reached the turn, and a request interrupted after the provider created it (cancelled, disconnected, or superseded by new user input) was recorded with zero tokens or not at all. Each such call now leaves one Insights call fact marked `failed`, `incomplete` or `interrupted` (new nullable `model_call_facts.response_status`), with the provider-cost estimate and no credit charge. An interrupted call reports no usage, so its fact records a local estimate of the request and streamed output, marked by the new nullable `model_call_facts.usage_estimated`. Retries are separate responses and are never double counted.
- 66bff87: Restore the previous tool output behavior so agents can edit development configuration without automatic credential-format masking. This also withdraws the added OpenAPI credential-echo masking. Existing saved-secret redaction remains in place. Previously stored output is unchanged.
- e8e5cdf: A repository a person approves attaching with `github_repository_attach` is cloned into the turn's sandbox with working Git credentials right away, so `git push` works in the same turn. Where that isn't possible (a Connected Machine), it is available from the next turn as before.
- 5eff72a: The `azure` sandbox preparation profile no longer saves the Azure CLI sign-in in the workspace. A managed sandbox's home directory is its workspace, so the CLI's default `~/.azure`, with the deployment's service principal secret and token cache in plain files, was saved in workspace archives and snapshots and restored into later sandboxes. The sign-in now lives in `/tmp/opengeni-azure-cli` on the sandbox, outside the workspace; a replaced or restored sandbox signs in again at the start of its next turn, and agent commands use that sign-in as before. Terminals use it too where the sandbox's commands run as root; on a sandbox whose commands run as another user the hook cannot tell login shells about the new directory, so `az` in a terminal there is not signed in until `AZURE_CONFIG_DIR=/tmp/opengeni-azure-cli` is exported in it. Connected Machines are unaffected.

  At the start of a turn the hook removes the earlier sign-in files from `.azure` in the workspace when they name the deployment's service principal and nothing wrote them for 95 minutes, and leaves settings, extensions and other files alone. Archives and snapshots taken before the upgrade still contain the old copy. Modal's `snapshot_filesystem` persistence and Opengeni compute save the whole machine, so their copies contain the new directory too.

  When the hook refuses to sign in (an `AZURE_CONFIG_DIR` inside the workspace, a sign-in directory it does not own, or an earlier sign-in it cannot remove), the turn starts without the sign-in and the agent is told not to run `az login` itself. A sign-in that the Azure CLI itself refuses, for example for a wrong secret, is now reported the same way; without a subscription configured it used to pass unnoticed.

  **Operators who use the `azure` profile: rotate the service principal secret after upgrading.** New sandboxes sign in with the new secret. A sandbox that is already running keeps the environment it was created with, so it keeps the old secret until it is replaced: keep the old secret valid until the running sandboxes have been replaced, then revoke it. Leave `AZURE_CONFIG_DIR` unset in the sandbox environment. See "Azure CLI sign-in in sandboxes" in `docs/credentials.md`.

- ae5cf6f: Sandbox commands, patches and image views no longer wait for the turn's remote tool lists, and each worker keeps remote MCP servers' tool lists across turns (keyed by workspace, person, server configuration and the exact credential; refreshed after a minute, dropped after ten). `OPENGENI_MCP_TOOL_LIST_CACHE_ENABLED=false` turns the cache off.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- 3b98e76: Make the occupied staging path tests deterministic when the shell exits before reading stdin. Runtime behavior is unchanged.
- e8e5cdf: Stop a turn whose tool calls keep failing. After 10 model responses in a row with a failed call of one tool, or 20 with only failed calls, and no successful call in between, the turn ends with a short notice naming the tool instead of letting the model keep trying. A response with many parallel failing calls counts once, and one with any successful call resets the count, whatever order its calls finish in. Arguments `request_human_input` rejects count as failed calls. A polling tool's timeout or "still running" result never counts, and a retried attempt of the turn keeps the count. On a model the workspace brings itself, the notice suggests trying another model. An active goal keeps going on its paced continuations and pauses only after 3 stopped turns in a row.
- e8e5cdf: On model routes that call loaded tools through `tool_invoke`, a call whose tool name also carries its arguments (as the model's own argument markup or a JSON object), or whose arguments arrive as text, now runs the intended tool when it can be read unambiguously and completely; otherwise it says how to call `tool_invoke`. When a listed tool (including `request_human_input`) rejects arguments that exactly fit a loaded tool, its error now says to call loaded tools through `tool_invoke`.

  Attaching a chat's first repository mid-chat no longer adds `repository_skill_read` to the request's tools, which lost the prompt cache: it stays behind tool search (or, with no search that turn, the repository Skill index says to read SKILL.md with file tools), across compactions too. Chats whose epoch already lists it are unchanged. New `BuildAgentOptions.repositorySkillReader` (`"listed"`, `"searchable"` or `"files"`; default `"listed"`) selects this for hosts that build agents themselves.

- f1a565d: Two transient failures before the first model call no longer leave a message unanswered. A database login refused with 28P01 (invalid password, as during an app-role password rotation) now retries the turn with backoff instead of parking the session until someone acts or failing the turn. One failed lookup of the internal tools address (`OPENGENI_MCP_INTERNAL_URL`) is looked up again with a short bounded backoff instead of failing the turn; a persistent failure still fails as before. Both orchestrator engines get both fixes.
- 3c2168e: A failed turn's recorded `failureOrigin` now uses the same attribution as the turns metric, so a turn that failed because the customer's own MCP server could not connect is recorded as `customer_tool_server` on `turn.failed`, not `platform`. Both read one value, computed once, so they cannot differ again. The managed analytics failure export (`host_export_claim_failure_sidecars`, migration 2055) exports `customer_tool_server` too; before, only the four older values passed.

  A model stream that fails after the provider started answering (HTTP 200, an event other than the start marker, no terminal response), and that nothing more specific classifies, now fails the turn with the additive code `provider_stream_failed`. In practice this is the in-stream error frame the OpenAI SDK raises, for example on OpenAI-compatible Chat Completions endpoints. Claude's `event: error` and the Responses terminal failures our routes classify already have their own codes, which they keep; for them only the new log applies. A Claude in-stream permission error and a Codex or xAI subscription `response.failed` are not logged. The runtime marks such an error where the provider model's own stream rejects (`observeProviderStream`), and only when it is the provider's own in-stream error: the OpenAI SDK's error for an in-stream frame (no HTTP status), Claude's `event: error` (now tagged `streamEvent` on `AnthropicRequestError`) or a Responses terminal failure. An HTTP error response to a fresh request inside the same stream (for example a Claude `pause_turn` continuation) and a connection failure are not. An error in our adapters or in our handling of its events, and an aborted request, are never marked. The record keeps authored copy ("The model provider ended its response with an error.") with the provider's own text as `detail`, plus the provider's `providerErrorCode` and `providerErrorType` when they are short identifiers. It stays non-retryable, as it was without a code. On a provider the customer connects and pays for, its `failureOrigin` is `customer_provider`; on a deployment-paid provider it stays `platform`. An error the provider labels a rejected request (for example `invalid_request_error`, or a bare `400`) keeps its uncoded platform record. Clients that do not know the code show the recorded copy with the provider's text behind Details; the web app also classifies that provider text as it did before.

  SDK users: for such a failure `OpenGeniChatError.code` is now `provider_stream_failed` (was `turn_failed`) and its `message` is the authored copy; the provider's own text is in `error.event.payload.detail`.

  The worker logs one content-free warning, "model stream failed after first byte", for such a failure: the attempt's correlation key, the provider and model labels other worker logs already carry, the provider kind, timings, the recorded failure code, the error class, the provider's error code and type, and its HTTP status when present. Never the message or the request. A Stop, Pause or worker shutdown while the provider is answering is not logged.

- 3cd6382: A drain, drain retry or warm checkpoint of a box whose workspace has not changed since its last saved archive no longer downloads that whole archive from object storage to re-verify it. The archive locator now records the provider version that its upload readback verified (`versionTokenSha256` on `WorkspaceArchiveObjectRef`). When the box's in-place tar hash matches, one HEAD that shows the same version and size proves the stored object. Older locators are read and hashed once without a local copy, then record their version. `uploadWorkspaceArchiveSpool` returns the verified version, and the new `verifyStoredWorkspaceArchiveObject` proves a stored object. An unchanged capture is now a `StoredWorkspaceArchive` (`kind: "stored_object"`) in `VerifiedWorkspaceArchivePayload`, and `VerifiedHostWorkspaceArchive` loses its `revalidated` field. New metrics count archive bytes moved per storage backend and purpose (`opengeni_workspace_archive_object_bytes_total`) and the bytes each drain or checkpoint capture moved (`opengeni_workspace_capture_transfer_bytes`).
- a131ac3: The sandbox lease sweep's interaction-idle gauge now groups warm leases in one linear pass and reads each workspace in pages of at most 1,000 leases, so its memory and statement size no longer grow with a workspace's warm-lease count. Reading an existing command's output (the sweep's Connected Machine output replay, owned-command refresh and terminal replay) now stores it in bounded batches and pauses the runner while each batch is stored, instead of holding all retained output in memory, and a foreground command no longer keeps a second decoded copy of its output that nothing reads. Compute control answers larger than 64 MiB fail with a clear `response_too_large` error instead of being read whole, and error answers are read only up to 64 KiB. A memory spike logged for a multi-step worker activity now names the step that was running.
- Updated dependencies [7c35d1a]
- Updated dependencies [425c5e6]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [8f2b2bb]
- Updated dependencies [944b52e]
- Updated dependencies [c019bfa]
- Updated dependencies [efb1c6d]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [f61efe5]
- Updated dependencies [3535671]
- Updated dependencies [14c55da]
- Updated dependencies [88dcf8c]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [075253a]
- Updated dependencies [65b1206]
- Updated dependencies [f1a565d]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [2f7edd6]
- Updated dependencies [66bff87]
- Updated dependencies [d4f4399]
- Updated dependencies [0aad95c]
- Updated dependencies [ae5cf6f]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f1a565d]
- Updated dependencies [3c2168e]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [d393408]
- Updated dependencies [a131ac3]
- Updated dependencies [7a5d1be]
- Updated dependencies [f114c1e]
  - @opengeni/contracts@6.57.0
  - @opengeni/sdk@6.57.0
  - @opengeni/observability@6.57.0
  - @opengeni/antigravity-subscription@6.57.0
  - @opengeni/config@6.57.0
  - @opengeni/vaults@6.57.0
  - @opengeni/tool-gateway@6.57.0
  - @opengeni/capabilities@6.57.0
  - @opengeni/codemode@6.57.0
  - @opengeni/network@6.57.0
  - @opengeni/agent-proto@6.57.0
  - @opengeni/codex@6.57.0
  - @opengeni/decisions@6.57.0
  - @opengeni/interaction@6.57.0
  - @opengeni/xai-subscription@6.57.0
  - @opengeni/jev@6.57.0

## 6.56.1

### Patch Changes

- 5888465: A workspace can now add more than one identity per cloud: migration 2008 drops the old one-identity-per-cloud indexes (`workspace_cloud_identities_workspace_cloud_uq`, `workspace_aws_roles_workspace_uq`); the default-only indexes keep one default per cloud. Settings > Cloud identities offers Add on every cloud again, and `createWorkspaceCloudIdentity` for a cloud that already has an identity adds another instead of returning 409. Migration 2008 must run only after every running binary includes #8881 (release 6.54.0 or later), so upgrade through that release rather than skipping it. Boxes without the Google Cloud CLI get it on the first `gcloud` command when a GCP identity is set: a pinned release archive from Google, checked against its SHA-256, with only the core CLI, installed once per box outside the workspace. When several first `az` or `gcloud` commands start together, the ones that wait now take the other's result, including a failed install, instead of downloading again.
- Updated dependencies [5888465]
  - @opengeni/sdk@6.56.1
  - @opengeni/codemode@6.56.1
  - @opengeni/agent-proto@6.56.1
  - @opengeni/capabilities@6.56.1
  - @opengeni/codex@6.56.1
  - @opengeni/config@6.56.1
  - @opengeni/contracts@6.56.1
  - @opengeni/decisions@6.56.1
  - @opengeni/interaction@6.56.1
  - @opengeni/jev@6.56.1
  - @opengeni/network@6.56.1
  - @opengeni/observability@6.56.1
  - @opengeni/tool-gateway@6.56.1
  - @opengeni/vaults@6.56.1
  - @opengeni/xai-subscription@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/agent-proto@6.56.0
- @opengeni/capabilities@6.56.0
- @opengeni/codemode@6.56.0
- @opengeni/codex@6.56.0
- @opengeni/config@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/decisions@6.56.0
- @opengeni/interaction@6.56.0
- @opengeni/jev@6.56.0
- @opengeni/network@6.56.0
- @opengeni/observability@6.56.0
- @opengeni/sdk@6.56.0
- @opengeni/tool-gateway@6.56.0
- @opengeni/vaults@6.56.0
- @opengeni/xai-subscription@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/sdk@6.55.1
  - @opengeni/capabilities@6.55.1
  - @opengeni/codemode@6.55.1
  - @opengeni/codex@6.55.1
  - @opengeni/config@6.55.1
  - @opengeni/decisions@6.55.1
  - @opengeni/interaction@6.55.1
  - @opengeni/observability@6.55.1
  - @opengeni/tool-gateway@6.55.1
  - @opengeni/vaults@6.55.1
  - @opengeni/jev@6.55.1
  - @opengeni/agent-proto@6.55.1
  - @opengeni/network@6.55.1
  - @opengeni/xai-subscription@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [3ecd3f2]
- Updated dependencies [c8cc9dc]
- Updated dependencies [daead38]
  - @opengeni/sdk@6.55.0
  - @opengeni/contracts@6.55.0
  - @opengeni/codemode@6.55.0
  - @opengeni/capabilities@6.55.0
  - @opengeni/codex@6.55.0
  - @opengeni/config@6.55.0
  - @opengeni/decisions@6.55.0
  - @opengeni/interaction@6.55.0
  - @opengeni/observability@6.55.0
  - @opengeni/tool-gateway@6.55.0
  - @opengeni/vaults@6.55.0
  - @opengeni/jev@6.55.0
  - @opengeni/agent-proto@6.55.0
  - @opengeni/network@6.55.0
  - @opengeni/xai-subscription@6.55.0

## 6.54.0

### Patch Changes

- 50d660f: Wait for long-running workspace verification commands to finish before checking their digests, rather than treating a partial response as the result.
- 7dbe138: Browser keepalives no longer wake sleeping compute sandboxes. A running browser still receives its hold, and an actual browser request can still wake its sandbox.
- f433c7e: Stopping a browser recording by its recording ID alone now works after the chat has switched browsers. A stop without a browser went to the browser the chat used last, so once an agent had acted in another browser after starting the recording, the stop failed with "recording not found" although the recording was still running. When that happens, the stop now asks this chat's other open browsers which one holds the recording, with a read that stops nothing, and stops and saves it there. A stop that names its browser is unchanged.
- c02efe0: Keep Claude Messages system instructions in the same blocks across worker restarts, releases and compaction checkpoints. A rolling migration adds a nullable split offset to prompt epochs. Existing epochs keep their exact text and adopt a block layout on their first upgraded request.
- 6f41c83: One MCP server may now use the catalog's whole byte allowance. Its tools/list was trimmed at 4 MiB even when the 16 MiB budget shared by every server in the turn had room. So a large server lost the tail of its tools, by name, on every turn, and connector-permissions discovery refused its catalog outright. The per-server byte ceiling now equals the shared budget, as the per-server count ceiling already did. The shared budget still bounds all servers together, and each definition is still limited to 512 KiB. When the shared budget does trim a server, the model is now told that the connected integrations together list more tools than one turn can hold, instead of being told that this integration does.
- e329042: Workspaces can have more than one cloud identity per cloud, each with a name and one default per cloud. Agents can pick a non-default identity per cloud in Can use (`cloudIdentities`). New SDK functions: `createWorkspaceCloudIdentity`, `updateWorkspaceCloudIdentity`, `removeWorkspaceCloudIdentity` and `listAgentCloudIdentities`; `verifyWorkspaceCloudIdentity` takes an optional identity id. Existing routes and the single-identity response fields keep working and act on the default. Sandboxes without the Azure CLI install it on first use when an Azure identity is set, and background commands still running after their turn keep renewed Azure and GCP identity files. New `@opengeni/react/ui/cloud-marks` entry point with the AWS, Azure and Google Cloud logos.
- 53a8436: Report tool catalog limits to operators when tools are omitted or discovery is refused. The Helm warning catches a single observed loss, including the first one after startup. Tool selection, permissions and model requests are unchanged.
- Updated dependencies [cc0e031]
- Updated dependencies [e93f90b]
- Updated dependencies [d162fe5]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
- Updated dependencies [53a8436]
  - @opengeni/config@6.54.0
  - @opengeni/contracts@6.54.0
  - @opengeni/sdk@6.54.0
  - @opengeni/observability@6.54.0
  - @opengeni/tool-gateway@6.54.0
  - @opengeni/capabilities@6.54.0
  - @opengeni/codemode@6.54.0
  - @opengeni/codex@6.54.0
  - @opengeni/decisions@6.54.0
  - @opengeni/interaction@6.54.0
  - @opengeni/vaults@6.54.0
  - @opengeni/jev@6.54.0
  - @opengeni/agent-proto@6.54.0
  - @opengeni/network@6.54.0
  - @opengeni/xai-subscription@6.54.0

## 6.53.1

### Patch Changes

- 4f0231a: Ask agents to explain in the final answer when incomplete work, missing verification, or a substitute affects what the user can rely on, without recapping harmless retries.
- Updated dependencies [0ff0917]
  - @opengeni/sdk@6.53.1
  - @opengeni/codemode@6.53.1
  - @opengeni/agent-proto@6.53.1
  - @opengeni/capabilities@6.53.1
  - @opengeni/codex@6.53.1
  - @opengeni/config@6.53.1
  - @opengeni/contracts@6.53.1
  - @opengeni/decisions@6.53.1
  - @opengeni/interaction@6.53.1
  - @opengeni/jev@6.53.1
  - @opengeni/network@6.53.1
  - @opengeni/observability@6.53.1
  - @opengeni/tool-gateway@6.53.1
  - @opengeni/vaults@6.53.1
  - @opengeni/xai-subscription@6.53.1

## 6.53.0

### Minor Changes

- f8d9edf: gh on a Connected Machine keeps acting as the person for as long as a command runs, such as `gh run watch`. The machine's gh proxy gets its own pass, sent beside the command and never put in its environment, and renews it at the new `POST /v1/github/personal/gateway/pass` route while the command runs. The gateway renews only such a proxy pass, never a command's own pass, and only while it is valid for an attempt and connection that are still current, so renewal ends with the chat turn that started the command. A refused renewal is retried while the current pass lasts, so one failed check doesn't end it. Renewed passes stay in the proxy's memory.

  A `run_on` command carrying the person's Your GitHub to a machine whose connector has no gh proxy now runs with gh blocked (`GH_TOKEN` and `GH_CONFIG_DIR` replaced; `GITHUB_TOKEN` is kept for other programs, since gh prefers `GH_TOKEN`), instead of letting gh use the machine's own login, and its result's `githubNote` says so and to update the connector. Commands without Your GitHub are unchanged.

  The gh version check no longer fails a command closed when gh runs and fails (a broken version manager shim, a `gh.ps1` the execution policy refuses): such a gh can't use the command's login, so the proxy starts and the command keeps its tokens. A gh that can't be started still fails closed, and the fail-closed environment no longer removes the command's `GITHUB_TOKEN` (the placeholder `GH_TOKEN` takes precedence in gh). On Windows, the proxy's directory gets an owner-only access list and its sockets are created non-inheritable and never duplicated.

  - `@opengeni/runtime`: Connected Machine sessions take `githubGatewayRequired`, and exec results report `ghWithoutProxy`.
  - `@opengeni/core`: `RunOnResult.githubNote`, `GH_BLOCKED_ON_OLDER_CONNECTOR` and `personalGitHubGatewayProxyPass`.
  - `@opengeni/agent-proto`: `GitHubGatewayProxy.pass`, the proxy's own pass.
  - `@opengeni/github`: `PERSONAL_GITHUB_GATEWAY_PROXY_NONCE_PREFIX`, `isPersonalGitHubGatewayProxyClaims`, `personalGitHubGatewayProxyClaims` and `sealPersonalGitHubGatewayProxyPass`.

### Patch Changes

- 202ba39: Calmer chats on phones and pages that open at once. On touch screens only the latest reply shows its copy, feedback and time row; tapping another message shows its row and tapping again hides it (web and the iOS app; with VoiceOver on, every row shows). Pages people move between load ahead of time in every browser, not only the desktop app, and a chat you have seen draws at once while it refreshes. A paste over 20 lines or 2,000 characters becomes a "Pasted text · N lines" attachment once who can see the chat is known (a new conversation from `useNewConversation` keeps it as text); tapping it puts the text back in the box to edit, and a paste whose upload fails goes back into the box on its own. Every model reads pasted text in full in the message, as long as it fits comfortably in what the model can take; a longer one stays a file the agent reads, and a briefly unreadable file retries the turn. The standalone composer's model picker (`Composer.ModelPicker`, and `ChatComposer`'s `models` prop) is now the same picker as the app's composer, in its model-only form; the select-style `ModelPicker` stays exported. On a phone's screen keyboard, Return adds a new line and the send button sends; Enter still sends with a hardware keyboard, including a tablet's keyboard case. `@opengeni/contracts` now exports `API_MAX_REQUEST_BODY_BYTES`, the API's request body ceiling. `useFileAttachments` gains `pastedTextFile`, which turns a paste attachment back into its text; `pasteAsFile`, which a host sets to `true` once it knows who will see the chat so the composer makes long pastes attachments (a host that passes `useFileAttachments` straight to the composer keeps long pastes as text); a `draftKey` option that keeps a paste still uploading when its chat closes and brings it back when that chat opens again; and a `pasteUploadsReady` option that holds such a paste's upload until who can see the chat is confirmed (or, when that can't be confirmed, puts its text back in the box). `useChannels` gains `listed`, true once its own read of the project list has succeeded, and a `freshRead` option that reads the list anew on mount instead of reusing a read that finished moments ago.
- ebd90b4: A Files, Git, Terminal, Browser or Computer request made straight to a sandbox now always ends. It stops at a hard limit of 30 minutes from when it starts its sandbox work (`OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS`); file transfers and browser state transfers extend that limit to their own. Its routed sandbox calls also stop it once at least 10 consecutive ones have failed over at least 2 minutes (`OPENGENI_SANDBOX_DIRECT_OPERATION_FAILURE_WINDOW_MS`); each retry after a failure waits longer, up to 5 seconds. Browser and Computer controller requests are bounded by the limit only, and are refused once the request stops, including their controller starts and retries. A stopped request answers 503 `upstream_unavailable` with `details.code` `sandbox_direct_operation_abandoned`: a read is marked retryable, and a request that may have acted is marked `outcomeUnknown` and not retryable. It then gives up its hold on the sandbox so the background reconciler can settle anything it left running, waiting first for any sandbox call, write or sandbox start still in flight; a stopped request never starts its sandbox afterwards. Each stop is counted in `opengeni_sandbox_direct_operation_abandoned_total` and logged. Before, a terminal command whose sandbox process could no longer be read retried cleanup indefinitely and kept its sandbox held. `@opengeni/runtime` exports `DirectSandboxOperationBudget`, `SandboxDirectOperationAbandonedError` and `ControllerRequestTracker`; `RoutingSandboxSession` accepts optional `admitProviderCall` and `trackWorkspaceMutation`, `SandboxChannelAService` optional `abandonSignal` and `extendDeadline`, and `BrowserControlClient` and `provisionBrowserControlClient` optional `beforeLongRequest` and `trackRequest`.
- 247c09e: An MCP connect that ends after its turn was cancelled is now recorded as `cancelled` in `opengeni_mcp_lifecycle_operations_total` and logged at info level, instead of as a `failed` connect with `mcp_connect_failed` and `mcp_transport_failed` warnings, so a person stopping their own turn no longer fires the strict-connect failure alert. Timeouts and transport errors before any cancellation are still `failed`.
- a261f01: A private file streamed into a sandbox over stdin (secret files, the secret leak ledger, placement-private writes and the browser controller's private files) can no longer leave a process in the sandbox waiting for its input. Before, if the provider's stdin write failed or the writer stopped, the decoder waited on stdin until the sandbox stopped. Now its read ends at a limit (the caller's own wait plus 60 seconds, plus one second per 64 KiB). The command then fails, and its partial files are removed. A payload that arrives short now also fails, instead of being decoded truncated. Sandbox environment verification also stops retrying command cleanup once it stops waiting for it, before it terminates the verification sandbox. Before, that cleanup kept calling the provider for the already-terminated sandbox.
- 6385d9e: Warm Modal sandboxes using tar can checkpoint while a browser or computer session stays attached, including between turns. The checkpoint is a recovery point, never a complete final save. A download can still be partial. Commands, viewers and direct writes continue to block tar capture, and the final save still requires an exclusive claim.

  Workers share one live tar transfer. Ordinary unpublished reads yield to new work, and unchanged archives are verified again rather than uploaded twice. Large transfers still writing bytes no longer trigger worker shutdown just because five minutes elapsed.

- 79767a9: `protobufjs` is now 7.6.6, which fixes two decoder vulnerabilities (GHSA-85hq-9rm8-3w8q, GHSA-vr58-973w-rrxh). The Modal command router's Start encoding keeps its identity `protobufjs@7.6.5` and its encoder fingerprint: 7.6.6 encodes the same bytes.
- Updated dependencies [202ba39]
- Updated dependencies [5c73aa3]
- Updated dependencies [ebd90b4]
- Updated dependencies [f8d9edf]
- Updated dependencies [e046b81]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [41e3736]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/codex@6.53.0
  - @opengeni/config@6.53.0
  - @opengeni/observability@6.53.0
  - @opengeni/agent-proto@6.53.0
  - @opengeni/sdk@6.53.0
  - @opengeni/capabilities@6.53.0
  - @opengeni/codemode@6.53.0
  - @opengeni/decisions@6.53.0
  - @opengeni/interaction@6.53.0
  - @opengeni/tool-gateway@6.53.0
  - @opengeni/vaults@6.53.0
  - @opengeni/jev@6.53.0
  - @opengeni/network@6.53.0
  - @opengeni/xai-subscription@6.53.0

## 6.52.0

### Patch Changes

- d6d9046: Browser readings now say which page requests failed, and only report what is new since the agent's last reading of the tab.

  - An agent's browser action and observation results name the requests that failed since its last reading of the tab, up to three, with method, URL (without query, fragment or credentials) and error, for example `- failed request: POST https://upload.example/status: net::ERR_NETWORK_CHANGED`, and say how many more `browser_debug` lists. Before, they only repeated a count kept since the tab opened.
  - The console error, page error, failed request and download counts in those results cover what happened since the agent's last reading of the same tab ("Since your last reading, the page reported …"). The first reading of a tab still reports its totals. Code Mode results and structured output are unchanged.
  - A full-page screenshot no longer records a failed request (`net::ERR_CACHE_MISS`, no URL) on pages served `no-store`. Chrome's inspector re-reads the document from its cache during the capture; browserd now ignores failures of requests the tab never saw start.

- 2eb6fba: A BrowserIdentity now says where its default saved browser opens, in a new `opensOn` field (`{ platform, architecture }`, or null before anything is saved). Chromium encrypts a profile's sign-ins for the operating system that saved it, so a profile saved on Linux x64 cannot open on a macOS arm64 machine. Agents see `opensOn` in `browser_identity` and in workspace-scope `interaction_discover`, so they can pick a matching placement before they try to open the identity.
- 8a9ab2a: A browser page read (an observation, a tab's state, a DOM read) now ends within the time the API waits for it. On a page that keeps its main thread busy for seconds at a time, such as one rendering WebGL in software, each of a read's page commands answered within its own timeout, but together they ran past the API's 60 seconds. The API then reported the workspace as temporarily unavailable and tried the read once more, so the caller waited two minutes for a misleading error. The read now stops 10 seconds before the API gives up and reports `tab_not_responding`, the same as for a tab that stops answering entirely. Reads made as part of an action keep the action's own budget.
- a0f5d3c: computer_open tells an agent how to reach another machine's screen without sandbox_swap: its description names the `connected_machine` placement and says the sandboxId comes from the machines interaction_discover lists in its default scope. A computer_open with an `attached_device` placement whose Chrome profile can't be reached now names the person's online computers with their placements, when there are any, instead of only showing the Chrome reconnect card. With none online the refusal and its card are unchanged. The API's refusal on a headless machine names the same `connected_machine` route instead of sandbox_swap.
- 96d2089: A tool search no longer fails the turn when the tool set is replaced while it waits for meaning ranking or the decision model. On a first turn, MCP servers finishing preparation replaced the tool set mid-search, which cleared the keyword index the search was about to use and ended the turn with "undefined is not an object (evaluating 'this.searchIndex.rank')". The runtime's tool catalog (tools, searchable names and its indexes) is now one immutable snapshot that a refresh replaces whole, and a search ranks against the snapshot it started on. Chosen tools are still checked against the current catalog before they are disclosed.
- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/sdk@6.52.0
  - @opengeni/capabilities@6.52.0
  - @opengeni/codemode@6.52.0
  - @opengeni/codex@6.52.0
  - @opengeni/config@6.52.0
  - @opengeni/decisions@6.52.0
  - @opengeni/interaction@6.52.0
  - @opengeni/observability@6.52.0
  - @opengeni/tool-gateway@6.52.0
  - @opengeni/vaults@6.52.0
  - @opengeni/jev@6.52.0
  - @opengeni/agent-proto@6.52.0
  - @opengeni/network@6.52.0
  - @opengeni/xai-subscription@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/agent-proto@6.51.1
- @opengeni/capabilities@6.51.1
- @opengeni/codemode@6.51.1
- @opengeni/codex@6.51.1
- @opengeni/config@6.51.1
- @opengeni/contracts@6.51.1
- @opengeni/decisions@6.51.1
- @opengeni/interaction@6.51.1
- @opengeni/jev@6.51.1
- @opengeni/network@6.51.1
- @opengeni/observability@6.51.1
- @opengeni/sdk@6.51.1
- @opengeni/tool-gateway@6.51.1
- @opengeni/vaults@6.51.1
- @opengeni/xai-subscription@6.51.1

## 6.51.0

### Minor Changes

- 732ed75: gh on a Connected Machine now acts as the person for a chat with repositories attached through Your GitHub, as it does in a managed sandbox, when the machine's agent supports it. Such an agent advertises `Capabilities.github_gateway_proxy`; each of the chat's commands then carries `ExecRequest.github_gateway`, and the agent runs a GitHub gateway proxy private to that command, so gh reaches GitHub only through the Opengeni personal gateway with the command's short-lived pass, never the machine's own login. No Node.js or Bun is needed on the machine. When the person's identity can't be used, gh fails with the same reason and reconnect link as Git. Older agents keep the machine's own gh login, and the workspace layout says which applies. `run_on` exec from an exact agent attempt now carries the same Your GitHub Git (and gh) environment as that attempt's commands.

  - `@opengeni/agent-proto`: `Capabilities.github_gateway_proxy` and `ExecRequest.github_gateway` (`GitHubGatewayProxy`).
  - `@opengeni/runtime`: `takeGitHubGatewayRequest`, `githubGatewayRequestEnvironment` and `GITHUB_GATEWAY_REQUEST_ENV`; Connected Machine sessions take `githubGatewayProxySupported`; `workspaceFilesystemLayout` takes `connectedMachineGitHubGateway`.
  - `@opengeni/core`: `@opengeni/core/git-credentials` holds the run Git credential minter and the Connected Machine Your GitHub environment, and adds `personalGitExecEnvironmentForAttempt` for `run_on`.

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
- Updated dependencies [732ed75]
  - @opengeni/contracts@6.51.0
  - @opengeni/sdk@6.51.0
  - @opengeni/agent-proto@6.51.0
  - @opengeni/capabilities@6.51.0
  - @opengeni/codemode@6.51.0
  - @opengeni/codex@6.51.0
  - @opengeni/config@6.51.0
  - @opengeni/decisions@6.51.0
  - @opengeni/interaction@6.51.0
  - @opengeni/observability@6.51.0
  - @opengeni/tool-gateway@6.51.0
  - @opengeni/vaults@6.51.0
  - @opengeni/jev@6.51.0
  - @opengeni/network@6.51.0
  - @opengeni/xai-subscription@6.51.0

## 6.50.0

### Patch Changes

- 44f6a85: A shared app data sync can run its own app's server code on the sync's schedule, with no chat. Set the sync's tool to `opengeni/app_server_run` with the request's `path` and `method` as arguments; each run is recorded as an app server run with trigger `sync`.
- 3b0dccb: A provider-deadline or idle browser save whose controller no longer has the browser (404 "browser session not found" or "browser session is not active") now ends the browser as `lost` (`controller_resource_missing`), as a person's suspend already did, instead of returning it to `active`. The reaper then releases its interaction holder on its next sweep, so the box is no longer pinned until the provider deadline and the mandatory deadline save can run. The missing-controller check moved to `@opengeni/runtime` so both paths share it.
- dc3542d: Image generation uses newer OpenAI image models. The Vercel AI Gateway image route defaults to `openai/gpt-image-2.6-sunburst` at the same Opengeni credit price as `openai/gpt-image-2`, which stays priced for deployments that set `OPENGENI_IMAGE_GENERATION_MODEL` to it. The native hosted `image_generation` tool on direct OpenAI uses `gpt-image-2.5-sunburst`, the newest model the Responses API image tool accepts. An image tool call retried on a worker with a different image model at the same price no longer fails: before the provider is called it switches to that model, and afterwards the reserved operation is recovered without a second provider call. A switch to a model with a different price or credit usage model is still refused.
- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [7fa96e1]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/sdk@6.50.0
  - @opengeni/config@6.50.0
  - @opengeni/capabilities@6.50.0
  - @opengeni/codemode@6.50.0
  - @opengeni/codex@6.50.0
  - @opengeni/decisions@6.50.0
  - @opengeni/interaction@6.50.0
  - @opengeni/observability@6.50.0
  - @opengeni/tool-gateway@6.50.0
  - @opengeni/vaults@6.50.0
  - @opengeni/jev@6.50.0
  - @opengeni/agent-proto@6.50.0
  - @opengeni/network@6.50.0
  - @opengeni/xai-subscription@6.50.0

## 6.49.0

### Minor Changes

- b628998: Workspace cloud identities are now ready to set up without the API. Workspace admins open Settings > Cloud identities (under Advanced; listed for workspace admins of shared workspaces) to copy the issuer, subject and audience to trust in AWS, Azure or Google Cloud, save the cloud's settings, and verify them in one step. `WorkspaceSettingsSection` in `@opengeni/react` gains `cloud`.

  The Azure CLI now signs in by itself with the workspace's Azure identity: agent commands no longer need `az login`. Before each `az` command, a small wrapper signs in with the workspace's federated token when that token has changed, so long sessions keep working after the first token expires. The Azure CLI's sign-in state is kept with the run's credentials outside the workspace folder, so it stays out of workspace archives and directory snapshots. If Azure refuses the sign-in, the command still runs, with Azure's reason; a subscription the identity cannot use leaves the CLI signed out rather than on another subscription. Azure DevOps and local `az` commands skip the sign-in, and on boxes that mount `/tmp` noexec the wrapper runs from `$HOME/.opengeni/run-credential-bin/`. Signing in as another identity with `az login`, or `az logout`, turns the automatic sign-in off for that run. AWS Secrets Manager, Azure Key Vault and Google Secret Manager now show their cloud's mark in Secrets.

  `PUT /v1/workspaces/{id}/cloud-identities/{cloud}` without `enabled` (or, for AWS, without `durationSeconds`) now keeps the saved value instead of resetting it, so editing a paused identity no longer resumes it. Send `"enabled": true` to resume.

  `PUT …/cloud-identities/{cloud}` accepts `expectedUpdatedAt`: the write applies only while the saved identity's `updatedAt` is still that, otherwise 409, and it never creates one; `null` creates one only if none is saved (409 otherwise). These version conflicts answer 409 with `details.code` `cloud_identity_changed` (`WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE` in `@opengeni/sdk/workspace-integrations`), apart from other 409s. The settings page sends it with every save and Resume of a saved identity, and `null` with every new setup, so a form left open never undoes another admin's change, replaces an identity set up meanwhile, or brings back a removed one. `DELETE …/cloud-identities/{cloud}` accepts an optional body with `expectedUpdatedAt` too: it removes only that version, otherwise 409, so the settings page never removes an identity another admin saved meanwhile. Without a body it removes whatever is saved, as before.

  `POST …/cloud-identities/{cloud}/verify` adds `brief`: the cloud's reason and the fix without the role, client, issuer, subject and audience the settings page already shows; `message` keeps the full, self-contained text. For Azure with a subscription, verify now also checks the identity can read that subscription, so it no longer passes for a subscription agents can't use. The app-action review for `putWorkspaceCloudIdentity` no longer says an omitted `enabled` resumes or an omitted AWS `durationSeconds` is cleared. Copy values in `CopyField`'s `field` variant now show one copy icon inside the value instead of a labelled button.

- 2e865cf: A session can ask for a larger Opengeni compute sandbox with `sandboxSize: "large"` on create, for heavy work such as a full typecheck or database test suites. A deployment offers it by setting `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` (and optionally `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB`; unset requests scale with the box), and bounds how many new large boxes one organization starts while it runs that many with `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` (default 3). The standard size stays the default for everyone. A create is never refused over it: where the large size is not offered, the organization is on a Free or unpaid plan, it is at its cap, or a large sandbox cannot be placed, the session gets the standard size and is told so once. A large sandbox's warm time is metered and priced as that many standard sandboxes, so box-time limits and Insights weigh it, only for the sessions that ask. Migration 1952 (rolling) adds the nullable `sessions.sandbox_size` and lets agent-created children carry it. The per-organization cap counts running large boxes when a new box is admitted, under the organization lock, for turns and for opening a desktop, terminal or file editor; a sleeping large box holds no slot and always wakes at its own size. Migration 1982 (rolling) adds an organization-wide large-box count, created without runtime EXECUTE; until a later migration grants it, admission counts workspace by workspace. An invalid large size is not offered and is logged, never a boot failure.
- 566b2c2: Google Vertex AI can be connected under Models, for a workspace or the whole organization, so Gemini usage is billed to a Google Cloud project and draws on its credits. Connect provider has a Google Vertex AI step that takes a service account key file, the project and the region. It is saved as an OpenAI-compatible endpoint at the project's Vertex AI address; the key file is stored encrypted and never sent anywhere, Opengeni exchanges it with Google for short-lived access tokens and signs each request with one. A key file is accepted only for a Vertex AI address, and a Vertex AI address only with a key file. Gemini models on Vertex AI accept images, are recorded with implicit prompt caching, and start with the low, medium and high reasoning levels (medium by default). Output token counts now include thinking tokens for Chat Completions servers that report them outside the completion count, as Vertex AI does.

### Patch Changes

- 0f58430: A turn handed to a new worker attempt no longer loses tools or queued Code Mode calls on the way.

  - A best-effort MCP server call cancelled by its own caller (worker shutdown, Pause or an attempt fence) is rethrown instead of being reported as "This tool is unavailable for the rest of this turn". The call settles as cancelled or outcome-unknown, so the model and Code Mode programs are told to inspect state rather than to stop using a tool that still works.
  - A durable Code Mode operation that the previous attempt queued but never prepared (no effect digest bound yet, no review) is adopted by the recovering attempt and prepared there, as `docs/tool-approvals.md` describes. Before, every such call was cancelled as `approval_stale` ("The tool or account changed") on recovery. Operations that already have a bound digest or a linked review keep the existing stale check.

- 30c013a: A model response stream now counts as progressing only when an event carries model output: a content delta (text, reasoning, tool-call arguments), a finished output item, a partial image, the end of the response, or untyped data such as a chat-completion chunk. Status, structural (`response.output_item.added`, part added or done) and unknown event types keep only the silence bound alive. Before, every event except seven keepalive names counted as progress, so a wedged Codex WebSocket response that kept sending such events ran until the 30-minute whole-request deadline instead of failing after the 10-minute progress bound. Codex HTTP SSE still keeps only the silence bound. Every stream timeout now records what the stream sent (event and progress counts, the latest event type, and the time since progress), and the worker logs each failed or timed-out model request (`model request did not complete`) under the attempt's hashed `correlationId`, with reviewed public fields for the timeout class, transport and stream counts.
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
- Updated dependencies [7b47ff1]
- Updated dependencies [30c013a]
  - @opengeni/config@6.49.0
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0
  - @opengeni/sdk@6.49.0
  - @opengeni/codex@6.49.0
  - @opengeni/observability@6.49.0
  - @opengeni/capabilities@6.49.0
  - @opengeni/xai-subscription@6.49.0
  - @opengeni/codemode@6.49.0
  - @opengeni/decisions@6.49.0
  - @opengeni/interaction@6.49.0
  - @opengeni/tool-gateway@6.49.0
  - @opengeni/vaults@6.49.0
  - @opengeni/jev@6.49.0
  - @opengeni/agent-proto@6.49.0

## 6.48.0

### Minor Changes

- 0c0b9a0: The delegation, Better Auth and GitHub App manifest-state secrets can now be rotated with an overlap. During a rotation, set the value being retired as `OPENGENI_DELEGATION_SECRET_PREVIOUS`, `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` or `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS`, and it is still accepted wherever that secret is verified or decrypted. New values are always signed with the current secret. Unset, nothing changes. See "Rotating signing secrets" in docs/deployment.md for the steps and the effects that remain.

  - `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` keeps Better Auth on versioned secrets; set it from the first Better Auth rotation on. `bun run auth:reencrypt-tokens` (in the API image) re-encrypts stored sign-in tokens under the current secret, so the previous one can be dropped.
  - Verification functions in `@opengeni/contracts` and `@opengeni/github` (`verifyDelegatedAccessToken`, `openCallingWorkspaceProof`, `verifyCallingWorkspaceProof`, `readSignedState` and related) also accept a list of secrets, current first; a single string works as before.
  - The API refuses to start with a `_PREVIOUS` value that has no current value or equals it, with `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` but without `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`, and while rotating the delegation secret without `OPENGENI_ENROLLMENT_SIGNING_SECRET` and `OPENGENI_STREAM_TOKEN_SECRET`.
  - The API request log records, for every request with a delegated token, its principal kind, which Opengeni minter it came from, its envelope and whether the current or a retired delegation secret verified it (`delegatedKey`), so a rotation shows who still uses the old value. `signedDelegatedAccessTokenClaimsWithKey` in `@opengeni/contracts` returns which secret verified a token.

- f073941: On managed sandboxes the Codemode bearer file now belongs to one turn attempt instead of one chat. Every command a turn runs names that attempt's own file in `OPENGENI_CODEMODE_TOKEN_FILE`, and the attempt seeds and renews only that file. A process left running keeps its own attempt's bearer after the attempt ends, so its Codemode calls get the `agent_attempt_caller_stale` refusal instead of following whichever turn wrote last; this matches Connected Machines, where each command already receives its own attempt's bearer. Files of other attempts are removed once their bearer has expired (65 minutes without a write). Commands a person runs through the app (terminal, file and Git operations) name no bearer file, like the box's terminal server.

  - `codemodeTokenFileForSession(manifestFile, sessionId)` is replaced by `codemodeTokenFileForAttempt(manifestFile, { sessionId, attemptId })`, and `codemodeTokenFileFromEnvironment` takes the same `{ sessionId, attemptId }` owner.
  - `buildOpenGeniAgent` requires `codemodeTokenAttemptId` together with `codemodeTokenSeed` and `codemodeTokenSessionId`.

- b5244bb: Sessions keep their system prompt and tool descriptions fixed for each live history and model (prompt epochs, `docs/prompt-epochs.md`), so releases and session state changes no longer rewrite a prefix an earlier request already sent. The session's own instructions changed mid-session arrive as one `<opengeni_session_instructions>` developer item with a line diff against the epoch's instructions (or the full text when that is smaller), a Skill save appends an `<opengeni_skill_catalog_update>` with only the changed entries instead of the whole Skill index, and Skills whose files changed without a new name or description are named in an `<opengeni_skill_updates>` item so the model reads them again. Compaction or a model switch starts the next epoch, which renders afresh. Adds migration 1938 (`session_prompt_epochs`). Existing sessions record their current render on their next request, so their bytes do not change.
- fa0866b: Build each sandbox admission's compute policy once, with every bound required. `acquireLease` takes `computePolicy` (from `sandboxComputePolicy(settings)`, or the named `"unbounded_test_fixture"` opt-out) in place of the separate `sandboxPlanLimits`, `subscriptionPlansEnabled` and `sandboxFleetLimits` fields, so leaving one out can no longer mean "no limit". The spawner result now carries a `createAdmission`, and `establishSandboxSessionFromEnvelope` requires it for `create-or-restore` (it replaces `createIdentity`), so only the holder lease admission elected can create a provider box. A deployment that configures subscription plans, plan limits or fleet limits must enable `OPENGENI_SANDBOX_OWNERSHIP_ENABLED`: startup refuses that configuration otherwise, because the unowned per-run path creates boxes outside any lease.
- 8a877ea: Self-hosting is easier to install and run.

  - `docs/self-hosting.md` installs Opengeni on one VM (k3s) or an existing cluster in a few commands, with the essential settings, models (OpenAI, Anthropic, Claude on Amazon Bedrock), email, GitHub, sandboxes, upgrade, rollback, backups and troubleshooting.
  - The Helm chart adds an opt-in `values.self-host.yaml` profile: set `publicUrl` and the allowed sign-up addresses, and the chart derives the ingress, TLS and URLs and creates every Secret it needs, never overwriting existing keys. Missing required settings stop the install with the setting to fix.
  - `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while a deployment has no account, email sign-up needs this code, so nobody who learns an allowed address can create the first account before you. The sign-up form asks for it (client config `setupCodeRequired`), and once an account exists it is no longer asked for. The self-host profile generates it and the install prints how to read it.
  - `helm test` runs a smoke check that the API, TLS, sign-in, a model reply and a sandbox command work, with PASS, FAIL or SKIP per check.
  - `deploy/stacks` adds production values for Temporal, NATS, ingress-nginx, cert-manager and external-secrets.
  - Managed email can send through Amazon SES: `OPENGENI_MANAGED_EMAIL_DELIVERY=ses` with `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` uses the AWS SDK default credential chain, so no email key is stored. Resend stays the default.
  - Microsoft sign-in works with a single-tenant Entra app: `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` limits sign-in and SSO admin consent to that tenant. `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` offers Entra ID single sign-on to every organization; it is on in the self-host profile and off by default.
  - Existing deployments render and behave as before.

- 6d14672: Agents can use AWS through an IAM role, with no long-lived keys. A workspace admin sets the role with `PUT /v1/workspaces/:workspaceId/aws-role` (`putWorkspaceAwsRole` in `@opengeni/sdk/workspace-integrations`); Opengeni generates the external ID for the role's trust policy. The worker assumes the role with its own AWS identity (EC2 instance profile, EKS IRSA or Pod Identity, or environment) and gives agent commands `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, when set, `AWS_REGION`, renewed before they expire. A refused AssumeRole shows the agent and the person why and how to fix it, without blocking the turn. Operators opt in with `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true`; the worker honors `AWS_ENDPOINT_URL_STS`. Setup: `docs/credentials.md#aws-iam-roles`.
- cca5130: Workspace cloud identities for AWS, Azure and Google Cloud, and cloud secret stores as vaults. Opengeni signs a short-lived token for each workspace (subject `workspace:<id>`) as its organization's OpenID Connect issuer; the customer's cloud trusts it for that workspace and agent commands get the cloud's standard variables and files, renewed before they expire: AWS keys through `AssumeRoleWithWebIdentity` (no worker AWS identity or `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` needed), an Azure federated token file (`AZURE_FEDERATED_TOKEN_FILE`, `ARM_USE_OIDC`), and a GCP workload identity federation configuration (`GOOGLE_APPLICATION_CREDENTIALS`). Admins set them with `GET/PUT/DELETE /v1/workspaces/:workspaceId/cloud-identities[/:cloud]` and test them with `POST …/:cloud/verify` (`getWorkspaceCloudIdentities`, `putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity`, `verifyWorkspaceCloudIdentity`). AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect as read-only vault providers that authenticate with the same identity, link per workspace like any provider vault, and resolve values at execution time. The `/aws-role` routes and external-ID roles keep working unchanged. Setup: `docs/credentials.md#cloud-identities`, `docs/external-vaults.md#cloud-secret-stores`. Installs on a private network can publish the issuer's discovery document and public keys to a public bucket (`OPENGENI_IDENTITY_ISSUER_URL`, `OPENGENI_IDENTITY_ISSUER_BUCKET`); the signing key stays in Opengeni. Organization admins rotate the signing key with `POST /v1/organizations/:organizationId/identity/rotate` (the next key is always published ahead and starts signing a day after clouds can read it; the previous one stays published) and publish again with `POST …/identity/publish` (`rotateOrganizationIdentityIssuer`, `publishOrganizationIdentityIssuer`).
- fd4c5e3: Git on a Connected Machine now acts as the person for a chat's repositories attached through Your GitHub, as it does in a managed sandbox. Each command the chat runs there carries the attempt's short-lived Git broker bearer and the routes for those repositories in its own process environment (`OPENGENI_PERSONAL_GIT_PASS_<n>` and `GIT_CONFIG_COUNT` entries); nothing is written to the machine, and other repositories keep the machine's own credentials. When the person's identity can't be used, Git for those repositories stops with the reason and the link to reconnect Your GitHub instead of using the machine's identity. SSH remotes stay with the machine's own route, and a machine Git rule for exactly a repository's https URL keeps the machine's route for what it rewrites (`pushInsteadOf` for pushes, `insteadOf` for fetches and explicit push URLs); the agent checks the push URL before pushing. The system prompt of a Connected Machine chat, and the workspace layout of a chat that moved onto one, name the remotes that act as the person and point pull request work to the `github_personal__*` tools.

  - `transientExecEnvironment` (Connected Machine sessions, routing and compute deps) may return a promise; a provider that fails no longer affects the command.
  - `mergeGitConfigEnvironment` merges two `GIT_CONFIG_*` layers of a command environment; a credential profile's Git helper and Opengeni's entries now both apply.
  - `repositoryIdentitiesFor` takes `{ byRemote: true }` to list only the person's repositories by their https remote.

### Patch Changes

- c5a00a6: Azure Monitor alerts can start automations without a hand-written webhook format. `WEBHOOK_FORMAT_PRESETS` has `azure-monitor`, which reads the Azure Monitor common alert schema that metric, log search and activity log alerts share. An action group's webhook can't sign, so the preset uses the `url_token` scheme: the person adds a secret of their own to the URL they give the action group and pastes the same secret into the source. The event type is the alert's monitor condition, `Fired` or `Resolved`; an alert in one state runs automations once however often Azure sends it, and its resolution is a separate event. The whole alert is the event's data, so conditions match fields such as `data.data.essentials.severity`, and the source's event-type catalog lists both types with those fields.

  "Add a source" and an agent's Add trigger offer Azure Monitor by name, and agents add it with `event_sources_create_webhook` and `preset: "azure-monitor"`. `@opengeni/react/automations` adds the `azure-monitor` event source choice and `eventSourceChoiceSecretIsOwn(choice)`, and `PastedWebhookSetup` gains an optional `ownSecret` for an app that shows no secret to paste back, so the console no longer says such an app "shows" one. `EventTypeFamily` and `EVENT_TYPE_NAMES` gain `azure-monitor` ("Alert fired", "Alert resolved"). A source waiting for its URL secret names the app in its reason. No migration: the preset's name fits what a stored format's `preset` already allows, so servers and workers from before it read these sources unchanged.

- de9c5ad: Fixes from testing Amazon Bedrock live. A new chat, schedule or worker that names no reasoning effort now gets the deployment effort fitted to its model, so Claude Sonnet 4.6 no longer fails with the default `xhigh`. On Bedrock's Chat Completions route (Amazon Ergo), tools beyond Bedrock's strict-tool limits (20 strict tools, 16 union-typed parameters) are sent non-strict, so agent turns no longer fail with HTTP 400. A Bedrock refusal or rejected AWS credentials now names Amazon Bedrock instead of a connected Claude account. A system inference-profile ARN for the EU profile keeps its EU residency.
- 35cec06: Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1943), so the read takes one small row and never loads the captured request.
- d715ccd: A sandbox checkpoint that this deployment's Modal credential is not allowed to delete (its workspace or environment differs from the one it was made in, as after staging's move off the shared `main` environment) no longer retries forever. After 5 refusals in a row it becomes `delete_fenced`: checkpoint GC stops claiming it and the `OpenGeniSandboxCheckpointDeletionFailed` alert resolves, while the info-level `OpenGeniSandboxCheckpointDeletionFenced` shows for an hour after the first ones appear or more become fenced. Any other deletion failure resets the count and retries as before. The fence itself is unchanged. Only the owner's routines move a fenced checkpoint; registering its provider object again is refused until then. The migration owner lists fenced checkpoints with `opengeni_private.list_fenced_sandbox_checkpoint_artifacts_v1` and resolves them with `opengeni_private.resolve_fenced_sandbox_checkpoint_artifacts_v1`: `requeue` hands them back to GC once the credential owns their binding again; to delete the objects with the owning credential, `reserve` them first (new state `delete_reserved`, which nothing else moves and nothing hands back), then record `deleted`, both under a reservation id the job picks, so repeating a call is safe. `@opengeni/runtime` exports `ModalCheckpointBindingFencedError` for the refusal.
- f9a27de: Claude models that don't support mid-conversation system messages no longer fail a turn after a background command result, a tool load or another runtime notice arrives. Before, Opengeni sent those notices as `role: "system"` messages to every Claude model. Claude Sonnet 4.6, Opus 4.6 and 4.7, Haiku 4.5 and Sonnet 5 reject that with HTTP 400 ("role 'system' is not supported on this model"), on Amazon Bedrock and the Claude API alike, and the chat then stayed broken. The model profile now says which models accept them (Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5, Opus 5 and Opus 4.8). Every other model, including models without a profile, gets those notices as user content where they arrived, after a fixed "Opengeni system message" lead-in, so the prompt cache keeps working. A chat that already failed this way recovers on its next turn.
- f19ce96: A compute sandbox's disk now grows while it runs when it fills up. When its agent reports less than 2 GiB free, the API asks compute to make the disk 8 GiB longer, up to `OPENGENI_COMPUTE_DISK_GROWTH_MAX_MIB` (default 32768 MiB; `0` turns it off). The sandbox's host books and lengthens the disk where it runs and the guest grows its file system live; nothing is moved or restarted. The default disk of a new sandbox is unchanged. Compute's control service gains `POST /v1/sandboxes/{id}/grow-disk` (ADR 49), and `ComputeControlClient` gains `growDisk`. A host busy with the sandbox, short of disk or from an earlier release refuses without moving it, and the API asks again later. Control services, hosts and the API roll out in any order.
- b2ab0ae: A customer's Claude account out of credits no longer counts as a platform model-call failure. Claude refuses an account with no credits left, or at the API usage limit its owner set, with HTTP 400 `invalid_request_error`; model-call attribution read any 400 as our own malformed request, so every capacity-wait recheck of an organization whose keys were all out of credits was counted as `failure_origin="platform"` and kept `OpenGeniModelCallFailureRatioHigh` firing until someone topped up. A 400 is now classified from a bounded clone of its body, like a 404: that exact wording is the closed provider-account refusal `credits_exhausted` (`customer_provider` on customer-managed providers, still `platform` on the deployment's own account), and such a refusal is no longer counted as an invalid request either.
- f26c15a: GitHub `pull_requests_list` now reports which pull requests merged (it always said `merged: false` before), with `mergedAt` and `closedAt`, and can list by last update (`sort: "updated"`, `direction`). `workflow_runs_list` adds each run's `headCommitAt`.
- 6a78610: Cold restores on OpenSandbox with the desktop image work again. The workspace restore moves an entry by copying and removing it when overlayfs refuses to rename a directory from an image layer (EXDEV), in the swap and in its rollback, and the desktop image no longer bakes files into `/workspace`. A failed restore now logs the restore script's exception class, errno, fixed message and script line, never file names. The Helm chart gives the pods' IRSA role one stable STS session name (`AWS_ROLE_SESSION_NAME`, the release's full name by default, overridable), and the Amazon Bedrock docs explain how to read per-user Bedrock costs in CUR.
- b3a3de3: With Opengeni's pinned Agents SDK, a turn no longer fails with "Live sandbox sessions cannot change manifest environment variables" after the chat moves to another sandbox (for example a Connected Machine) and the same turn starts another run, such as after context compaction. A live sandbox keeps the environment it was started with. If, after such a move within the turn, the new sandbox refuses the next run for another manifest reason, the turn continues in a fresh attempt on the committed sandbox instead of failing. A sandbox that conflicts with the agent without a move still fails the turn as before.
- 096b167: Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
- 3b66823: A person's own Chrome no longer reads as connected after its computer has gone away, and an agent that can't reach it, or a computer listed on the Connected Machine card, now gets the way to fix it or reach it.

  - A Chrome profile is connected only while the computer it is on is connected. A computer that stopped without saying goodbye (turned off, reinstalled, its connection lost) used to leave its profiles "connected" with their tabs, for days, in discovery and in `GET /v1/attached-browsers`. They now read disconnected from when its connection ended, and connected again as soon as it is back; nothing is rewritten. Its bridge shows offline as before. A computer enrolled in two workspaces lists its profile as the copy that opening it by id uses, so a live shared copy no longer stands in for an expired personal one. Open browser lists reread their profiles' state every 20 seconds while the page is visible, so both a lease running out and the computer coming back show within that time. Ending a session whose machine's lease only ran out still tears it down on that machine as before; only a recorded disconnect or a removed machine counts as gone.
  - A person's own computer that is set up again (a reinstall, or its agent enrolled anew) gets a new enrollment while the old one stays, offline, until they remove it. Its Chrome profile keeps its id, but when it announced itself to the new enrollment it was refused as "already owned by another active enrollment", so it stayed on the old, unreachable machine. It now moves to the new enrollment when the old one is offline and both are the same person's own machines (personal scope, same organization membership). A connected machine, or anyone else's or a workspace machine, keeps its profiles as before, and so does one whose lease renewal is in flight. Migration 1919 widens the database guard on that move to match and keeps its search path pinned with `pg_temp` last.
  - Opening or using a person's Chrome whose profile is disconnected or whose computer is offline now refuses with HTTP 409 and the new error code `attached_browser_unavailable` (added to `ErrorCode` in `@opengeni/contracts`), with a message that says the person reconnects it on that computer. An agent's tool that gets it posts the Chrome setup card and tells the agent so, as it already did when no profile was connected at all. Before, it was a bare `conflict`: "Attached browser machine is unavailable".
  - The Connected Machine card's result tells the agent, for each listed computer it can reach now, the placement that opens it (`computer_open` or `browser_open` with `{"kind":"connected_machine","sandboxId":...}`), and that this chat then runs there. A computer set up again under the same name leaves an older entry offline; the result names each such name once, so the agent no longer sees the same computer twice.

- fca0257: Model request failures are now classified once, at the provider boundary, into a closed class (`classifyModelProviderFailure` in `@opengeni/runtime`), and the worker maps that class to its recovery policy instead of matching error text. An HTTP 408 with which a provider says it timed out before answering now retries the same turn within the ordinary provider recovery budget instead of failing it. The six-hour offline wait for an unreachable model endpoint now also requires the worker's own connectivity check to find the machine offline; an online machine whose endpoint refuses connections (for example a misconfigured custom endpoint) keeps the ordinary short budget and fails within about two minutes.
- 1d542d2: Chat visualizations no longer load scripts from a public CDN. The helpers' Floating UI (tooltips) and Lucide (icons) libraries are inlined from exact npm versions pinned in the repository, so a deployment whose users' browsers cannot reach unpkg.com still shows tooltips and icons, and the stock visualization document makes no third-party request. Lucide is inlined only into documents that use it. The bundled `visualize` Skill's `assets/helpers.html` inlines Floating UI the same way and ships Lucide as `assets/lucide.html` for previews and standalone exports, and its guidance notes that some deployments block external resources. `@opengeni/react` now publishes `THIRD_PARTY_NOTICES` for the inlined libraries.
- 062843d: `ws` is now 8.23.0 (was 8.21.1), which fixes GHSA-37g9-w4hg-h9qr: a peer could exhaust memory by making `ws` queue automatic pong replies without limit.
- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [f073941]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [77d5478]
- Updated dependencies [5a0d37d]
- Updated dependencies [708137a]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [f9a27de]
- Updated dependencies [9ffd844]
- Updated dependencies [f19ce96]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [b2ab0ae]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [b68dfb7]
- Updated dependencies [5a03283]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [01ca9c3]
- Updated dependencies [b5244bb]
- Updated dependencies [5c90dd0]
- Updated dependencies [8dd0422]
- Updated dependencies [9c839d3]
- Updated dependencies [fa0866b]
- Updated dependencies [580f8b7]
- Updated dependencies [096b167]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [21d4bbf]
- Updated dependencies [8397eb4]
- Updated dependencies [23de966]
- Updated dependencies [3b66823]
- Updated dependencies [fca0257]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
  - @opengeni/config@6.48.0
  - @opengeni/contracts@6.48.0
  - @opengeni/observability@6.48.0
  - @opengeni/sdk@6.48.0
  - @opengeni/codemode@6.48.0
  - @opengeni/agent-proto@6.48.0
  - @opengeni/network@6.48.0
  - @opengeni/vaults@6.48.0
  - @opengeni/codex@6.48.0
  - @opengeni/capabilities@6.48.0
  - @opengeni/decisions@6.48.0
  - @opengeni/interaction@6.48.0
  - @opengeni/tool-gateway@6.48.0
  - @opengeni/xai-subscription@6.48.0
  - @opengeni/jev@6.48.0

## 6.47.0

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0
  - @opengeni/sdk@6.47.0
  - @opengeni/capabilities@6.47.0
  - @opengeni/codemode@6.47.0
  - @opengeni/codex@6.47.0
  - @opengeni/config@6.47.0
  - @opengeni/decisions@6.47.0
  - @opengeni/interaction@6.47.0
  - @opengeni/observability@6.47.0
  - @opengeni/tool-gateway@6.47.0
  - @opengeni/vaults@6.47.0
  - @opengeni/jev@6.47.0
  - @opengeni/agent-proto@6.47.0
  - @opengeni/network@6.47.0
  - @opengeni/xai-subscription@6.47.0

## 6.46.1

### Patch Changes

- Updated dependencies [a33cfa9]
- Updated dependencies [cbfb8a7]
  - @opengeni/contracts@6.46.1
  - @opengeni/sdk@6.46.1
  - @opengeni/observability@6.46.1
  - @opengeni/capabilities@6.46.1
  - @opengeni/codemode@6.46.1
  - @opengeni/codex@6.46.1
  - @opengeni/config@6.46.1
  - @opengeni/decisions@6.46.1
  - @opengeni/interaction@6.46.1
  - @opengeni/tool-gateway@6.46.1
  - @opengeni/vaults@6.46.1
  - @opengeni/jev@6.46.1
  - @opengeni/agent-proto@6.46.1
  - @opengeni/network@6.46.1
  - @opengeni/xai-subscription@6.46.1

## 6.46.0

### Minor Changes

- 61ee612: Event automations can start one run per subject and wait for a quiet period. `events.runPerSubject` splits pending events by their subject (a pull request, an issue, a thread) into separate runs and holds a subject's next run while its previous run's chat is still working; `events.quietSeconds` (0 to 900) waits until no new event about a run arrived for that long, and at most three times that after the first. Both are optional and off by default, so existing automations behave as before; the automation form offers them under Advanced ("One run per subject", "Wait for quiet"). The PR reviewer's ready-made trigger now also listens for new commits and reopened pull requests, with one run per pull request after 120 quiet seconds, so it re-reviews after pushes. A new bundled `code-review` Skill (`builtin:code-review`), adapted from OpenAI Codex's Apache-2.0 review rubric, gives every chat a review procedure: pin the head, review the whole merge-base diff, hunt for commonly missed defect classes, verify findings, and handle re-reviews.
- 1cb7489: The organization identity and the workspace agent identity are retired. The Instructions page, workspace Agent defaults and organization settings no longer show their editors, and neither reaches a prompt: new chats take no identity from `settings.sessionAgentDefaults.identity`, and workspace governance no longer includes the company profile. A migration moves each workspace's existing identity text into its workspace instructions and clears the setting. A chat that started with an identity keeps its system prompt unchanged and gets a short note once. For chats with an agent configuration, the earlier-settings workspace `agentInstructions` persona now applies as it does for other chats: only while no workspace instructions are active. The agent tools `company_profile_propose` and `company_profile_confirm` are no longer offered. `sessionAgentDefaults.identity` stays accepted but is deprecated and ignored, and the company-profile REST routes and SDK methods are deprecated; set a distinct agent's identity per session or through Agents.

### Patch Changes

- fe2f816: Claude requests send earlier signed thinking the same way on every later request, so a new message (a person's next turn, a machine continuation or a compaction checkpoint) only appends to the cached prefix. Before, whether earlier thinking issued under another system prompt was sent depended on where the latest turn started: the reply in progress kept it, and the next turn left it out, rewriting the conversation from that block on at full cache-write cost. On Claude's own API, that thinking now stays native and Claude's `drop_block` drops it itself; elsewhere it is left out from the start. Thinking from another model or account is left out wherever it sits, instead of being refused once and retried.
- 9b610ba: More update approvals show what changes. Before asking, Opengeni now reads the current value with a paired read and saves it with the approval as `ToolReviewContext.before`, so the card and Details show a before/after diff for workspace settings, the sidebar layout, app status and settings, connector tool permissions and other app actions with a matching read. A tool in another service can declare a read-only tool as its read in its tool `_meta` under `opengeni/currentValueRead` (Gmail drafts, Google Calendar events and Linear issues come declared); the read runs under the same person's access, only when a direct call of it would run without asking, with a bounded timeout and no retries, and falls back to naming the fields when there is no read or it fails. `ToolReviewContext.before` gains an optional `source` and `after` an optional `merges` list. Secrets stay masked, and a paired read's values show only to the person they were read as. Older clients ignore the new optional fields.
- 3b5a4e9: Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

  Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.

- 0d7ccc9: An optional, connection-backed or Codex Apps server's eager tools now stay behind tool search on every kind of turn. Before, a turn started by a message left them out of the first request and a turn resumed by an approval or an answer to the agent's question listed them, so the tool list flipped between attempts of one chat and lost the prompt cache each time.
- afc0654: A command for a compute sandbox whose host has no room to wake it no longer waits out its start timeout: the host answers at once, and Opengeni wakes the sandbox on a host with room and sends the command again. The event bus request connection now sends request headers with resent deliveries too, and its `RequestReply` gains an optional `resent` flag.

  One compute sandbox can no longer end the agent link of every sandbox on its host: the gateway refuses an operation whose fields are out of bounds, such as a malformed header, for that sandbox's session alone, and the host refuses it before forwarding it.

- e512907: computer_act's description now says that a device simulator or emulator window (an iOS Simulator device, an Android emulator) takes pointer, scroll and keyboard input unreliably even when the action completes, and to drive such a device with its own tools (simctl or idb, adb) when available, using computer_observe to see it.
- a7bab35: computer_observe now says how to save its screenshot to a file (Code Mode target screenshot or the shell client --save-image), like browser_screenshot.
- e512907: Observing a computer window whose picture cannot be taken (for example while a dialog sticks out past it) now returns its elements with a note saying why there is no screenshot, instead of failing the whole observation. A window that cannot be read even when tried again is refused with its own explanation instead of a generic "workspace temporarily unavailable — retry".
- bff72c2: Operators can tell their own tool (MCP) server outages from customers'. The MCP lifecycle and tool-call metrics gain an `origin` label (`platform` or `customer`; servers a customer attached are `customer`), and a turn a customer's required tool server failed counts as `failure_origin="customer_tool_server"`, not as a platform failure. The critical `OpenGeniMcpStrictConnectFailed` alert and the MCP failure-ratio alerts now cover only servers Opengeni runs (series without the label still count), and the new warning `OpenGeniCustomerMcpStrictConnectFailed` tracks customers' servers. Existing metric names and labels, API and SDK shapes, and what customers see are unchanged.
- 7b4cc45: A turn reaches the model sooner. Listing the tools of Opengeni's own MCP server (about 0.2 s in production) used to finish before the turn's other pre-request work could start; it now runs alongside that work and is joined just before the agent is built, so the first request has exactly the same tools and a failed required list still fails the turn before any model call. `prepareTools` gains an optional `eagerToolListing: "host-joins"` mode that returns the in-flight lists on `eagerToolsListed`; without it nothing changes.
- d8ffc27: A chat created on a Connected Machine keeps its system prompt when it moves to the deployment's managed sandbox and back. The worker rewrites the turn's settings to the route it runs on, and the system prompt followed that rewrite, so every such move started a new cached prefix. The prompt now follows the session's own backend (`homeSandboxBackend`); on the managed sandbox, the workspace layout item says what working there means.
- de638bb: A connect timeout to the internal API while a turn prepares its required first-party tools now keeps the same turn recovering until the API answers, as a refused connection already did, instead of failing the chat and pausing its goal.
- b4865b5: When a connector's address gives no answer, tool search now tells the agent why in plain words (the address could not be found, is not allowed, or refused or timed out), that it is not a sign-in problem, and that it is tried again on every turn, instead of a bare "could not connect (Error)".
- 1ebd49e: An Opengeni workspace connected to another Opengeni deployment's MCP (for example staging connected to production) now loads its tools. The runtime marks every request to Opengeni with a signed calling-workspace header, and the receiving deployment treated it as one of its own workspaces: it found nothing and answered every request, including `initialize`, with a retryable `503`. A proof this deployment can't open, or one naming a workspace whose organization isn't here either, now means what no header means: an outside client, which the connection's own credential governs. The EU-only checks for this deployment's own workspaces are unchanged and still fail closed, including for a workspace it has deleted; an expired proof it signed is still refused with `403`. MCP OAuth consent treats another deployment's workspace the same way. When the check can't be made, the `503` now says what couldn't be confirmed (`details.code: "content_flow_unchecked"`) instead of a generic "temporarily unavailable".

  Connection settings now say when a connector's server answered connecting or loading its tools with an error, for example "Couldn’t load its tools: the server had a problem (HTTP 503)." and when it was last tried, instead of a plain Connected. Only the status is kept, never the server's text, and the next successful tool listing clears it.

- 92118df: Personal instructions: each person has their own short instruction text in a workspace, under Knowledge > Instructions > Personal. Only they can open or change it on the tab (row-level security on their own subject; admins can't read it there); people they share a chat with can see it in that chat. It reaches the turns they start, and the agents those chats start, as its own context item after the workspace's rules, which win on conflict (in a shared chat, each turn uses the instructions of the person who sent it). When the agent learns a lasting preference such as "write me shorter", it saves it there with `instruction_policy_save` and target `"personal"`, following the Instructions learning mode: Automatic applies it with an Undo card in chat, Review first leaves an Apply/Dismiss card, Off saves nothing. New SDK methods `getPersonalInstructions`, `savePersonalInstructions`, `listPersonalInstructionHistory`, `getPersonalInstructionChange` and `decidePersonalInstructionChange` back the tab and the card. Existing personal preference Skills are unchanged; a person can ask the agent to move one.

  Instruction edits no longer rewrite a running chat's prompt. A chat now pins the workspace agent identity and earlier-settings workspace instructions its system prompt was built with; an edit reaches it as a short note appended before its next message, and new chats use the new text. Prompt caching of running chats survives instruction changes.

- 140d90c: When a model provider reports exhausted API credits, the chat now waits on the existing provider-capacity path, tells its owner once, and keeps incoming work queued until credits return or the model changes.
- 0d50654: Managed sandboxes no longer save the platform's credential files in the workspace. Git provider tokens, each chat's binding tokens and personal GitHub broker passes, and the Codemode bearer were written under `$HOME/.opengeni`, and a managed sandbox's home directory is its workspace, so workspace archives and snapshots saved them and later sandboxes restored them. They now live in `/tmp/opengeni-credentials` on the sandbox (mode 0700, refused when it is a link or another user's directory), outside the workspace; a replaced or restored sandbox gets them again from the next turn's setup. `OPENGENI_GIT_CREDENTIALS_DIR`, `OPENGENI_GIT_TOKEN_FILE` and `OPENGENI_CODEMODE_TOKEN_FILE` default to that directory. A sandbox that was already running keeps its old manifest, so Opengeni's commands and the `git`, `gh`, `glab`, `az` and askpass helpers replace exactly the old default path with the new one; a path set to anything else is used as given. Connected Machines are unaffected.

  The Git credential helpers move with the tokens and Git runs them through `/bin/sh`, so a sandbox whose `/tmp` is mounted noexec still authenticates. Git setup and renewal and the per-turn Codemode bearer seed remove the old token files from `.opengeni` in the workspace (only regular files with the platform's names that nothing wrote for 65 minutes, so an earlier release's worker still serving the same sandbox keeps its files, never through a link, and only when the home directory is the workspace), along with personal GitHub broker passes a stopped worker left staged in the workspace for more than ten minutes. Archives and snapshots taken before the upgrade still contain the copies present when they were taken. GitHub App tokens and Codemode bearers in them expire within an hour of minting and broker passes within five minutes; tokens an embedding host supplies for GitLab, Azure DevOps or other bindings last as long as the host issues them for, so a host that issues long-lived tokens should rotate them. See "Platform credential files in sandboxes" in `docs/credentials.md`.

- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- df619e3: A turn no longer fails when its workspace machine's agent is replaced while the turn's setup runs. After a compute box is restarted because its agent stopped answering, the restart ends the old connection's record and no command is sent to it any more: the next command waits for the box's new agent, and a command sent while that recovery is still under way waits for it or for an agent that answers a ping. Before restarting such a box, the worker asks the control service once, with a time limit, to wake it; when compute-control supports moving a box (ADR 38) and another host has room, this moves a box asleep on a full host there. A box whose agent hangs while it is running is restarted after a short answer window. The restart call itself is never retried. A command stopped while it is still being admitted, or while its start is in flight to an agent that is then replaced, is never started afterwards, on compute and Connected Machines alike; Stop also ends its wait for a recovery at once. A command whose admission fails before its start was sent anywhere (for example it timed out waiting for the restarted box's agent) now says it was never sent, so a never-started setup script can be retried safely. If the agent is replaced while setup only checks whether the Sandbox Environment is already set up (or stages its script), the same turn retries setup. The setup script itself is still never run twice after its command was sent, now also when no shared setup coordinator is in use; a script command the machine provably never received or could not start is replayed after a restart, on compute and Modal alike. `runOwnedSandboxSetup` and `SandboxLifecycleHookContext` gain an optional `runRigSetupScript` wrapper around that one command; `UnresponsiveComputeMachine` gains an optional `wakeAgent`; `ComputeAgentPlane` gains an optional `releaseConnection`.
- 0d5ea1f: A model response that both calls a deferred tool it already knows and finds that same tool with native `tool_search` no longer stops the turn with "Client tool_search execute() returned a tool that conflicts with an existing available tool." The search handed the runner the bare tool while the call bound a wrapped copy, and the SDK rejects two objects for one tool name. Tools bound outside the agent's tool list (native search results and remembered deferred names) now get the agent's own view of the tool, the same object its tool list carries, so they also run with the repeat guard, oversized-result store, finished-command and setup-notice wrappers like listed tools. If the two ever still differ in one response, the search's object is kept and a `tool_search_identity_conflict` warning names the tool. `repeatGuardedToolResolver` and `commandCompletionToolResolver` are replaced by `agentToolViewResolver`.
- Updated dependencies [f7f8bcb]
- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [bff72c2]
- Updated dependencies [6bd83aa]
- Updated dependencies [de1f115]
- Updated dependencies [9c959f6]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [8e9173a]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [2abbfc8]
- Updated dependencies [12bfd00]
- Updated dependencies [bf249dd]
- Updated dependencies [641c896]
- Updated dependencies [8f56247]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [4ce4d70]
- Updated dependencies [1cb7489]
- Updated dependencies [0d50654]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [2f3e3c3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/sdk@6.46.0
  - @opengeni/contracts@6.46.0
  - @opengeni/config@6.46.0
  - @opengeni/observability@6.46.0
  - @opengeni/capabilities@6.46.0
  - @opengeni/codemode@6.46.0
  - @opengeni/codex@6.46.0
  - @opengeni/decisions@6.46.0
  - @opengeni/interaction@6.46.0
  - @opengeni/tool-gateway@6.46.0
  - @opengeni/vaults@6.46.0
  - @opengeni/jev@6.46.0
  - @opengeni/agent-proto@6.46.0
  - @opengeni/network@6.46.0
  - @opengeni/xai-subscription@6.46.0

## 6.45.1

### Patch Changes

- a4005ea: Turns in Rig sessions with a ready Modal image start faster. Choosing that image needs the Modal workspace behind the configured credential, which every such turn looked up again with a new Modal client before its session settings could load. Each worker and API process now looks it up once per credential and environment, within 3 seconds, and remembers a failed or timed-out lookup for 30 seconds (turns then use the plain image and setup, as before), as the compute backend already does. Snapshot deletion, adoption and lease checks still ask Modal every time.
- Updated dependencies [56810e5]
- Updated dependencies [33058b9]
  - @opengeni/contracts@6.45.1
  - @opengeni/config@6.45.1
  - @opengeni/capabilities@6.45.1
  - @opengeni/codemode@6.45.1
  - @opengeni/codex@6.45.1
  - @opengeni/decisions@6.45.1
  - @opengeni/interaction@6.45.1
  - @opengeni/observability@6.45.1
  - @opengeni/sdk@6.45.1
  - @opengeni/tool-gateway@6.45.1
  - @opengeni/vaults@6.45.1
  - @opengeni/jev@6.45.1
  - @opengeni/agent-proto@6.45.1
  - @opengeni/network@6.45.1
  - @opengeni/xai-subscription@6.45.1

## 6.45.0

### Patch Changes

- e98213e: Amazon Bedrock deployments can run Amazon Ergo 1.0 (`bedrock/global.amazon.ergo-1.0`, `bedrock/us.amazon.ergo-1.0`). It uses Bedrock's OpenAI-compatible Chat Completions route with the existing SigV4 signing, AWS credentials and per-user attribution role, and Opengeni marks the stable prefix for Bedrock's explicit prompt cache. Discovery lists the Ergo profiles the account offers, and usage is priced with cache reads and writes. Claude keeps the native Messages route.
- d0a2a24: A Claude response whose stop reason disagrees with its content no longer fails the turn. A complete tool call that arrives with `end_turn` (or `stop_sequence`) runs like any other tool call, and a `tool_use` stop without a call is an ordinary reply; the response is marked `stopReasonMismatch`. A tool call under an output-limit or pause stop is still refused, and that failure now records the response's stop reason and block types (never content) as its detail, with the request ID.
- 9995fdc: Remove unused internal helpers. When Skills learning is off but workspace instructions can still be saved, the agent's standing-preference guidance now says "Review first saves the rule as pending" instead of "saves it". The worker and API images now check that their shared-library scan runs on every file, including a batch of one, and that it flags the Mesa GLX driver it is told to ignore.

  `opengeni-agent uninstall --purge` no longer claims to be "fully uninstalled": it names the binary it leaves for you (or `uninstall.sh`) to delete, and it no longer prints `systemctl` errors on hosts without systemd. When a re-install finds a running agent too old to restart itself, `install.sh` now says to restart it instead of to connect again.

  Adding a passkey to an account that already has the most it can hold (25) is now refused before the browser creates one, with the same "remove one before adding another" message the save step already gave, so the device no longer keeps a passkey the account refuses.

- 19ffd5f: Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

  A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model, and the Bedrock provider's SDK client never sends a credential of its own. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (<AWS error name>)" instead of the AWS SDK's raw message; the full error stays in the logs.

  `@opengeni/core` and `@opengeni/api-router` no longer export `ModelCredentialReadinessObservation`, and `MODEL_CREDENTIAL_READINESS_OBSERVATION_MAX_AGE_MS` is renamed `MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS`. The workspace model selection input drops `credentialReadinessObservations` (nothing supplied it) and renames `credentialReadinessMaxAgeMs` to `observationMaxAgeMs`, which governs provider-health observations. These are server-internal; the public API and SDK are unchanged.

- 031606f: Amazon Ergo through Vercel AI Gateway keeps its prompt cache from one turn to the next. Bedrock, which serves it, moved the operational notice Opengeni adds after each new message to the top of the prompt, so the first request of every turn read nothing from the cache and paid to write the whole conversation again. That notice, and a tool declaration, now reach Ergo in place as labelled machine-origin user messages. Agent instructions edits, workspace governance and other system or developer messages keep their role. Stored history is unchanged; a chat already running on Ergo misses the cache once.
- 1809c7c: A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting) and keeps link-local and cloud metadata addresses refused. When Opengeni runs in a container, a loopback model URL (`localhost`, `127.0.0.1`, `::1`) is tried in the container first and, when nothing answers there, dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (a hostname or IP; the single-machine profile sets the node's IP), or at `host.docker.internal` (Podman: `host.containers.internal`) where it resolves. Opengeni's own ports go straight to the computer, so a model server on 8000 is not shadowed by the API. A model server inside the container or sharing its network keeps working as before. If nothing answers on the computer either, connecting says to check the server runs and listens on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.
- 462f8fb: With Skills learning Off for a turn, the agent instructions no longer tell the agent to save standing preferences with `skill_save`, which that mode refuses: a personal preference is reported as not saved, and only a workspace rule is saved with `instruction_policy_save`. Other learning modes are unchanged.

  The worker finds its container memory limit the same way as its CPU limit: the tightest limit on its own cgroup and the ones above it, on cgroup v2 or else v1, then the machine's. On cgroup v1 both lookups now walk up from the worker's own cgroup, so a systemd-scoped or host-namespace worker finds its limit. A cgroup path outside the worker's cgroup namespace counts as the root, and only a plain whole number counts as a limit.

- Updated dependencies [e98213e]
- Updated dependencies [e2a6007]
- Updated dependencies [b507368]
- Updated dependencies [1809c7c]
- Updated dependencies [f62bc67]
  - @opengeni/config@6.45.0
  - @opengeni/sdk@6.45.0
  - @opengeni/network@6.45.0
  - @opengeni/contracts@6.45.0
  - @opengeni/codemode@6.45.0
  - @opengeni/capabilities@6.45.0
  - @opengeni/codex@6.45.0
  - @opengeni/xai-subscription@6.45.0
  - @opengeni/decisions@6.45.0
  - @opengeni/interaction@6.45.0
  - @opengeni/observability@6.45.0
  - @opengeni/tool-gateway@6.45.0
  - @opengeni/vaults@6.45.0
  - @opengeni/jev@6.45.0
  - @opengeni/agent-proto@6.45.0

## 6.44.0

### Minor Changes

- b2df3ed: OpenAI-compatible model endpoints can be connected without an API key, for servers such as Ollama, LM Studio, vLLM and llama.cpp that need none: `apiKey` is optional on `createOrganizationCompatibleEndpoint`, a workspace endpoint accepts an empty key, and such an endpoint's setup check, model listing reads and model calls carry no `Authorization` header. A key can be added later, or removed with an empty key, through `replaceOrganizationCompatibleEndpointKey`. Deployments that allow private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`, usually self-hosted) also accept `http` and private, LAN and localhost base URLs, through the same DNS-pinned transport (new `requireHttpsUnlessPrivateNetworkAllowed` option and `allowsPrivateNetworkTargets` in `@opengeni/network`). Hosted deployments stay public-HTTPS-only and now explain that Opengeni's servers call the URL, so `localhost` and private addresses mean Opengeni's network, not the person's. The server decides which addresses it accepts (`compatibleModelBaseUrlRefusal` in `@opengeni/core`); `CompatibleModelBaseUrl` checks only the URL's shape.

### Patch Changes

- 32b770d: Files attached to a later message now reach the agent on every sandbox backend. Modal with S3-compatible storage, and in-container backends with S3-compatible or Azure Blob storage, used to receive attachments as storage mounts. A sandbox outlives the turn that created it and a live sandbox cannot gain mounts, so a file attached after the first turn never appeared and the agent's command on it failed with "No such file or directory". Attachments now always arrive as verified short-lived signed downloads, as they already did for the other backend and storage combinations, and the runtime refuses a file resource that has no download instead of mounting it.
- bf58405: Turns start faster. An OpenAI or Azure OpenAI turn now opens its model WebSocket while the rest of the turn is prepared, so the first model request no longer waits for its own handshake; nothing is sent to the provider until the real request, and a skipped warm-up is logged with its reason. Saving a turn's tool catalog no longer reads every entry back from the database and re-verifies it when the row was just inserted. The Console opened directly no longer downloads the chat's code, and the production web bundle budget is now checked in CI.
- 939617c: A model request in a chat with large photos no longer waits seconds before it is sent. Each turn attempt starts with new model objects, and their image sizer cache started empty, so the first request of every attempt decoded and re-encoded every photo in the history again (about 4 seconds for eight phone photos). Sized images now live in one bounded process-wide cache shared by every sizer, with concurrent requests for the same image sharing one computation. Sizing is deterministic, so the bytes sent to the provider are unchanged.
- 0a255a8: Event triggers read as what happened instead of raw event types: "Meeting transcript ready" for `recording.transcript.ready`, "Pull request opened", "Email received", "Device key expired". The automation event picker, its picked events, automation rows and summaries, a chat's "waiting on" words, template and agent trigger hints, and an event source's event and delivery logs all use the names, and the picker finds events by their names, so searching "meeting" finds the transcript. The raw type stays on hover and in an event's details, and the picker shows it beside each name where a source has no names (MCP, hand-written webhooks). A chat's wait quotes the names ("Waiting for “Check finished” from GitHub"), acronyms keep their case mid-sentence, `recording.*` reads "Every meeting event", and This workspace's event summaries open with the same names ("Meeting transcript ready: Weekly sync"). Names come per source, so a hand-written webhook's `push` doesn't read as GitHub's; types no source names read as their words ("deployment_status.created" is "Deployment status created").

  `@opengeni/contracts/event-triggers` exports `EVENT_TYPE_NAMES`, `eventTypeName`, `eventTypePrefixName`, `eventTypeFamily` and `humanizeEventType`. `eventTypeLabel`, `eventTypesLabel` and `deliveryTitle` take an optional source, and `InboundEventRow` and `EventDeliveryRow` an optional `source` prop, whose kind picks the names. `eventTypesLabel` takes `{ quoted }`. `automationEventsPatch` gives the change a new event list makes, and `AutomationForm` takes `startsBlank`: in a blank new automation, picking the first event replaces the default schedule nobody touched, so "when a transcript is ready" doesn't also run every weekday, and removing it brings the schedule back; saved, duplicated and template automations keep theirs. An automation with events that keeps failing says when it runs again: at its next event, or its next scheduled time or event.

  This workspace's event source is described as chats, meetings, apps and usage, its meeting events say "meeting", and the picker offers a typed type for This workspace or Gmail, which send only what they list, only as a wildcard that covers a listed type. The event-triggers skill now says it covers events in this workspace (meetings, chats).

  An event source no longer shows "active" while every automation on it is blocked by a problem with the source (needs reconnecting, not answering, permission missing): reads, updates and agent tools show it blocked with that reason, and mark it `triggersBlocked: true` (a new optional field on `EventSource`), so pickers and templates still offer it, since fixing the source brings its automations back ("Send test event" stays hidden until it is active again). While an app isn't answering, its blocked source is checked less often the longer that lasts (up to 6 hours apart) instead of every 15 minutes forever; a block a person fixes, such as reconnecting, is still checked every 15 minutes, and saving the automation checks at once. This workspace's event summaries now open with the same plain names; an automation condition on `summary` that matched the older words ("Transcript ready") would need the new ones (none exist on staging or production).

  `event_sources_list` and `event_source_get` give an agent each shared payload field description once instead of repeating it on every event type, so This workspace's event types go from 18,594 to 9,411 characters with nothing lost.

- e54635a: `OPENGENI_EXPERIMENT_KNOWLEDGE_RETRIEVAL_GUIDANCE` is retired. The Knowledge retrieval, correction and standing-preference guidance it switched on by default is now always part of the agent instructions, so the default prompt is unchanged. A deployment that still sets the variable keeps booting: the value is ignored and a one-time warning asks the operator to remove it, including when it is set to `false`.

  `coreInstructions` and `composeAgentInstructions` in `@opengeni/runtime` no longer take an `experiments` parameter: they are now `coreInstructions(workspaceEnvironment, rig, session)` and `composeAgentInstructions(template, workspaceEnvironment, rig, session)`.

- 7b12b21: Retire thirteen runtime settings whose feature is fully rolled out or whose code is gone. Default behaviour does not change. A deployment that still sets one keeps booting: the value is ignored and a one-time warning asks the operator to remove it.

  - Always on now: `OPENGENI_AGENT_OP_STREAM_ENABLED` (Connected Machine exec already required op-stream), `OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED` (still offered only when object storage and ffmpeg are available), `OPENGENI_WORK_DISCOVERY_ENABLED`, `OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED` and `OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED`.
  - Former experiments, now always on: `OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT`, `OPENGENI_EXPERIMENT_CUT_POLLING` and `OPENGENI_EXPERIMENT_OUTPUT_COST` (the lean `exec_command` schema).
  - Read by nothing: `OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS`, `OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED` and `OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL`.

  The matching `Settings` fields are gone from `@opengeni/config`, and `createComputeAgentPlane` and `installComputeAgentPlane` in `@opengeni/core` no longer take `settings`.

- 09f96c5: Prompt-cache diagnostics record a digest of the latest compaction summary in each request, and a warm miss whose summary appeared or changed since the previous call is classified `context_replaced` instead of `history_rewritten`. A compaction that keeps the restored context items ahead of its summary, and most of the prompt's length, no longer counts as a prefix defect.
- 5fb2505: A new chat turn no longer loses the provider's prompt cache because older screenshots were omitted. Older tool-result images are still replaced by a note in batches of 5, but the omission now only grows at a turn that starts at least 5 minutes after the previous one (when the cache may have expired anyway), or once more than 20 older images would stay inline. Before, a turn that crossed a batch boundary made the next turn's first request rewrite the history from the first newly omitted image, so everything after it was billed again uncached; on Claude chats with screenshots 3 of 4 quick turn starts lost the cached history. The count is decided from the stored history rows, so every request of a turn and every later turn computes the same history. `ActiveSessionHistoryRow` carries the row's `createdAt`.

  Claude models on a workspace's or organization's OpenAI-compatible Chat endpoint (for example Claude on Bedrock behind a gateway) now get prompt-cache breakpoints: the request marks the system prompt, the end of the previous request and the newest message with `cache_control`, which such gateways pass on to Claude. Before, no breakpoint was sent, so Claude there never cached. A request that already carries its own `cache_control` is left alone. If an endpoint rejects the markers (a 400 or 422 about the field), the request is sent again once without them and that endpoint gets none from then on, so a strict server never fails a turn. Chat usage also reads cache reads and writes that a server reports only in `cache_read_input_tokens`, `cache_creation_input_tokens` or `prompt_cache_hit_tokens`.

  The history-rewrite prompt-cache alert now needs 1M cached tokens in 6h instead of 10M, so a provider with few chats still alerts.

- Updated dependencies [639ec54]
- Updated dependencies [65a7088]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [e0a40f3]
- Updated dependencies [14e743f]
- Updated dependencies [e54635a]
- Updated dependencies [7b12b21]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [ec3a005]
- Updated dependencies [93ab3bf]
- Updated dependencies [c59e09a]
- Updated dependencies [e2ede0b]
- Updated dependencies [a390ce0]
  - @opengeni/contracts@6.44.0
  - @opengeni/observability@6.44.0
  - @opengeni/sdk@6.44.0
  - @opengeni/capabilities@6.44.0
  - @opengeni/network@6.44.0
  - @opengeni/config@6.44.0
  - @opengeni/xai-subscription@6.44.0
  - @opengeni/codemode@6.44.0
  - @opengeni/codex@6.44.0
  - @opengeni/decisions@6.44.0
  - @opengeni/interaction@6.44.0
  - @opengeni/tool-gateway@6.44.0
  - @opengeni/vaults@6.44.0
  - @opengeni/jev@6.44.0
  - @opengeni/agent-proto@6.44.0

## 6.43.0

### Minor Changes

- 1450728: Embeddings. `POST /v1/workspaces/:workspaceId/embeddings` and `client.embed` take the OpenAI embeddings request (`model`, `input` as a string or up to 2,048 strings, optional `dimensions` and `encoding_format`, and a reporting-only `tenantLabel`) on an organization OpenAI model or Azure OpenAI embeddings deployment, and answer with the provider's response byte for byte, so vectors are never rounded or re-encoded. Organization custom models take `kind: "embedding"` (OpenAI and Azure OpenAI only), checked with an embeddings request and kept out of chat catalogs. Calls are admitted and settled like chat completions on the same model, with `tenantLabel` recorded on the usage; a chat model answers 400 `model_not_embedding`, provider rate limits answer 429 with the provider's `retry-after-ms` and `retry-after` passed on, provider refusals 400 and other failures 502. `text-embedding-3-large` and `text-embedding-3-small` get reviewed list rates.

### Patch Changes

- e4b5533: A Codex WebSocket response that keeps sending only status events (such as `response.in_progress`) after the model stops making progress now fails within 10 minutes as a `progress_stream` timeout, and the turn recovers, instead of running to the 30-minute whole-request deadline. Status-only frames no longer count as progress; reasoning, output and tool-call events do. HTTP responses keep only the 5-minute silence bound. The SSE progress scanner the OpenAI-compatible idle timeout uses moves to `@opengeni/network/stream-progress` so both share it.
- 6111731: A connector whose address could not be found or was not allowed no longer stops working until someone reconnects it. Its account stays connected, every later turn tries the address again, and the saved note clears by itself once the address answers. Accounts an earlier release had marked failed for this reason are connected again.
- aae7447: A Modal workspace capture no longer moves most of a large archive into worker memory. Under Bun, the HTTP/2 client keeps granting Modal flow-control credit while the exec stdout stream is paused, so the box's `tar` streamed the whole archive into worker memory whenever the worker's disk spool was slower than the network (a 1.2 GB capture grew a worker by about 3 GB). The box's `tar` now stops every 8 MB at a checkpoint until the worker grants that window over stdin, and the worker grants at most two windows ahead of what it has received. This bounds the capture's in-flight bytes however the transport buffers them. Workers also record each activity's peak process memory growth (`opengeni_worker_activity_peak_rss_growth_bytes`) and log the activity by name when it passes 256 MiB.
- 3b59865: Apps built on the Site UI kit look cleaner by default: one type scale with nothing under 12px (`--og-text-xs` to `--og-text-2xl`), spacing on a 4px grid, a tighter title and card rhythm, equal-height cards in a grid, KPI cards that no longer stretch across the page, 44px touch targets on phones (an app's own buttons and fields get the height, not the width), readable dark-theme red, chart labels no longer crossed by lines, and KPI changes that never split mid-value. The new `@opengeni/sdk/site-ui-qa` module checks a rendered app for these defects (`siteVisualDefects`) and lints styles for off-scale sizes (`lintSiteStyles`); a Chromium gallery test keeps the kit free of them.

  Dashboards lead with numbers instead of prose: `og.kpis` takes a `trend` and draws a sparkline under the value, money KPIs of 10,000 or more read compact so a row never mixes `$69,303` with `$494.5K` (the exact figure shows on hover), line charts label a run of hours under their day once, tables over 25 rows open at 15 behind Show all (a change for existing apps; `limit: false` shows every row as before), and `og-lede` styles a one-line answer. The sites Skill's dashboard guidance asks for three to five KPIs, label headings, one question per chart and no explanatory paragraphs, and `siteDashboardFindings` flags prose in the first screen, sentence headings, crowded line charts and long tables.

  Publishing an app (`artifacts_create`, `artifacts_publish`) now warns, without blocking, when an inline script will fail before it runs and leave the page blank: a syntax error, a top-level `const`/`let`/`class` named like a browser global (`const top = …`), or a name declared again by a later script. The scripts are only compiled, never run.

- 047fd2a: A tool result too large to show whole now says so on its first line, before the content, as well as after the part shown, and new chats carry `tool_result_read` in every request, so the model can read on with one call instead of finding the reader through tool search first. A model `skill_read` of several files returns each file whole or not at all and names the files left out with the exact read. Existing chats keep their tool list, and results already sent replay unchanged.
- Updated dependencies [3e4f98b]
- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [982f99b]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [3b59865]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
- Updated dependencies [6d8357d]
  - @opengeni/observability@6.43.0
  - @opengeni/contracts@6.43.0
  - @opengeni/sdk@6.43.0
  - @opengeni/codex@6.43.0
  - @opengeni/network@6.43.0
  - @opengeni/decisions@6.43.0
  - @opengeni/config@6.43.0
  - @opengeni/xai-subscription@6.43.0
  - @opengeni/tool-gateway@6.43.0
  - @opengeni/capabilities@6.43.0
  - @opengeni/codemode@6.43.0
  - @opengeni/interaction@6.43.0
  - @opengeni/vaults@6.43.0
  - @opengeni/jev@6.43.0
  - @opengeni/agent-proto@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/agent-proto@6.42.1
- @opengeni/capabilities@6.42.1
- @opengeni/codemode@6.42.1
- @opengeni/codex@6.42.1
- @opengeni/config@6.42.1
- @opengeni/contracts@6.42.1
- @opengeni/decisions@6.42.1
- @opengeni/interaction@6.42.1
- @opengeni/jev@6.42.1
- @opengeni/network@6.42.1
- @opengeni/observability@6.42.1
- @opengeni/sdk@6.42.1
- @opengeni/tool-gateway@6.42.1
- @opengeni/vaults@6.42.1
- @opengeni/xai-subscription@6.42.1

## 6.42.0

### Patch Changes

- 52c2fea: A sandbox whose workspace was already saved, but whose box was gone before the drain could stop it, now finishes draining on the next reaper tick instead of failing every 30 seconds and staying fenced. Leases already stuck this way recover on their own. Warm time is charged up to an earlier attempt's recorded stop cutoff, and not past the last meter tick when there is none. The drain-failure warning names the thrown error's class, and `opengeni_sandbox_provider_gone_after_save_total` counts these drains. A sandbox refused by a running-box or daily limit answers 429 with `Retry-After` so retrying clients back off: a young organization's spent first-day box time names when it is a day old, and the turnless first-day bound is a non-retryable 429.

  Model calls to a customer's own OpenAI-compatible endpoint whose physical request cannot reach it (connection refused or reset, name not found, TLS, socket or timeout) or that answer a client error other than 400, 404, 405, 413 or 422 now count as `customer_provider` failures instead of platform failures. Our own dispatch checkpoint and resolver failures stay platform.

- dda9e3b: A Modal workspace that holds hardlinked files (for example a package manager's cache hardlinked into `node_modules`) now saves: the streamed Modal capture stores files that share an inode as separate regular files, as the other backends already do, instead of hardlink members that the archive check refuses on every retry. Failed workspace saves and restores now also log a closed classification: the sandbox error name, its integrity code, the archive check's reason class (`archiveReason`) and, when the archive command in the box fails, its exit code. Member paths and command output are never logged.
- bf91461: The stock sandbox and desktop images now also include `reportlab` and `pypdf`, so agents can make and edit PDF files as well as Word, Excel and PowerPoint files without installing anything. Each image build now writes and reads back a real .docx, .xlsx, .pptx and .pdf and fails if any of them can't be made. The bundled documents Skill lists `pypdf` and tells the agent to install a missing package and continue on an import or missing dependency error.
- Updated dependencies [52c2fea]
- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [dda9e3b]
- Updated dependencies [cd461f0]
- Updated dependencies [f88a948]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [b731e71]
- Updated dependencies [3ace70b]
- Updated dependencies [ae08e32]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/observability@6.42.0
  - @opengeni/config@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/sdk@6.42.0
  - @opengeni/tool-gateway@6.42.0
  - @opengeni/capabilities@6.42.0
  - @opengeni/codemode@6.42.0
  - @opengeni/codex@6.42.0
  - @opengeni/decisions@6.42.0
  - @opengeni/interaction@6.42.0
  - @opengeni/vaults@6.42.0
  - @opengeni/jev@6.42.0
  - @opengeni/agent-proto@6.42.0
  - @opengeni/network@6.42.0
  - @opengeni/xai-subscription@6.42.0

## 6.41.0

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/config@6.41.0
  - @opengeni/contracts@6.41.0
  - @opengeni/sdk@6.41.0
  - @opengeni/capabilities@6.41.0
  - @opengeni/codemode@6.41.0
  - @opengeni/codex@6.41.0
  - @opengeni/decisions@6.41.0
  - @opengeni/interaction@6.41.0
  - @opengeni/observability@6.41.0
  - @opengeni/tool-gateway@6.41.0
  - @opengeni/vaults@6.41.0
  - @opengeni/jev@6.41.0
  - @opengeni/agent-proto@6.41.0
  - @opengeni/network@6.41.0
  - @opengeni/xai-subscription@6.41.0

## 6.40.0

### Patch Changes

- 928df9f: Exclude MCP argument rejections from the tool failure ratio regardless of server. Any MCP server can mark an `isError: true` result with `_meta["opengeni/argumentRejected"]: true`, and external JSON-RPC Invalid params errors (`-32602`) also count as rejections. This changes metrics only, not tool results or retry behavior.
- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/sdk@6.40.0
  - @opengeni/capabilities@6.40.0
  - @opengeni/codemode@6.40.0
  - @opengeni/codex@6.40.0
  - @opengeni/config@6.40.0
  - @opengeni/decisions@6.40.0
  - @opengeni/interaction@6.40.0
  - @opengeni/observability@6.40.0
  - @opengeni/tool-gateway@6.40.0
  - @opengeni/vaults@6.40.0
  - @opengeni/jev@6.40.0
  - @opengeni/agent-proto@6.40.0
  - @opengeni/network@6.40.0
  - @opengeni/xai-subscription@6.40.0

## 6.39.0

### Patch Changes

- 58b1b0e: Count an optional tool connection whose sign-in Opengeni already refused (expired, revoked or not usable for the turn) as its own `auth_needed` lifecycle outcome instead of a connection failure. The person already sees that account needs a reconnect, so the best-effort connection failure alert no longer pages for it on every turn, and those refusals no longer dilute the ratio of real connection failures.
- 1f28f11: The agent is told which message is its reply: text written before a tool call is a progress update, and only the message after its last tool call is the final response, so follow-up tool work such as saving notes comes before the answer. Before, an agent could write its answer, save a note, and end with only a short trailer such as a progress bar; the reply then showed only the trailer, with the answer folded into the work log.
- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/sdk@6.39.0
  - @opengeni/codemode@6.39.0
  - @opengeni/capabilities@6.39.0
  - @opengeni/codex@6.39.0
  - @opengeni/config@6.39.0
  - @opengeni/decisions@6.39.0
  - @opengeni/interaction@6.39.0
  - @opengeni/observability@6.39.0
  - @opengeni/tool-gateway@6.39.0
  - @opengeni/vaults@6.39.0
  - @opengeni/jev@6.39.0
  - @opengeni/agent-proto@6.39.0
  - @opengeni/network@6.39.0
  - @opengeni/xai-subscription@6.39.0

## 6.38.0

### Patch Changes

- 969cb9b: A tool search that mentions Opengeni itself, as app chats often do ("the Opengeni app"), no longer shows a Connected Machine card. The platform's own domain no longer counts as naming its built-in integrations; their own names still do.
- 14d9e24: A default `browser_open` (no `browserSessionId`, default reuse) no longer fails on a browser that can never be continued. When the browser it picks for reuse is refused and inspecting its working copy shows it can never be continued (its last launch left no record of a browser process, it was launched under another controller, or its working directory is missing), the open starts a new browser instead and its result says which browser was replaced and why. The old browser is kept, and an open that names it by ID still reports why it cannot continue. A copy that can be adopted, an adoption still settling, or a copy a process may still use are not replaced.
- 020a5df: `computer_open` with `applicationId` now works for a macOS app run from a folder macOS doesn't know, such as a downloaded app opened in place.

  - When macOS can't find such an app to launch, the launch fails definitely instead of reporting an unknown outcome, since nothing ran.
  - If the app is already running, the open then observes its listed window.
  - When no window of the named app was observed, the screenshot shows only a screen, never another app's window. When there is no screen, it says why no screenshot was taken.

- 3e41dc8: `computer_open` now reports a computer that failed to start as an error with the controller's reason (`ComputerSession <id> did not start: …`), as `browser_open` already does, instead of an opened computer with no screens.
- 5b2cd0d: A full-page browser screenshot now says when it leaves out content that scrolls inside the page's own areas (an app's main pane or a table), and by how many CSS pixels, with how to capture the rest. It is also exactly as wide as the viewport when the page hides content past its right edge, instead of widening to content no one can scroll to.
- 66afd96: A browser or computer request that fails because its Connected Machine is offline now says what to do instead of the generic "resolve the reported issue": wait for the machine to reconnect, or open a new browser or computer on another online machine from `sandboxes_list`.
- 47f4951: Apps get dashboard building blocks: `/__opengeni/ui.css` adds KPI cards, number cells, good and bad tones, chart colours per theme, details and empty states, and `/__opengeni/charts.js` (`SITE_CHARTS_JS`, inlined by `resolveSiteUiStylesheet`) draws formatted KPIs, bars, line and scatter charts and sortable tables. The `sites` Skill sends dashboards to a short `references/dashboards.md`.
- d1ecb10: New apps look designed instead of generic. The bundled `sites` Skill now carries design guidance (`references/design.md`) that the agent reads before it writes a new app or restyles one: what the first screen leads with, how to compose a tool in the Opengeni look, how to design a page of its own, the states every app needs, and the generated-page habits to leave out. A page shown to others (a landing page, invitation, menu, portfolio) now gets a design of its own instead of the Opengeni look. A person's or workspace's own design still comes first.
- 262c8b2: Pause, terminal Cancel and an explicit stop now stop an unsupervised session background command's process group. Before, such a command was only marked stopping and kept running, so a process that ignored interrupts could still write after it should have stopped. Slow turn settlements and Steer handovers are now logged with the time spent in each phase.
- Updated dependencies [f1289fa]
- Updated dependencies [969cb9b]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [279ae6e]
- Updated dependencies [bfe5398]
- Updated dependencies [47f4951]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0
  - @opengeni/sdk@6.38.0
  - @opengeni/capabilities@6.38.0
  - @opengeni/config@6.38.0
  - @opengeni/codemode@6.38.0
  - @opengeni/codex@6.38.0
  - @opengeni/decisions@6.38.0
  - @opengeni/interaction@6.38.0
  - @opengeni/observability@6.38.0
  - @opengeni/tool-gateway@6.38.0
  - @opengeni/vaults@6.38.0
  - @opengeni/jev@6.38.0
  - @opengeni/agent-proto@6.38.0
  - @opengeni/network@6.38.0
  - @opengeni/xai-subscription@6.38.0

## 6.37.3

### Patch Changes

- e93d6d4: Include a bounded error class, code, and reviewed source locations in API fatal logs even when protected diagnostics are disabled. Exception messages and unreviewed paths are never copied to the log. Keep an early Connected Machine replay failure attached to its caller instead of leaking an unhandled rejection while the initial attach is still in progress.
- 556abe5: App server code: `env.tools.call` returns the tool's JSON value, read the same way app syncs read it, and throws `tool_error` when the tool fails. `{ raw: true }` returns the MCP result. Code uploaded before this change keeps getting the MCP result. The chat panel inside an app can copy a link to its conversation.
- 556abe5: A custom MCP server that can't be reached no longer fails calls to other tools. Tool calls without a remembered catalog, approvals, the MCP endpoints, the MCP sign-in consent screen and app tool calls now leave that server out, as the tool list already does. A call to that server's own tool still reports its failure.
- Updated dependencies [e93d6d4]
- Updated dependencies [556abe5]
  - @opengeni/observability@6.37.3
  - @opengeni/contracts@6.37.3
  - @opengeni/tool-gateway@6.37.3
  - @opengeni/capabilities@6.37.3
  - @opengeni/codemode@6.37.3
  - @opengeni/codex@6.37.3
  - @opengeni/config@6.37.3
  - @opengeni/decisions@6.37.3
  - @opengeni/interaction@6.37.3
  - @opengeni/sdk@6.37.3
  - @opengeni/vaults@6.37.3
  - @opengeni/jev@6.37.3
  - @opengeni/agent-proto@6.37.3
  - @opengeni/network@6.37.3
  - @opengeni/xai-subscription@6.37.3

## 6.37.2

### Patch Changes

- 3fc742f: Apps can use Your GitHub tools (`github_personal`): each viewer runs them on their own GitHub account with All my repositories, is offered Your GitHub settings to connect or reconnect, and may read the app's stored GitHub data once they have it.
- 9b5daaa: Record why a browser live view stopped getting frames. The browser controller now reports the state of its frame streams and live-view sockets (states, counts and times, never page content), and the API logs `browser.frame_stream.stalled` with that report when an open view's heartbeat finds a stream or view without a frame for ten seconds, so the reason survives the controller's sandbox stopping.
- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2
  - @opengeni/capabilities@6.37.2
  - @opengeni/codemode@6.37.2
  - @opengeni/codex@6.37.2
  - @opengeni/config@6.37.2
  - @opengeni/decisions@6.37.2
  - @opengeni/interaction@6.37.2
  - @opengeni/observability@6.37.2
  - @opengeni/sdk@6.37.2
  - @opengeni/tool-gateway@6.37.2
  - @opengeni/vaults@6.37.2
  - @opengeni/jev@6.37.2
  - @opengeni/agent-proto@6.37.2
  - @opengeni/network@6.37.2
  - @opengeni/xai-subscription@6.37.2

## 6.37.1

### Patch Changes

- ae9c227: App server code: publishing refuses tool names that aren't tools in the workspace and names the id to use, and an agent's `app_server_run` and run logs act for the person whose turn it is.
- e71502d: Require Node.js 22.19 or later (`engines.node`) for the packages that load `@opengeni/runtime`, whose `e2b` dependency requires it; installers that enforce engines refused them on 22.15.
- 1d7c08a: Restore streamed remote workspace archives that contain symlinks. A save stores the workspace's symlinks, but the streamed restore refused them, so any workspace with one could be saved and never restored. A failed hydration now logs why.
- Updated dependencies [17783d3]
  - @opengeni/config@6.37.1
  - @opengeni/agent-proto@6.37.1
  - @opengeni/capabilities@6.37.1
  - @opengeni/codemode@6.37.1
  - @opengeni/codex@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/decisions@6.37.1
  - @opengeni/interaction@6.37.1
  - @opengeni/jev@6.37.1
  - @opengeni/network@6.37.1
  - @opengeni/observability@6.37.1
  - @opengeni/sdk@6.37.1
  - @opengeni/tool-gateway@6.37.1
  - @opengeni/vaults@6.37.1
  - @opengeni/xai-subscription@6.37.1

## 6.37.0

### Patch Changes

- a2ad192: Add the opt-in `fitViewport` prop to `BrowserViewer`. An embed can fit a managed Chromium page to its panel without cropping or overriding an explicitly set viewport. The console still scales its existing frame. Only viewer-fitted sizes carry to new tabs.
- cf218c3: Report refused MCP destinations separately from connection failures. A native account that points to a blocked or unresolvable address now shows what went wrong in connection settings, while a temporary DNS failure still retries normally.
- ee17f5d: The Agents page lists the ready-made agents not added yet under the workspace's own, each added in one click. The Artifacts page's Apps tab, and its empty state, offer ready-made apps the same way, opening the app once it's added (Capabilities' **Ready-made** tab now opens it too). Three new ready-made apps keep their own data: **Issue tracker**, **Incident log** and **Feedback board** (with votes), next to **Decision log**.

  An agent's GitHub trigger now covers every repository the GitHub connection reaches, or only the repositories you choose, and each run checks out the repository its event is about. Before, the one repository picked in **Add trigger** was only checked out, so the trigger fired for every repository; existing agent triggers now fire only for that repository. An agent's GitHub trigger saved with no repository, which already fired for every repository, now also checks out each event's repository (from the workspace's GitHub allowlist) in its new chat. A trigger that continues a chat keeps the chosen repositories open there. Other automations are unchanged.

  The pasted webhook secret steps are one component shared by Add a source, a source's page and Add trigger, and the Skills section on an agent's page has more room above **Add a Skill**.

  New apps take the Opengeni look by default (`/__opengeni/ui.css`), single-file apps included, unless the person's design, the workspace's design system or the product the app is about comes first; the ready-made apps use it too. `ui.css` now sizes text in `rem`, so the reader's browser text size applies, and uses 16px inputs on touch screens so phones don't zoom when a field is tapped.

- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [19fe301]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/sdk@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/capabilities@6.37.0
  - @opengeni/network@6.37.0
  - @opengeni/codemode@6.37.0
  - @opengeni/codex@6.37.0
  - @opengeni/config@6.37.0
  - @opengeni/decisions@6.37.0
  - @opengeni/interaction@6.37.0
  - @opengeni/observability@6.37.0
  - @opengeni/tool-gateway@6.37.0
  - @opengeni/vaults@6.37.0
  - @opengeni/xai-subscription@6.37.0
  - @opengeni/jev@6.37.0
  - @opengeni/agent-proto@6.37.0

## 6.36.0

### Minor Changes

- 8ace4d4: Run Claude on Amazon Bedrock with the deployment's AWS identity: set `OPENGENI_BEDROCK_REGION` to use the native Messages transport against Bedrock, with `eu.`/`us.`/`global.` inference profiles, inference-profile ARNs, model discovery, Bedrock pricing and opt-in per-user cost attribution through an assumed role. The deployment model credential source (`ModelCredentialSourceV1` `mechanism`) gains the value `aws_iam`; clients that switch on it should treat unknown values as a deployment credential. While Bedrock is on, `OPENGENI_MODEL_PROVIDERS_JSON` cannot use the provider id `bedrock`.
- 27832fd: Upgrade an existing app from a newer package of it: a dry run returns the plan (new version, tools, collections, migrations, queries and syncs), and applying it publishes the package's version as a new version of the same app and runs only what is new. Nothing is deleted; destructive changes need `allowDestructive: true` and conflicts stop the upgrade. Adds `POST /v1/workspaces/:workspaceId/published-artifacts/:appId/package/upgrade`, `upgradeAppPackage` in the SDK, the `app_upgrade` agent tool and Upgrade from package in the app's menu. Package demo data now carries the app's shared files (`demoData.files`) and SQL blob values (`{ "$base64": "…" }`), and package files `app_export` stores are deleted after 24 hours. Older packages stay readable. See docs/app-packages.md.
- bede91b: The function `apply_patch` tool takes an optional `then` shell command. It runs once, only after every patch operation applied, through the same `exec_command` path (sandbox, lean defaults, turn cancellation, finish floor, secret references and leak guard, truncation and approval policy), inside the exclusive edit call, and its result follows the patch result in the same tool output. A failed patch leaves it unrun and says so. The tool description notes that one patch can change several files, and one system-prompt sentence suggests batching decided edits and passing the follow-up check as `then`.

  The function `apply_patch` is applied one file section at a time: an Add File section without lines creates an empty file instead of failing the whole patch, an Invalid Context failure is followed by the closest matching region of the file with line numbers, a section whose hunks were written out of file order is retried in file order when each hunk matches exactly one place, and each section reports its own result.

  All of this is on by default; `OPENGENI_EXPERIMENT_APPLY_PATCH_THEN=false` restores the previous plain tool.

- b1abd39: Ready-made content names the team it is for: `AgentTemplate` has an optional `team`, and new `AppTemplate` content (an app package with a name, a line and a team) is listed by `GET /v1/workspaces/:workspaceId/app-templates` (SDK `listAppTemplates`); add one with `installAppPackage` and its `package`. `GET /v1/workspaces/:workspaceId/skills/library` (SDK `listLibrarySkills`) lists every reviewed library skill to add, `enabled` once added.

  `ConnectionInstalled` lists what you have in the same rows as the catalog: logo, name and one status line ("Installed · Workspace"), two columns where there is room. `CapabilityCatalogRow` takes an optional `statusLine` that replaces the description and drops the glyph unless the row needs attention. `ConnectionInstalledItem.showStatus` is deprecated: the status line always shows. The `.og-connection-installed-status` and `.capability-search-section` classes are removed. Embedding products that style these rows see a visible change; the row buttons no longer carry an `aria-label`, so their visible text is their name. Catalog rows carry `data-row-status` for styling; `data-status` is on the row only when it shows no indicator.

### Patch Changes

- 59235cb: The Branch view in Changes and the branch comparison stored with workspace captures now show only the changes made on the current branch, measured from where it left the default branch, like a pull request. Before, a checkout that had fallen behind the default branch also listed every later change on the default branch, reversed. Git diff requests take a new optional `mergeBase` flag for this.
- 9cfc4b7: Keep Claude subscriptions out of automatic rotation after a model request is denied with HTTP 403. The account shows why it was skipped and returns to service after reconnecting. Model suspensions and stream errors do not quarantine the account.
- f2c07c2: The ready-made Triage agent suggests a Slack trigger (a new message in a channel), and Triage and Bug fixer start with what they can reach and hand off by name instead of asking for setup first. `scheduled_tasks_create` takes `agentConfig.agentName` (an agent's name or id), and the apps Skill tells agents to start work on new app records with an automation on app change events, not page code. Adding a GitHub event source without a GitHub connection offers Connect GitHub. The coding-agent setup guide shows how to add the Opengeni MCP server by hand when the `opengeni` npm package isn't available.
- b7b28cf: Giving a connected account more access is now one clear step. When an action set to Ask first needs access its account doesn't have yet (for example marking Gmail messages as read on a read-only connection), its approval card says so in one line ("Google will ask you to allow Opengeni to organize your Gmail (one time).") and Approve opens Google's consent first, then approves that one call. Later calls still ask according to your approval settings. The action's review carries the missing access as `accessNeeded`.

  When no approval is involved, the access card names the action ("Allow Opengeni to organize your Gmail"), says what it includes and that your approval settings still decide what runs without asking. It shows the service's logo, and its button goes straight to the provider's consent page ("Allow in Google"), shows that it is waiting, and says "Allowed" when done, with no setup dialog in between. Sign-in popups for these cards close themselves when finished instead of loading the app inside the popup. When an agent hits the same missing access more than once, the chat shows one card.

  An email to be sent is still shown in full on that card. If the provider's window is closed, pressing Decline or Approve again stops waiting for it. One consent covers the account's other waiting actions, so they no longer ask the provider again and can be approved together. If the person unticks the added access on Google's page, the sign-in fails and the account is unchanged, instead of showing "Allowed". Slack links an action whose account still needs access to the chat, where it is approved or declined, instead of offering the buttons.

  For hosts: `ApprovalSurface` takes `onAllowAccess(access, approval, signal)`, called in the Approve click for an action with `review.accessNeeded`; the signal aborts when the person presses again. Without it, the card says the access is still missing (`approvalSurface.accessStillMissing`). `MessageTimeline`'s `onReconnect` may now return `{ outcome: "done" }` and receives an abort `signal`; the types are exported as `AuthNeededRecoveryHandler`, `AuthNeededRecoveryOptions`, `AuthNeededRecoveryResult` and `ToolReviewAccessNeeded`. The unused message keys `messageTimeline.accessDraftAndSendEmail`, `accessOrganizeMailbox`, `allowAccess`, `giveProviderMoreAccess` and `itNeedsPermissionTo` were removed; overrides of them no longer apply. `@opengeni/connect/browser-navigation` exports the popup reservation on its own.

  A chat whose agent waits on a connection card (connect, reconnect or more access) now shows as needing you, like an approval: in Needs you, with the orange dot, and on the parent chat's "needs you" bar for a sub-agent. The card stays pinned above the composer meanwhile. It clears when the card is done or the agent works again (for example after your next message); a card it still needs is posted again. Agents can't post or withdraw `connection-card:` notices themselves. Without `onAllowAccess` (for example `SessionConversation` hosts), approving such an action runs it without the access, and the agent then posts the access card as before. Sessions and list entries carry `awaitingConnectionSince`.

- 0b36a4b: The workspace filesystem layout and the agent's sandbox manifest now come from one builder and one placement rule. `buildManifest` takes the turn's placement (`activeSandboxBackend`, `sandboxWorkspaceRoot`) and owns the Connected Machine root and resource rules; the layout is that manifest without files. The SDK renders nothing from the manifest into the system prompt (`manifestInstructions: false` replaces the `instructionManifest` projection and `filesystemInstructions`), so a resumed sandbox that still holds an earlier turn's file mount at a custom path no longer adds a remote mount policy section to the cached system prompt. Rendered text for every other case is unchanged.
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [27832fd]
- Updated dependencies [bede91b]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [e765d11]
- Updated dependencies [7b6eb1d]
- Updated dependencies [4e1a07f]
- Updated dependencies [86bef5d]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [837e58f]
- Updated dependencies [b7b28cf]
- Updated dependencies [92fb3ca]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/sdk@6.36.0
  - @opengeni/config@6.36.0
  - @opengeni/observability@6.36.0
  - @opengeni/capabilities@6.36.0
  - @opengeni/codemode@6.36.0
  - @opengeni/codex@6.36.0
  - @opengeni/decisions@6.36.0
  - @opengeni/interaction@6.36.0
  - @opengeni/tool-gateway@6.36.0
  - @opengeni/vaults@6.36.0
  - @opengeni/jev@6.36.0
  - @opengeni/agent-proto@6.36.0
  - @opengeni/network@6.36.0
  - @opengeni/xai-subscription@6.36.0

## 6.35.0

### Patch Changes

- 7eda7f0: Export an app as one package file and install it into another workspace as a new app with empty data (or the author's demo data), including its links in the sidebar. Adds the `app_export` and `app_install` agent tools, `exportAppPackage` and `installAppPackage` in the SDK, and Install app and Export app in the console. See docs/app-packages.md.
- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [e7eb28c]
- Updated dependencies [5c3c4e6]
- Updated dependencies [8bf1ec2]
- Updated dependencies [227502b]
  - @opengeni/contracts@6.35.0
  - @opengeni/sdk@6.35.0
  - @opengeni/codemode@6.35.0
  - @opengeni/xai-subscription@6.35.0
  - @opengeni/capabilities@6.35.0
  - @opengeni/codex@6.35.0
  - @opengeni/config@6.35.0
  - @opengeni/decisions@6.35.0
  - @opengeni/interaction@6.35.0
  - @opengeni/observability@6.35.0
  - @opengeni/tool-gateway@6.35.0
  - @opengeni/vaults@6.35.0
  - @opengeni/jev@6.35.0
  - @opengeni/agent-proto@6.35.0
  - @opengeni/network@6.35.0

## 6.34.0

### Patch Changes

- 8f1d49b: Keep unchanged operational notices from accumulating when a turn resumes after compaction, and stop duplicate notices from displacing conversation history at the next checkpoint.
- Updated dependencies [71c05a3]
- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/config@6.34.0
  - @opengeni/contracts@6.34.0
  - @opengeni/sdk@6.34.0
  - @opengeni/capabilities@6.34.0
  - @opengeni/codemode@6.34.0
  - @opengeni/codex@6.34.0
  - @opengeni/decisions@6.34.0
  - @opengeni/interaction@6.34.0
  - @opengeni/observability@6.34.0
  - @opengeni/tool-gateway@6.34.0
  - @opengeni/vaults@6.34.0
  - @opengeni/jev@6.34.0
  - @opengeni/agent-proto@6.34.0
  - @opengeni/network@6.34.0
  - @opengeni/xai-subscription@6.34.0

## 6.33.0

### Minor Changes

- a204fd7: Tool results no longer lose data. One result now shows the model up to 25,000 tokens (100,000 bytes) of text by default, up from 10,000 tokens (about 48 KB), the same as Claude Code's default MCP output limit. A larger result is stored whole as a workspace File and the model sees its start (shell output: its head and tail), the total size and the exact `tool_result_read {"resultId","offset"}` call that reads the rest from durable storage, with or without a sandbox. This replaces both the head/tail cut that dropped the middle of results between about 48 KB and 1 MiB and the separate over-1 MiB spill. `tool_result_read` is never in a first-request tool list: the model loads it by exact name through tool search, so no session's tool list changes. Only newly produced results change; history already sent replays byte for byte.

### Patch Changes

- 176ccd5: `buildOpenGeniAgent` now mounts attached files for its `activeSandboxBackend` instead of the deployment's default sandbox backend, matching where their downloads go. Before, a caller passing an active backend that differs from the default could get a mount its box cannot use (for example an error with a Modal default and Azure Blob storage). Tests now start a turn with an attachment on every sandbox backend with every object storage backend.
- 3091618: New sessions find `list_models` and `privacy_facts` through tool search instead of carrying them in every model request, saving about 1.2 KB (roughly 240 tokens) per request whenever the turn has the search router. Each session records which tools its requests carry in `sessions.first_request_tools_revision` (migration 1513) once, before its first model request, so existing sessions keep exactly the tools they already send. `BuildAgentOptions.firstRequestToolsRevision` selects the behaviour; omitting it keeps both tools in every request.
- eb58354: A turn with an attached file no longer fails before it starts when file storage can't be mounted into the sandbox (Azure Blob on Modal, or AWS S3 or GCS). The workspace layout the agent reads was built with a mount entry for each file, which needs the pre-signed download the file is actually delivered by. The layout lists no files, so it now leaves them out, and the file arrives by its pre-signed download as before.
- 617fa38: On Modal sandboxes, `apply_patch` now writes any file the agent's own shell can write, such as a throwaway script under `/tmp`, the same as on Connected Machine and compute sandboxes. Before, it refused every path outside the workspace with "escapes the workspace root" while the agent's instructions told it to keep scratch work in a temporary directory outside the project. Paths resolve the way the shell resolves them (absolute as given, relative from the workspace root), and the adapter's own file read, write, delete and existence probe still do the work, which also removes one path-validation round trip per edited file. A `runAs` edit keeps the adapter's user-scoped path.
- 316a815: Moving a configured agent's session between a managed sandbox and a Connected Machine no longer rewrites its system prompt. The prompt describes the deployment's own kind of compute; a session on a Connected Machine of a managed-sandbox deployment gets the Connected Machine guidance in its workspace filesystem layout item, which is appended only when the layout changes.
- Updated dependencies [176ccd5]
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
- Updated dependencies [d6b29a4]
  - @opengeni/config@6.33.0
  - @opengeni/contracts@6.33.0
  - @opengeni/sdk@6.33.0
  - @opengeni/codex@6.33.0
  - @opengeni/tool-gateway@6.33.0
  - @opengeni/network@6.33.0
  - @opengeni/capabilities@6.33.0
  - @opengeni/codemode@6.33.0
  - @opengeni/decisions@6.33.0
  - @opengeni/interaction@6.33.0
  - @opengeni/observability@6.33.0
  - @opengeni/vaults@6.33.0
  - @opengeni/xai-subscription@6.33.0
  - @opengeni/jev@6.33.0
  - @opengeni/agent-proto@6.33.0

## 6.32.0

### Patch Changes

- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/sdk@6.32.0
  - @opengeni/observability@6.32.0
  - @opengeni/capabilities@6.32.0
  - @opengeni/codemode@6.32.0
  - @opengeni/codex@6.32.0
  - @opengeni/config@6.32.0
  - @opengeni/decisions@6.32.0
  - @opengeni/interaction@6.32.0
  - @opengeni/tool-gateway@6.32.0
  - @opengeni/vaults@6.32.0
  - @opengeni/jev@6.32.0
  - @opengeni/agent-proto@6.32.0
  - @opengeni/network@6.32.0
  - @opengeni/xai-subscription@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/agent-proto@6.31.1
- @opengeni/capabilities@6.31.1
- @opengeni/codemode@6.31.1
- @opengeni/codex@6.31.1
- @opengeni/config@6.31.1
- @opengeni/contracts@6.31.1
- @opengeni/decisions@6.31.1
- @opengeni/interaction@6.31.1
- @opengeni/jev@6.31.1
- @opengeni/network@6.31.1
- @opengeni/observability@6.31.1
- @opengeni/sdk@6.31.1
- @opengeni/tool-gateway@6.31.1
- @opengeni/vaults@6.31.1
- @opengeni/xai-subscription@6.31.1

## 6.31.0

### Patch Changes

- a0fb1c6: On Codex subscription, OpenAI platform and Azure OpenAI Responses requests, the agent's system prompt is now sent as the leading `developer` input item instead of top-level `instructions`. GPT-6.2 and later models place `instructions` after the input and never cache them, so the whole system prompt was billed as uncached input on every request; as a leading developer item it is part of the cached prefix again. Earlier models cache both shapes.
- 9ecc26c: Agents with workspace connectors but without workspace admin can now show Connect cards (`capability_authorization_request`), for example to connect the person's own computer. Catalog search and custom MCP setup stay admin-only. Tool descriptions, notices and tool results name a setup tool only when the agent has it.
- 890c910: Moving a session to another machine no longer rewrites the system prompt. The workspace root and filesystem layout reach the model as a `<opengeni_workspace_filesystem>` history item written before the turn that first sees a new layout, and `sandbox_swap` returns the new `workspaceRoot`, so the provider's prompt cache survives a swap.
- 1f5ea5b: Prompt-cache diagnostics now fingerprint every provider transport, including the streamed request bodies of OpenAI, Azure OpenAI, Codex and xAI calls, which were never fingerprinted before. Two new warm-miss classes separate causes that `system_changed` and `unexplained` used to hide: `release_changed` (the tools or system prompt changed between two deployments) and `unobserved` (a call has no request fingerprint). The chart adds three alerts on the per-call classification: `OpenGeniPromptCachePrefixChanged`, `OpenGeniPromptCacheHistoryRewriteLossHigh` and `OpenGeniPromptCacheDiagnosticsBlind`.
- 993bd7b: Sites hear about data changes live (behind `OPENGENI_SITES_LIVE_ENABLED`, off by default, plus the gateway's `SITE_LIVE` Durable Object binding). Site Data writes take a per-Site change number in the write transaction and, while a page follows changes, record a small outbox row; pages connect only once their code calls `onChange`, notices are coalesced per Site, and hidden pages let the connection go; the gateway pushes `{collections, seq}` hints (never records) over a WebSocket held by a per-Site Durable Object, and Site code follows them with `site.data.onChange` / `collection.onChange`. The console's Site view uses the same connection for new versions, backs off its fallback checks while nothing changes, and makes none while hidden.

  Site Data inserts accept an `idempotencyKey` (a retry returns the original record), and filters accept `$now` (server time, optionally offset) for lease expiry. Site speed is measured: per-operation API histograms with `Server-Timing`, Site SQL round trips, and sampled page timings (app load, first data, bridge calls) batched through the gateway. The sites Skill asks agents to review who sees what before publishing or sharing.

- 4fdd778: Saving and restoring a Modal sandbox's workspace as a tar in object storage no longer holds the archive in worker or API memory. The tar streams between `tar -c` / `tar -x` in the box and a private disk spool through Modal's exec streams, checked and hashed chunk by chunk, so peak memory no longer grows with the archive (a 419 MB archive: restore +3.4 GB and save over 15 GB before, about +9 MB and +55 MB now). Every object-storage tar is restored from a spool verified against its descriptor before any box is created; any other provider reads that spool into one buffer instead of fetching, base64-encoding and decoding it.
- 0531626: Send the system prompt as the leading input item on every Responses route, not only OpenAI's: a `system` message on AI Gateway, SuperGrok and OpenAI-compatible servers, a `developer` message where OpenAI runs the backend.
- 9ca567a: An automatic chat title no longer ends in a leftover piece of the no-title answer, such as "Files on the desktop_TITLE"; the title keeps its words without it.
- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
- Updated dependencies [8e1f06d]
  - @opengeni/contracts@6.31.0
  - @opengeni/sdk@6.31.0
  - @opengeni/config@6.31.0
  - @opengeni/network@6.31.0
  - @opengeni/codex@6.31.0
  - @opengeni/capabilities@6.31.0
  - @opengeni/codemode@6.31.0
  - @opengeni/decisions@6.31.0
  - @opengeni/interaction@6.31.0
  - @opengeni/observability@6.31.0
  - @opengeni/tool-gateway@6.31.0
  - @opengeni/vaults@6.31.0
  - @opengeni/xai-subscription@6.31.0
  - @opengeni/jev@6.31.0
  - @opengeni/agent-proto@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/agent-proto@6.30.1
- @opengeni/capabilities@6.30.1
- @opengeni/codemode@6.30.1
- @opengeni/codex@6.30.1
- @opengeni/config@6.30.1
- @opengeni/contracts@6.30.1
- @opengeni/decisions@6.30.1
- @opengeni/interaction@6.30.1
- @opengeni/jev@6.30.1
- @opengeni/network@6.30.1
- @opengeni/observability@6.30.1
- @opengeni/sdk@6.30.1
- @opengeni/tool-gateway@6.30.1
- @opengeni/vaults@6.30.1
- @opengeni/xai-subscription@6.30.1

## 6.30.0

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/sdk@6.30.0
  - @opengeni/capabilities@6.30.0
  - @opengeni/codemode@6.30.0
  - @opengeni/codex@6.30.0
  - @opengeni/config@6.30.0
  - @opengeni/decisions@6.30.0
  - @opengeni/interaction@6.30.0
  - @opengeni/observability@6.30.0
  - @opengeni/tool-gateway@6.30.0
  - @opengeni/vaults@6.30.0
  - @opengeni/jev@6.30.0
  - @opengeni/agent-proto@6.30.0
  - @opengeni/network@6.30.0
  - @opengeni/xai-subscription@6.30.0

## 6.29.2

### Patch Changes

- 2c58048: Per-tool approvals work for connectors served through Nango, the same as for native ones.

  - A connector's approvals page resolves the connector exactly as a session does, including the integration backend switch. A Gmail, Calendar or Drive account connected through Nango is the account its approvals are managed for, with the same tools and defaults (Drive: the tools its bridge serves), instead of the page asking to connect an account. Choices are stored for that account and apply to its calls.
  - Choices belong to the provider account, not the backend. When the same person connects the same account under the other backend, its connection starts with the choices already made, and every later change is mirrored to both. Switching a connector between native and Nango no longer resets "Ask first" or "Always allow".
  - Drive through Nango lists the tools its REST bridge serves.
  - A Personal workspace carries a connector its owner connected through Nango in another workspace, as it does for a native account.
  - Site tools and the workspace tool gateway read a personal account's choices from the workspace it was connected from, as an agent turn does, so a choice applies wherever the account is used.
  - Gmail approvals through Nango get the same review titles as native Gmail.
  - @opengeni/agent-proto@6.29.2
  - @opengeni/capabilities@6.29.2
  - @opengeni/codemode@6.29.2
  - @opengeni/codex@6.29.2
  - @opengeni/config@6.29.2
  - @opengeni/contracts@6.29.2
  - @opengeni/decisions@6.29.2
  - @opengeni/interaction@6.29.2
  - @opengeni/jev@6.29.2
  - @opengeni/network@6.29.2
  - @opengeni/observability@6.29.2
  - @opengeni/sdk@6.29.2
  - @opengeni/tool-gateway@6.29.2
  - @opengeni/vaults@6.29.2
  - @opengeni/xai-subscription@6.29.2

## 6.29.1

### Patch Changes

- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [a641523]
- Updated dependencies [4884618]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/sdk@6.29.1
  - @opengeni/config@6.29.1
  - @opengeni/capabilities@6.29.1
  - @opengeni/codemode@6.29.1
  - @opengeni/codex@6.29.1
  - @opengeni/decisions@6.29.1
  - @opengeni/interaction@6.29.1
  - @opengeni/observability@6.29.1
  - @opengeni/tool-gateway@6.29.1
  - @opengeni/vaults@6.29.1
  - @opengeni/jev@6.29.1
  - @opengeni/agent-proto@6.29.1
  - @opengeni/network@6.29.1
  - @opengeni/xai-subscription@6.29.1

## 6.29.0

### Minor Changes

- c5a628c: Decision models can run on Azure AI Foundry (for example Microsoft-Decision-1.1). `OPENGENI_DECISION_MODEL_ENDPOINT` (and `OPENGENI_PUBLIC_DECISION_MODEL_ENDPOINT`) sets the exact URL an `openai` or `openrouter` decision model posts to, `OPENGENI_DECISION_MODEL_AUTH=deployment_identity` now works for `openrouter` as well as `openai`, and an `openrouter` decision model at the operator's own endpoint can be declared EU in `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON` under `decision_model.openrouter` (OpenRouter's own host keeps its global rule). `OPENGENI_TOOL_SEARCH_LOAD_THRESHOLD` sets the probability above which tool search loads a judged tool; unset keeps 0.5. `selectFromJudgments` takes an optional threshold, `createToolSelector` an optional `loadThreshold`, and `BuildAgentOptions` an optional `toolSearchLoadThreshold`.

### Patch Changes

- b34167e: Every Modal box now starts with its CPU and memory ceilings. A cold start without a durable admission callback (the desktop viewer, Channel A, rematerialization and rig verification) used the pinned Agents adapter's create, which sent only the reservation (0.125 cores, 128 MiB), no ceilings or egress allowlists, and skipped the create boundary that refuses a box without ceilings. It now takes Opengeni's bounded create, so these boxes get the tier's ceilings (2 cores / 4096 MiB unpaid, 16 cores / 32768 MiB otherwise) and fail closed when they are missing.

  A box of an organization that review holds or denies is now stopped in the next reaper sweep. The closed-organization drain runs in every sweep's inventory instead of only in the maintenance pass after it, skips the reconnect grace, and also closes an unpaid organization whose self-serve owner or a viewer runs a held or denied one. Before, a denial took a maintenance pass, the 60 second grace and another sweep before the box was stopped.

- 088561b: When an internal filesystem step's outcome cannot be established, the error now says the outcome is unknown, that the step was not repeated, and that there is no background command or handle to read. Before, it said completion was "pending", which led agents to look for a background command that does not exist.
- Updated dependencies [c5a628c]
- Updated dependencies [6581a0f]
- Updated dependencies [c64d1e4]
- Updated dependencies [60f6dea]
- Updated dependencies [7b590d3]
- Updated dependencies [ea75565]
  - @opengeni/config@6.29.0
  - @opengeni/codex@6.29.0
  - @opengeni/capabilities@6.29.0
  - @opengeni/xai-subscription@6.29.0
  - @opengeni/sdk@6.29.0
  - @opengeni/agent-proto@6.29.0
  - @opengeni/codemode@6.29.0
  - @opengeni/contracts@6.29.0
  - @opengeni/decisions@6.29.0
  - @opengeni/interaction@6.29.0
  - @opengeni/jev@6.29.0
  - @opengeni/network@6.29.0
  - @opengeni/observability@6.29.0
  - @opengeni/tool-gateway@6.29.0
  - @opengeni/vaults@6.29.0

## 6.28.0

### Patch Changes

- 515bc72: Connector tools have readable names: `<connector>_<account tag>__<tool>` (a configured server's readable id instead of the connector), decided by the tool's identity alone, instead of a name with a different hash per tool. Every tool of one server shares a guessable prefix, and a name never comes to mean another account's or connector's tool. Codemode paths use the same namespace. `tool_search` names, `ogtool show` and Codemode accept a tool's published `server.tool` or its own name, while a call needs a name carrying its server; a query naming several tools loads all of them whatever its limit, and a miss suggests the closest tools. `ogtool show` and the native client's `codemode show` accept several names. A Skill can list the tools it uses in a `tools:` frontmatter key, and reading it loads them. A call to a tool's former name runs nothing and returns its current name; approvals stay keyed by the tool's identity.
- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
- Updated dependencies [e09a38b]
  - @opengeni/contracts@6.28.0
  - @opengeni/codemode@6.28.0
  - @opengeni/tool-gateway@6.28.0
  - @opengeni/config@6.28.0
  - @opengeni/capabilities@6.28.0
  - @opengeni/codex@6.28.0
  - @opengeni/decisions@6.28.0
  - @opengeni/interaction@6.28.0
  - @opengeni/observability@6.28.0
  - @opengeni/sdk@6.28.0
  - @opengeni/vaults@6.28.0
  - @opengeni/jev@6.28.0
  - @opengeni/agent-proto@6.28.0
  - @opengeni/network@6.28.0
  - @opengeni/xai-subscription@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/capabilities@6.27.1
  - @opengeni/codemode@6.27.1
  - @opengeni/codex@6.27.1
  - @opengeni/config@6.27.1
  - @opengeni/decisions@6.27.1
  - @opengeni/interaction@6.27.1
  - @opengeni/observability@6.27.1
  - @opengeni/sdk@6.27.1
  - @opengeni/tool-gateway@6.27.1
  - @opengeni/vaults@6.27.1
  - @opengeni/jev@6.27.1
  - @opengeni/agent-proto@6.27.1
  - @opengeni/network@6.27.1
  - @opengeni/xai-subscription@6.27.1

## 6.27.0

### Minor Changes

- 5d63995: Sites can ask what each of their tools needs for the current viewer before a click: `site.tools.$readiness(targets)` (`POST /v1/workspaces/:id/tools/readiness`) answers `ready`, `confirm`, `choose_account`, `connect`, `reconnect`, `blocked`, `open_in_opengeni` or `unavailable`, with the account the tool runs as, and `site.tools.$onReadinessChange` fires after a connect, a reconnect, an "Always allow" or a reset. It reads the same authority as a call and never reaches the provider; calls still enforce everything.

  The Site tool confirmation shows which account the action runs as ("Shared with workspace" for a workspace account, "You" when none is involved). The checkbox now reads "Always allow on this Site from this account". The Site menu has "Reset allowed actions" (`POST /v1/workspaces/:id/tools/site-allowances/reset`).

  Typed failures: a tool set to Block answers 403 with `details.code` `tool_blocked` (Site code: `site_tool_blocked`); a confirmation a published address can't show is `site_tool_open_in_opengeni`. A tool server that couldn't be reached before anything was sent (refused connection, DNS failure, a tunnel that is gone, decided only at the MCP transport's own request) now answers 503 `upstream_unavailable` with `details.code` `tool_server_unreachable`, `retryable: true` and `outcomeUnknown: false` for every gateway caller instead of a 500 (Site code: `site_tool_upstream_unavailable`).

### Patch Changes

- 5d63995: A connected account that needs more access for a tool now shows "Give {provider} more access" with Allow in the chat instead of a connect card, and Allow finds the account even when it is homed in another workspace. Site tool readiness reports `grant` (with the scopes needed) for such tools, and `unavailable` with reason `account` when the account's access is fixed and cannot be extended.
- 5d63995: When a tool needs access that a fixed-access account (for example one managed through Nango) cannot be given, the chat now shows "{provider} can't do this with the connected account" with no step-up. The `tool.auth_needed` notice keeps the legacy-safe reason `unsupported_auth`, so older clients show the tools as unavailable, and adds `accountReason: "account_scope_fixed"` with the scopes the tool needs.
- 8f1f5e2: Free compute is bounded for every kind of sandbox use, not only viewers. A held or denied Free or plan-less organization that has not bought credit or paid for a plan gets no sandbox at all: terminals, commands, background processes, browser and desktop sessions, viewers and new boxes for agent turns are refused, a turn that needs a box fails with a clear message instead of waiting forever, an already running box stays usable only while a turn holds it, and the reaper drains boxes no turn holds. A person who owns or administers such an organization carries the restriction into their other unpaid organizations.

  Free, young Free and plan-less organizations share one running-box budget of 2 across every holder kind, plus 2 running boxes and 12 box-hours per UTC day per organization and per person across their organizations. Past the daily budget no box starts and the reaper drains boxes no turn holds, while an in-flight turn finishes. Boxes that nothing uses drain after the viewer idle window, whatever holds them. All values are plan-limit settings (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`).

  Every new Modal box carries hard CPU and memory ceilings (2 cores / 4096 MiB for unpaid organizations, 16 cores / 32768 MiB for paid, Enterprise, host-provisioned and credit-buying organizations), and a create without them is refused. Unpaid boxes can be limited to an outbound CIDR/domain allowlist; Modal has no per-port egress rule, so SMTP cannot be blocked by port alone.

  A denied Free organization with no paid history is suspended from sandboxes, Site publishing, invitations, uploads and API keys until the decision is reversed or it buys credit; sign-in keeps working. Creating an additional organization now goes through the signup network checks and rate limit, and inherits its owner's review hold.

  An unpaid organization that bought credit is treated as paying: no per-person, daily or all-holder idle bounds. Paid, Enterprise and host-provisioned organizations are unaffected.

  Rollout: set the new plan-limit fields in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON` only after this release runs everywhere, because older pods reject unknown fields. Defaults for `free`, `new` and `none`: `runningBoxesPerOrganization` 2, `runningBoxesPerPerson` 2, `boxSecondsPerOrganizationPerDay` 43200, `boxSecondsPerPersonPerDay` 43200, `idleDrainAllHolders` true; `restricted` is 0 for every count.

- 5d63995: Accounts held by Nango are listed by `GET /connect/accounts` with `backend: "nango"`, and the chat and Settings never start a native reconnect for them; a chat Reconnect opens the connector's own Connect instead. A workspace-shared Nango Google account reads as connected.
- 5d63995: Site tools now run on a person's own account that was added in another workspace and turned on here ("Use it here"), the same account a chat in this workspace uses. Before, the Site's tool gateway read that credential in the current workspace, found nothing, and the call failed with `tool_unavailable`.

  When the provider can't read what an action would do because the account must allow more access, the confirmation now answers 409 with `details.code` `tool_connection_needs_more_access` (with the connection and scopes) instead of a generic 422; signing in again answers `tool_connection_needs_attention`, and a provider refusal for that account answers 403 `tool_unavailable_for_account`. Site code receives the new typed code `site_tool_grant_required`, or `site_tool_reconnect_required` and `site_tool_permission_denied`.

- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [8f1f5e2]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/capabilities@6.27.0
  - @opengeni/contracts@6.27.0
  - @opengeni/sdk@6.27.0
  - @opengeni/config@6.27.0
  - @opengeni/codemode@6.27.0
  - @opengeni/codex@6.27.0
  - @opengeni/decisions@6.27.0
  - @opengeni/interaction@6.27.0
  - @opengeni/observability@6.27.0
  - @opengeni/tool-gateway@6.27.0
  - @opengeni/vaults@6.27.0
  - @opengeni/jev@6.27.0
  - @opengeni/agent-proto@6.27.0
  - @opengeni/network@6.27.0
  - @opengeni/xai-subscription@6.27.0

## 6.26.0

### Patch Changes

- 8fae328: Connected tools that can do a task now win over a Connect card for an unconnected alternative. Tool search no longer shows an integration's Connect card by itself when the chat already has a connected account of the same kind (Outlook Mail beside an unconnected Gmail); the search result still names the integration, and the agent can show its card when the person asked for it. In the agent's integration catalog search, a service the person can already use in the chat comes before a same-category service they would still have to connect, unless the request names the unconnected service. The per-turn connector availability notice now says that a configured but unavailable connector is needed only when the person named it or no loaded tool can do the task.
- 8fae328: When a chat can use several accounts of one connector or integration, the person's own account is now the default for writes. When several accounts' copies of a tool match a search equally, the default's copy loads, every account's tools say which account is the default and why, and the agent asks only when no account is a clear default (several of the person's own, or only shared ones).
- c8efcb0: Tools of a connector or integration with only one connected account now say which account they use (for example "Account: Outlook Calendar — iris@example.com · Yours. Use only this account."), as tools of a connector with several accounts already did. The agent no longer has to guess whose account a connector is signed in as.
- 33dd6da: Sites guidance: page or cap data that grows over time (Site Data, Site SQL and workspace tool results) instead of failing the whole page once it passes a fixed size.
- c8efcb0: A tool call whose arguments do not match the tool's input schema no longer asks anyone to approve it. Connector and other approval-gated tool calls are now checked against the schema before the approval check, so the model gets the usual "not called, correct the arguments" error at once instead of a person getting an Ask card for a call that could never run. When string-encoded arguments are repaired, the approval card and its action fingerprint now show the repaired arguments, which are the ones the call runs with. The tool gateway gains `admitModelArguments`, which runs the same argument check as a model call without calling the tool.
- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
- Updated dependencies [c8efcb0]
- Updated dependencies [20e4937]
- Updated dependencies [c8efcb0]
- Updated dependencies [e1199c0]
  - @opengeni/contracts@6.26.0
  - @opengeni/sdk@6.26.0
  - @opengeni/tool-gateway@6.26.0
  - @opengeni/codemode@6.26.0
  - @opengeni/xai-subscription@6.26.0
  - @opengeni/capabilities@6.26.0
  - @opengeni/codex@6.26.0
  - @opengeni/config@6.26.0
  - @opengeni/decisions@6.26.0
  - @opengeni/interaction@6.26.0
  - @opengeni/observability@6.26.0
  - @opengeni/vaults@6.26.0
  - @opengeni/jev@6.26.0
  - @opengeni/agent-proto@6.26.0
  - @opengeni/network@6.26.0

## 6.25.0

### Patch Changes

- 43435d5: Agent turns with long histories use less worker CPU per model request. The history prefix check compares canonical items instead of hashing the whole history, model context snapshots reuse unchanged content from the previous request, request copies avoid `structuredClone` for plain data, model provider and pricing settings are parsed once per value, and the row-level security scope statement is built once per shape. Outputs, stored snapshots and history rejections are unchanged.
- f99f940: Sentry and Apollo connections now show the signed-in account (email or name, plus the Sentry organization when there is only one) instead of a generic "Sentry account" or "Apollo.io account", and you can connect more than one account of each. Stripe connections are recognised again with Stripe's current account answer and are labelled with the account's email and business name when it has them. When an Atlassian tool needs a site and several are available, the message the agent gets now lists each site's URL next to its name and cloud ID.
- f99f940: Opengeni now says correctly who sent a Slack message. A message sent with your own Slack account is posted under your name, but Slack also marks the Opengeni app it went through, so Opengeni sometimes said the bot had sent it. The send result now says which account a message was posted as (`postedAs`: your own account, naming the app only as the route it went through, or the Opengeni Slack bot). Channel and thread reads with your own account mark your own messages with `postedByYou`.

  When you mention Opengeni, it now sees messages that apps and bots posted. The surrounding channel or thread messages, and the `slack_bot_*` history reads, name the app that posted each message and include text an app put in attachments or blocks. Replies that apps post in a thread, and posts people send through an app, are kept as context for the next mention in that thread. They never start or stop a task, and Opengeni's own posts are still left out.

- 43435d5: A tool call the model asks for is saved before its tool starts, so a worker that stops mid-step can always recover it: the call is closed as interrupted instead of being lost and run again. The response's usage is saved in the same write as its tool calls, before any of them runs; its billing runs alongside the tools, and the next model request still waits for it. If the worker stops, is replaced or its billing fails before billing finishes, recovery, the attempt's failure handling or the session's next idle point finishes it exactly once, at the price recorded with the usage. Recovery only looks at responses whose billing is still unfinished.
- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [bb55e5d]
- Updated dependencies [43435d5]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/sdk@6.25.0
  - @opengeni/capabilities@6.25.0
  - @opengeni/config@6.25.0
  - @opengeni/codemode@6.25.0
  - @opengeni/codex@6.25.0
  - @opengeni/decisions@6.25.0
  - @opengeni/interaction@6.25.0
  - @opengeni/observability@6.25.0
  - @opengeni/tool-gateway@6.25.0
  - @opengeni/vaults@6.25.0
  - @opengeni/jev@6.25.0
  - @opengeni/agent-proto@6.25.0
  - @opengeni/network@6.25.0
  - @opengeni/xai-subscription@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [f041392]
- Updated dependencies [e5ce845]
- Updated dependencies [5fd2c21]
  - @opengeni/config@6.24.1
  - @opengeni/sdk@6.24.1
  - @opengeni/contracts@6.24.1
  - @opengeni/codemode@6.24.1
  - @opengeni/capabilities@6.24.1
  - @opengeni/codex@6.24.1
  - @opengeni/decisions@6.24.1
  - @opengeni/interaction@6.24.1
  - @opengeni/observability@6.24.1
  - @opengeni/tool-gateway@6.24.1
  - @opengeni/vaults@6.24.1
  - @opengeni/jev@6.24.1
  - @opengeni/agent-proto@6.24.1
  - @opengeni/network@6.24.1
  - @opengeni/xai-subscription@6.24.1

## 6.24.0

### Patch Changes

- e6c9e45: A Connected Machine background command no longer reads as running for minutes after it finished when its session switched to another machine and back, and its output keeps flowing to the session after such a switch. When a reader attached to a command that had produced a large backlog (thousands of output frames, for example a test run that finished while the session was elsewhere), the agent sent the whole backlog into its 1,024-frame output queue at once and dropped every frame past the queue's depth, including the exit frame. Nothing re-sent them until the reader's 30-second silence check, which recovered about one queue's worth per check, so collecting a 6,600-frame command took more than three minutes, and a large enough backlog could never be collected within one collector's claim. The agent now holds its next frame while the queue is full and sends it as soon as the queue drains, so nothing is dropped for want of room. Collectors store replayed output a batch per transaction instead of one transaction per frame, so a retry that replays frames an earlier collector already stored gets further each time. A look at a running command now follows its attachment until it holds everything the machine had retained when it attached, instead of stopping after a quarter of a second with the same prefix every time, and `command_read`/`command_wait` in a later attempt read a running command from the machine its ledger names (not the session's current machine). `readExisting` takes an `untilCaughtUp` option, `appendSessionCommandOutputs` stores several chunks of one command in one transaction, and `connectedCommandOutputLook` reads a session's running command from its ledger locator.
- b9baad4: A query names a multi-word integration by the word of its name that is also its own domain's word ("Dynamics 365" names Microsoft Dynamics at dynamics.com); written with a capital mid-sentence it names it distinctively, so tool search shows its Connect card. When a search names one integration distinctively, integrations named only by ordinary words of the same request ("close date" for Close) no longer stop the card. The repeated-call guard now compares command results without the per-call metadata the runtime adds (output receipt ids, chunk ids, wall times), so a command that prints the same output every time is recognised as repeating.
- c0248a5: A `git commit` or `git push` run through `exec_command` or `run_on` that would carry a secret value Opengeni filled in for a reference earlier in that sandbox is no longer run. The result names the file and line (and commit) and says how to write the reference literally instead. Matching is exact against a keyed ledger of resolved values kept in the sandbox; files that are not committed never block, and the command runs if the check itself fails. See "Keeping values out of commits" in `docs/secrets.md`.

  The prompt, the `secrets` Skill and secret-resolution hints now say the backslash escape keeps a reference as literal text in files as well as commands. `apply_patch` resolves references only in added lines, so context and removed lines match files that hold a literal reference.

- 477f1db: Agent turns spend less time before each model request. The checks run before every model request (task usage limit, funding, workspace allowance and monthly limits) now read in parallel and still report the same refusal as before. Packaged Skills and interaction tool schemas are prepared once per process instead of on every turn.

  New latency metrics: `opengeni_model_response_to_next_dispatch_seconds` (the gap from one model response to the next request, by phase) and the parts of response metering (`response_usage_lease`, `_billing`, `_cache`, `_checkpoint` on `opengeni_model_step_phase_duration_seconds`). A small sample of agent turns also exports its database statement spans when OTLP tracing is configured.

  Prebuilt Sandbox Environment images on Modal are rebuilt again after a build stops for more than 20 minutes or fails with a retryable error, and the image snapshot has its own timeout (`OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS`, default 5 minutes) instead of the 60-second workspace snapshot timeout.

- Updated dependencies [24104b1]
- Updated dependencies [b9baad4]
- Updated dependencies [8924854]
- Updated dependencies [c0248a5]
- Updated dependencies [477f1db]
  - @opengeni/codex@6.24.0
  - @opengeni/capabilities@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/config@6.24.0
  - @opengeni/sdk@6.24.0
  - @opengeni/codemode@6.24.0
  - @opengeni/decisions@6.24.0
  - @opengeni/interaction@6.24.0
  - @opengeni/observability@6.24.0
  - @opengeni/tool-gateway@6.24.0
  - @opengeni/vaults@6.24.0
  - @opengeni/jev@6.24.0
  - @opengeni/agent-proto@6.24.0
  - @opengeni/network@6.24.0
  - @opengeni/xai-subscription@6.24.0

## 6.23.0

### Minor Changes

- f6a7c28: Connect cards can ask for connect-time inputs. An integration whose connections each need a value first (Microsoft Dynamics: the environment's address) declares those inputs in `@opengeni/contracts/capability-connect-inputs`. `capability_authorization_request` and tool discovery now post its Connect card, which asks the person for the value in one field with one Connect action, instead of answering `input_required` with no card. The agent can prefill a value with the tool's new `inputs` argument; it is used only when it follows the entry's rule. Catalog matches list the inputs as `setup.connectInputs`, the card payload carries them as `capability.inputs`, and capability creation takes `connectFor` with `connectInputs`, so the API applies the same rule to what the person entered and returns the connection already in the workspace for the same endpoint.

  A runtime guard stops repeated identical tool calls. Once one exact call has returned the same result 8 times in a row in a turn, an identical call started within 30 seconds of the last one returns a short notice instead of running, and the run continues. Calls whose results change, and polling slower than 30 seconds, are unaffected.

### Patch Changes

- 982cce9: An organization's pooled Anthropic API key that Anthropic refuses for lack of credits after its response has begun streaming now moves the request to the chat's next key, the same as a refusal before the stream. Anthropic reports such a refusal as an error event inside an HTTP 200 stream, which previously failed the turn with `anthropic_stream_error` and left the key unmarked, so later turns kept trying it. The key is now marked out of credits and the same request is sent again on the next key, including while continuing a paused response. The turn fails only when no key with credits remains. A connection with a single key fails as before.
- 9dd96b0: Restoring a large workspace archive no longer multiplies worker memory. Byte copies used `Uint8Array.from(buffer)`, which Bun runs element by element through its generic iterator path when the source is a Node Buffer (the result of base64 decoding, file reads, object storage and Postgres bytea). That used about 16 times the archive size in transient memory and was about 100 times slower. A cold restore did it at least twice, so restoring a workspace archive of a few hundred MB could take a worker past 15 GB and kill it. Byte copies now use `new Uint8Array(buffer)`, which makes the same copy at native speed. Archive base64 is decoded once into a view of the decoded bytes. Canonical form is now checked from the decoded length and the final four characters instead of re-encoding the whole archive. Object-storage restores verify the fetched bytes directly instead of decoding the base64 copy again. Native snapshot receipts are recognised from their ASCII prefix without decoding a whole tar archive as text. Restoring a 48 MB archive now raises peak memory by about 2 times the archive size instead of 37 times, and takes 0.2 seconds instead of 3.4 seconds.
- 5ba261b: Saving a browser download (and any other routed workspace file import) into a Modal sandbox works again. The import's internal steps ran through a wrapper of the Modal session, and Modal's lossless output collection only recognised the session itself, so every save failed at once as "completion is pending or unknown" without starting the transfer. A forwarding wrapper now shares its session's output collection.
- 92a5650: A turn interrupted by a turn worker shutdown, such as a rolling deploy, now resumes on another worker within seconds instead of stalling for about five minutes. This fixes two separate causes.

  First, when the shutdown cancelled the turn while a Connected Machine command was still running (for example a generated-file download or a slow `exec_command`), finalization waited for the machine to prove the command had exited. A slow or silent machine could not do that before the worker's force stop. The worker then died without settling the activity, writing its quiescence receipt or releasing its subscription lease, and recovery waited for the two-minute heartbeat timeout. Now, when the turn ends because its worker is shutting down, each still-running machine command goes to the session's command ledger with a stop request (the custody already used for machines that stop answering), and finalization continues without waiting. Pause, Steer and normal completion still wait for exact exit proof.

  Second, a dead attempt's subscription turn lease was held until its five-minute TTL expired, so the next generation was refused with `subscription_lease_busy`. A newer generation of the same turn can now take over the lease once the holder's attempt has written its quiescence receipt, which proves it can no longer use the account. Renewal, current-lease checks and usage finalization still use the lease's own expiry.

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0
  - @opengeni/capabilities@6.23.0
  - @opengeni/sdk@6.23.0
  - @opengeni/codemode@6.23.0
  - @opengeni/codex@6.23.0
  - @opengeni/config@6.23.0
  - @opengeni/decisions@6.23.0
  - @opengeni/interaction@6.23.0
  - @opengeni/observability@6.23.0
  - @opengeni/tool-gateway@6.23.0
  - @opengeni/vaults@6.23.0
  - @opengeni/jev@6.23.0
  - @opengeni/agent-proto@6.23.0
  - @opengeni/network@6.23.0
  - @opengeni/xai-subscription@6.23.0

## 6.22.0

### Patch Changes

- 3bf1c71: A Connected Machine command's completion no longer reaches its session minutes late on a slow uplink. The agent sent the few-byte completion notice, its retries and its operation inventory through the same first-in-first-out connection as command output, so the notice waited behind every output frame already queued (or was dropped from a full queue) until the next reconnect. The agent now sends them on its control connection, repeating an unacknowledged completion with every heartbeat. Opengeni's collector also used to give up on a completed command's output after five seconds without it, attach again (queuing the same frames once more) and back off for up to five minutes; it now follows one attachment until the exit arrives or its claim budget ends. `replayConnectedCommandOutput` requires a deadline for terminal replays. Failed completion, inventory collection, probe, settlement and output release warnings now carry a closed `reason` code (`claim_deadline`, `exit_frontier_not_reached`, `exit_frontier_mismatch`, `output_transport_unavailable`, `control_<code>`, `database_<sqlstate>` or `unclassified`), exported by the new `connectedCommandFailureReason`, since telemetry does not export error text.
- d50092b: `tool_list` browsing now shows an integration's Connect card the way `tool_search` does: a first page that a `namePrefix` or `group` filter left empty, when the filter's words name exactly one integration the person can connect and nobody installed, adds the same `notConnected` notice and `connectCard` field, through the same lookup, card tool, dedupe and policy. Browsing without such a filter is unchanged. A search that opens with a one-word integration name as the label of what follows ("Airtable list records…", "Linear: create an issue") now names it distinctively, so it shows the card too; a sentence-opening capital before an ordinary word ("Linear regression") still does not.

  When tool discovery shows no new card for an integration a request may name, the run records a new `tool.discovery_card` session event (in `@opengeni/contracts` `SessionEventType` and `@opengeni/sdk` `SESSION_EVENT_TYPES`) with its source, outcome (`skipped`, `already_shown`, `not_shown`, `failed`), reason and the integrations concerned.

  A `tool_list` `namePrefix` that is one digest-aliased MCP tool's `mcp_<digest>` now lists every tool of that tool's connection, since each aliased tool has its own digest.

  The Slack tools' `channel` argument now also accepts a channel name (`#general` or `general`), resolved to its conversation ID, with a clear error when the name is not found, ambiguous or cannot be looked up. Conversation IDs work as before.

- 3604f11: Gemini 3 and later on Google's own OpenAI-compatible endpoints (AI Studio and Vertex) no longer fail on the first request after a tool call. Streamed Chat Completions tool calls now keep the fields the provider returned beyond the call itself, such as Gemini's `extra_content` thought signature, as non-streamed calls already did, so the follow-up request sends the signature back. Parallel tool calls streamed without an `index`, as Gemini on AI Studio sends them, now stay separate calls instead of being merged into one. The call records the provider that returned these fields: only that provider receives them again, and any other provider on Chat Completions or Responses gets the plain call. Provider error bodies wrapped in a JSON array, as Google sends them, are now read for the provider's bounded message and status code, so a failed turn shows the provider's reason instead of "400 status code (no body)". An exhausted-quota 429 sent this way now also stops the SDK's retries and fails the turn as provider quota, as object-shaped quota errors already did.
- Updated dependencies [d50092b]
- Updated dependencies [07ecbcc]
  - @opengeni/contracts@6.22.0
  - @opengeni/sdk@6.22.0
  - @opengeni/observability@6.22.0
  - @opengeni/capabilities@6.22.0
  - @opengeni/codemode@6.22.0
  - @opengeni/codex@6.22.0
  - @opengeni/config@6.22.0
  - @opengeni/decisions@6.22.0
  - @opengeni/interaction@6.22.0
  - @opengeni/tool-gateway@6.22.0
  - @opengeni/vaults@6.22.0
  - @opengeni/jev@6.22.0
  - @opengeni/agent-proto@6.22.0
  - @opengeni/network@6.22.0
  - @opengeni/xai-subscription@6.22.0

## 6.21.0

### Minor Changes

- 7d0d52b: Dynamics 365 Finance and Operations now works in every Microsoft Dynamics connection without a flag. Its tools run on the environment's OData data entities with the person's own sign-in, so customers no longer add Opengeni to **Allowed MCP clients** and calls don't use Copilot Credits. Agents list and describe data entities, query one company or all of them (with counts), and create, update and delete records; changes ask first. `OPENGENI_MICROSOFT_DYNAMICS_FINANCE_OPERATIONS_ENABLED` is removed and ignored if still set.

  Existing Finance and Operations connections switch from the ERP MCP server's tools to the `fno_*` tools, so tool permissions saved under the old tool names no longer apply; set them again on the new tools. Tenants that consented before the app requested **Access Dynamics AX data** (`Odata.FullAccess`) need an administrator to consent again.

### Patch Changes

- 2349f2d: An unexpected usage shape from an OpenAI Responses provider no longer fails the turn.

  - On November 13, 2026 the Codex backend sent `cache_write_tokens_details` as an object, and the turn failed with "expected number, received object".
  - Input and output token details now keep only numeric counters: values inside nested objects become `<parent>.<child>` keys, and other values are dropped. This covers Codex, OpenAI and Azure Responses, streamed or not.
  - Cost accounting is unchanged because it reads the numeric `cached_tokens` and `cache_write_tokens` counters.

- ff6dd8d: A message that arrives while the agent is working is left to the model's judgment: it may replace, change or add to the earlier request, or be a side question, and the agent carries on with whatever earlier work still stands. Before, a question was to be answered "without starting or resuming other work", so a request whose turn had been replaced by a newer message was dropped for good.
- 6ac2cd4: A Site that uses a connected account now works for everyone who opens it. Publishing a Site that calls the publisher's own account (as an agent sees it) also declares that connector, so another viewer runs the call on their own account, or gets the Connect card when they have none, instead of `API 404: tool_unavailable`. A Site published before this that still points only at another person's account answers with `details.code` `site_tool_not_available_for_viewer` and a message saying to publish it again; the Site receives that code instead of a bare unavailable tool.

  For an agent, the publisher's accounts are its turn's own account routes, and the publication accepts the connector declared alongside each of them. A retry with the tools as originally declared replays the same publication. A list that pairing would push past the 128-tool limit is refused with a message, instead of being left working only for the publisher.

  When a Site's tool call can't complete, the viewer now sees a clear state in the Opengeni frame instead of a raw error such as `API 404: tool_unavailable`, and the Site receives a typed `code` it can read: Reconnect for an account whose sign-in stopped working (`site_tool_reconnect_required`, signing in to that same account, personal or shared; a call Opengeni refused before sending it then runs again, while a provider's result asking to sign in again is returned for the Site to call again), a plain refusal that names the system for a provider's permission error (`site_tool_permission_denied`, e.g. "Microsoft Dynamics didn't allow this for your account."), a message asking the Site owner to publish again (`site_tool_not_available_for_viewer`), and a readable message for anything else (`site_tool_unavailable`). Try again is offered only when Opengeni confirms the call ran nothing and the refusal isn't definitive, and it reuses the same operation id. A dropped connection, a 5xx or an untyped error on a call may have run, so it says to check before trying again (`site_tool_outcome_unknown`) and is never run again. The original error stays behind Details. Calls that fail the same way at once share one message. `createSiteToolBridge` takes `recoverToolCall` for this host UI and exports `SiteToolCallFailedError`; Site consent accounts carry the viewer's `connectionId`, `capabilityId` and whether it is `shared`; a tool call that needs its connection signed in again carries `structuredContent.error.code` `connection_auth_needed`, and the Dynamics bridge marks Microsoft's permission refusals `provider_permission_denied`.

  For Site authors: a failed `site.tools` call now rejects with one of the `site_tool_*` codes above. The original code (`not_found`, `upstream_unavailable`, `tool_connection_needs_attention`, ...) stays readable on `error.details.code`. A provider's error result is unchanged (its `content` and `structuredContent.error`) and gains `structuredContent.siteToolFailure` with the typed code and the viewer's sentence. `OpenGeniSiteBridgeError` has an optional `details`.

  Microsoft Dynamics connections are personal by default but can now be shared with the workspace: the connect card offers "This workspace" and the API no longer refuses workspace ownership. Everyone then acts with the sharing person's Dynamics security roles.

  The generic Microsoft Dynamics catalog entry now reflects environments already added to the workspace. When one is usable in the chat, `capability_catalog_search` and `capability_authorization_request` report it as ready and name it, instead of asking for an environment address. When the only one still needs the person's sign-in, the request shows that environment's own Connect card.

  A Dynamics 365 (Dataverse), Business Central or Finance and Operations connector's tool permissions now list the tools agents actually run through Opengeni's Web API bridge, instead of asking the environment's hosted MCP server, which failed with "Could not load the connector's tools" when the environment doesn't allow that MCP client.

  The Connect card keeps showing a connection as done after a reload or account switch when the chat already uses it, and setup card results tell the agent the chat continues on its own once the person finishes.

  - A prepared key setup (an agent's proposed MCP server) now lets the agent continue the request once it is connected, as other setup cards do.
  - A confirmation dialog opened from a form field (such as "Make this person a workspace admin?" in Add people) no longer also submits the form behind it, which added the person with the role chosen before the confirmation.
  - When a Site conversation starts waiting for the person, such as an approval from the Site's own `ai.run`, the Site's chat panel opens it.

- 6acbb24: Ultrafast turns on a Codex subscription no longer ask for a reasoning summary, so the answer starts sooner.

  - On Codex the answer waits until the summary is written. On GPT-6.1 Sol at Ultrafast and medium effort, the first answer token came a median 1.3 s (WebSocket) to 2.4 s (HTTP) sooner without it.
  - These turns show no thinking row. Every other speed and route sends exactly what it sent before: `detailed` on Codex, `auto` on direct OpenAI and Azure.
  - `OPENGENI_REASONING_SUMMARY_JSON` sets the summary per route (`codex`, `openai`, `azure`) and speed (`standard`, `priority`, `fast`, `ultrafast`) to `auto`, `detailed` or `none`, for example `{"codex":{"fast":"none"}}`. Cells you leave out keep their defaults; an unknown route, speed or value fails startup.

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
- Updated dependencies [6acbb24]
  - @opengeni/config@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/sdk@6.21.0
  - @opengeni/capabilities@6.21.0
  - @opengeni/codemode@6.21.0
  - @opengeni/codex@6.21.0
  - @opengeni/decisions@6.21.0
  - @opengeni/interaction@6.21.0
  - @opengeni/observability@6.21.0
  - @opengeni/tool-gateway@6.21.0
  - @opengeni/vaults@6.21.0
  - @opengeni/jev@6.21.0
  - @opengeni/agent-proto@6.21.0
  - @opengeni/network@6.21.0
  - @opengeni/xai-subscription@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/agent-proto@6.20.1
- @opengeni/capabilities@6.20.1
- @opengeni/codemode@6.20.1
- @opengeni/codex@6.20.1
- @opengeni/config@6.20.1
- @opengeni/contracts@6.20.1
- @opengeni/decisions@6.20.1
- @opengeni/interaction@6.20.1
- @opengeni/jev@6.20.1
- @opengeni/network@6.20.1
- @opengeni/observability@6.20.1
- @opengeni/sdk@6.20.1
- @opengeni/tool-gateway@6.20.1
- @opengeni/vaults@6.20.1
- @opengeni/xai-subscription@6.20.1

## 6.20.0

### Minor Changes

- ae3972e: The Microsoft Dynamics connection now supports Dynamics 365 Business Central. Paste the Business Central web client address (`https://businesscentral.dynamics.com/<tenant>/<environment>?company=…`) and sign in; one connection covers every company in the environment. Agents list companies and entities, query with OData, create, update and delete records and run actions such as posting, through the Business Central API (v2.0) as the signed-in user. Changes ask first by default.
- e37485b: An organization's Anthropic API connection can hold several API keys, for example one per Anthropic organization whose credits it uses. The connection's own key stays the first, so an organization with one key works exactly as before, and model ids stay `organization-anthropic/…`. Admins add, rename and remove keys under Models on the Anthropic API page; each new key is checked with Anthropic's free model listing first, stored encrypted and never shown again.

  Each chat keeps one key, so its prompt cache stays warm, and moves to another key only when Anthropic refuses its key for lack of credits. A refused key is marked **Out of credits** and left out until an admin chooses **Serve again**; when every key is out of credits, the request fails without being sent. Rate limits keep their usual handling. Claude subscription models never use these keys, and nothing buys credits or enables top-ups.

  New routes under `/v1/organizations/:organizationId/model-providers/anthropic/api-keys`; the SDK calls them with `listOrganizationAnthropicApiKeys`, `addOrganizationAnthropicApiKey`, `updateOrganizationAnthropicApiKey`, `removeOrganizationAnthropicApiKey` and `serveOrganizationAnthropicApiKeyAgain`.

### Patch Changes

- 08953be: A turn started by the platform after an answered turn (a delivered update such as a finished integration setup, or a reply reminder) no longer leaves Claude and similar models with nothing to answer on Responses and Chat routes, such as an organization AI gateway. Those routes moved the update out of the conversation, so the request ended on the model's own earlier reply: Claude read it as an unfinished message and returned an empty response, or continued the old reply. A request-local machine-origin user turn now goes before such a system message, as the native Claude route already did. It applies on every Responses and Chat route, including native OpenAI and Codex Responses; a session whose history already has such a message gets one prompt-cache miss after the update.

  A model response with no text and no tool call also no longer makes the turn sample again without end: the run ends at that step, the turn gets one reply reminder, and a second empty response ends it with the visible empty-reply notice. A reasoning-only response that stopped at the output-token limit is still continued, up to three in a row. A streamed Chat response that stopped at the output limit now carries `status: "incomplete"` in its provider data, as Claude responses do, so it reports a `length` finish. `RunAgentStreamOptions` takes an optional `onContentlessModelResponse` callback, and `isContentlessModelResponse`, `stoppedAtOutputLimit` and `ContentlessModelResponseHandover` are exported.

- cf65a72: Fix several failures seen in production:

  - An attached file whose name merely contains two dots (such as `notes..txt`) no longer fails the turn. Sandbox file names still refuse empty, `.`, `..`, path separators and NUL, and uploads name a bare `.` or `..` `file`.
  - A completed video from an Only-me chat is delivered to the chat. The reconciliation service read the result as a service actor that could not see the private chat, so the operation retried forever with "Completed video generation lost its retained artifact".
  - Checking a session's work while the session is being deleted reports it idle instead of failing the activity with `SessionControlInvariantError`.
  - A chat deleted while its title is generated ends the title operation quietly instead of warning "Independent session title failed".
  - A caller that disconnects from `POST /v1/workspaces/:workspaceId/tools/{resolve,invoke,target-approvals,manifest}` gets the client-gone 499 (empty body) instead of a 500, counted as `aborted` in `opengeni_tool_target_operations_total`.
  - A request that reads a session deleted while it runs no longer fails with a 500 "Session … does not exist in its workspace". A request that names that session (for example `GET /v1/workspaces/:workspaceId/machines?sessionId=…`) answers 404 "session not found"; any other request, such as a list whose page included it, answers 409 (retryable only for reads). The missing-session case of `SessionControlInvariantError` is now the `SessionMissingFromWorkspaceError` subclass.
  - The web app picks its root providers from the rendered route rather than the pending location, so navigating to Security settings or phone sign-in no longer shows "Opengeni app context is not ready".
  - Temporal "Activity failed" / "Workflow failed" logs add `failureMessageHash` (a hash of the explaining cause's message with identifiers, numbers and quoted values removed) and, for code-authored invariant errors, that template as `failureMessage`.

- 6c10a4d: Switching a chat to a Codex subscription after the model edited files with native apply_patch no longer fails with `400 missing_required_parameter: input[N].status`. The Responses input schema requires `status` on apply_patch, computer, local shell and program-output items, as well as on hosted search, code interpreter and image-generation calls, but history and the Codex request normalizer kept it only for hosted calls. All of these item types now keep their status in stored history and in every request, and a type check against the OpenAI SDK fails when that list goes stale. Chats that already failed this way after apply_patch work again on Retry, without changes to stored history.

  Reasoning is also never resent as text after a model, provider or billing switch. Reasoning that the new route can't accept natively (another provider's encrypted reasoning, Claude thinking on another API, including Claude progress updates stored as assistant messages, Chat reasoning, or unsigned reasoning on Claude Chat routes) is left out of the request. Before, it was sent as "[Historical reasoning from another model]" or "[Historical reasoning without a provider signature]" assistant text, which could trip a provider's safety systems. Stored history is unchanged, so switching back to the issuing provider still replays it natively.

- 9c17a87: `tool_search` now shows an integration's Connect card itself when a search clearly names one integration the person can connect (exactly one named, by a distinctive mention such as "on Slack", "ClickUp" or "Airtabel"), instead of relying on the agent to call `capability_authorization_request` next. It posts the card through that same tool when the search call is accepted, with the same authorization, tool selection and policy, and does not post it again until the person writes (a first-connection card never stands in for a reconnect card); the search result then says the card is shown. Model calls of the tool are unchanged. Searches naming several integrations, an installed one, or a name used as an ordinary word keep today's notice, as does any search where the card tool answers without a card; when the card call fails or times out, the notice no longer says whether a card was shown.

  Whether a card is in the chat is now stated in every result: `tool_search` results that name a connectable integration carry `connectCard` (`shown`, and when shown its `capabilityId`, `eventId` and `alreadyShown`), and every `capability_authorization_request` result carries `cardShown` (and `alreadyShown` for a repeat from search). `@opengeni/contracts` exports `TOOL_DISCOVERY_CARD_META_KEY`, the request `_meta` key that marks a card request from tool discovery, and `@opengeni/db`'s `appendTurnCapabilityCardOnce` takes an optional `{ sinceLatestMessage }` to reuse a card any turn shows since the person's latest message (only this turn's when no person has written), and now reuses only a card of the same kind (a first connection, or a reconnect of the same connection).

- Updated dependencies [c624443]
- Updated dependencies [ae3972e]
- Updated dependencies [0e273b0]
- Updated dependencies [52ef65b]
- Updated dependencies [e37485b]
- Updated dependencies [cf65a72]
- Updated dependencies [6c10a4d]
- Updated dependencies [9c17a87]
  - @opengeni/sdk@6.20.0
  - @opengeni/contracts@6.20.0
  - @opengeni/config@6.20.0
  - @opengeni/observability@6.20.0
  - @opengeni/codex@6.20.0
  - @opengeni/codemode@6.20.0
  - @opengeni/capabilities@6.20.0
  - @opengeni/decisions@6.20.0
  - @opengeni/interaction@6.20.0
  - @opengeni/tool-gateway@6.20.0
  - @opengeni/vaults@6.20.0
  - @opengeni/jev@6.20.0
  - @opengeni/agent-proto@6.20.0
  - @opengeni/network@6.20.0
  - @opengeni/xai-subscription@6.20.0

## 6.19.0

### Patch Changes

- 973329a: Chats that share one sandbox (a parent and its workers) now each keep their own personal GitHub pass, broker routes and `gh` setup, so Git and `gh` in one chat no longer fail with "authorization is no longer current" after another chat on the box ran. The repository remote stays `https://github.com/<owner>/<repo>`, no token enters the sandbox, renewal updates only its own chat, and chat directories unused for a day are removed.

  A personal repository resource that also carries stray GitHub App fields is accepted with those fields ignored (access is still checked as the person), and a request without a running agent attempt now says so instead of asking to reconnect GitHub.

  Repairing an uninstalled GitHub App installation while GitHub can't be reached now says "GitHub couldn't be reached" with **Check again** (the API answers 503 `provider_unreachable`) instead of opening the account chooser. When a reinstall replaces the old installation, its approval choices move to the new one with their original setter, and the old installation's rows are removed.

- Updated dependencies [a85adef]
  - @opengeni/sdk@6.19.0
  - @opengeni/contracts@6.19.0
  - @opengeni/codemode@6.19.0
  - @opengeni/capabilities@6.19.0
  - @opengeni/codex@6.19.0
  - @opengeni/config@6.19.0
  - @opengeni/decisions@6.19.0
  - @opengeni/interaction@6.19.0
  - @opengeni/observability@6.19.0
  - @opengeni/tool-gateway@6.19.0
  - @opengeni/vaults@6.19.0
  - @opengeni/jev@6.19.0
  - @opengeni/agent-proto@6.19.0
  - @opengeni/network@6.19.0
  - @opengeni/xai-subscription@6.19.0

## 6.18.0

### Patch Changes

- 07a9375: Listing browsers and Desktops no longer ends the ones on a Connected Machine their chat has moved away from. A browser left there keeps running with its profile, as the refusal to use it from the new machine already says, so moving the chat back continues in the same browser with its sign-ins. Before, any listing (the app polls them) retired it within seconds of a move, even a brief one, and its signed-in state could not be resumed. Ending it still retires it on that machine.
- d83e5f2: Each Microsoft Dynamics Dataverse tool's description now ends with the environment it is connected to (`Environment: <host>.`), so an agent can tell one connected environment from another and notice when a request names an environment that isn't connected yet.
- 3c366a7: A sandbox command no tool call owns, such as a workspace capture's Git and file reads or platform setup, now releases its retained output on the machine as soon as its result returns. Before, that output stayed retained until a durability hook its caller often never reached, so the agent kept it, and an open spool file, for up to an hour. Busy compute sandboxes could then run out of file descriptors. Tool-owned output keeps its existing release points.
- 4c6c0a4: Tool search without a decision model loads each request's strongest few matches instead of one: the best match and the next ones from the same integration scoring at least 0.7 of it, up to three per request, so a task's sibling tools (create a session, then message it) arrive in one search instead of one round trip each. A tie within one integration now loads the close matches together rather than one guess; close matches from other integrations or connections are listed, not loaded. "Notification" now matches tools that notify, and notifying counts as sending, so a messaging tool's "send" no longer outranks the tool that notifies.
- c1b19a8: A command that fails before it is started no longer keeps its turn from finishing. When a command's preparation failed on its way to the sandbox (for example, writing the private file for a secret reference while the machine was restarting), the turn kept waiting to stop a command that never existed, until the worker gave up and restarted. The turn now releases a command whose operation was never created, and still waits for every command that was.
- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [ea2f259]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/sdk@6.18.0
  - @opengeni/config@6.18.0
  - @opengeni/observability@6.18.0
  - @opengeni/network@6.18.0
  - @opengeni/capabilities@6.18.0
  - @opengeni/codemode@6.18.0
  - @opengeni/codex@6.18.0
  - @opengeni/decisions@6.18.0
  - @opengeni/interaction@6.18.0
  - @opengeni/tool-gateway@6.18.0
  - @opengeni/vaults@6.18.0
  - @opengeni/xai-subscription@6.18.0
  - @opengeni/jev@6.18.0
  - @opengeni/agent-proto@6.18.0

## 6.17.0

### Minor Changes

- 668c5ed: Add a Microsoft Dynamics connection. Dynamics 365 Sales and other Dataverse environments sign in with Microsoft Entra ID through a deployment-registered app (`OPENGENI_MICROSOFT_DYNAMICS_CLIENT_ID` / `_CLIENT_SECRET`) and get generic Dataverse tools over the environment's Web API: list and describe tables, OData and FetchXML queries, and create, update and delete records (changes ask first by default). Finance and Operations uses Microsoft's ERP MCP server behind `OPENGENI_MICROSOFT_DYNAMICS_FINANCE_OPERATIONS_ENABLED`.

### Patch Changes

- 65809d3: A model stream that ends with a temporary provider server error now retries the same turn instead of failing it. Azure OpenAI reports a mid-stream failure as an `error` event whose `type` names the HTTP status (`server_error` for 500, `too_many_requests` for 429) beside an open-ended specific `code`. An unrecognized code now defers to that documented status type, and Azure's service codes (`ServiceUnavailable`, `InternalServerError`, `BadGateway`, `GatewayTimeout`) and bare `500`/`502`/`503`/`504` codes are recognized. Safety, request and quota codes still stop the turn (Azure `DeploymentNotFound` and `model_not_found`, `invalid_value` and `unsupported_parameter` are now recognized request codes), and message wording alone still never triggers a retry. A streamed failure that does stop the turn now records the provider's bounded error code and type (`providerErrorCode`, `providerErrorType`) on `turn.failed`.
- c72631f: When the compute service answers a sandbox restart with `503 unavailable` (most often because the host is restarting its own agent), commands now say so. The agent is told that the restart could not be carried out or confirmed, so the machine was probably not restarted, and that it should check running commands with `command_read` before re-running anything. Before, it was told that the workspace machine itself had stopped and that restarting it had failed. A new `host_unavailable` value of `UnresponsiveAgentRecovery` covers this case.

  `command_read` and `command_wait` also keep to their requested wait when live output refreshes hang on an unreachable machine. One bound covers all the commands in a read, and cancelling stops the wait. They return the retained output, marked as not fresh, instead of waiting minutes past the deadline.

- 10c2cce: A client tool search starts deciding as soon as its call is complete in the stream, instead of after the provider's terminal event. Ranking, the decision model and the integration lookup now overlap the rest of the response, which on fast models is often several hundred milliseconds, so the response settles and the next request starts sooner. The search result is the same: the decision reads the turn's search state but records nothing until its call is accepted, and a response that never completes leaves no trace of its search.
- deccb54: Your GitHub's action approvals have a fourth choice, **Settings and deletions** (group `sensitive` in `GET`/`PATCH /v1/workspaces/:workspaceId/github/action-policies` and the `updateGitHubActionPolicy` app action), next to Create and update work, Submit reviews and Merge pull requests. It covers what agents do as the person with `gh` and Git that is hard to undo: repository settings, secrets, variables and environments, deletions, tag and default-branch rewrites, and requests the gateway doesn't recognise. These used to ask every time with no way to change it; they now follow this choice. It defaults to Ask, so nothing changes until the person picks Allow (or Block). A connection-wide Allow for every GitHub tool doesn't cover it, and a connection-wide Block covers it only while it has no choice of its own. Writes whose repositories the gateway can't confirm (account and organization writes, unreadable requests, unresolvable GraphQL nodes, judged per GraphQL mutation so a bundled write on an allowed repository can't vouch for another) still always ask while the person allows only chosen repositories (or removed one from the chat), because the repository allowlist can't apply to them; with All my repositories at write access they follow the policy too. An approved request that is sent again keeps the policy action it was recorded under, so it still runs if the gateway classifies it differently the second time. The workspace app has no such group: a personal actor's `groups` carries `sensitive` (`PersonalGitHubActionPolicyGroup`, also the type of the update request's `group`), and setting it for the app answers 400.

  Deleting or force-updating an agent's own branch now follows Create and update work when `gh` encodes the branch's slashes (`git/refs/heads%2Fmy%2Fbranch`, as `gh pr merge --delete-branch` sends), instead of always asking.

- abd1271: Modal sessions restored from a directory snapshot save as tar archives when `OPENGENI_MODAL_WORKSPACE_PERSISTENCE=tar` is set.

  - Before, such a session kept writing Modal directory snapshots for the rest of its life, so moving a deployment to tar persistence only reached new workspaces.
  - The directory snapshot is mounted into a destination created in tar mode. It is the last native snapshot the session reads, and every later save goes to the deployment's own object storage.
  - A box that is still live keeps the mode it was created in until it is next restored. Sessions saved as filesystem snapshots are unchanged.

- e3cb3c1: Your GitHub accepts repository owners whose logins contain an underscore, as enterprise managed users' do (`octocat_acme`). Choosing, searching, attaching and using such repositories now works everywhere personal GitHub checks an owner: the repository chooser and its stored selection (migration 1370 widens the database check, 1371 validates it), a typed repository URL in the chat's repository picker, agent-created workers and schedules, the `gh` gateway, the account repository tools and the repository identity shown to the agent. Owners still need 1 to 39 letters, digits, `-` or `_`, starting with a letter or digit. The documentation also states that a schedule an agent saves with Your GitHub repositories runs as the person only while those repositories stay in their chosen list (or All my repositories) and the account stays connected, and never falls back to the workspace's GitHub app.
- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
- Updated dependencies [1fcdfaa]
- Updated dependencies [f2b4d85]
- Updated dependencies [389de66]
- Updated dependencies [42ef2a2]
- Updated dependencies [241ce71]
  - @opengeni/config@6.17.0
  - @opengeni/contracts@6.17.0
  - @opengeni/sdk@6.17.0
  - @opengeni/observability@6.17.0
  - @opengeni/capabilities@6.17.0
  - @opengeni/codemode@6.17.0
  - @opengeni/codex@6.17.0
  - @opengeni/decisions@6.17.0
  - @opengeni/interaction@6.17.0
  - @opengeni/tool-gateway@6.17.0
  - @opengeni/vaults@6.17.0
  - @opengeni/jev@6.17.0
  - @opengeni/agent-proto@6.17.0
  - @opengeni/network@6.17.0
  - @opengeni/xai-subscription@6.17.0

## 6.16.0

### Patch Changes

- 7c610c5: Claude's own thinking from an earlier turn is no longer resent as readable "[Historical reasoning from another model]" assistant text when it can't go back natively (after a system prompt, account, model or transport change, or after Claude refused the signature). It is left out instead, as Claude itself does with a block whose binding no longer matches. Shown back to Claude as text, its own reasoning could trip Claude's safety systems, which refused the whole request and every retry, so affected chats failed with "Claude blocked this request through its safety systems". An assistant message that held only such thinking is removed, and the messages around it are joined. Reasoning from other providers still reaches Claude as readable text.
- 54dc5da: `sandbox_file_publish` publishes any file the agent's own shell can read, such as scratch output in `/tmp`, on managed sandboxes and Connected Machines alike, instead of refusing every path outside the workspace root. A managed box reads the file through its shell and a Connected Machine at its host path; the workspace root is only the base for relative paths, and a workspace file keeps its existing artifact identity. Callers that cannot run the session's shell (no agent attempt of that session and no `terminal:attach`) keep the workspace scope of their file reads.

  A first-party tool that refuses the caller's own arguments (a schema mismatch, a bad field combination, an unknown ID, an API 400/422) now records `outcome="rejected"` in `opengeni_mcp_tool_calls_total` instead of `provider_declared_error`, and `OpenGeniMcpToolFailureRatio` leaves rejected calls out of both its failures and its total. The server marks the result in `_meta`; the worker honors the mark only from the first-party server and removes it, so the result the caller sees is unchanged.

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
- Updated dependencies [86e5358]
- Updated dependencies [01feadc]
  - @opengeni/contracts@6.16.0
  - @opengeni/sdk@6.16.0
  - @opengeni/xai-subscription@6.16.0
  - @opengeni/capabilities@6.16.0
  - @opengeni/codemode@6.16.0
  - @opengeni/codex@6.16.0
  - @opengeni/config@6.16.0
  - @opengeni/decisions@6.16.0
  - @opengeni/interaction@6.16.0
  - @opengeni/observability@6.16.0
  - @opengeni/tool-gateway@6.16.0
  - @opengeni/vaults@6.16.0
  - @opengeni/jev@6.16.0
  - @opengeni/agent-proto@6.16.0
  - @opengeni/network@6.16.0

## 6.15.0

### Patch Changes

- 708848c: New optional `agent.titleInstructions`: host-provided text that tells the automatic title request how to write a chat's titles, for example "If the messages have no clear language, write the title in Norwegian bokmål." The title request appends it after its unchanged fixed rules. It is stored in the chat's agent configuration only when set, children inherit it, a running session can change it, and `null` clears it. Chats without it are unchanged.
- a5e190e: Agents can change who can see an existing Site, for the person they act for, with the same rules as the Site page: `sandbox_file_publish` with the Site's `artifactId` and `visibility` shares it with the workspace or makes it Only me at the same link, instead of publishing a copy. Only the Site's owner (or their agent) can change it, sharing needs permission to publish Sites, and Only me must be allowed for the owner. The result says who can now open the Site.
- 5164413: `browser_open` no longer offers `storageMode: "ephemeral_context"` to agents on a deployment that has ephemeral browser contexts turned off. The server refused it there, so an agent that tried it lost a call. The option and its guidance now appear only when `OPENGENI_EXPERIMENTAL_BROWSER_CONTEXT_POOL_ENABLED` is on. Hosts that build the interaction tools themselves pass `ephemeralBrowserContexts: true` to offer it.
- e5c3dcd: Switching a chat from an OpenAI Responses model to a Chat Completions provider (for example an OpenAI-compatible connection whose gateway forwards to Claude) no longer fails with "unexpected tool_use_id found in tool_result blocks" when an earlier step ran tool search, computer, shell, patch, hosted or namespaced tools in the same parallel batch as ordinary function calls. Their readable historical facts, and runtime notices that fell inside the step, now come after the step's last tool result instead of between the calls and their results, in the same order on every request. Native Claude also accepts such a fact or notice that fell between two results of one step: it moves to just before the step's first result.
- bf236a6: Replayed Claude thinking no longer breaks a chat. Claude's signed thinking now follows the same replay policy as OpenAI encrypted reasoning: each block records the binding it was issued under (platform, account, model and, for prefix-bound models such as Opus 5.5, the system prompt), and a request under any other binding replays it as readable historical reasoning instead of a signature Claude would refuse. This covers system prompt changes between turns (for example a repository Skill added mid-chat), model, account and transport switches, and works on every Claude transport. History stored before this change stays native until Claude refuses it. A refused replay never fails the turn: the request is sent once more with the refused blocks as readable text (remembered for the provider), and if Claude refuses that too, once more with plain history that carries no opaque provider state. Each fallback is recorded for operators as a thinking-blocks-dropped reason and is never shown to the person.
- c867798: Explain stale turn-attempt tool access with a safe recovery step, and clarify that delayed Codemode scripts cannot reuse an earlier attempt's credentials after the turn ends. Authorization and retry behavior are unchanged.
- a8137d2: Teach integration Skills to read full operator configuration explicitly instead
  of expecting instructions or the tool catalog on ordinary chat responses.
- 98fb3c7: Distinguish an enabled connector left out of a chat's tools from a missing account during integration discovery. Such a connector no longer produces a misleading "Not connected yet" notice or an unnecessary Connect card through tool search. The response explains the chat selection instead; execution permissions and account selection are unchanged.
- 1a1de47: A box that could not receive a private Git broker credential no longer fails every turn with a bare "Sandbox could not receive the Git broker credential". The error now names the underlying failure, with the credential redacted, and keeps the redacted original as its cause. A full disk, or a blocked or unwritable path the machine agent reports, now lets the turn start with a setup notice, so the agent can fix its box. An unanswered machine agent now reaches the worker's existing retry and box replacement. A failed credential write that may succeed when sent again (a lost response, or an error the machine agent marks retryable) is retried in place up to two more times.
- dfeab20: Browser operation metrics now tell a website that failed apart from a failure of the browser or its controller. When a page's server does not answer, its name does not resolve, the connection or TLS handshake fails, or it sends an unusable response, browserd sends an operator-only failure reason (`destination_not_answered`, `destination_name_not_resolved`, `destination_connection_failed`, `destination_tls_failed`, `destination_response_invalid`) beside the receipt or error, never inside it, so what callers and models are shown does not change. A generic `outcome_unknown` after input was sent now carries the specific failure behind it (such as `timeout`), and `outcome_unknown` operations are counted with their reason instead of `none`. `OpenGeniInteractionOperationFailureRatio` leaves website failures out of its ratio, so an agent retrying a site that is down no longer pages while browser, controller and authorization failures still do. New contracts exports: `INTERACTION_DESTINATION_FAILURE_REASONS`, `InteractionFailureReason`, `parseInteractionFailureReason` and `BROWSER_ACTION_RECEIPT_FAILURE_REASON_PARAMETER`; driver errors in `@opengeni/interaction` gain an optional `failureReason`.
- e3df016: Publishing a sandbox file larger than about 25 MB works on Modal sandboxes again, as does the same private staging on any SDK sandbox without a native private-file write (local, Docker, E2B and others). Such a file is uploaded from the box, and the upload's signed URL is first staged there as a private file. Without a native private-file write, the staging streams the file over the command's input, but that transfer did not opt into the provider's native output collection. Its exit could never be proved, so every large publish failed in under a second as "completion is pending or unknown" before the upload began. The transfer now collects its output like every other internal command, also when it is the first command on a session. This fixes the same staging for workspace file imports. An unexpected Channel-A failure now logs the class of the sandbox error underneath it (for example `SynchronousCommandOutcomeUnknownError`) as `causeName`.
- dea4920: Chats no longer get stuck after their history picks up provider-specific reasoning that the next request can't use.

  - Claude models with prefix-bound thinking, such as Opus 5.5 and Sonnet 5.5, now always let Claude drop thinking blocks whose earlier prefix changed, instead of rejecting the whole request with "Invalid signature in thinking block". The system prompt can change between turns, for example when a repository Skill appears after a branch checkout. Signed blocks are still sent unchanged, and an unchanged prefix drops nothing.
  - Raw reasoning text that a Responses-compatible provider returns in a reasoning item's `content` (for example an open-weight model behind a custom endpoint) now goes back natively only to that provider. Other providers, such as Azure OpenAI, receive it as readable historical text instead of rejecting the request. Items stored before this change carry no origin, so they are always sent as readable text, including to the provider that produced them.

- b0fce89: `createSessionProxyHandler`'s `afterForward` option now accepts a record-only hook declared on its own (`async function record(route, response) { ... }`, typed `Promise<void>`) without an explicit `return undefined`. Web fetches through TinyFish now accept only a cached copy younger than ten minutes instead of one of any age.
- 9885d37: Keep large browser download exports running across bounded request windows and join the same transfer on retry. The SDK polls the same save operation until the file reaches its workspace destination; existing final-only HTTP callers remain compatible.
- f22647a: The system prompt no longer changes when repository Skills are added or removed, the workspace becomes unreachable or degraded, or a turn switches between deferred and indexed Skill discovery. It keeps one stable "Repository skills" notice, and the live index reaches the model as a durable "Repository skills" developer history item, written only when it changes, frozen per turn and placed before the turn that first sees it. The current run sees the item at the same position later turns load it from, so earlier signed Claude thinking and cached prefixes stay valid. The one-shot request for a missing session title is now part of the turn's operational notice instead of being appended to the first request's system prompt. New exports: `ensureSessionRepositorySkills` (`@opengeni/db`), `repositorySkillsContextItem`, `readRepositorySkillsContext` and `latestRepositorySkillsIndex` (`@opengeni/contracts`), and the `publishRepositorySkills` agent option (`@opengeni/runtime`).
- 8e15b0b: Return one `artifact:<id>` Markdown link form in new native-artifact, Site, file-publication, and report-delivery tool receipts, and teach the same form in artifact Skills. Static prompts, existing stored messages and tool receipts are not rewritten; older console-path links remain readable by the renderers.
- Updated dependencies [708848c]
- Updated dependencies [b110015]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [db28286]
- Updated dependencies [19ab8c3]
- Updated dependencies [cd033ae]
- Updated dependencies [3bab763]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [6a5023d]
- Updated dependencies [e3df016]
- Updated dependencies [02ac654]
- Updated dependencies [b0fce89]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [7a83f9b]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/sdk@6.15.0
  - @opengeni/config@6.15.0
  - @opengeni/jev@6.15.0
  - @opengeni/codex@6.15.0
  - @opengeni/interaction@6.15.0
  - @opengeni/observability@6.15.0
  - @opengeni/capabilities@6.15.0
  - @opengeni/codemode@6.15.0
  - @opengeni/decisions@6.15.0
  - @opengeni/tool-gateway@6.15.0
  - @opengeni/vaults@6.15.0
  - @opengeni/agent-proto@6.15.0
  - @opengeni/network@6.15.0
  - @opengeni/xai-subscription@6.15.0

## 6.14.0

### Minor Changes

- ec9cfe4: Distinguish proven customer-provider failures from platform failures in operational metrics, including an OpenRouter account restricted to its own provider keys (on turns, compaction requests and model calls), an OpenRouter key refused at the credit or budget limit the customer set on it, model calls on the workspace's direct and organization compatible connections, Vercel AI Gateway credit, budget and payment-verification refusals, and compaction requests refused for exhausted provider quota. Preserve unknown, generic 404 and malformed-request failures in platform reliability signals.

### Patch Changes

- 4664732: Dependencies with known vulnerabilities are upgraded to fixed releases: `hono` 4.13.17 (`@opengeni/core`), `zod` 4.6.7 (`@opengeni/runtime`) and `katex` 0.18.11 (`@opengeni/react`). Behavior is unchanged.
- 537656b: Claude Fable 5.2 now runs on Claude subscriptions. Anthropic refused it with HTTP 400 because subscription requests presented Claude Code 2.1.285, and Fable 5.2 needs 2.1.290 or newer. Fable 5.2 requests now present Claude Code 2.1.321 (Agent SDK 0.3.321). Every other model keeps 2.1.285, so the billing block at the start of sessions that are already running never changes and their prompt cache stays intact.
- 68b9dc4: A command's output is no longer streamed to nobody after the call that launched or read it returns. `OpAck` gains `detach`: the consumer stops following the operation, and agent 0.1.159 stops sending its frames while the command keeps running and its output stays retained for the next read. Previously the departing consumer granted unlimited credit, so every yielded launch or read made the agent push the command's entire retained output over the machine's single shared output connection, delaying other commands' output and completion by minutes on a slower link. Older agents keep the previous behavior.

  A `command_read` or `command_wait` that refreshes a background command whose result Opengeni had just stored and released no longer fails with "the runner reported it lost": it reads the stored result.

- c243348: When an agent calls `request_human_input` with arguments that don't match its schema (for example `questions` sent as JSON text, or `confirm` on a question without exactly two options), it now gets back which fields are wrong and why, and can correct the call. Before, it only saw "Tool execution failed. Error details are redacted." The tool definition the model sees is unchanged.
- c7ba98b: On Modal sandboxes, `view_image` now reads any file the agent's own shell can read, such as a page `pdftoppm` just rendered to `/tmp`, the same as on Connected Machine and compute sandboxes. Paths resolve the way the shell resolves them (absolute as given, relative from the workspace root) and are read with the box's own file read, which also removes one validation round trip per image. A path the SDK refuses on a caller-addressed file operation is now counted as `outcome="rejected"` in `opengeni_sandbox_operations_total` instead of `failed`, so it no longer trips the sandbox operation failure-ratio alert.
- cbb6761: Configured agents without a sandbox or Connected Machine no longer receive instructions they cannot act on: editing or publishing sandbox files, workspace file links, sandbox paths, background-command acknowledgement and sandbox CLI lists. Site guidance stays, since Sites are created from inline HTML. The verification rule names a goal and its completion audit only when goals are on, so a session with compute but without goals also gets the shorter rule; sessions with goals and a sandbox or Connected Machine keep their exact prompt.
- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [e33947d]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [ec9cfe4]
- Updated dependencies [68b9dc4]
- Updated dependencies [904eae7]
- Updated dependencies [91320a4]
- Updated dependencies [c7ba98b]
- Updated dependencies [7c926f8]
- Updated dependencies [5628a56]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/sdk@6.14.0
  - @opengeni/config@6.14.0
  - @opengeni/observability@6.14.0
  - @opengeni/agent-proto@6.14.0
  - @opengeni/capabilities@6.14.0
  - @opengeni/codemode@6.14.0
  - @opengeni/codex@6.14.0
  - @opengeni/decisions@6.14.0
  - @opengeni/interaction@6.14.0
  - @opengeni/tool-gateway@6.14.0
  - @opengeni/vaults@6.14.0
  - @opengeni/jev@6.14.0
  - @opengeni/network@6.14.0
  - @opengeni/xai-subscription@6.14.0

## 6.13.0

### Patch Changes

- 83d6c60: When the model sends invalid arguments to `generate_image`, `get_video_generation_capabilities`, `generate_video` or `skill_read`, the turn no longer fails. The model gets a tool result saying the tool was not called and to correct its arguments. Errors while these tools run still end the turn as before.
- Updated dependencies [1c7aa2a]
- Updated dependencies [67905a7]
  - @opengeni/contracts@6.13.0
  - @opengeni/sdk@6.13.0
  - @opengeni/config@6.13.0
  - @opengeni/capabilities@6.13.0
  - @opengeni/codemode@6.13.0
  - @opengeni/codex@6.13.0
  - @opengeni/decisions@6.13.0
  - @opengeni/interaction@6.13.0
  - @opengeni/observability@6.13.0
  - @opengeni/tool-gateway@6.13.0
  - @opengeni/vaults@6.13.0
  - @opengeni/jev@6.13.0
  - @opengeni/agent-proto@6.13.0
  - @opengeni/network@6.13.0
  - @opengeni/xai-subscription@6.13.0

## 6.12.0

### Minor Changes

- c0b9f88: Add workspace-scoped stateless typed decisions with SDK `decide`. Reuse the
  deployment's configured decision model, chat-completions authority, usage settlement
  and residency checks. Calls are deployment-funded, independent of customer agent
  allowances, with optional tenant-label attribution and off-path usage receipts.
  Preserve typed refusals and reported, estimated and unknown provider costs.

### Patch Changes

- 43d3a37: The agent's shell now has `rg` (ripgrep 15.2.0) and `jq` (1.8.2) on every placement, including sandboxes on custom images, Connected Machines and run_on targets. Official release builds, pinned by SHA-256, ship with Opengeni's own runtime tools: the machine agent embeds its target's build and the worker delivers the Linux builds to managed sandboxes beside the Codemode client (agents without Codemode on those sandboxes keep only the image's own tools). Their directory is appended to the end of PATH, so a system `rg` or `jq` always wins, and nothing is downloaded when a command runs. Licence notices ship beside the binaries.
- 2117a2d: When a chat's own model cannot summarize older history, the turn no longer fails with "start a new session". On an OpenAI-compatible endpoint, a summary request rejected with HTTP 400 or 422 is first sent once more without its output cap, and a summary from that retry is held to the cap by cutting it from the middle. If the summary still fails in a way that repeating it cannot fix (a definitive rejection, a non-temporary failed response, or an empty or unusable summary, including one cut off at the output limit), the history is trimmed instead: platform context and the newest requests are kept as a summarized checkpoint keeps them, and a fixed note stands in for the summary. No other model is asked, so no history leaves the chat's provider. Retryable, temporary, transport, authentication and quota failures, cancellation, Codex remote compaction and the rebuild when a Codex chat switches model keep their existing handling, with history unchanged. The provider's own error message, bounded, is now recorded in the structured `providerMessage` field of the session's events (the trimmed checkpoint's `fallback`, the `summarization_failed` skip and `turn.failed`), never in free-text errors or worker logs. The timeline shows "Older messages trimmed" with the provider's reason behind Details.
- 26c2fbd: Reattach Connected Machine command output from its retained position as soon as the exact runner or controller reconnects, instead of waiting for the silence probe. Reuses the existing operation and receipt without restarting commands, extending deadlines, or changing credential expiry.
- f8b792f: Repository setup no longer fails with "could not lock config file .gitconfig" when several preparations run on one sandbox at once, such as chats created together that share a box, each cloning several repositories. Every write to the global Git config during preparation (the credential helper, the Git HTTP broker include, the default commit identity and safe.directory) now runs as one unit under a per-sandbox lock, and each write retries for a bounded time while another writer holds Git's own lock. Where `flock` is unavailable (macOS machines) the bounded retry still applies. Concurrent preparations also stop adding duplicate credential helper and safe.directory entries.
- 33a26d7: Deleting or force-updating a branch other than the repository's default branch as the person now follows the person's GitHub "Create and update work" setting instead of always asking, so with Allow an agent can rebase and force-push its own pull request branches and delete merged ones without stopping for approval. This applies to `git push` (force pushes and ref deletions) and to `gh` requests through the personal GitHub gateway (REST `git/refs` deletes and forced updates, GraphQL `deleteRef`, forced `updateRef`, and `updateRefs`). Force-updating or deleting the default branch, deleting or force-moving tags, and anything the gateway cannot confirm still always ask; with Ask first every rewrite still asks, and Block still wins. The gateway reads the default branch with the person's token (cached for a minute per connection and repository), and Git pushes use the default branch from the live repository check the broker already makes. In managed sandboxes with a repository mounted as the person, the agent prompt says so in one sentence.
- ccb5188: Keep best-effort attempt-private secret-file deletion out of turn finalization. Clean each original recipient independently without resolving a new route or waiting for workspace capture, and retain mandatory run-credential cleanup and writer-drain guarantees.
- a17033b: Retry durable stop-request handoff for unresolved Connected Machine commands during turn finalization, independently of stalled cancellation or observation requests. Preserve exact operation identity and retain the writer until custody commits or terminal completion is proven.
- 76da55e: The `jq` bundled for Linux is now a static musl build of jq 1.8.2 instead of jq's official Linux release executable, which statically links glibc. Opengeni builds it reproducibly from the checksum-pinned jq source and zig toolchain (`scripts/build-static-jq.sh`); it gives the same results, runs on any Linux distribution, and is less than half the size. macOS and Windows keep jq's official builds, and the licence notices now list exactly what the Linux build contains.
- 913e2b4: Allow deployment operators to permit exact private-network integration hosts, optionally restricted by port, without enabling private destinations globally. Apply the allowlist at DNS-pinned connection time across MCP and OAuth traffic.
- Updated dependencies [64fd53f]
- Updated dependencies [2e7c01e]
- Updated dependencies [281af3a]
- Updated dependencies [af5b686]
- Updated dependencies [e9222e0]
- Updated dependencies [f817cf5]
- Updated dependencies [8cc1ddd]
- Updated dependencies [a64e6e4]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [65e1fb9]
- Updated dependencies [913e2b4]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/config@6.12.0
  - @opengeni/contracts@6.12.0
  - @opengeni/sdk@6.12.0
  - @opengeni/observability@6.12.0
  - @opengeni/network@6.12.0
  - @opengeni/decisions@6.12.0
  - @opengeni/capabilities@6.12.0
  - @opengeni/codemode@6.12.0
  - @opengeni/codex@6.12.0
  - @opengeni/interaction@6.12.0
  - @opengeni/tool-gateway@6.12.0
  - @opengeni/vaults@6.12.0
  - @opengeni/xai-subscription@6.12.0
  - @opengeni/jev@6.12.0
  - @opengeni/agent-proto@6.12.0

## 6.11.0

### Minor Changes

- 8a8864c: `gh` in a managed sandbox acts as the person on repositories mounted through Your GitHub, as on their own computer: `gh repo`, `gh pr`, `gh run`, `gh workflow`, `gh issue`, `gh release` and `gh api` all work. A new personal GitHub gateway on the API (`/v1/github/personal/gateway/{api,uploads,git}/...`) adds the person's token per request after checking the session's short-lived broker pass, the connection, the repository allowlist and repositories removed from the chat; the token never enters the sandbox. The sandbox `gh` wrapper runs `gh` against the gateway through a per-command local proxy, and `gh repo clone` clones through it. Each request maps to the existing GitHub action policy, so one Allow/Ask/Block setting covers the `github_personal__*` tools and `gh`: reads pass, ordinary writes follow the policy, and destructive or unrecognised requests always ask. A request waiting for approval fails with a clear message and the normal approval card, and the exact same request runs once when sent again after approval. Git pushes as the person that delete a ref or force-push now ask. Sessions without a repository mounted as the person, Opengeni app repositories and Connected Machines are unchanged. The agent prompt tells the agent that `gh` acts as the person there.
- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.

### Patch Changes

- 7f1f108: The preamble on an agent's Instructions layer (`AGENT_INSTRUCTIONS_PREAMBLE`) is shorter, 56 bytes fewer. It keeps the same meaning: the instructions take precedence over the default behavior, grant no additional authority, and a later developer message may replace them. Only chats bound to an agent see it; their system prompt changes once, and plain chats are unchanged.
- 9bb1b56: Chats bound to an agent revision (`sessions.agent_prompt_revision`) get the agent's Instructions as their own system-prompt layer, with a short preamble saying they grant no extra authority, and with `experimentSystemPromptCacheSplit` on and the deployment persona every chat of one agent shares a cached prompt prefix. An edit made during a chat reaches the model as a developer history item before the next turn instead of rewriting the system prompt, and compaction folds the newest revision back into the prompt. A deleted agent leaves a plain chat. Migration 1276 refuses such chats to workers that do not add the layer; the chat waits for a Resume or a new message rather than failing. Chats that are not bound to an agent are unchanged. New exports: `AGENT_INSTRUCTIONS_PREAMBLE` and `agentInstructionsLayerContent` (runtime), the agent instructions context helpers (contracts), `readSessionAgentPrompt` and `ensureSessionAgentInstructions` (db), and the `agent_instructions` model-context layer id (contracts and sdk).
- c69598a: The agent's own texts no longer name the product, so an agent that a host gives its own identity presents only that identity. The `privacy_facts` result says "this deployment" and "Request settings" instead of naming Opengeni, and the provider table describes requests in the passive voice ("Chat turns ask Azure not to store …"); every privacy, model and provider fact is unchanged. Three system-prompt clauses (secret references, GitHub app repositories, the GitHub app in integration setup) say "built-in workspace tools" and "the workspace's GitHub app". The `wait_for_input` and `goal_complete` descriptions say "the runtime", the GitHub, secret-profile, scheduled-trigger and Slack-suggestion descriptions drop the name, the Connected Machine descriptions and the setup-card description name the deployment's configured browser extension, and tool results such as workspace-machine faults, owned-box repairs, cross-workspace refusals and the secret-approval reply use the passive voice. The default identity, tool names, provenance markers such as `[Opengeni setup notice]`, and names of software a person installs are unchanged.
- 0e8b3b2: Browser passkeys are now bound to the agent attempt that loaded them. Before an action by a person or an API key, the API empties the browser's virtual authenticators, so passkeys loaded for an earlier attempt can't be used by someone else driving the same browser. The passkey sync names the attempt it acts for in a new `owner` query parameter, which older controllers ignore. A current controller records the owner of each credential set, stamps every page registration with it, and doesn't carry one owner's unsaved registrations into another owner's set. The API saves a registration only for the attempt whose set was loaded when the page registered it; any other registration is acknowledged and dropped. Sign counts the browser has seen survive a reload.
- 10b6eb6: Reject Chat streams that end without a finish reason before accepting partial answers or executing tool calls. Preserve upstream errors and do not automatically replay an incomplete response.
- a505ce8: OpenAI-compatible endpoint models can now reason at the levels they support. When a model is connected, Opengeni reads its levels and default from the endpoint's own `/models` listing (`supported_reasoning_efforts`, with the default in `default_reasoning_effort` or `reasoning_effort`), and an organization administrator can set or re-read them from each model's **Reasoning levels** button. The model picker then offers exactly those levels, and each request sends the chosen one as `reasoning_effort` (a level the model doesn't declare is sent as the nearest declared one below it); a model without levels gets no reasoning parameter, where before compatible requests carried whatever level the turn had, without any way to choose it. The reasoning text and cached input tokens these endpoints return are read back as on other Chat Completions routes. Organization endpoint models carry `reasoning` (`OrganizationCompatibleEndpointModel`); connecting an endpoint or adding a model accepts an optional `reasoning`; a new `PUT …/endpoints/:connectionId/models/:customModelId/reasoning` route and the SDK's `setOrganizationCompatibleEndpointModelReasoning` change them; and a workspace compatible connection's `directModelProvider` accepts an optional `reasoning`.
- 9b96f0e: Fresh compute sandboxes can now start with a Sandbox Environment's setup already done. Verification captures the set-up sandbox as a compute template, proves it with a separate cold boot, and new sandboxes start from it. Previously, every fresh compute sandbox ran the whole setup script again. Only environments with a setup script get a template. A template is tied to the compute image name and the deployment revision, so each release builds a new one. On compute, a version with setup that has no template, a failed or stopped build from an earlier release, and a build abandoned mid-way each ask once for a background build; a failed build of the current content waits for the next release. A build deletes only a template it created and no other build now owns. A capture is requested once and, if its answer is lost, found by name. A turn looks up the compute team once with a short timeout and remembers a failure briefly; a build never reuses a turn's failed lookup. A template deleted after it was chosen falls back to the plain image and the ordinary setup.
- 1ee6ee2: A compute sandbox whose guest agent stops answering is restarted where it is: its host ends its VM, forgets any saved memory image and boots it again from its files on the same host, without first archiving it (memory included) to object storage. Before, a restart was a hand-off of the whole sandbox, and on a slow store that archive could take hours while the host refused every wake, so every command failed with "sandbox was not ready". A hand-off that is still storing after two minutes now gives way to a wake: the wake cancels it and the sandbox runs on from its local copy, which stays the newest copy. Hosts also tell the server through the agent link while they hand a sandbox off; the server then no longer restarts that sandbox as unresponsive (the agent sees a plain "being moved or saved by its host" status instead of a restart loop) and `sandboxes_list` shows it as recovering, with `hostBusy: "handing_off"`, instead of ready. An older host without in-place restarts still gets the hand-off restart.
- 9ca7447: A Connected Machine control request now accepts only the reply that names it. `NatsControlRpc` compares the reply's `requestId` with the request it sent, on every request path and on the delivery-token negotiation probe; a reply for another request, or for none, is refused as a malformed response instead of being returned as the result, and a probe answer that names another probe issues no tokens and no longer turns the subject into one-shot delivery. Before, only file transfers checked this.

  The compute agent gateway now forwards a sandbox agent's publish to an `_INBOX` subject only when it answers a request the gateway delivered to that same session and that has not been answered yet, and only once. Publishes within the agent's own subject scope are unchanged.

- dd544c7: The default sandbox images ship the general commands agents reach for without checking first. Both images add `bunx` (Bun under that name), GNU `time`, `zip`, iproute2 (`ss`, `ip`), binutils (`strings`), `bc` and `patch`; the headless image also gains npm and npx from its pinned Node release, plus `file`, `xxd`, netcat and net-tools, which the desktop image already had. Each image now ends its build by checking the full default command list (`docker/check-default-commands.sh`), so a missing command fails the build.
- a2abf51: Drain save fallback follow-ups. A save that lands just before (or right after) the drain stops a box whose saves kept failing is now an ordinary saved teardown: the drain waits briefly for it after the stop, and the cold commit re-checks the claim's publication under its lock, so the chat no longer shows "Files changed after {time} couldn't be saved" next to a fresh save. A reduced save whose hard bound expired keeps the lease's only capture slot until its tar has actually returned, so a retry never starts a second tar beside it; past the hour of failures (or in the save window) the next drain stops the box instead. The "restored from an older save" notice is now pending on the lease until it is written and is retried at the next turn start, so a failed write is delivered exactly once instead of being lost. Compute and OpenSandbox workspace tars use the same anchored, glob-escaped exclusions as the workspace fingerprint (`workspaceTarExcludeArgs`), so a nested folder with an ephemeral path's name, or a path containing `*`, `?` or `[`, no longer makes a restore unverifiable.
- 06606ef: A Modal sandbox whose drain snapshots keep failing no longer drains until the provider kills it. After three failed snapshots over at least 15 minutes (or one inside the pre-deadline save window) the drain saves the workspace without rebuildable folders such as `node_modules`, `.next`, `.venv` and caches (`omittedPaths` on the archive descriptor); the chat shows which folders were left out and the next turns' model input carries a note to rebuild them. The drain stops the box itself when that save fails or cannot be stored after an hour of failures or near the box's lifetime limit, or when near that limit it is still running at the end of the wait or cannot be tried at all; the chat then shows "Files changed after {time} couldn't be saved before this chat's workspace machine shut down." A re-armed box's drain failures no longer carry over to its next drain. New counter `opengeni_sandbox_drain_capture_fallback_total{backend,outcome}`.
- 0921bad: `exec_command` on Connected Machines and compute sandboxes now honours `max_output_tokens`, as the local, Modal and OpenSandbox backends already did. Output longer than the request keeps its head and tail with a "tokens truncated" marker, and the result gains an "Original token count" line; the exit-code header, background command ID and Connected Machine operation lines, and the child-cleanup notice stay intact. Before, these backends returned the whole output whatever the request, so a command such as `seq 1 3000` with a 50-token limit returned about 14,000 characters.

  The sandbox instructions no longer tell the agent to search with `rg` first on machines that may not have it. They now say to use `rg` when it is installed, otherwise `grep -rn` and `find` (`Select-String` in PowerShell), and, until it is known whether `rg` exists, to choose between them in the same command so the fallback runs only when `rg` is missing. The text is the same on every backend, so the prompt stays cache-stable.

- 2553094: The workspace fingerprint, content manifest and size walk on compute and OpenSandbox now leave out leftover top-level `.opengeni-old-*` and `.opengeni-restore-*` restore folders, exactly as those backends' workspace archives always have. A save taken from now on while a failed cleanup has left one behind can be restored and verified; before, its fingerprint counted files the archive never held, so the restore could never verify. Saves already recorded beside such a folder still can't verify. The archive and the verification read one list of these folders and apply one check to it, so what the archive skips and what verification covers cannot drift apart again. Saves taken without such a folder keep the same fingerprint.
- 3345899: HEIC/HEIF photos (the iPhone camera format) now reach the model as an image. No model provider accepts HEIC, so an attached iPhone photo used to arrive as a file reference only and the agent had to convert it in its sandbox before it could look at it. The worker now decodes HEIC/HEIF attachments with libheif (WebAssembly) and shows them to the model as a JPEG, downscaled to the message's image bound like any other photo, with a note that the file itself is the original HEIC. This works for every upload path, including untyped `.heic` uploads, which qualify by their bytes. Messages are stamped with the converted formats when they are accepted, so images in earlier requests never change; older messages keep their reference-only receipt. `view_image` in the sandbox now converts HEIC/HEIF files the same way instead of answering that they are not a supported image.
- 11550b6: `request_human_input` costs less on every model call: its description keeps the same rules in fewer words, drops what its schema already says, and no longer repeats the "Let the agent decide" instruction that the tool result carries when it applies. Its schema no longer sends `allowOther` (new choice questions always offer Other) or the `$schema` marker; calls are validated against the unchanged contract. A session created with `unattended: true` keeps getting no question tool, and the docs now say to use it, or `humanInput: false`, for sessions nobody answers. A tool result too large to show now names `files__files_get_download_url` and the shell only when the session has them; otherwise it says the result was saved, which reader the session is missing, and to call the tool again with narrower arguments if it can. A Skill review question whose strict-schema call carries `secret: null` is no longer rejected as altered.
- 692d4d8: A machine whose `/bin/sh` or workspace folder was moved away keeps running commands. Before, after a command ran `mv /bin/sh …`, every later command failed with "not found: spawn or apply execution containment …", even after a restart, because the disk keeps the change; and after `/workspace` was moved away, every command failed with "not found: exec working directory /workspace" and the turn stopped until a later turn's setup made the folder again. The machine agent (0.1.153) now starts dash or bash when `/bin/sh` is missing or not executable and, running as root on Linux, points `/bin/sh` back at it. When it cannot restore the link, commands still start the fallback. A missing workspace root or home folder used as a command's working directory is created again, empty, and the command runs; placeholder homes such as `/nonexistent` and other missing folders still fail as not found. When no shell is left at all, the error says "the shell /bin/sh is missing and no dash or bash was found", the tool output says a restart does not bring the shell back, and on a Connected Machine the turn stops with "Your connected machine can't start programs because /bin/sh is missing. Put it back on the machine, then retry." The agent's other program starts (the self-update check, GPU and macOS metrics, service probes and the Linux app launcher) now also use the agent's retained `/dev/null`, so they keep working when `/dev/null` was removed.
- c016ff1: Connected MCP tools that require an identifier the account already fixes, such as Atlassian's `cloudId`, now fill it in from the connected account. Models no longer have to find the lookup tool first, or guess a value. Tools list the parameter as optional, with a generic note. A call that leaves it unset (missing, empty, or a phrase such as "list accessible resources") gets the account's only value. If the account has several, the call isn't sent and returns a recoverable error listing each name and id to choose from; a phrase matching one of the names picks it. Any other supplied value is never replaced, and a failed lookup sends the call on unchanged. Each server contributes only declarative data keyed by its exact MCP URL; Atlassian's v1 and v2 endpoints are the first.
- 9a7e698: A fast foreground command on a Modal sandbox returns as soon as it exits again, with its output receipt, when the command router delivers the end of its output more slowly than the turn's 250 ms read slice, which can happen once a box is shared by a parent and a child session or was resumed. Before, each slice ended before the router's end-of-output arrived, so an exited command kept showing "Process running" and only settled through the lease reaper's 30-second sweep, costing 60 to 120 seconds per command. Once the router reports the exit, a read now keeps reading the finite rest of the output for up to four seconds within the same page. A running command still returns at its slice, and a command whose pipe stays open after exit pays the extra wait at most once every 15 seconds. The worker now logs a warning when the router delivers an exited command's output after the read window, so this slowdown is visible instead of silent.
- 9ea4868: A Modal sandbox whose `/bin/sh` is gone now recovers by itself. Modal runs every command through `/bin/sh`, so once the agent deleted it, every command failed with Modal's raw exec error, which repeats the whole command. The box stayed broken until it had been idle long enough to drain, and an open viewer could keep it alive. Now, when platform setup finds that the box cannot start programs, the worker checks that a trivial command also fails. It then asks the lease to replace that exact box, at most once per turn. New turns wait instead of reusing the box. The reaper saves `/workspace` with Modal's own snapshot, which needs no command in the box, and ends the box. The same turn then continues on a fresh box restored from that snapshot, shown as "Workspace machine restarted". If the fresh box still cannot start programs, or the replacement cannot be requested, the turn stops with the existing short message. If the box's save fails, the turns waiting on the replacement do not wait for it: they stop with "The workspace machine can't start programs and its files couldn't be saved yet. Opengeni will replace it once they're saved; retry then." A retry before the box is saved stops the same way. The box stays fenced, so no turn reuses it, and the existing capture policy keeps retrying the save. A command the model runs on such a box now returns a short explanation instead of Modal's command dump.
- 650e54a: Agents no longer offer a Connect card for an integration this deployment cannot connect: its setup is switched off by the operator (for example Google connectors with `OPENGENI_GOOGLE_CONNECTOR_SETUP_ENABLED=false`), or the provider needs an operator OAuth client that is not configured. `capability_catalog_search` reports such entries as `setup.status: "unavailable"` with no `nextAction` and the catalog's note as the detail, `capability_authorization_request` returns `unavailable` without posting a card, and tool search no longer names them as connectable. A card already in a chat shows that the integration can't be connected here instead of a Connect button. The rule is the one the Capabilities page already used to hide these entries, now shared as `deploymentCannotConnect` in `@opengeni/contracts/personal-integration-setup`. Integrations that are already on keep working and stay manageable. Catalog entries missing their operator OAuth client now carry a note saying so.
- d48ab91: A command on a sandbox whose agent stops answering no longer waits silently for up to fifteen minutes. When the agent has not answered a command's start for three minutes, the command ends with an offline error. On a workspace machine, Opengeni first checks whether the agent answers and, if it does not, restarts the machine once per turn; the error then says what happened, for example "this chat's workspace machine stopped responding and didn't come back. Opengeni restarted it; re-run the command." On a Connected Machine it says the machine stopped responding and asks the person to check that it is on, awake and connected. A busy agent that keeps answering is still waited for.
- a0b081b: A session switched to another Responses provider (for example from a Codex model to an xAI model, including a turn that was waiting for capacity) now continues instead of failing with "Could not decrypt the provided encrypted_content". Encrypted reasoning can be read only by the provider that issued it, so each such reasoning item now records its issuing provider, and a request to any other provider carries the readable summary in its place ("[Historical reasoning from another model]", as Claude and Chat models already got) instead of the ciphertext. The issuing provider still receives exactly the same request bytes as before. Reasoning stored before this change has no record; if a provider refuses it, that request is sent once more with the summaries, and later requests to that provider send the summaries directly. `classifyEncryptedArtifactRejection` recognizes that refusal from any provider.
- 7d86f8b: An organization can connect its own OpenAI-compatible endpoints (a public HTTPS base URL, an API key and model IDs) as organization model accounts, from the same Connect provider list as its OpenAI, Azure OpenAI, OpenRouter, Opper and Vercel accounts, with the same "Available in" step, and it can connect several. Their models reach workspaces like the other organization accounts, billed by the provider with no Opengeni credits, and every request to them stays DNS-pinned to public addresses without redirects. New routes under `/v1/organizations/:id/model-providers/openai_compatible/endpoints` list, connect, re-key and disconnect endpoints and add or remove their models; the SDK adds `listOrganizationCompatibleEndpoints`, `createOrganizationCompatibleEndpoint`, `replaceOrganizationCompatibleEndpointKey`, `revokeOrganizationCompatibleEndpoint`, `createOrganizationCompatibleEndpointModel` and `deleteOrganizationCompatibleEndpointModel`, and model connection access accepts `openai_compatible`. The first sign-in model step offers it too. Workspace-only compatible connections made before keep working and stay listed on their workspace; new ones are connected for the organization.
- 6e9af8a: A chat with a repository attached now answers without first waiting for its sandbox.

  Indexing the repository's skills used to be the first workspace operation. On a lazily provisioned managed box, the first model request therefore waited for the box to start, the custom environment setup to run and the repository to clone, even when the turn needed no tool. On staging this took over a minute and a half for a one-word prompt.

  - **Deferred index:** these sessions now leave the repository skills index out of the instructions. Instead, they tell the model which skill folders to check and how to name a skill for `repository_skill_read`.
  - **Workspace preparation:** the workspace is still prepared when a sandbox tool first uses it, exactly as before, and the box create still starts early.
  - **Stable instructions:** the choice holds for the whole session, so the instructions stay the same from turn to turn. Sessions on Connected Machines, or with lazy provisioning off, keep the live index.
  - **Better errors:** a `repository_skill_read` call with an unknown identifier now lists the identifiers that exist, names skipped skill folders and why, or says the folders could not be read. A failed discovery is retried on the next call instead of being remembered for the rest of the run.
  - **Accurate startup metrics:** repository skill discovery that starts after the first model request is no longer counted as model-preparation startup.
  - **API:** `buildAgent` accepts `deferRepositorySkillIndex`, and `workspaceSkills` accepts `{ deferred: true }`. A deferred index never touches the sandbox session.

- 23e280b: A workspace machine the agent damaged no longer fails every later turn during platform setup. Before, when a step of the setup that runs at the start of every turn failed because of the box itself (for example `/workspace` was full, or `/workspace/.opengeni` had been replaced by a file), the turn stopped before the model ran, and because the box's saved copy kept that state, every later turn stopped the same way. Now the run credential files, the Codemode client and token, repository setup, Azure CLI sign-in and the document tools check fail softly when the cause is the box's own state (no space, a used-up quota, a read-only file system, a blocked path or denied permission reported by a file operation, or a setup command that exited with an error): the turn starts, and the model gets one short notice naming what failed, the cause and what to do, for example "No space left on the workspace machine's disk. Free space in /workspace or /tmp …; then they are installed again at the start of the next turn". The notice is added to the turn's input before the model runs, including when the worker started setup before the input was ready; only when the workspace machine is set up lazily by the first tool call does it follow the next shell command's result, through the same setup notices as a repository folder moved aside. A setup command's failure is read from the command's own exit and output, never from words in an unrelated error, and a repository or Azure sign-in failure tells the model to run git or `az login` itself to see the error. Setup still fails as before when the attempt was cancelled, the machine agent did not answer, the machine cannot start programs (including a Modal box whose `/bin/sh` is gone), a setup command timed out, or the cause is not recognised, so the existing recovery for those keeps working.
- 52302ae: `skill_read` with explicit paths no longer fails the whole call when one path is not a file of the Skill. It returns the files that exist, names each missing path in `missing`, and lists the Skill's own paths in `availablePaths` (at most 50 entries and 4 KB, with `availablePathsOmitted` and a pointer to `listFiles:true` when bounded), plus a short `note` saying a missing path will not appear on retry and that a file another Skill names is read from that Skill. A read where no requested path exists returns the same fields with empty `files` as a normal result instead of the generic "Please try again" tool error. Complete reads, the default `SKILL.md` read and the tool description are unchanged.
- 5b15f1a: A Skill an agent saves for review now says plainly in the chat that it isn't in use yet. The collapsed "Review <name>" row is now a compact bar: the Skill's name, "New Skill · Not active until approved" (or "Skill update · Not applied until approved", or "Delete Skill · Can't be undone once approved") and inline Decline and Approve buttons. Clicking the name shows its description and files. Decline rejects the exact revision, as Knowledge > Review's Reject does, so the proposal leaves the chat and agents never use it. Approving or declining shows a one-line confirmation ("Approved · Agents can use it from your next message", or "Declined · Agents won't use it" or "Declined · The current version stays") that stays until the next turn and keeps focus on the card when the clicked button goes away. People who can't approve see no actions. The skill_save, skill_publish and skill_install descriptions and the skill-management Skill now tell agents that a Skill or change pending approval has no effect until someone who can manage it approves it, in Knowledge > Review or from its card in the chat where one is shown (an edited Skill keeps its current version until then), and to say so in their reply. The Skill tool descriptions, including skill_remove's, now name the review tab "Review", as the app does, not "Needs review".
- 04d36ce: A configured agent is sent `goal_resume` and its prompt sentence only once its session has a goal (in any state, so pausing or resuming never changes the tool list); the effective-tools projection follows the same rule. The "Images and video" guidance is left out when no image or video tool is attached, and the blocked-tool sentence mentions a setup card only when the agent has a capability that can show one.
- 2495d3e: A connector with too many tools, oversized tools or a clashing tool name no longer stops a turn. When the turn's tools go over the 4,096-tool or 16 MB limit, or one connector's list goes over its own limit, Opengeni keeps the tools that fit and leaves the rest out. Built-in tools, harness control tools and eager tools are kept first, and this now applies to required connectors too. When more than 64 connectors are selected for a turn, required ones are kept first and the rest are skipped for that turn. Repeated listings are removed before the size checks, so repeats no longer count against the limits. When two connectors produce the same model name, the first to list it keeps it and the other connector's tool is left out; calls to that tool are refused, never sent to the other connector. Built-in tools claim their names before any connector. Each case logs a structured `tool_catalog_degraded` warning, and tool search tells the model which tools are unavailable and why.
- 2cc86fe: One `tool_search` now loads every tool the decision model judges the search needs, whatever its `limit`. Before, the model's picks were cut to `limit`, so an agent that asked for four things with `limit: 2` got two of them, and the model was told to choose the smallest set and leave out prerequisites, so "create a checklist from a template" loaded the create tool but not the template lister. The model now answers one question per candidate: will the agent need it to do what the query asks, including a tool a chosen tool needs called first, for example to get an id it requires. `limit` bounds only keyword-only results and the suggestions listed by name.

  Selection fallbacks: a selection still unanswered after 2.5 s sends one identical request beside it (the first answer wins, the other is cancelled), and the deadline is 8 s instead of 5 s. Fallbacks were almost all the old 5 s deadline cutting off slow decision calls. A fallback is now counted in `opengeni_tool_search_selection_fallbacks_total` by reason (`deadline`, `rate_limited`, `provider_error`, `request_failed`, `invalid_answer`) and logged with its time and attempts; before, its cause was discarded.

- c8f15a3: A connector configured for a chat that runs a turn without its tools now tells the agent which connector it is and why, so the agent can tell the person accurately instead of guessing. Before, a connector whose account was not accepted with the turn (for example a person's own sign-in that was not yet usable in the workspace after a membership change) was dropped without a word: its tools were missing from tool search and tool lists and nothing said so. A workspace default or a scheduled run's connector missing from the turn's registry vanished the same way. The turn's own input now carries one notice that names each such connector with a plain reason (not available in this workspace, no signed-in account for this turn, account setup changed, or an unsupported sign-in) and what the person can do. Tool search and tool listing report the same connectors in `unavailableSources`, and a connector whose setup was refused a credential at run time now says why (for example an expired sign-in, or a personal sign-in not usable in this workspace) instead of a bare HTTP 401. The notice replaces the earlier id-only "disconnected or no longer registered" text, is part of the current turn's input and never changes text an earlier request sent. Connectors the agent configuration excludes are not reported.
- e21c926: Agents get each waiting rule once, which costs about 450 fewer o200k tokens on every model call of a session that has `wait_for_input`. The `wait_for_input` description now opens with when not to use it (only waiting for the person's answer: reply and end the turn) and is the one place that explains `reply`, the deadline that persists across a question asked during a wait, the timeout minimum, and what starts the next turn; it no longer names goals, child sessions, Steer, Codemode or session tools a session may not have. Its `reply` field no longer invites agents to omit it; the description says when it is needed. The system prompt keeps only when to end a turn on a wait, and its other waiting guidance still follows the features the session has. Idempotency keys that agents make up for `wait_for_input`, goal updates and progress, and session messages, pauses, resumes, Steers and human-input answers now accept any 8-4-4-4-12 hex UUID, as their `format: "uuid"` says, instead of refusing keys without RFC version and variant digits; Opengeni's own tools no longer show the model the regular expression that only repeats that format. Wake behaviour and the reply guard are unchanged.
- cf9358a: A chat's own compute box is now called its workspace machine in its fault copy and turn-setup note, matching the rest of the app. Its machine-protocol faults start with "[workspace machine]" instead of "[cloud computer]" (for example "[workspace machine] this chat's workspace machine stopped answering; it is most likely restarting"), and the turn-setup clock and DNS note starts with "[Opengeni checked this chat's workspace machine before this turn]". `isConnectedMachineOutcomeUnknownOutput` recognizes the new prefix and still recognizes "[cloud computer]" receipts stored in earlier chats. Connected Machine wording is unchanged.
- Updated dependencies [9bb1b56]
- Updated dependencies [c69598a]
- Updated dependencies [7e92bda]
- Updated dependencies [71395d6]
- Updated dependencies [8d1edfc]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [9b96f0e]
- Updated dependencies [840a780]
- Updated dependencies [9d52126]
- Updated dependencies [2a02889]
- Updated dependencies [06606ef]
- Updated dependencies [888aaf5]
- Updated dependencies [8a8864c]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [aa5b122]
- Updated dependencies [5853742]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [a0b081b]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [486e0bf]
- Updated dependencies [cd349e6]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [6d81049]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
- Updated dependencies [3b81d9b]
- Updated dependencies [d355388]
- Updated dependencies [d8e2bbc]
- Updated dependencies [2495d3e]
- Updated dependencies [547c03e]
- Updated dependencies [b9523c1]
- Updated dependencies [cf9358a]
- Updated dependencies [b1e049b]
  - @opengeni/contracts@6.11.0
  - @opengeni/sdk@6.11.0
  - @opengeni/codemode@6.11.0
  - @opengeni/config@6.11.0
  - @opengeni/codex@6.11.0
  - @opengeni/observability@6.11.0
  - @opengeni/capabilities@6.11.0
  - @opengeni/tool-gateway@6.11.0
  - @opengeni/xai-subscription@6.11.0
  - @opengeni/interaction@6.11.0
  - @opengeni/vaults@6.11.0
  - @opengeni/agent-proto@6.11.0
  - @opengeni/decisions@6.11.0
  - @opengeni/network@6.11.0

## 6.10.0

### Patch Changes

- 9f0b440: Before each turn on a chat's own cloud computer (a compute box), Opengeni checks the box's clock against the worker's and checks that the box can look up Opengeni's host. A clock more than five minutes off is set to the worker's time. A resolver that cannot look up Opengeni is restored to the name servers the platform gave the box, keeping the replaced file at `/etc/resolv.conf.opengeni-replaced`; a working resolver, a lookup that cannot be judged, or a file that lists only the platform's servers is never changed. A failed check never fails the turn. When setup runs before the first model request, the model gets a short note about what was repaired or is still broken. Connected Machines, Modal and every other backend are never touched.
- 1fd358c: A command that fails because the chat's own cloud computer stopped answering no longer says "[connected machine] the machine is unreachable … the enrolled machine did not respond; it appears offline". It now reads "[cloud computer] the cloud computer this chat runs on stopped answering; it is most likely restarting". A command that never reached the box says nothing ran and to retry; one that was in flight says to check whether it took effect, fully or partly, before re-running it. A box that does not come back after a wake says so, that nothing ran, and to tell the person if a retry fails. Other machine-protocol faults from a cloud computer carry the "[cloud computer]" prefix. Connected Machines keep their existing wording. `isConnectedMachineOutcomeUnknownOutput` also recognizes the cloud computer receipt, so the timeline shows "outcome unknown" for it.
- f96cab4: When a Connected Machine goes offline while a command is running, the model now hears that the machine may have gone to sleep or lost its network, or that the command may have stopped the Opengeni agent, instead of a bare "the machine is unreachable … the machine itself, not your command". It is told to check what the command did before re-running it, not to re-run a command that stops or deletes the agent, and to tell the person: "Your machine went offline while running a command that may have stopped the Opengeni agent. It restarts automatically; if it doesn't come back, open the Opengeni app on that machine (or reinstall)." When the agent has already reconnected, it says so and tells the person the agent is back. A command that never reached the machine, and a compute box, keep their existing copy.
- b032ab0: Drain snapshot failures are now visible. The worker records each settled drain snapshot failure with the lease's consecutive failure count (`opengeni_sandbox_drain_capture_failures_total`, `opengeni_sandbox_drain_capture_consecutive_failures`) and the `/workspace` file count and bytes when a drain snapshot settles (`opengeni_sandbox_workspace_snapshot_files`, `opengeni_sandbox_workspace_snapshot_bytes`; from the archive itself, or one bounded walk after a failed provider snapshot). New alerts fire when one lease's drain snapshot fails a fourth time in a row (`OpenGeniSandboxDrainSnapshotFailing`) and when a sandbox has been stuck draining for over an hour (`OpenGeniSandboxDrainExpiredLong`, critical). When a lost sandbox is restored from an older verified save, every chat sharing it now shows a notice with the save's time; the model's existing discontinuity instruction is unchanged.
- 2e02796: A chat computer whose workspace snapshot takes longer than the drain wait now finishes saving and shuts down, instead of retrying the same snapshot until Modal ends the box after 24 hours. The drain wait (`OPENGENI_SANDBOX_DRAIN_SNAPSHOT_TIMEOUT_MS`, or `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS`) no longer doubles as Modal's own snapshot deadline: a drain gives the provider `OPENGENI_SANDBOX_DRAIN_PROVIDER_SNAPSHOT_TIMEOUT_MS` (default 10 minutes, and at least twice the wait), and a snapshot still running when the wait ends publishes late under its claim. After a snapshot fails, the next full attempt for the same box waits 30 seconds, doubling up to 10 minutes, and never past the start of the final save window before the provider deadline. Migration 1253 adds the per-lease count of drain snapshot failures since the last successful save that drives this backoff.
- 168d812: Generated OpenAPI integrations now read files whose download redirects. A safe read (GET or HEAD) follows at most three https redirects, such as Microsoft Graph `/content` to its pre-signed download URL, through the same pinned transport and one shared deadline, without the Authorization header, credential cookies or credential query parameters. A redirect target's own 401 or 403 (an expired link) is returned as the provider's result rather than as a lost authorization. A mutation's redirect is still rejected and its outcome stays unknown. Response bytes that are not UTF-8 (PDFs, images, Word, Excel and PowerPoint files) come back as base64 instead of replacement characters, up to 2 MiB; larger binary reports its size. A body over the response limit is a recoverable `response_too_large` error.

  A generated integration call that fails with a known outcome (a rejected redirect, a missing path parameter, an authorization the provider refused) now reaches the model as an ordinary tool error, `{"ok":false,"error":{"code","message","status","retryable"}}`, on every server. It is no longer reported as a tool that is unavailable for the rest of the turn. A missing path parameter's error names the parameter.

- a143aaf: A configured agent no longer gets `wait_for_input` and its waiting guidance only because it can ask a person a question: an answer resumes the paused turn and a new message starts one, so the prompt is the same whether the API or a person started the turn. A configured session with no sandbox, Connected Machine or `run_on` no longer gets the Codemode guidance. The Final answer sentence about reporting web sources needs `webSearch` or `browser`, and "Answer in chat by default" needs `artifacts`. Sessions that have these features keep the same prompt.
- fb37d99: A configured agent now pays only for what it can use on every model call. Under `capabilities: "none"` it gets a neutral introduction unless it shares a workspace, and no tool search when nothing is deferred. A configured session that cannot install the tool router (lazy tool search off for the deployment) no longer gets the Tool discovery guidance. It gets `wait_for_input` and its waiting guidance only when something can resume it (compute, children, goals, schedules, a browser, media, or a person who can answer). It gets no Skill index when it has no Skills. `request_human_input` offers the secret question only with `secrets`, Skill reviews only with Skill management, and parent-agent guidance only in child sessions. Prompt sections about web search, learning, monitoring, design choices with workspace tools and goal audits appear only with their capability. Two new capabilities, `notifications` (notify, withdraw, inbox tidy and call) and `privacyFacts` (`privacy_facts` and its prompt rule), are on under `"all"` and off under `"none"` for a session create request. Sessions stored before keep the tools they had, and saved workspace defaults and schedules that start from `"none"` keep both. The built-in meeting-summary and Site chats turn `privacyFacts` on and, with nothing that could wake them, no longer get `wait_for_input`. Sessions that have a feature get the same prompt as before; outside child sessions `request_human_input` no longer carries its parent-agent guidance. The model-context snapshot for the native Anthropic route now fills its instructions, layers and tools.
- 4fc9529: Repository skills with hand-written SKILL.md headers that are not strict YAML (for example an unquoted `: ` in the description, tab indentation, or a description that starts with `[`, `` ` `` or `@`) are no longer skipped. When strict YAML fails, `parseLenientSkillFrontmatter` recovers the `name` and `description` lines, and the worker logs the parser code and key names (never values). A header without exactly one usable `name:` line is still skipped, and each entry in the "Skipped repository skills" notice now carries a `reason`. `parseSkillFrontmatter` now throws `SkillFrontmatterError` (same messages, plus a bounded `reason`). Managed and inline Skill admission stay strict.
- f619179: MCP SDK 1.32.2, which fixes OAuth credentials being sent to an authorization server the resource did not advertise, unbounded request bodies, tasks not bound to their session, and a single-request denial of service. The API's MCP routes keep the API's own request-body limit rather than the SDK's new lower 4 MiB default. When a tool call's arguments fail validation, the error now lists every problem with its path instead of only the first.
- b5201d5: Dependency security updates: sharp 0.35.5 (bundled libvips fixes), Electron 44.10.1, @azure/msal-node 7.1.2, undici 6.29.1, @grpc/grpc-js 1.14.7, and patched transitive versions of dompurify, ip-address, js-yaml, proxy-addr, fast-uri, seroval, follow-redirects and body-parser. This clears the critical and most high advisories reported by `bun audit` for server and desktop code.
- b089060: Opengeni no longer rewrites what an agent sees to hide secrets. Tool results, model input and stored history are no longer masked for known secret values or secret-shaped text, and shaped values are no longer captured into the Task vault. Text already sent to a model is never rewritten later, so the prompt cache stays stable (each active chat takes about one cache miss after the upgrade). Secrets still flow by secret reference and resolve only where a tool runs; `secret_get`, approvals and the explicit operator scrub are unchanged. Browser page reads still leave out the values of fields that standard markup marks private (password, `one-time-code`, `cc-*` autocomplete, `data-private`), but nothing is remembered or guessed, and screenshots, recordings and clipboard copies are never refused. Tool names a provider would reject (a dotted `server.tool` call) are given a valid name once, when the call is received; run `bun run db:repair-invalid-tool-names --apply` once after upgrading to fix names stored by earlier releases.
- 8acae3d: Repository setup no longer deletes work in a repository folder. It used to wipe and re-clone a folder Git could not read (another owner after `chown -R`, a corrupt `.git`, an interrupted clone) or whose `HEAD` was not the pinned commit, which lost uncommitted files and unpushed commits. A folder another user owns is now added to the workspace machine's global `safe.directory` and kept. Any other unreadable or mismatched folder is renamed to `<folder>.opengeni-recovered-<UTC time>`, a fresh clone takes its place, and the model is told where the moved copy is (in the turn's input, or with the next tool result when the workspace machine starts on demand). A pinned clone records the commit it materialized, so the agent's own commits and branches stay in place until the pin changes. The `repository-clone` completed event lists each move in `recoveredRepositories`.
- 783d955: Repository skill discovery no longer fails a turn when the workspace answers but its skill folders cannot be used (for example a permission error on Modal, a Connected Machine refusal, or too many skill folders). The turn starts without repository skills and the model sees a short notice naming the reason. Box, route, fence, transport, cancellation and unrecognized errors still reach the turn's existing recovery. An absent `.agents/skills` or `.claude/skills` folder now records `outcome="not_found"` instead of `failed` in `opengeni_sandbox_setup_operation_duration_seconds`, and failed discovery is counted by error class in `opengeni_repository_skill_discovery_failures_total`.
- 6674146: A sandbox that can no longer start programs now gets a short, actionable message instead of a raw script. Before, when a machine's `/dev/null` had been removed (for example by a command that ran `rm -rf /dev/null` as root), every command failed with "not found: spawn or apply execution containment for …" followed by the whole command text, such as the Codemode client install script, and the chat stopped with that text as its error. Now the error names only the program that was started (the machine agent quotes it), never the command text, and tool output says the machine could not start the program and what to try. When the machine itself can't start programs (its `/dev/null` is gone), a compute sandbox is restarted from its disk once per turn (files are kept, running programs stop). The restarted turn continues, shown as "Workspace machine restarted". The box is checked first: unless a trivial program also fails to start, it is not restarted (another session sharing it may have restarted it already), and the turn retries as an ordinary sandbox wait; one missing program, or brief memory or process pressure on a machine other sessions may share, never restarts anything; if it still cannot start programs, or on a Connected Machine, the turn stops with a message that says what to do. The machine agent also keeps starting programs when `/dev/null` is gone: it keeps the null device open from startup and, running as root on Linux, puts a missing or replaced `/dev/null` back. Compute's control service gains `POST /v1/sandboxes/{id}/restart`, which boots a sandbox afresh from its disk keeping its files and shape.
- 3b162f4: A turn paused or cancelled while a platform setup command runs no longer stalls its finalization. The setup command's registered shell kept the turn's cancellation signal on the reads the writer drain uses to prove the command exited, so after the cancel every proof read was refused, and a command that had already exited on its own could never be proven settled; the drain now reads without that signal, as it does for ordinary shells. A worker contained by a stalled finalizer now stops cleanly once every other in-flight turn has settled or checkpointed, instead of running into the Temporal SDK force stop, whose native worker finalization fails with "Worker still in use" while the stalled activity keeps its poll open, and exiting non-zero. Each containment request is a hold the finalizer releases if its stage recovers, so a worker never stops under a live turn. `CodemodeClient` treats `agent_attempt_caller_stale` as permanent for that bearer: later requests with the same bearer, from any client in the process, fail locally with the same non-retryable refusal instead of reaching the API again, while a renewed bearer is tried normally (`isCodemodeCallerStaleError`).
- 9cf9b58: Refuse connected subscriptions for API-origin work, including scheduled and
  goal continuations, transcription and realtime voice, and skip them when choosing API defaults. Keep app
  subscription use fee-free and own-key billing configuration-driven. Clarify
  paid-plan and API pricing in the billing page, docs and bundled help.
- f0d27b2: One connector's bad tool no longer stops a turn. When a connector lists the same tool more than once (as the ElevenLabs hosted MCP did while its tool list changed), Opengeni keeps one copy. Two different tools that would share a Codemode path now get distinct paths, and a tool that still cannot be added, or whose definition is invalid, is left out for that turn. Each case is logged as a structured warning. A call always runs the tool the model was shown: when two different tools claim one model name, the catalog keeps one, and a call meant for the other is refused rather than sent to the wrong tool. OpenAPI connectors whose operation names differ only by a number suffix keep a separate tool for each operation.
- 3cb57d8: `tool_search` now offers the Connect card for an integration the query names even when an unrelated installed tool matches strongly, such as a Slack bot tool for "posts on Slack" or meeting search for "Linear issues". The integration catalog lookup is skipped only when a strong match is that integration's own tool; ownership by a shared vendor domain also needs agreeing names, so a Microsoft Teams tool does not hide Microsoft Excel. Beside strong matches the catalog is read only when the query has a capitalised word mid-sentence or a word no installed tool uses, the search waits for it at most 1.5 seconds, and only a distinctive mention names an integration, so "close the ticket" or "linear regression" add no card.

  Integration names are also recognised with different spacing or case ("hub spot", "wisprflow"), as near spellings ("whisperflow" for Wispr Flow, "hubsopt" for HubSpot), and by the vendor's word in its registrable domain ("jira" for Atlassian at jira.com) when that domain is one product's ("microsoft" names none of Teams, Excel and OneDrive). Common words close to a name ("email" for Gmail, "conference" for Confluence), plurals ("snowflakes") and compound phrases ("linked in", "the last pass") do not name one. `@opengeni/capabilities` exports the shared matching (`integrationMentionsIn`, `integrationMentionMatcher`, `isDistinctiveIntegrationMention`, `isIntegrationNearSpelling`, `integrationVendorWord`, `integrationQueryWords`, `integrationNamesAgree`, `sharedVendorDomains`, `registrableHostDomain`), and capability catalog search ranks entries a query names distinctively above entries that only share its ordinary words ("send a message" does not promote Send). Entries whose names agree with a named entry share its rank, so naming "GitHub" keeps GitHub App above the GitHub plugin.

- 2c39231: Tool search now reads tool names that run words together, as generated OpenAPI tools named from lowercased operationIds do (`me_createmessages`, `sites_listlists`, `drives_getitemscontent`). A run-together name word is split into the operation verbs and words the tool's own description and parameters use, so "create a draft message" or "list the lists on a site" reaches the matching tool and its operation is recognised. A word the tool uses whole, in any inflection, is not split, every split needs a piece from the tool's own words, and the exact run-together name still matches. Names whose words are already separated rank as before.
- Updated dependencies [c9e5547]
- Updated dependencies [1fd358c]
- Updated dependencies [232e713]
- Updated dependencies [2a27f11]
- Updated dependencies [681bbac]
- Updated dependencies [2e02796]
- Updated dependencies [b5a7db4]
- Updated dependencies [168d812]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [f619179]
- Updated dependencies [7fb4b0d]
- Updated dependencies [b5201d5]
- Updated dependencies [15763a2]
- Updated dependencies [b089060]
- Updated dependencies [c672cf7]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [3b162f4]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [f0d27b2]
- Updated dependencies [d717b72]
- Updated dependencies [3cb57d8]
  - @opengeni/contracts@6.10.0
  - @opengeni/sdk@6.10.0
  - @opengeni/config@6.10.0
  - @opengeni/codex@6.10.0
  - @opengeni/observability@6.10.0
  - @opengeni/capabilities@6.10.0
  - @opengeni/codemode@6.10.0
  - @opengeni/network@6.10.0
  - @opengeni/tool-gateway@6.10.0
  - @opengeni/interaction@6.10.0
  - @opengeni/vaults@6.10.0
  - @opengeni/xai-subscription@6.10.0
  - @opengeni/agent-proto@6.10.0
  - @opengeni/decisions@6.10.0

## 6.9.0

### Patch Changes

- f1c6437: Document that Opengeni server updates keep existing integrations working: the public API only grows, so a pinned SDK keeps working. The bundled Opengeni client Skill gains versions and upgrade guidance.
- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/sdk@6.9.0
  - @opengeni/contracts@6.9.0
  - @opengeni/codemode@6.9.0
  - @opengeni/capabilities@6.9.0
  - @opengeni/codex@6.9.0
  - @opengeni/config@6.9.0
  - @opengeni/interaction@6.9.0
  - @opengeni/observability@6.9.0
  - @opengeni/tool-gateway@6.9.0
  - @opengeni/vaults@6.9.0
  - @opengeni/agent-proto@6.9.0
  - @opengeni/decisions@6.9.0
  - @opengeni/network@6.9.0
  - @opengeni/xai-subscription@6.9.0

## 6.8.0

### Patch Changes

- 15606f6: A turn working on a Connected Machine no longer keeps sending commands to that machine after the chat is moved to its own managed box mid-turn. Every later tool call used to fail with a raw database query error, because the machine's per-operation authority (correctly) refuses a machine that is no longer the chat's active sandbox. The turn now hands off typed to the chat's managed box and continues there in a fresh attempt, as chats that started on a managed box already did. When a Connected Machine authority check is refused, the worker now logs the database's SQLSTATE, its raised reason and the refusing function, so the next such failure is diagnosable from logs. The tool result text the model sees is unchanged.
- 3cd5677: Turns no longer fail because a provider rejects a tool name. Just before each model request is sent (OpenAI Responses including the Codex websocket, Chat Completions and gateways, and Anthropic Messages), every tool name in the request is checked: valid names are sent unchanged, and any other name gets a stable alias used consistently across the tools list, tool choice and history. Calls to an alias are mapped back to the original tool. If a provider still rejects a tool name, the request is resent once with portable names, and later requests to that model alias the rejected name straight away. New metrics count these repairs and resends.
- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/sdk@6.8.0
  - @opengeni/codex@6.8.0
  - @opengeni/capabilities@6.8.0
  - @opengeni/codemode@6.8.0
  - @opengeni/config@6.8.0
  - @opengeni/interaction@6.8.0
  - @opengeni/observability@6.8.0
  - @opengeni/tool-gateway@6.8.0
  - @opengeni/vaults@6.8.0
  - @opengeni/agent-proto@6.8.0
  - @opengeni/decisions@6.8.0
  - @opengeni/network@6.8.0
  - @opengeni/xai-subscription@6.8.0

## 6.7.0

### Patch Changes

- c08233e: Background commands that finish while the agent is working now report themselves. Their exit status and the start and end of their output follow the agent's next plain-text tool result (including `apply_patch` edits), and are recorded as read exactly like a terminal `command_read`, so the same result is never delivered again. The agent no longer spends a `command_read` only to learn that a command finished. The `background_command_result` input that wakes a waiting session, or reaches its next turn, now carries the same bounded output, so that turn needs no extra read either. Earlier history never changes, JSON and image tool results are left as they were, and results not delivered during a turn still arrive as ordinary input. The timeline keeps showing each tool's own output. Results only use the room a tool's own output leaves in the model's tool-output budget, and are masked for known secret values. `OPENGENI_EXPERIMENT_CUT_POLLING=false` turns the in-turn delivery off, along with the prompt sentence that tells the agent not to poll.
- 6659742: Agents receive less fixed guidance on every model call: the Codemode guidance is shorter, Knowledge and instruction-saving guidance is left out when that learning is Off for the chat, and how to work with an open browser now comes with the browser_open result instead of its description.
- 6659742: Sessions that cannot create child sessions (their nesting depth has reached its maximum) no longer receive delegation and child-integration guidance in their instructions, about 470 fewer prompt tokens on every model call. The bundled projects Skill is listed only when the session has the project tools.
- a064a2a: Publishing a sandbox file larger than about 25 MB works on Modal sandboxes again. The upload asks to wait many minutes, but one Modal output read accepts at most 50 seconds, so the read was refused at once and the publish failed as "completion is pending or unknown". A longer wait is now split into bounded reads until the command exits.
- 4a7da4c: A chat no longer stops with "Invalid 'input[N].tools[M].name': string does not match pattern" after a saved secret's value happens to appear inside a tool name. Secret masking now leaves tool names alone, and tool names already stored in a chat's history in a form a provider rejects (a masked reference, a dotted `server.tool` name, or any other name outside letters, digits, `_` and `-` up to 64 characters) are mapped back to the tool they denote, or to a stable valid alias, when the history is sent again. This applies to every provider: OpenAI and Codex, Chat Completions routes and gateways, and Claude. Retry works on a chat that already failed. Provider invalid-request errors are now counted by the request path they name (`opengeni_model_invalid_requests_total`, monitoring only) and shown on the Runtime Failures dashboard.
- Updated dependencies [c08233e]
- Updated dependencies [cb37e4d]
- Updated dependencies [0d04cf4]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/sdk@6.7.0
  - @opengeni/capabilities@6.7.0
  - @opengeni/codemode@6.7.0
  - @opengeni/codex@6.7.0
  - @opengeni/config@6.7.0
  - @opengeni/interaction@6.7.0
  - @opengeni/observability@6.7.0
  - @opengeni/tool-gateway@6.7.0
  - @opengeni/vaults@6.7.0
  - @opengeni/agent-proto@6.7.0
  - @opengeni/decisions@6.7.0
  - @opengeni/network@6.7.0
  - @opengeni/xai-subscription@6.7.0

## 6.6.0

### Patch Changes

- 01b3fcd: An invalid action inside a browser or Desktop batch is now reported at its own field (for example `action.actions.1.deltaX`) instead of claiming the batch's `type`, `actions` and `fenceEachAction` fields are wrong.
- 3d82830: Claude Opus 5.5 and Sonnet 5.5 ask for summarized thinking again, so their reasoning shows in the chat timeline instead of only occasional progress notes. A progress note is still told apart from reasoning, by the marker in its signature.
- 074f212: On a Connected Machine, a shell command now waits up to 60 seconds for its exit in the same `exec_command` call, the same finish floor as a managed sandbox (it was 30 seconds), so commands that take between 30 seconds and a minute no longer need a `command_read` afterwards. A Steer no longer waits for that window to end: after a one-second grace the running command returns its background handle, keeps running and reports its result when it finishes. The `yield_time_ms` description no longer mentions a 30-second Connected Machine limit. Pause and cancel still stop it at once. With `OPENGENI_EXPERIMENT_CUT_POLLING=false` the Connected Machine wait stays capped at 30 seconds.
- 58a7f9f: A chat with a personal GitHub repository attached can now also use repositories whose URL starts with the same name, such as `opengeni` together with `opengeni-demos`. Before, the personal GitHub rewrite also caught the other repository, and repository preparation failed with "Git repository route not found". The `.git` clone URL of a personal GitHub repository now also goes through the broker.
- 09bc485: An agent can now finish a goal and answer in one step: `goal_complete` takes an optional `reply`, and once the completion succeeds that reply ends the turn as its final answer, shown exactly as written. A session created through the API with `unattended: true` and a first message now gets a goal to complete that message unless the request names a goal. Like any goal, it makes the run continue when the agent stops without completing or pausing it, within the deployment's continuation and budget limits, so such runs can take more turns than before; pass `goal: null` to create one without a goal, as before. A keyed retry of such an unattended create now returns the original session instead of a conflict. A task that seems infeasible, missing data or a result the agent cannot verify is no longer by itself a reason to pause a goal: the agent tries the plausible alternatives first and, if it still pauses, names them in the rationale. The goal tools' and `wait_for_input`'s descriptions are shorter.
- 538a433: A locator written as `role:button:Save` now finds the button named Save, the same as `button:Save`, instead of looking for a role called "role".
- 4930632: When no sandbox can be created or woken because the sandbox fleet has no free capacity (compute's "no host can take it now", or E2B's typed busy error), the turn no longer reports the chat model or its provider as unavailable. It now records `sandbox_capacity_unavailable`, shows "No sandbox capacity is available right now" while the same turn retries about once a minute, and says so again if the retries run out. Other retryable sandbox control service failures record `sandbox_service_unavailable`; refusals that retrying cannot fix record `sandbox_service_refused` and stop. A capacity failure inside a tool call, which previously stopped the turn with raw error text, now retries the same way, unless an uncertain sandbox action in the same failure forbids a replay. Other sandbox provider SDK failures that read as a model provider outage are relabelled as the sandbox service. The person-facing text for these failures never includes the sandbox service's raw message.
- 5a26902: Agents working in a sandbox or on a Connected Machine now check a change to something already running on the running system: the base sandbox instructions say to restart or reload the process that actually serves a change to a service, worker or scheduled job, exercise the real entry point and check what the user asked about, because unit tests alone do not show it works. They ask first only when a restart could disrupt others or lose work in progress. The same instructions now keep the agent's own scratch work out of the user's project: throwaway scripts and tests, and browsers, runtimes or libraries installed only for its own checks, go in a temporary directory outside the project and are removed when done, while tests the user asked for or the project expects still belong in it. Both are one clause appended to an existing line of the sandbox preamble (about 122 tokens), so sessions without a sandbox are unchanged. When the built-in browser cannot start because a machine has no Chrome or Chromium, its error now says to install one system-wide in its standard location, where the browser tool finds it, and not to install a browser or its libraries inside a project folder; when the executable it was set up to use has vanished, the error names that path.
- c0ba1cc: Opengeni now refuses to build a sandbox on the worker or API host (`local` or `docker`) when that is not the deployment's configured default, for existing sessions too. Creating such sessions is already rejected, but sessions stored before that check, and shared-box children inheriting a parent's backend, could still name one. A turn on such a session now fails before any box, repository clone, setup, Rig or hydration hook or credential is prepared, with the terminal, non-retryable code `sandbox_backend_not_served` and a message telling the person to start a new chat. Terminal, files, browser, computer and viewer requests for it get a 409 with the same message. The deployment default is kept in `Settings.deploymentSandboxBackend`, which per-session settings rebinds preserve, so the sandbox client builder applies the same rule to every other caller, whatever is installed on the host. Remote providers and the default backend are unchanged.
- Updated dependencies [3d82830]
- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
- Updated dependencies [c0ba1cc]
  - @opengeni/config@6.6.0
  - @opengeni/sdk@6.6.0
  - @opengeni/contracts@6.6.0
  - @opengeni/codemode@6.6.0
  - @opengeni/capabilities@6.6.0
  - @opengeni/codex@6.6.0
  - @opengeni/interaction@6.6.0
  - @opengeni/observability@6.6.0
  - @opengeni/tool-gateway@6.6.0
  - @opengeni/vaults@6.6.0
  - @opengeni/agent-proto@6.6.0
  - @opengeni/decisions@6.6.0
  - @opengeni/network@6.6.0
  - @opengeni/xai-subscription@6.6.0

## 6.5.1

### Minor Changes

- 564efe9: A deployment can choose how long the disk of each new compute sandbox is with `OPENGENI_COMPUTE_DISK_MIB`; unset, a sandbox keeps its image's length as before.
- 3f9ef93: The agent knows both GitHub identities, and the GitHub sheet names them. `github_connect_link` adds a `personal` field for the person's own account ("Your GitHub"): `{ enabled, connected, status, login, repositoryCount, connectUrl, manageUrl }`, with links only for `connections:write` and no token; the App fields are unchanged. `capability_catalog_search` offers a new `api:github-personal` capability ("Your GitHub") when personal OAuth is enabled, and `capability_authorization_request` posts its in-chat card (connect, then choose repos). Agent guidance maps "connect my GitHub" or "do it as me" to Your GitHub and "install the GitHub app" to the Opengeni app. The repositories prompt lists each mounted GitHub repository's identity (as the person, with their login, or as the Opengeni app) and says that `gh` and raw API calls do not act as the person. The GitHub sheet shows two sections, "Your GitHub" and "Opengeni app", each with one action; the header's "Connect another account" is gone, and the repository chooser opens right after connecting. New exports: `PERSONAL_GITHUB_CAPABILITY_ID`, `PERSONAL_GITHUB_SETUP_QUERY_VALUE` and `personalGitHubSetupPath` in `@opengeni/contracts/personal-github`; `AgentPromptRepositoryIdentity`, `repositoryIdentitiesFor` and the `personalGitHubLogin` build option in `@opengeni/runtime`; and `IntegrationSection` with `IntegrationViewModel.sections` in `@opengeni/react`.

### Patch Changes

- b1f7c2c: A shell command without a TTY now waits at least 60 seconds for its exit in the same `exec_command` call (up to the 30-second ceiling on a Connected Machine), even when the model asks for a shorter wait, and still returns the moment it finishes. Tests, builds and linters that used to be pushed to the background after a second, and then polled with `command_read`, now return their result in one call. Commands that should keep running in the background, such as servers, watchers and deliberate parallel runs, pass the new optional `background: true` argument (or use a TTY) to keep the requested short wait. Longer commands still continue in the background and wake the session when they finish. A requested wait above 30 seconds keeps its ordinary quiet-output return. On a Connected Machine, a Steer during a floored wait takes effect when the wait ends; Pause and cancel still stop it at once. The floor applies only where the `exec_command` schema offers `background`, so `OPENGENI_EXPERIMENT_CUT_POLLING=false` or `OPENGENI_EXPERIMENT_OUTPUT_COST=false` turns it off.
- f1998df: Background-command reads take fewer calls and fewer tokens. `command_read` now waits for a running command to finish (30 seconds by default; pass `waitSeconds: 0` to read at once), and both `command_read` and `command_wait` return when the command finishes or the wait ends, not on each new line of output. `command_wait` can wait on up to eight commands at once with `commandIds` and `waitFor: "all"` or `"any"`. A read without a cursor whose output is larger than the byte budget now returns its start and its end, with the approximate size of the omitted middle and a cursor to read it, instead of only the first page; a read with a cursor pages on from there, so `nextCursor` still pages through every byte, and the new `endCursor` reads only newer output. The model sees these results as plain text (state, exit code and output); Codemode and other programmatic callers keep the structured result.
- ab9d32d: Drain completed tool events before context compaction so successful tools do not remain unfinished in the chat timeline.
- 6bdd4d0: Opengeni's own tools get four minutes per call instead of the MCP client's 60-second default. Publishing a large file could take longer than a minute; the client gave up with "Request timed out" while the API went on to publish it, so the agent was left unsure whether the file existed. A server's explicit setup timeout now bounds its setup on its own, so the longer call bound never stretches setup against an unreachable server.
- 89eabf0: Bound concurrent per-file Git capture reads and stop queued reads after failure or cancellation. Avoid recounting the background-command backlog during each command settlement, keeping large backlogs from blocking session control.
- 02e68d1: Signed-out guests of a public Site can now open the Site's shared files. Before, every guest file request was refused, so a public Site that kept its images or video in Site files showed without them to signed-out visitors. Guests now list and open files with scope `shared` only: private files stay hidden (opening one returns not found), and uploading, deleting and the quota check stay refused for guests. Existing per-visitor and per-address limits still apply. Signed-in viewers still see shared files plus their own, and managers see every file. The Site runtime API docs, the Sites skill and the `site_files_upload` tool description now say the same.
- 8a5a03a: Keep slow cleanup of retained local and Docker command history from blocking new commands or causing supervisor timeouts.
- ebfd447: A value that JSON cannot carry (a symbol key, a function, a bigint, a cycle, a class instance such as a Response, Headers, AbortSignal or Error) no longer fails a turn where it is stored or sent. Every protocol JSON boundary (history, tool receipts, run events, approvals, MCP results and custom data, the sandbox envelope) and the database's canonical JSON encoder now convert or drop such a value as `JSON.stringify` would and log the paths and kinds they changed, never the values. A `JSON.stringify` refusal from any other serializer ends the turn with the same clear, recoverable failure instead of stopping the chat.
- 1aa4b2d: When a protocol JSON boundary refuses a value a turn prepared (such as "Protocol JSON value at $ cannot contain symbol keys"), the turn now ends with a clear message and the chat takes the next message, instead of the chat stopping with a Retry that fails the same way. A goal does not keep continuing into the same refusal, and a turn whose completed work cannot be saved still stops the chat. As hardening, the history identity check also leaves out request-local marks below the top level of an item.
- 6099e32: Read large Git review results from one verified temporary capture instead of rerunning the complete Git command for every transport chunk. Preserve bounded output transport, complete branch diffs, and checksum verification, and clean up each capture after reading.
- Updated dependencies [7de2adf]
- Updated dependencies [f1998df]
- Updated dependencies [564efe9]
- Updated dependencies [6bdd4d0]
- Updated dependencies [3f9ef93]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [f4f82c0]
- Updated dependencies [317fb4d]
- Updated dependencies [033cd63]
- Updated dependencies [b18bd6c]
- Updated dependencies [83ccc2b]
- Updated dependencies [da9b7e5]
- Updated dependencies [0f7f559]
- Updated dependencies [0f7f559]
- Updated dependencies [de8fc61]
- Updated dependencies [dd7759c]
- Updated dependencies [70c726c]
- Updated dependencies [707c444]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/capabilities@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/config@6.5.0
  - @opengeni/sdk@6.5.0
  - @opengeni/codemode@6.5.0
  - @opengeni/codex@6.5.0
  - @opengeni/interaction@6.5.0
  - @opengeni/observability@6.5.0
  - @opengeni/tool-gateway@6.5.0
  - @opengeni/vaults@6.5.0
  - @opengeni/agent-proto@6.5.0
  - @opengeni/decisions@6.5.0
  - @opengeni/network@6.5.0
  - @opengeni/xai-subscription@6.5.0

## 6.4.0

### Minor Changes

- cdb9d27: Agents answer privacy, retention, training and "where does it run" questions from server facts. The new always-visible `privacy_facts` tool reports the chat's model, provider route and how it is paid for, the route's declared region, whether the workspace is EU-only, the provider's training, retention and processing location from one reviewed table with source links and the date checked, Opengeni's own retention facts, where the deployment hosts app data and where this chat's sandbox runs, and the deployment's privacy policy, subprocessor list, terms and support contact. New optional settings `OPENGENI_DATA_HOSTING_LOCATION` and `OPENGENI_LEGAL_SUBPROCESSORS_URL` declare the hosting and subprocessor list; unset, they are reported as unknown and the agent is pointed to the privacy policy. Unknowns are stated as unknown. The operational contract tells agents to call it for these questions and answer only from it.
- ed0ba73: A short personal Skill, such as a saved standing preference ("always answer in Norwegian"), now applies without an extra model round trip. The Skill index shows the complete instructions of a single-file personal Skill whose body renders in at most 1,024 bytes (counted as JSON-escaped in the index), up to 4,096 bytes in total, in an `instructions` field on its entry, and its descriptor notice line then also explains that field. Larger, multi-file, workspace and organization Skills, and Skills whose frontmatter has no closing line, stay descriptors that the agent reads on demand, and an index without such Skills renders byte for byte as before.

  `SkillCatalogDescriptor` gains an optional `instructions` field, `formatSkillCatalog` applies the per-entry and total bounds and lists shown-in-full entries first, and `skillInstructionsBody` returns a SKILL.md body without its frontmatter, with line endings normalised. `listSkillDescriptors` takes an optional `personalSkillMarkdownMaxBytes` that also returns `personalSkillMarkdown` for small single-file personal Skills.

### Patch Changes

- 21d0e30: Every way an agent reads a page now withholds the same things. An observation showed the text of private and payment elements, the value of a private text area and the options of a card-expiry select, while a page read withheld exactly that text. Observations now find the page's protected elements the way page reads do and show each protected field as present, labelled and fillable, with its value, options, checked state and description withheld; protected text elsewhere is withheld too, and names or descriptions built from it (a button's contents, aria-labelledby, aria-describedby) keep only their public part. A payment-like id or name (card number, CVC, expiry) marks only a form field, so ordinary page text such as a heading with id="credit-card-offers" stays readable; an action on a protected field names it by its label, never its value. A page read no longer returns text the page does not show, such as the inside of a closed details element. A connected machine that does not answer a request in time now says whether the request may have run or was never sent, and a read says it is safe to retry; a missing controller and missing screen access say how to recover, and a controller that stops while a browser or computer is opening says to open it once more. A read the controller gave up retrying keeps the driver's error class and function in the caller's logs.
- 1cc48d0: An agent can now recover a stopped browser whose working directory was moved, copied or restored. Before, the refusal pointed to inspectBrowserSessionWorkingCopy and adoptBrowserSessionWorkingCopy, which agents can't call. It now names the copy's size and latest checkpoint and says how to continue: call browser_open with the browser and `adoptWorkingCopy` set to the copy's exact digest, or open a new browser with mode "new". The adoption uses the browser's normal control authority. It adopts exactly those bytes and refuses if they changed. The directory it replaces is kept. Retrying the same copy settles an adoption that stopped part way, and a collision leaves the browser for a person to revert.
- 6708419: A chat switched to Claude from a model that ran a tool search in the middle of a tool step no longer fails every turn with "Claude tool calls require results before another assistant message". A system message that sits inside an unfinished tool step, with more of the reply after it, now goes just after that step's results. When the results come right after it, it keeps its place as before, so every history Claude already accepted is sent unchanged.
- 940e7aa: `computer_open` with an `applicationId` targets the right window of an app that is already running. The launch is sent through the window the computer was last used in (else the focused window) instead of an arbitrary listed one, and when that window belongs to the app it is the window observed, rather than whichever of the app's windows the platform reports first (which can be one another agent works in). The launch receipt names the app window it observed as its target, so it no longer reads as having acted on an unrelated app's window. A desktop launch that finds no window of the app now observes nothing instead of passing the window it was sent through off as the app's.
- b098518: Projects can be Only me, like chats. `Channel.visibility` is `workspace` (seen by everyone in the workspace, as every project was before) or `private`: seen only by its owner and agent turns acting for them, holding only that owner's own Only me chats and Sites, with a name that is unique only among their Only me projects. `CreateChannelRequest.visibility` chooses it; omitted, a person's project is shared and an agent's `project_create` follows its chat, Only me when made in an Only me chat. Its owner shares it with `UpdateChannelRequest.visibility: "workspace"`, from a signed-in person only; nothing makes a shared project Only me. Filing another kind of chat or Site in an Only me project is refused with 422, and a chat or Site that later becomes shared leaves it. In the app, New project offers "Who can see it" where Only me chats are allowed, the sidebar marks Only me projects with a lock and offers "Share with workspace…", and choosing an Only me project for a new chat makes that chat Only me. Rolling migration 1161.
- a853c7a: Organization admins now manage the organization's Knowledge, documents and their backfills, organization Skills and the preference registry, the company profile and its agent policy, and can list the organization's sessions, as the owner does. Admins can also choose organization documents as the destination for connector syncs (Atlassian, Google Drive, Slack). The rule is "owner or admin of this organization", proven by the signed-in human session; admins don't get `account:admin`, so billing, roles, ownership and deleting the organization stay owner-only, and admin rights in one organization never apply to another. Agent turns started by an admin can propose and confirm company-profile changes (migration 1096). The web app shows these controls to admins exactly when the server allows them. New `@opengeni/core` helpers: `holdsOrganizationAdministration`, `authorizationHoldsOrganizationAdministration` and `requireOrganizationAdministrationStamp`.
- 8a7d1c8: Provider-hosted web search and OpenAI hosted image generation now cost credit on turns whose model Opengeni pays for while credit billing is active (one check point, `paidHostedToolsChargeCredits`). Such a turn gets Opengeni's billed `web_search`/`web_fetch` tools instead of hosted search whenever a search provider is configured. Without one, the hosted searches each response reports (Claude's count, and now OpenAI `web_search_call` items) are charged at $10 per 1,000 plus the 5% web-search margin, as a separate, idempotent web-search debit per response, including a response that reported no token usage. Gateway-reported costs already include search and are not charged again. OpenAI hosted image generation on the deployment's own key is no longer offered on those turns. They use the priced Gateway image tool, so they have no image tool unless the managed Gateway image credential or a workspace Gateway key is configured.

  Paid tools on those turns are paid like other app tools: plan credit first (the Free plan's monthly credit included, whatever models its scope lists), then grants that list the turn's model, then general credit. The new tool credit usage (`toolCreditUsage`) applies to Gateway images too, so Free plan credit now pays for them on any model. These debits keep the turn's billing origin, so API work pays from credits only. Turns on the user's own keys or subscriptions, free models, billing-off deployments and legacy billing accounts (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`, CloudGeni's host account by default) are unchanged. `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false` (default `true`) turns the new charges off and restores free hosted search and images on every turn.

- 3c16116: Deciding several parallel tool approvals now just works. A decision for an approval that is still undecided is accepted while the turn resumes from a sibling decision, instead of failing with "no unhandled approval is pending". One resume applies every decision made before it, so each decision no longer restarts the turn and asks the rest again, and an already decided approval is never asked again. Deciding the same approval twice is accepted once, and a real conflict says why: already approved or declined, already finished, or the turn ended. The chat, the sub-session card, the phone app and the embedded chat keep the undecided approvals up and decidable while the turn resumes. `approvalsDecidable(status)` is exported from `@opengeni/react` and `@opengeni/react/session`.
- 227e8e6: Managed sandbox images ship `uuidgen` and the poppler PDF readers. The documents Skill lists `pdftotext`/`pdfinfo` among the preinstalled tools, and the document-parsing Skill says how to read a PDF one page at a time when page numbers matter, since AnyDoc's Markdown does not mark pages.
- d15a531: Main agent turns on Azure OpenAI and the OpenAI platform now send `store: false`, so the provider no longer keeps each response for 30 days. Compaction and single model calls on Azure are storeless too. Nothing read stored responses back: history is resent in full (WebSocket continuations chain only on the same connection), provider item ids are stripped, and reasoning round-trips encrypted. Operator registry providers, compatible servers and gateways are unchanged. The agent's `privacy_facts` tool now says Opengeni sends `store: false` on the routes that do, and that storage is not turned off for every request on the others.
- 3b9a997: Add `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` and SDK `removeSessionResources` to remove repositories from a running session and its child sessions, recorded as `session.resources.removed` events. Access through Opengeni-brokered paths and new credential mints ends on the next call: the personal Git broker, the GitHub tools and Git token minting refuse a removed repository, including for running turns, children and goal continuations. Tokens already in a sandbox stay valid until they expire, except that a dedicated token Opengeni's own GitHub App minted is best-effort revoked. The next managed-sandbox turn removes the repository folder and credential binding.

  `Session` gains an optional `removedRepositories` list (migration 1140). A removal lasts until a person attaches the repository again: an agent cannot re-attach it (with a message or a child session, which now returns 403), turns queued earlier leave it out, and child sessions inherit it. Only a person or an API caller can remove repositories. `SessionAuthorizationOperation` gains `"session.resources.write"`; hosts with an exhaustive switch over it must handle the new value.

  In the chat composer, a mounted repository can now be switched off in the repository picker. A confirmation names the repository and warns when its folder has uncommitted or unpushed changes. The SDK `Session` type gains the optional `removedRepositories` field and the `SessionRemovedRepository` type.

- 1adc5d2: Agents hear when a Site's page is too heavy. `artifacts_create` and `artifacts_publish` still publish any page, but when its HTML is over 5 MB the result now lists a `page_heavy` warning (or `page_too_large` over the 256 MB the Sites gateway serves) that says how large the page is and to compress images and link video or large media instead of embedding them. The Sites Skill no longer suggests embedding images as data URLs beyond small icons and logos, asks for pages under 5 MB, and explains when Site files can hold media (signed-in audiences only).
- 0118724: Automatic chat titles now use the language the person writes in, and a chat that opens with only a greeting, thanks or small talk is no longer named after the greeting (for example "Casual Greeting"). It stays untitled, so apps keep showing the first message, until a message with a task, question or subject arrives; that message then sets the title.
- dbfcd1e: The visualize Skill no longer has agents redraw an existing product by hand. When someone asks for a mockup on top of a product whose source or running build the agent can reach, the agent makes the change in the real source on a scratch branch, with sample data where the backend is missing, builds or runs it, and shows the compiled result. It shows that as screenshots, or, when the person should click through it, as the built page saved as a Site and embedded in chat. Fresh idea sketches still use an inline fragment drawn from the context already in the conversation. The Skill's description is unchanged.
- Updated dependencies [1f918a4]
- Updated dependencies [92f419c]
- Updated dependencies [21d0e30]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [b4e780e]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a853c7a]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [8a7d1c8]
- Updated dependencies [bf3cf84]
- Updated dependencies [d55f740]
- Updated dependencies [cdb9d27]
- Updated dependencies [0d409a7]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [cf9415d]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/sdk@6.4.0
  - @opengeni/observability@6.4.0
  - @opengeni/config@6.4.0
  - @opengeni/capabilities@6.4.0
  - @opengeni/codemode@6.4.0
  - @opengeni/codex@6.4.0
  - @opengeni/interaction@6.4.0
  - @opengeni/tool-gateway@6.4.0
  - @opengeni/vaults@6.4.0
  - @opengeni/agent-proto@6.4.0
  - @opengeni/decisions@6.4.0
  - @opengeni/network@6.4.0
  - @opengeni/xai-subscription@6.4.0

## 6.3.1

### Minor Changes

- 99159e9: A session can now mix GitHub repositories from several GitHub App installations and from your personal GitHub. Each mounted repository commits as its own identity: the Opengeni app's bot for App repositories, your `users.noreply.github.com` address for repositories used through your GitHub. The worker writes `user.name`/`user.email` into each repository's local git config (marked `opengeni.managedIdentity`; an identity you set yourself is kept) instead of one sandbox-wide `GIT_AUTHOR_*`/`GIT_COMMITTER_*` identity, so a sandbox with both no longer fails setup with "repository resources require different Git commit identities". New sandboxes no longer carry a bot identity in their environment, so the sandbox viewer and terminal create the same environment as the worker and a session with only personal repositories never commits as the bot. Sandboxes created before this change keep their pinned environment; a `git` wrapper written to the per-turn CLI wrapper directory (`$HOME/.opengeni/bin`, ahead of the real git on PATH) runs git without the baked identity when the repository has a managed identity, and passes through otherwise. A deployment-configured `OPENGENI_GIT_AUTHOR_NAME`/`OPENGENI_GIT_AUTHOR_EMAIL` stays the default identity for App and host repositories. `applyGitAuthPointerEnvironment` from `@opengeni/config` ignores its deprecated identity argument; `GitCredentialBindingSeed` in `@opengeni/runtime` gains an optional `identity`.

  The repository picker shows one row per repository. A repository reachable both through the Opengeni app and your GitHub has an "Acts as" choice when selected (you by default when your GitHub can write to it), and repositories from any number of App installations can be selected together with your own. The picker footer is now "GitHub access", with "Your GitHub" (connect, or choose which repositories Opengeni may use) and "Opengeni app" (installations and "Install on another account"). Automations can also select repositories from several installations. `RepositoryContextPickerProps` drops `selectedInstallationId` and gains `personalGitHubManageUrl`; the app context drops `selectedInstallationId`.

### Patch Changes

- ced76d5: Claude's web-search citation tags no longer show as raw markup in chat. With Anthropic's native web search, Claude marks quotes with `cite` tags that the API turns into citations only in ordinary answer text, so an answer given through the `wait_for_input` reply arrived with the tags intact. The Claude transport now rewrites them in that reply into the quoted text linked to the search result the tag's index names (or plain text when the index names no result). Chat timelines (web, desktop and mobile), copied text, Slack and Teams also show any remaining tag as its text, while fenced and inline code keep their contents exactly; nested tags are replaced innermost first. A Slack message an earlier release already started keeps that release's bytes on retry. `@opengeni/contracts/claude-cite-tags` exports `hasClaudeCiteTag`, `rewriteClaudeCiteTags` and the `ClaudeCiteSource` type.
- 40b79c9: Claude subscription models no longer disappear from a workspace when the Claude accounts serving it are not managed by that workspace. The catalog, model admission and cross-provider failover now count every Claude account that serves the workspace, the same accounts placement already used, for both the `workspace-claude-subscription/` and `organization-claude-subscription/` model ids. Readers also accept the upcoming canonical `claude/<model>` ids (provider `claude-subscription`), which a later release starts writing; the two legacy ids stay accepted as aliases.
- af8fb16: `sandbox_file_publish` called through Codemode from code that a `run_on` exec runs on another machine now publishes the file from that machine, where the code made it, instead of looking for the same path on the chat's active sandbox. The exec's Codemode token names the machine it runs on, the Codemode call records it, and publishing checks access to that machine exactly as `run_on` does. When the machine can no longer be reached, the call fails with `run_on`'s own reason rather than publishing a different file. Model calls and code on the active sandbox resolve paths as before.
- bb16142: Hosted web-search results reach the model as a labelled search record in the user role instead of as the assistant's own message, so models stop imitating them and writing raw search JSON into the chat. The form belongs to the session: new sessions use the record from their first turn, and an existing session switches only once its history no longer holds a search (after compaction or clearing), so no text an earlier request sent changes and prompt caches stay intact. A record never separates a tool call from its result. In every session, a model-written copy is not shown while it streams, and a reply that is only a copy gets the usual nudge for a real final answer.
- 2c3a01c: The agent's Skill index lists every installed Skill instead of dropping the ones that sort last once it reaches 32 KB or 128 entries. The bound is now 96 KB with no entry limit. Entries show an id only when two Skills share a name, which makes a complete index of a typical workspace smaller than the old truncated one. Above the bound, only the longest descriptions are shortened so every Skill stays listed; entries are omitted only if the names alone overflow. `skillCatalogEntryIds(catalog, descriptors)` resolves name-only entries through the descriptors the index was rendered from and still reads indexes rendered before this change.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [d010825]
- Updated dependencies [c35704f]
- Updated dependencies [c0b945b]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/sdk@6.3.0
  - @opengeni/contracts@6.3.0
  - @opengeni/config@6.3.0
  - @opengeni/codemode@6.3.0
  - @opengeni/capabilities@6.3.0
  - @opengeni/codex@6.3.0
  - @opengeni/interaction@6.3.0
  - @opengeni/observability@6.3.0
  - @opengeni/tool-gateway@6.3.0
  - @opengeni/vaults@6.3.0
  - @opengeni/agent-proto@6.3.0
  - @opengeni/decisions@6.3.0
  - @opengeni/network@6.3.0
  - @opengeni/xai-subscription@6.3.0

## 6.2.1

### Minor Changes

- 7af3643: A workspace can connect its own OpenAI-compatible model API: Settings → Models → "Connect an OpenAI-compatible endpoint" asks for an HTTPS base URL, an API key, a model ID, the API format (Chat Completions or Responses) and an optional name. The model then appears in that workspace's picker like any other direct model, billed to the workspace's own key, which never leaves that workspace. The same works through `POST /connections` with `metadata.credentialRole: "direct_openai_compatible"` and `metadata.directModelProvider: { provider: "openai_compatible", baseUrl, model, api?, label? }`.

  Only public HTTPS hosts are accepted, and every request resolves the host once and refuses private addresses and redirects. These endpoints report an unknown data location, so residency policies that require a known region leave them out. A model check that cannot reach any direct provider now answers 422 with the reason instead of a generic "temporarily unavailable".

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/sdk@6.2.0
  - @opengeni/config@6.2.0
  - @opengeni/capabilities@6.2.0
  - @opengeni/codemode@6.2.0
  - @opengeni/codex@6.2.0
  - @opengeni/interaction@6.2.0
  - @opengeni/observability@6.2.0
  - @opengeni/tool-gateway@6.2.0
  - @opengeni/vaults@6.2.0
  - @opengeni/agent-proto@6.2.0
  - @opengeni/decisions@6.2.0
  - @opengeni/network@6.2.0
  - @opengeni/xai-subscription@6.2.0

## 6.1.1

### Minor Changes

- 6573dc7: The system instructions and tool list follow how a chat started and never change mid-chat, so earlier requests stay cacheable. A chat that a scheduled task or event trigger starts unattended is told so from its first turn, like a session created with `unattended: true`. When the switch, or a person writing in an automation's chat, makes a turn's attendance differ from how the chat started, that turn's input carries a short note saying so (the unattended guidance, or that a person is now present and can answer). In a chat switched to unattended after it started, a question or hand-off to a person returns at once with a result saying no one will answer.

  Unattended sessions no longer wait on a person anywhere. A call that needs someone's approval under the workspace's tool permissions is refused at once with an error result saying nobody can approve it in an unattended session, in model tool calls and in Codemode, so the agent works around it and lists it as a step left for a person. Nothing is approved and no approval request is opened; permissions stay exactly as configured. Chats that scheduled tasks and event triggers start are unattended by default; a task chooses with `agentConfig.unattended`, and a task that sets `approvalTimeoutSeconds` without it stays attended. A new **Work without me** switch in a chat's Agent tab turns unattended mode on or off from the next turn, through `PUT /v1/workspaces/:workspaceId/sessions/:id/unattended` (SDK `updateSessionUnattended`); session reads include `unattended`. Explicit choices (the switch, the create option, a task's `agentConfig.unattended`) stay; only the automatic default of a scheduled or event-triggered chat ends when a person writes in it from the web app, Slack or a voice call. Interactive sessions are unchanged.

- 9cf4bc0: Sessions can be created unattended. `unattended: true` on session create says no person will see or answer questions until the task ends, as in an API automation or another headless run. Until now the agent could not tell, so it ended such runs with a question nobody would read. An unattended session's instructions say a question ends the work unanswered: settle open choices with the most conventional option, finish the reversible work inside the workspace, never take or stand in for a step only a person can take, leave that and anything destructive, external or unauthorised undone, and end with the result, the assumptions made and the steps left for a person. Tools that wait for a person (`request_human_input`, `interaction_request_human`) are not offered. The setting is frozen at create under a reserved metadata key that caller metadata never sets, is not inherited by child sessions, a fork reads as attended, and a keyed retry that changes it conflicts. Interactive sessions are unchanged byte for byte.

### Patch Changes

- 0422c7b: Connecting Gmail now asks Google only to read mail. When an agent later needs to draft, send or organize mail, the chat shows "Give Gmail more access" with an Allow button, which reconnects the same account and asks only for the missing permission; everything already allowed stays. Once the account holds that access, the agent carries on by itself, the same way it does after a first connection. Every Gmail tool stays in the agent's tool list; a tool the account cannot use yet stops before anything runs and before any approval card. Accounts connected earlier keep their access.

  Connect begin requests accept an optional `requestedScopes` list for a reconnect (`reconnectAccountId` is required with it), and OAuth provider profiles can declare `incrementalScopes` that are asked for only when requested or already granted. The connection token resolver now returns `grantedScopes` for every OAuth credential. The capability continuation request also accepts `{ connectionId }`: after a reconnect from an account's own card, the chat continues once that account is active and holds the scopes the card asked for.

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/sdk@6.1.0
  - @opengeni/capabilities@6.1.0
  - @opengeni/codemode@6.1.0
  - @opengeni/codex@6.1.0
  - @opengeni/config@6.1.0
  - @opengeni/interaction@6.1.0
  - @opengeni/observability@6.1.0
  - @opengeni/tool-gateway@6.1.0
  - @opengeni/vaults@6.1.0
  - @opengeni/agent-proto@6.1.0
  - @opengeni/decisions@6.1.0
  - @opengeni/network@6.1.0
  - @opengeni/xai-subscription@6.1.0

## 6.0.2

### Minor Changes

- d8a1b83: A Codex chat can now switch to any other model in the same chat. Chats that use ChatGPT's own memory of long conversations (remote compaction) used to be locked to Codex models, so a used-up Codex plan left them stuck. Now picking another model just works: before its first reply, the chat's earlier messages are summarized again from Opengeni's stored history, so the new model can read them, and the chat keeps a shared summary from then on. The transcript shows one short note, "Earlier messages summarized for the new model". If Codex already compacted the chat, choosing another model shows one line saying earlier messages will be re-summarized, so it may remember less detail. When a Codex usage limit stops a chat, one line says when it resets, with a "Continue at reset" switch. It is on by default: the chat waits and continues on its own at the reset. Turning it off pauses the chat until the person continues it. Picking another model in the picker continues the chat with that model right away. The usage-limit failure now records `resetsAt` when the reset is known. The "Keep Codex chats portable" workspace setting is gone because switching always works; the `codexCompactionDefault` API field is still accepted. The `codex_compaction_v2_provider_locked` error code stays in the contracts for older clients but is no longer returned.
- 4d88263: Codex remote compaction now keeps the same 20,000-token window of recent messages as portable compaction instead of 64,000. In agent-driven sessions that larger window was filled by platform updates the checkpoint already summarizes, so about 80,000 tokens stayed in context after each compaction. Turn-scoped operational notices from earlier turns are also left to the checkpoint. `REMOTE_V2_RETAINED_MESSAGE_TOKEN_BUDGET` is removed; use `COMPACT_USER_MESSAGE_MAX_TOKENS`.
- 12b773f: Add credential profiles: an opt-in mapping from environment variable names to
  secret references that Opengeni resolves for every command an agent runs and
  adds to that command's environment, on Connected Machines and managed sandboxes
  alike. Profiles are set for the workspace or for a chat (inherited by the chats
  it starts) through `/v1/workspaces/:workspaceId/credential-profile`,
  `/v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile` and the
  `secret_profile_get` / `secret_profile_set` agent tools. An optional git helper
  lets git use `GH_TOKEN` for github.com over HTTPS without files or global config.
- e8bc121: EU-only content stays in EU-only workspaces. A session reaching another workspace (session tools given a `workspaceId`, or `admin_action_call` naming one by id or by external identity) is refused when it would bring an EU-only workspace's content into a workspace that isn't EU-only, or carry an EU-only session's messages or changes there; nothing runs when the setting can't be read. API routes answer such a refusal with the new error code `region_restricted` (HTTP 422). New `@opengeni/db` exports: `assertWorkspaceContentFlowAllowed`, `assertWorkspaceContentExchangeAllowed`, `assertOrganizationContentFlowAllowed`, `assertOrganizationContentExchangeAllowed`, `workspaceContentFlowEnd` and `WorkspaceContentFlowRefusedError`.

  Opengeni's own MCP endpoints added to a workspace as a remote MCP server get the calling workspace in an opaque, encrypted `x-opengeni-calling-workspace` header, sent for Opengeni's own host however it is spelled and for any request carrying an Opengeni API key or MCP OAuth token. Each MCP endpoint refuses a call beyond the handshake before it runs unless content may go both ways between the calling workspace and what it reached, and one middleware on `/v1/mcp` and every `/v1/workspaces/:workspaceId/mcp` endpoint fails closed when an endpoint skipped that check. MCP OAuth consent for Opengeni's own client, and saving an Opengeni API key as an MCP credential, are checked both ways too. New `@opengeni/contracts` exports: `OPENGENI_CALLING_WORKSPACE_HEADER`, `signCallingWorkspaceProof` and `verifyCallingWorkspaceProof`; new `@opengeni/runtime/calling-workspace` entry point; new `@opengeni/core` export `assertMcpCredentialContentFlowAllowed`.

- ecc876a: Enforce EU-only inference. When a workspace is EU-only, model resolution
  refuses routes that are not EU, every provider adapter checks each request
  against the EU routes before it is sent (including the deployment an Azure
  deployment-path URL calls), and the worker checks the setting again on every
  attempt and applies it to the whole attempt. Refusals use the
  `region_restricted` code, are never retried, and end a turn once.
- f6c6c0f: EU-only inference covers side features. Web search, image and video
  generation, live voice, transcription, Knowledge embeddings and decision
  models each have residency records; under EU only routes with an EU record
  run, nothing falls back outside the EU, and switched-off features report
  `region_restricted` (shown as "Not supported in EU"). Operators declare EU
  routes with `OPENGENI_SIDE_FEATURE_RESIDENCY_JSON`, each for the one endpoint
  (and, for Azure voice and transcription, the one deployment) it describes; a
  declaration missing that deployment leaves the route unknown with a warning
  rather than failing boot. Usage events record where each call ran. Under EU
  the model transport admits only tools Opengeni executes itself.
- cebc433: Question cards offer "Let the agent decide". On every ordinary question (never a secret, a Skill review or a secret approval; tool approvals stay human-only) one secondary action replaces Skip and settles the request as `{ outcome: "skipped", agentDecides: true }`, accepted even when the request does not allow an ordinary skip. The agent's tool result carries a note to make its own best choice and say in one sentence what it chose, and the settled card reads "You let the agent decide". On a sub-session's question shown in a parent chat, the action instead sends the parent's own agent a message naming the exact request; the card says "Your agent is deciding" and stays answerable, and the message shows what the agent decided once the sub-session's request settles. `HumanInputForm` takes `onLetAgentDecide` and `agentDeciding`, `HumanInputSurface` forwards them, and `humanInputAgentMayDecide` tells which requests qualify.

  A sub-session's blocking question now also wakes a parent whose goal is completed (the goal is not reopened), so the parent agent can answer it before the person has to. Before, such a parent kept the notice unread and the person was the only one asked. Agents are told to answer a child's question from their task context before the person has to, and to do the agent work it asks for (such as starting a reviewer) and then answer. The `request_human_input` description tells a sub-session to message its parent agent, rather than ask the person, when what it needs is agent work.

- 449bcae: An MCP server can now ask the person a question in the middle of a tool call (MCP form elicitation, revision 2026-07-28, multi round-trip): a confirmation or a form to fill in. Model calls to third-party MCP servers declare that they can answer forms (form mode only; URL mode is not offered, and a server that asks for a page anyway ends the call with an error result). When the server answers `input_required`, the call pauses as an approval of the same call, the person answers in the approval card (possibly hours later, including in unattended runs), and the call is retried with the answer and the server's byte-exact `requestState`. Declining is sent to the server too (`action: "decline"`), so it can release what it was holding and finish the call its own way; the model then sees the server's result followed by a short note that the person declined. The model never sees the question or the answers. `session.requiresAction` approvals carry a new `elicitation` field (`{ server, round, requests }`); `user.approvalDecision` takes `content` and `elicitationRound`. Approving an approval with `elicitation` requires `elicitationRound` to be the current question's round, and the API checks `content` against the server's form (422 with the reason otherwise), so a stale card or a surface that never showed the question cannot answer a newer one. The question shows on every approval surface: the session card (web and native), the inbox (the question as the title; Allow for a short confirmation, Answer for a form), phone push ("<server> asks: …", opening the app, with no lock-screen actions) and private Slack cards (Allow for a confirmation, a link to answer a form in Opengeni). Connector action records gain `input_round`, so a tool with an Ask policy or saved rule can be asked more than once and answered in a later worker attempt. New exports: the `McpElicitation*` schemas, `MCP_ELICITATION_MAX_ROUNDS` and helpers in `@opengeni/contracts` (also at `@opengeni/contracts/mcp-elicitation`), and their types including `McpElicitationAnswer` in `@opengeni/sdk`; `InboxItem.serverQuestion` (`{ server, kind, round }`); `sendApprovalDecision` accepts `content` and `elicitationRound`; React `ApprovalSurface` renders the question and passes `{ content, elicitationRound }` to `onApprove` as its second argument, and `McpElicitationRequest` is exported from `@opengeni/react/session-ui`; React Native `ApprovalStrip`'s `onDecide` receives the same answer as its third argument; `@opengeni/testing/mcp-elicitation-server` is a fake server for client tests. See `docs/mcp-elicitation.md`.
- 7148073: Tool search finds tools by meaning and loads everything a search asks for. When the deployment has a document embedding model, each request in a query is ranked by meaning as well as keywords, and the rankings are fused into the candidate list; tool vectors are computed once per process. With a decision model, every search that is not purely tool names is judged over those candidates, every tool judged to belong to the requested actions is loaded without a fixed cap, and the next candidates are listed when the choice is unclear. Without one, the best candidate for each request is loaded and the others are listed on every route, so a search never comes back empty while candidates exist. The keyword strong-match shortcut past the decision model is removed, a decision model gets 5 seconds before search continues without it, and a name written with a dot or underscores now resolves to the one shortened digest alias it denotes instead of every alias that shares its prefix.

### Patch Changes

- 907e806: App action search now matches a verb and its noun, so "invite" finds the organization invitation actions (it found nothing before). Adding a workspace member, inviting someone to the organization and changing who in the workspace can see a chat now carry plain descriptions that point to `createSessionShareLink` for letting one person, such as family or a friend, read one chat.

  The bundled product-help guide no longer says that sharing a chat needs the other person in the workspace. Letting someone read a chat now uses a share link, explained in one plain sentence, and working together in the same chats keeps the invite path.

- f252d90: `browser_open` on the person's own Chrome without a deviceId no longer reuses a BrowserSession on a Chrome profile that has disconnected. It reused any live attached session, so with two profiles running the extension it could return a session whose profile had gone and every call on it failed with "Attached browser is disconnected", while another profile was connected. It now reuses only a session on a connected profile, otherwise opens the only connected profile or the most recently active one, and says plainly that no Chrome profile is connected when none is.
- 205b05a: Agents can now set camera, microphone, geolocation and notifications permissions in the person's own Chrome, for the exact top-level origin (scheme, host and port) of a tab the session opened and no other session is using; the person's own tabs are refused. The first such action opens a page in the extension where the person allows it once; until then the action fails with a short message saying so. The extension records every change and lists it in its popup with Remove, Chrome shows the settings as set by an extension in its normal site settings, and setting a permission back to prompt clears it. Other permission types, and extensions without this support, fail with a clear message. The browser_act description no longer says permission actions only work in managed browsers.
- e1ebd25: A browser session in the person's own Chrome that continues after being idle, or after its controller restarted, no longer opens a blank tab in the person's window when none of its tabs are left. It carries on in the tab it was using, or in another tab it opened that is still open, and otherwise has no tab until it opens one. Its tools then never pick one of the person's tabs by themselves: they say the session has no tab of its own and to open one, or to name one of the person's tabs. The API tells browserd it can take a session with no tab, so browserd and the API can be deployed in either order.
- d4fd76d: A managed browser that was stopped (for example after going unused for 10 minutes) and relaunched now tells the agent so on the tabs it reopened. Chrome reopens those tabs at the same URLs and they keep their IDs, but each page loaded again, so text typed into it, a dialog it had open and anything else it held only in memory are gone. Before, nothing said this: an agent that came back to the tab saw an emptied page with no explanation.

  The first observation of a reopened tab that the agent's own tools receive (browser_observe, the page after a browser_act, or a tab selected with browser_tabs) now carries a new optional `notice` field on `BrowserObservation`, shown to the model right after the tab line, for example: "This browser was stopped after going unused for 10 minutes and relaunched on its next call, so this tab's page reloaded: anything typed, selected or opened on it before then that the page did not save is gone." It is given once. Nothing is refused because of it: an element reference from before the reload already fails as stale, and anything else the agent does runs on the page as it now is, with the notice in the result. A caller receives notices only when it asks with the new `notices=1` query parameter (`BROWSER_OBSERVATION_NOTICES_PARAMETER`), which the API sends only for an agent's own requests, so a person watching the browser, an auth check or an API client neither sees the notice nor uses it up. Browser controllers that predate it ignore the parameter, and callers that do not send it never receive the field.

  Every tab a relaunched browser reopened now answers. Chrome loads the pages of only the first few tabs it restores and leaves the rest without a renderer until they are used, which browserd reported as "This browser tab crashed", so with five or more tabs the later ones could not be used after a relaunch. browserd now starts such a tab's page the first time it is used, in the background and without switching to it, and waits briefly for it to load.

  A tab showing the browser's error page (its last load failed) now also keeps its ID across a relaunch. Chrome reopens such a tab at the address it failed to load, not at its error page, so browserd now records and matches it under that address, read from the tab's history when the browser stops. Before, the tab was reported as replaced and reappeared under a new ID. Tab lists still show the error page's URL while the tab shows it.

- 765e264: Compress the managed Codemode client transfer to reduce cold sandbox setup traffic while preserving the exact release digest, installed files, warm verification, and plain staging fallback.
- 3ef97dc: Repository skills on a Connected Machine are found. The machine reports each listed entry by its bare name, and Connected Machine `listDir` passed that through as the entry's path, so skill discovery looked for `release/SKILL.md` at the workspace root instead of under `.agents/skills`, and found nothing. `listDir` now returns absolute paths for an absolute listing and workspace-relative paths for a relative one, as the other sandbox providers do.
- d25f0d4: The lean `exec_command` schema's `tty` hint names `write_stdin` only when the same tool list offers `write_stdin`. Sessions whose backend runs commands without stdin (Connected Machines and several cloud providers) now read "Allocate a TTY. Omit for the default of false." instead of a hint pointing at a tool they don't have. Sessions that offer `write_stdin` keep a byte-identical tool block. The choice depends only on whether `write_stdin` is in the list, which is fixed for a placement, so a session's tool block still changes only when its placement does.
- 09972b5: One mechanism reads every app's webhooks. Linear and Sentry are now presets of the custom webhook, like Tailscale, and their own adapters are gone: `WEBHOOK_FORMAT_PRESETS` has `linear`, `sentry` and `tailscale`, and sources stored with the `linear` or `sentry` adapter read as `custom` with that preset (`currentWebhookAdapter`, `webhookPresetOf`). Creating one with the older adapter still works and stores it as `custom`. A format can now say more:

  - `signedContent` on `hmac_sha256` for apps that sign more than the body, such as `v0:{header:X-Request-Timestamp}:{body}`.
  - An `ed25519` scheme, whose secret is the app's public key.
  - A `url_token` scheme for apps that can't sign: the secret is part of the address, at least 24 URL-safe characters.
  - `freshness`, which refuses deliveries whose send time is too old.
  - A `type` joined from `parts`, lists of fallback paths for the text fields, and `actorKind` to tell people from bots.

  Agents with `scheduled_tasks:manage` can add webhook sources themselves. `event_sources_create_webhook` takes a preset or a format and a signing secret, which can be a secret reference, and returns the address to give the app. `event_sources_update` and `event_sources_delete` change and remove sources. For a webhook source, `event_sources_list` with its `sourceId` now shows its format and last five deliveries. The event-triggers Skill explains how to write a format from an app's webhook docs.

  A secret reference in those tools' `signingSecret` resolves to its value, and only there: the source keeps the secret encrypted, and a name or format next to it stays reference text. A reference that could not resolve is refused rather than stored.

- 8b06d0a: The bundled Opengeni help guide now tells agents to load the three app-action tools by exact name in one tool search. In chats started through the API, an SDK or another product's embed, where those tools may not exist, the agent stops there instead of searching and browsing the tool catalog, and says in one sentence where the change is made.
- f249828: Allow operators to configure a registry model's hosted-search context size. Omitted settings preserve the existing SDK default and execution identity. Explicit changes are bound to the model definition so accepted turns cannot silently switch search settings.
- 7b98d86: Agents can offer options as an interactive answer. An `opengeni-ui` fence holds one JSON object with the options, the fields to compare, an optional chart field and whether the person may pick; the conversation draws it as cards, a sortable table (web) and a bar chart, with filter chips, the best value per field marked, and a pick bar that sends the choice as the person's next message. The answer grows in place while it streams and stays read only in ended sessions. `InteractiveAnswer`, `InteractiveAnswerProvider` and `browserInteractiveAnswerStore` are exported from `@opengeni/react`, the renderer-neutral model from `@opengeni/react/interactive-answer-model`, and `NativeSessionScreen` accepts an `answerStore`. The bundled `visualize` Skill describes the fence.
- 0ba40f0: On macOS, typing into a browser's address bar in the background and pressing Enter now loads the page. The text used to be written through accessibility, which the address bar shows but never takes, so Enter loaded nothing while the batch reported success; it is now typed with keystrokes the browser does take. A `computer_act` batch whose raw input (a key press, or a press the driver could only send) went unconfirmed and that changed no element now says it may not have taken effect, as a single action does. Computer sessions report `targetFocus`, whether a focus action can bring a window forward, and `computer_open` lists "window focus" under what is not available where it cannot (CUA on Windows and Linux).

  Pins CUA 944b1b7f (cu-browser-field-keys merged with cu-popup-options).

- 8b727bf: An image whose declared type does not match its bytes, such as a JPEG screenshot that a chat app or MCP tool labels `image/png`, no longer fails the turn on Claude models. The model image sizer used to require the declared type to match the bytes and threw otherwise, and because the image stays in the chat's history, every later turn failed the same way until someone edited the stored label. The sizer now identifies PNG, JPEG, WebP and GIF from the bytes and labels the image with its real format; anything else (SVG, HEIC, damaged data) is still refused before any decoder runs. On the Claude transport, a mislabeled image that needs no resizing is sent with its real type and no resize note. Stored attachments under the wrong type keep exactly the projection they always had, so earlier requests stay byte-identical.
- 6833d1b: The agent finishes work when a routine, reversible step is blocked instead of ending the turn with a question: it takes the conventional default without changing user or machine configuration, says which default it took, and continues. It still asks before destructive steps, steps outside the workspace, steps that need authority it has not been given, and choices with no conventional default that would materially change the result.
- 6c5a6b5: Projects get a profile like a chat's: a description and an avatar (an emoji, icon or letters on a colour, or a workspace image). The avatar replaces the folder icon in the sidebar, the new-chat project picker and the Move to project lists, and pointing at a project shows its description. **Edit project…** in the project's menu replaces **Rename project** and opens the same dialog as a chat's **Edit profile…**. `Channel` gains `avatar`, `POST`/`PATCH /v1/workspaces/:workspaceId/channels` accept it, and agents set it with `project_create` and `project_update`. Changing it needs the same permission as a rename, and an image avatar must be shared with the workspace.
- 21856c5: An agent can now ask a person to act on a browser tab or computer target it has just observed without passing the target's internal generation values. `interaction_request_human` with `operation: "request"` no longer requires `expectedControllerGeneration`, `expectedTargetGeneration` or `expectedDocumentGeneration`.

  When the turn pauses, every request without an `authRunId` reads its target as it is then. Generations left out are taken from that reading; generations given must equal it, or the request is refused. If the target cannot be read, a request that gives all three is recorded as given, and one that leaves any out is refused. A request with an `authRunId` takes and checks its generations against that auth run instead. In every case the controller generation is checked against the live browser or computer session.

  A call that cannot be recorded (the session or tab is gone or has changed, a given generation does not match, the target is unreadable, the auth run does not match, another open request already asks a person to act on the same target, including one opened at the same moment, or an `operation: "wait"` for an intervention that is not open or not this turn's) no longer fails the turn. Nothing is written for it, and the call's result says in plain words why and what to do next: observe again and ask again, leave the expected generation fields out, or wait for the request `browser_auth` returned. Each refused call gets its own result. A pause resumes on one answer at a time, so when several calls of one step are refused, the turn resumes on the first refusal and the next is refused when the turn pauses again. Refused requests are not counted as opened in the intervention metric.

- fb41dfd: Known secret values are masked before they are stored or shown to the model. Each agent attempt remembers the values its secret references resolve to, the credentials Opengeni injects (Codemode bearer, git and broker tokens, host run credentials, MCP header values) and, best effort, the hosted vault values the session tree used before. Tool results, tool-call arguments, model input, context compaction, model-context snapshots and stored conversation text (events, history, messages, goals, notes, run state) replace a known value, and its JSON-escaped, percent-encoded and base64 forms, with the reference that resolved it. Values shorter than 8 characters are left alone, and masking never fails a tool call or a turn. The pure matchers (`SecretValueMemory`, `compileSecretValueMasks`, `maskSecretValues`, `maskSecretValuesInText`) are exported from `@opengeni/contracts`.
- 31e07a6: Secret-shaped strings in tool output are masked. High-precision detectors find URL passwords (any scheme), connection-string passwords, Azure account keys, shared access keys and SAS signatures, PEM private keys and well-known token formats (GitHub, OpenAI, Anthropic, Slack, Stripe, npm, GitLab, Google, 1Password, Opengeni bearers, JWTs), and replace only the secret part. Each value is captured into the root session's Task vault under a stable keyed-HMAC item name and replaced by its reference, so the agent can keep using it without seeing it; when capture is not possible a `[masked <kind>]` marker is written and the tool call still succeeds. The detectors (`detectSecretShapes`, `maskSecretShapes`, `maskSecretShapesInText`, `collectSecretShapes`) are exported from `@opengeni/contracts`.
- c47b489: Honor the sandbox's configured temporary directory for shell supervision markers. Local deployments with a full or quota-limited `/tmp` can now install the managed Codemode client and run tools using their configured disk, while cancellation keeps the same exact marker path.
- 670913f: Sites can have several pages and use links with query parameters. `site.location` gives a Site its own address (`path`, `search`, `hash`, `href` and parsed `params`), `site.navigate(to, { replace })` moves between the Site's own pages without reloading, and `site.onLocationChange` hears Back, Forward and links. On a published Site this is the real address, kept through sign-in including its `#hash`; in the console it is kept in the Site page's `?page=` parameter. Ordinary links to the Site's own pages now move the Site instead of failing inside its frame (`createOpenGeniSiteClient({ links: false })` opts out). Older hosts report no location.

  Site SQL binds two more verified viewer values: `:viewer_access` (`member`, `invited`, `user` or `guest`) and `:viewer_email` (the verified email in lowercase, or NULL). `:viewer_kind` is unchanged.

- 77f483f: Sites can now run tools that need approval. When a Site you view in Opengeni calls one, for example Gmail "Send message", Opengeni asks you around the Site: what will happen, from which of your accounts and to whom, with Send and Cancel, plus "Always allow for this Site". The call always uses your own account. `createSiteToolBridge` accepts `confirmToolCall` and `connectForToolCall` for hosts that show this confirmation.
- 7148073: `tool_search` no longer reports a tool the model already has as unavailable. Tools every request carries (such as `request_human_input`, `exec_command` or `web_search`) are not in the search catalogue, so asking for one by exact name returned it under `unavailable`, and a query matching one loaded something else. Agents read that as "this tool does not exist" and stopped using it. A search that names or clearly matches one of these tools now adds `alreadyAvailable`, a short note that it is already in the tool list and can be called directly, and leaves it out of `unavailable`. On routes with native tool search the note follows the search result.
- 7148073: Tool search finds the right tool in large catalogs on every model route. On OpenAI and Codex routes, a search that neither names a tool nor matches one clearly is now followed by a short note listing the close candidates it did not load, so the agent can load the right one instead of seeing only a guess or "no matching tools". Exact-name loads and queries now accept the names integrations publish (`projects.search`, `projects_search`) and dotted forms (`server.tool_name`), including for tools whose model names are digest aliases, and `tool_list` prefixes match the readable part of those names, listed alphabetically.
- 7148073: Loading a connected account's tools by exact name now names the person's other matching accounts (for example Outlook Mail next to Gmail), once per turn, as a ranked search does. With several accounts of one connector, ranking ignores each tool's account line, so a tool ranks the same with or without it, and compact previews show the account and then what the tool does.
- 7148073: Tool search retries its decision model once, after a 250 ms pause, when the provider answers with a rate limit, a server error or an expired sign-in, or the connection drops. Both attempts stay inside the search's 5-second selection deadline, so a brief provider hiccup no longer turns a search into a keyword-only result. Invalid answers, billing and permission refusals are not retried. A dropped connection to a decision provider now carries the error code `request_failed`.
- c21b3f6: Tool search's decision model sees the full name of an MCP tool whose model name was shortened to fit the model's name limit. Shortened siblings such as several `…_promote_to_` tools could only be told apart by a digest, so a search that named one of them could get another. The agent's prompt and tool list are unchanged.
- 5cab358: Preserve WebAuthn backup eligibility and backup state when importing vaulted passkeys into managed Chromium. Bitwarden, Vaultwarden and Proton Pass passkeys now retain the flags their authenticators used at registration, preventing relying parties from rejecting an otherwise correctly signed assertion. Hosted registrations retain their own flags. Negotiate flag support before sending it, keeping older controllers and APIs compatible with the original sync format.
- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [f2e1953]
- Updated dependencies [12b773f]
- Updated dependencies [050ca2f]
- Updated dependencies [86c3295]
- Updated dependencies [7f627c9]
- Updated dependencies [1271da5]
- Updated dependencies [3742a21]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [09972b5]
- Updated dependencies [54f07b1]
- Updated dependencies [f249828]
- Updated dependencies [a6004c8]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [755adaf]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [b5e61c5]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [bdac9fc]
- Updated dependencies [accee33]
- Updated dependencies [399757b]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [ce001ee]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [ad1dc82]
- Updated dependencies [4246602]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [7148073]
- Updated dependencies [067d06b]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/sdk@6.0.0
  - @opengeni/codemode@6.0.0
  - @opengeni/config@6.0.0
  - @opengeni/decisions@6.0.0
  - @opengeni/observability@6.0.0
  - @opengeni/capabilities@6.0.0
  - @opengeni/tool-gateway@6.0.0
  - @opengeni/vaults@6.0.0
  - @opengeni/codex@6.0.0
  - @opengeni/interaction@6.0.0
  - @opengeni/agent-proto@6.0.0
  - @opengeni/network@6.0.0
  - @opengeni/xai-subscription@6.0.0

## 5.5.1

### Patch Changes

- a6b3a97: A browser session in the person's own Chrome that ended because that Chrome reconnected (Chrome or its extension restarted) no longer answers every later call with "Only a suspended BrowserSession can be resumed". Such a session has no saved working copy, so the tools no longer try to resume it. `browser_observe`, `browser_act` and `browser_tabs` say it ended and that `browser_open` with its ID continues, and `browser_open` with its ID continues in the same Chrome profile: it reuses the chat's live session there or opens one, and its result names the new session ID.

  In the person's Chrome, the empty tab a session opened now closes as soon as the session moves to another tab, instead of staying until the session is released or ends. Tabs the session did not open, tabs showing a page and tabs another session uses are never closed.

- fa7516a: A full-page browser screenshot no longer changes the page's layout. Chromium hides classic scrollbars for a capture beyond the viewport, so content used to widen by the scrollbar's width while it was captured, right-aligned elements moved, and the change stayed after the capture; the image was also narrower than the tab's viewport. The capture now keeps each scrollbar's space with a temporary inspector stylesheet that page scripts cannot see, re-evaluates scrollbars afterwards, and is as wide as the tab's viewport. Screenshot scale now comes from the emulated device scale factor instead of the image width, which excluded the scrollbar. When some scrollbars cannot be kept (horizontal ones, ones inside shadow trees), the browser_screenshot result and Code Mode screenshot metadata carry a short `note` saying so, and the SDK frame has `inexactScrollbars: true`.
- 23fb6ef: A BrowserSession now reports how its headed managed browser was actually shown on its machine: the new optional `display` field is `window` for a native window or `offscreen` for a browser with no window (a managed browser on macOS, or on a Linux host without a display). It comes from the browser controller at create, resume and recovery, never from the requested mode, and is absent for headless, remote and attached browsers and for older controllers. The agent's session line for such a browser now reads "headed, offscreen with no window," instead of only "headed", and the create that launches it adds one short line naming what to use for a step a person must do at the machine.
- f23588a: A browser tab resized with the `viewport` action can now be returned to its window's own size and scale with the new `viewport_reset` action. It ends the tab's device-metrics and touch emulation, so later observations and screenshots show the window's real size and device scale factor again, and tabs that open afterwards are no longer given the size set before. Tabs that already took that size keep it until they are reset themselves. Setting a tab's observed size back with `viewport` is not the same on a display whose own scale is fractional: the window is then a fractional CSS size, observed rounded, and Chromium lays an emulated size out in whole display pixels at an emulated scale of 1, so it can come out a pixel off; `viewport_reset` restores it exactly. In a person's own Chrome, which never admitted viewport emulation, both actions are refused plainly as unsupported without sending anything to the tab.

  `viewport` and `viewport_reset` also take, and stay, while someone watches the tab live. The live view samples the tab with clipped screenshots, and Chromium changes the page's emulation for each capture and then puts back what it saw when the capture began, so a change that landed during a capture was undone a moment later, and a reset could leave the tab stuck at the old emulated size even after the view closed. Both actions now hold that tab's frame sampling off while they apply, waiting for a capture already running, and then check what the page reports: the set screen size after `viewport`, and the tab's own size and scale after `viewport_reset`. A change that still did not take is sent once more and otherwise reported as an unknown outcome that asks the agent to observe the tab, never as a success.

  The same holds for a capture that is still running after the live view has closed, and for background tabs, which is where agents open their tabs. A background tab reports no window size of its own, which used to make the check skip itself and report success, and it did not lay out again after a reset until it was shown, so it stayed at the emulated layout size. The check now reads the window size from the browser, and a reset has the background tab draw itself once at its own size without showing it or taking focus. The page's size is read where page scripts cannot change it, and a page that cannot be read does not count as confirmation.

- 1600e2d: A managed browser, or an attached Chrome's debugger connection, is no longer stopped as idle while the agent session that created or is using it is still working (a turn queued, running, recovering, waiting for capacity or waiting on a person) or deliberately waits (`wait_for_input`). Every two minutes the API lists the browsers held this way (`listAgentHeldBrowserSessions`, migration `1002_browser_wait_hold`) and renews a short hold on each running browser's controller (`POST /v1/browser-sessions/:id/wait-hold`, `BrowserControlClient.holdForWait`): keep it at least five more minutes. A hold only ever extends, so overlapping renewals from several API processes are harmless and nothing needs to end one; once the session neither works nor waits the renewals stop, the hold lapses and the normal idle time counts from its end. The idle release keeps the browser, tabs and page state, but never longer than `BROWSER_WAIT_HOLD_MAX_MS` (60 minutes) after the browser's last use, so a long turn or repeated waits cannot keep a browser nobody uses. Renewals reach a Connected Machine or attached Chrome as the person who most recently started a turn of the holding session, through the explicit `browser.hold` operation with no request grant; a browser held only by sessions no person started is renewed only through a sandbox's cached controller endpoint. A browser held at controller shutdown is handed off and kept by the successor, and a renewal after a restart keeps a handed-off browser the new controller has not adopted yet. A sandbox box holding such a browser is not released as idle under the same rule. A renewal never launches, recovers or counts as a use of a browser and never starts a sandbox; a controller that predates it keeps its plain idle release. Browsers that only observed, and browsers no working or waiting session holds, are released as before.

  `list_agent_held_browser_sessions` ships with its runtime `EXECUTE` withheld for one release (`DEFERRED_RUNTIME_PRIVATE_ROUTINES`), because the previous release's readiness rejects a runtime grant on a SECURITY DEFINER routine it does not know. Until a later migration grants it, the API lists nothing and renews no controller holds; the sandbox box release applies the rule from this release on.

- e555018: On macOS, a window named by its id (`cua:window:<pid>:<window>`) is a computer-use target while its app lists it on any window level, so a dialog an app raises above its working windows can be observed as well as read, and a target missing from the last listing is looked up again before it is reported gone. An element invoke the driver cannot confirm, with nothing changed after it, now gets the same "may not have taken effect" line as an unconfirmed click: some toolbar buttons that open a flyout ignore an accessibility press while their app is in the background.

  A failed read of a window still on screen (a tree read or capture CUA answers with text only) is tried once more, and a second failure is refused as unavailable with what to do next, instead of an internal error; a window that closed meanwhile is reported gone. On macOS, computer listings and observations say when someone other than Opengeni used the keyboard, mouse or trackpad within the last minute (`personInputSecondsAgo`), from timers that input agents send to apps in the background does not reset; input Opengeni sent in the foreground through this computer is told apart and not reported. An accessibility action macOS answers with "cannot complete" (-25204) is checked against the windows afterwards, as -25205 already was.

  Pins CUA 24a0726f: an accessibility press the app answers with "cannot complete" counts as done when its window closes within a second.

- 22b129b: On macOS, the controls of a web page in Chrome or another Chromium app can be invoked again: Chrome lists no press action on page elements in the accessibility mode Opengeni enables, so buttons, links, checkboxes and similar page controls showed no actions and invoking them was refused. Selects still take set_value. A pointer click on Chrome's own window controls, such as a background tab, is now sent as a pixel click instead of being reported as done while nothing happened. A keyboard shortcut whose menu item macOS keeps disabled while the app is in the background (Terminal's Close Window) reports that it most likely did nothing, instead of completing.

  Computer action receipts gain an optional `unconfirmedInput` field: the action's click or key press was delivered without any confirmation that the app acted on it. Controllers return it only to callers that ask with the `receiptUnconfirmedInput` query parameter. When it is set and no element changed, the agent's result says the input may not have taken effect.

- 5729b13: An approval-gated tool on an in-process (local) MCP server that the host registered with its own connection identity now pauses for approval instead of failing the turn. Servers without a connector connection are always approved under their synthetic `session-mcp:` identity, the same one the attempt gateway and saved tool permission rules use; the host's identity stays with its adapter. Reported by Ali Ozaltin (Botel AI) in #2537.
- 83bd1e4: Closes several trust-boundary gaps reported by Vasu Bansal (#2664). The stream relay now enforces the viewer token's mode: a watch-only token can no longer type into or close a terminal, or send desktop input, and every input or close must name the viewer's own stream. Dropped messages are counted in `opengeni_relay_unauthorized_drops_total`. A connection replaced by a reconnect can no longer act on its successor. Terminal tokens for viewers with terminal access carry input authority, independent of desktop control. Approving a tool call that needs a person's approval now requires a person: an organization API key acting as itself gets 403 and must approve on behalf of a verified external actor (`x-opengeni-external-actor`), after the host shows its own approval UI. Managed sign-in no longer fails when the API host's clock runs ahead of the database, and the device-enrollment rate limiter no longer grows without bound.
- 45eec8d: The machine agent no longer serves the request/reply Git operation (`ControlRequest.git`). No current Opengeni server sends it: Git runs as an ordinary command. The wire protocol reserves the field numbers, and `GitRequest`, `GitResponse`, `GitOp`, `GitStatus` and `GitFileStatus` are gone from the generated types.
- fbcc3cd: Modal commands now use only the byte-offset task-router locator. The batch-index `modal-control-v1` reader, its `ModalLegacyProviderCommand` schema and the append-then-acknowledge output path that only it used are removed.
- 18c7cfa: Opengeni's own tools that store text or pass it to other work (creating sessions, messages, Steer, goals, schedules, task notes, Knowledge, instructions, artifacts, notifications, built-in Slack and social posts, and any first-party tool added later) now keep secret references as text and never receive a resolved value. The session, scheduled run or goal continuation that gets the text resolves the reference when it runs something, under its own vault policy. Escaped references still arrive as plain reference text, and a missing or malformed reference no longer fails these calls. Connectors, Codex apps, shell commands, `run_on`, browser and desktop typing and `excel_run` still receive values. An `admin_action_call` gets a value only in a request field its action marks as a credential (and in a vault item it creates or updates); the rest of its body keeps reference text. Before, a reference written into a new session's first message was resolved and the value was stored in that session.
- b1673ab: When a setting blocks what the person asked for, the agent now offers to change it in the chat instead of describing where the setting is. The modular system prompt's blocked-tool rule names `admin_actions_search` and `admin_action_call` whenever those tools may be available; a change still waits for the person's confirmation in the chat unless the session has full access. Tool approval actions (`getConnectorToolPermissions`, `updateConnectorToolPermissions` and the chat MCP server equivalents) gain plain-language descriptions, and their confirmation reads, for example, "Let send_message run without asking in this workspace?" instead of "Update connector tool permissions in this workspace?". The `sites` Skill says a tool set to Ask can't run from a Site's own tool calls, so the agent offers to set it to Allow in the chat.
- 5eb6eb8: The bundled Sites Skill now describes Site agent authority consistently: workspace members' Site conversations are their ordinary private chats, while people outside the workspace get only the Site's viewer-bound data tools, no sandbox and funded usage limits.
- 22fa944: A turn's first `tool_search` no longer reports a connected integration's tools as unavailable. Integration servers list their tools in the background while the model answers its first request. When they finished before the answer arrived, the search result was decided from the tools that first request carried, which include no deferred server, so an exact-name load of a tool that exists came back as `unavailable` and a ranked search missed it. The same call made a moment later worked. A search result is now decided only after the prepared catalog is loaded.
- 9c8a5d5: Asking for a video in a workspace where video generation is off now gets a plain answer instead of a hunt for a tool that isn't there. `get_video_generation_capabilities` and `generate_video` stay attached wherever the deployment has object storage and a sandbox, and each call reads the workspace's live video policy and credential, so a chat can turn video on and generate in the same turn. While video can't run, both return a new `unavailable` result (`VideoGenerationUnavailableResult`, now part of `VideoGenerationToolResult`): when Opengeni credits can pay and the chat can change the workspace's settings, it states the price of a 5-second clip and carries `turnOn`, the exact `updateVideoGenerationPolicy` app action call built from the live policy revision; otherwise it says how a workspace admin can turn it on (without pointing someone who uses Opengeni through another product to Settings), or that this deployment can't make videos. A credit refusal, too many videos in progress, or full video storage (new code `video_storage_full`) at admission is the same plain result rather than a tool error. The `videoGeneration` adapter's `capabilities()` may now return that result. Workspace settings routes (including `updateVideoGenerationPolicy`) carry `workspace:admin` in the action catalog, so they aren't offered to people acting through another product without it.
- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [093b9e2]
- Updated dependencies [9180cf8]
- Updated dependencies [1908715]
- Updated dependencies [a4b57e6]
- Updated dependencies [b2e3119]
- Updated dependencies [c09ae08]
- Updated dependencies [729329e]
- Updated dependencies [cc59c02]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [45eec8d]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [f980186]
- Updated dependencies [9c8a5d5]
  - @opengeni/sdk@5.5.0
  - @opengeni/codemode@5.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/observability@5.5.0
  - @opengeni/interaction@5.5.0
  - @opengeni/config@5.5.0
  - @opengeni/agent-proto@5.5.0
  - @opengeni/tool-gateway@5.5.0
  - @opengeni/capabilities@5.5.0
  - @opengeni/codex@5.5.0
  - @opengeni/vaults@5.5.0
  - @opengeni/decisions@5.5.0
  - @opengeni/network@5.5.0
  - @opengeni/xai-subscription@5.5.0

## 5.4.2

### Patch Changes

- f884a9b: Allow the built-in Azure OpenAI provider to use an Entra app registration through
  `OPENGENI_AZURE_OPENAI_AUTH_MODE=deployment_identity`, reusing the existing
  `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_CLIENT_SECRET` settings and token
  helper. Preserve early token refresh, bearer-only requests, reasoning effort and
  allowed models, and invalidate cached clients when the configured secret changes.
- a57cfa8: Support keyless built-in Azure OpenAI authentication with workload or managed
  identity and automatically refreshed Cognitive Services tokens. Preserve built-in
  model and reasoning settings, and enable reasoning effort for organization Azure
  OpenAI models using either API keys or Microsoft Entra ID.
- 9db3491: One oversized or unparseable Chrome DevTools Protocol message no longer ends the browser connection and every tab with it. The connection's socket takes frames of any size a page can produce (Bun's global WebSocket errors the socket above 128 MiB), and a command response over the 32 MiB message bound (or not valid JSON) rejects only its own command with `CdpResponseRefusedError`, matched by its top-level id in any key order; the controller reports it as a plain `invalid_action` that says the reply was too large and what to ask for instead. An event over the bound is dropped, counted and logged as `cdp_message_dropped`, and a recording whose screencast frame was dropped restarts its screencast. Very large pages are read within bounds: a document whose whole accessibility tree is too large for one message or one observation is read again node by node within a budget of 8,000 nodes, keeping the page's structure and a window of each long list around what is on screen (widened to fill the budget), so scrolling brings other parts into the outline. Pages that fit are read whole as before. Such a snapshot carries `incomplete: { reason: "node_budget", unreadCount }`, the browser agent view gets `unreadNodeCount`, and the outline text adds one line saying it is partial and how to reach the rest.
- 4488c59: Browser actions no longer report an ordinary page error as a lost controller (`controller_lost`). A dispatch error the driver did not classify is `controller_lost` only when the browser or the connection to it is actually gone; when the browser still answers, or does not answer a short check in time, it is `driver_failed` with an unknown outcome and a message that says which. Inside a browser action, such an error is a definite `driver_failed` failure when no input was sent, and an unknown outcome that names the error once input was sent. When every action ran but the page could not be read afterwards (for example a page whose frames keep changing), the receipt is `completed` without an outline and carries a new `observation_unavailable` note saying so. Clicking an option of a native single-choice dropdown now chooses it, as a person would: the page sees input and change, and an open list then closes without a blur or focus event. A disabled or hidden option is refused. A selection change whose change handler opens a JavaScript dialog, from a click or the `select` action, is no longer reported as an action that did not run. Clicking any other element the page does not render is a definite `invalid_action` refusal, and one removed from the page is a stale-element `locator_not_found`. Receipt notes are now versioned: a caller asks with `receiptNotes=2` (`BROWSER_ACTION_RECEIPT_NOTES_VERSION`) to receive the new note kind, and older callers keep receiving only the kinds they parse.
- 5a48fe7: Long text in a browser page can now be read in full. The outline says how long a clipped name, description or value really is (`valueChars=7089`), keeps the ref on a clipped text line, and notes once that `browser_read` mode=dom with that ref reads the rest. DOM element reads take `offset` and allow up to 32,768 characters per read; a truncated read returns `nextOffset` to read on. Clipboard copy of an element with no `content` now copies its selected text or, when nothing is selected, all of what it shows; before, it silently copied nothing. `content: "value"` works on custom text boxes (role=textbox and editable content), and a copy that finds nothing to copy says why and what to use instead, rather than "browser clipboard source is unavailable". Clipboard copy now withholds what DOM reads withhold (password, one-time-code and payment fields, hidden inputs, private content and containers holding them), a read page never splits a character, and a copy over the clipboard limit says to read the text in parts with `browser_read` mode=dom and `offset`.
- 3ee89da: Browser navigation now completes only once the new page has committed, and a page that never stops making requests no longer counts as network idle. Before, `navigate` could return while the tab still showed the previous page, so the next action could find and press its element in the page being left, and `waitUntil: 'network_idle'` reported success after waiting out its full timeout on pages that poll continuously. Now navigate and history steps wait for their own commit (and stop a navigation that never commits), and the outline, URL and screenshot of a result always describe the same document. A network-idle wait on a page that loaded but never went quiet still ends at its timeout and lets the batch carry on, and the action receipt now says so in a new per-action `notes` entry (`kind: "network_busy"`) instead of implying an idle network; a page that never loaded still fails the wait. When the page moves to a new document after an action found its element and just before its first input event, the action looks for its element (named by role, text or another non-ref locator) once more on the new page within its own deadline, and is refused without input only if the element is not there or the page changes again; actions in a fenceEachAction batch, and actions still waiting for their element, keep acting only on their own document as before. A navigation the browser turns into a download ends at once.

  A server that answers with an HTTP error status and no body is now treated like one that sends an error page: the tab shows the browser's page naming the status, and navigate, tab open and browser open complete on it. A browser whose first page fails to load still opens and shows the browser's error page instead of failing the whole open, with a plain line naming the load error, and a navigation that fails to load reports its failure with the error page the tab actually committed.

- 3708369: `command_read` and `command_wait` no longer fail with "Provider command observation unavailable; do not replay the invocation" when the live owner refresh of a still-running command misses its short provider read window. The provider marks that miss as safe to read again, so the runtime now treats it like a temporary transport outage: it reauthorizes and returns the durable receipt (output, cursor, state) instead of discarding it. A `command_wait` keeps its requested wait and refreshes again on its ordinary one-second cadence, and reports `freshness.status: "refresh_unavailable"` only if no refresh succeeded before the result was returned. Observation failures that do not permit another read, and authorization, consent, fencing, integrity and unclassified errors, still fail closed. No Start or stdin is ever replayed.
- 38f5eb2: A turn that fails while a command is still waiting for its sandbox, for example because the sandbox could not be created, now records that command as not started instead of outcome unknown, so Retry stays available. Such a call is closed when it is recorded: if the sandbox comes up later, the command is not sent.
- 4024f23: After history is compacted, a request the agent already answered keeps a short copy of that answer, so the agent no longer mistakes it for a pending request and answers it again. Answers are matched by the turn that wrote them, so a request in the turn still running stays open, and repeated compactions keep each request with its own answer.
- bed99c5: Computer and browser calls of one model response that use the same ComputerSession, or the same BrowserSession tab, now run in model order, so a `computer_observe` written after a `computer_act` shows the window after it, and a parallel read can no longer replace the reading an unfenced action was fenced on. Calls on other sessions or tabs, and other tools, still run concurrently. CUA keyboard input fenced on an earlier reading of the same window is sent when that window's focused element is unchanged.
- bd8e4b4: A Mac whose screen is locked, or shows another user's session, no longer offers this session's windows as computer targets. macOS keeps listing them in that state, but every read of one came back empty (`ax_window_unresolved`) and input never reached them. `computer_open` now opens the computer with no targets and says plainly why and what a person must do; listing, observing, capturing and acting fail with `machine_locked` and the same reason, and the same computer works again once the screen is unlocked or switched back. The state is read natively by the new `computer-native window console` command from this session's CoreGraphics dictionary, the IORegistry's `IOConsoleLocked` and the owner of `/dev/console`: after a switch to another user, this session's own dictionary can still claim the console.
- a345601: `computer_open` accepts an optional `applicationId`. When given, it launches that app in the background (or finds it if it is already running) and returns the app window's observation in the same call, with `includeScreenshot` the app window's screenshot, so a desktop task about one app no longer needs a separate launch request before its first action. A launch that cannot run is reported on the opened computer's result instead of failing the open.
- b85edfc: Connected Machine calls no longer fail with "the machine could not recover this delivery's outcome" because two hosts' clocks tick at slightly different rates. A control delivery states how long ago its prefetched token arrived, and the machine refuses an offset that lands after its own present. A control plane whose elapsed clock ran even slightly faster than the machine's (time synchronization steers each host by up to 500 ppm, more right after a restart) made every older token unusable once that difference outgrew the network round trip, so ordinary tool calls failed with an unknown outcome. The control plane now understates the offset by 1%. The machine then charges each call slightly more elapsed time, never less, so no deadline is extended.
- d562814: Calls to a Connected Machine right after its agent updates itself no longer fail with an unknown outcome. Opengeni prefetches single-use delivery tokens from the agent, and the updated agent did not know the tokens its predecessor issued, so the first calls after every self-update (a file read, `view_image`, a command) were refused as "control delivery receipt expired" until fresh tokens arrived. The agent now hands its unused tokens to the updated image, which answers the same subject; a token the old image already admitted stays refused, so each delivery still runs at most once. Takes effect from the second self-update after the next agent release. Independently, a read-only operation whose token is refused (also after a crash or restart) is read again once with a fresh token; mutations still report their unknown outcome.
- 53e1fe5: Agents now find and open any of the person's computers in one call.

  - interaction_discover lists the person's Connected Machines this chat can use (`machines`: name, OS, online state, whether it has a screen, the placement to open it with, and which one the chat is on). The model's view leaves out browser and computer sessions on machines listed as offline, and says how many it left out; Code Mode still receives every record.
  - computer_open and browser_open with a Connected Machine placement the chat is not on move the chat there first, exactly as sandbox_swap would, instead of failing and asking for a separate swap, and the result says the chat moved. A personal machine whose owner has not allowed the chat yet shows the card to allow that machine in the same call. An open that names a Connected Machine placement runs in model order with the other calls of a response, like sandbox_swap; other opens still run in parallel.
  - tool_search loads a tool by its exact name without the server prefix (`sandboxes_list` loads `opengeni__sandboxes_list`). When several servers share that name, Opengeni's own tool (else the first) loads and the others are listed as suggestions.
  - An agent's swap and machine list through the API act for the person who started its turn when it moves or lists its own chat, as sandbox_swap and sandboxes_list do, so that person's Only me machines are in reach. Repointing another chat it may control works as before. An agent attempt may list its own chat's machines with the session read permission sandboxes_list needs.
  - Moving a chat to a machine that has not reported its workspace root (or with an invalid working directory) is a typed refusal from the swap API, not a 500.
  - A computer or browser request while the chat's current machine is offline or no longer usable is a 409 that says so, not a 500. Asking for another machine in that state gets the wrong-placement answer.

- f721495: Long screenshot-heavy sessions no longer die with `active_history_too_large`. Automatic compaction now also runs when the stored active history reaches 60% of its materialization guard, or when a request reaches 60% of the provider's per-request image limit. A session that is already over the guard compacts from a bounded view, built in PostgreSQL with the oldest inline images left out, and continues. The remaining error, for an item too large even for that view, now says to clear the context or start a new session. New exports: `readActiveSessionHistory`, footprint and pressure helpers, `providerRequestImageLimit` and `countModelInputImages`.
- 3532517: Opening a browser linked to a ComputerSession that does not exist now lists this chat's open ComputerSessions, as other missing-session refusals do: detection recognises the API's "Linked ComputerSession not found". A session that was listed as open a moment ago but is now missing is described as having just ended.
- e74e3db: A missing BrowserSession or ComputerSession is now recognised from the API's own refusal rather than the error's display text. Before, browser_open naming a missing linked computer could add a second, wrong BrowserSession hint when a listed computer's name contained text like ": BrowserSession not found".
- 1ed80fb: Every browser and computer tool that names a BrowserSession or ComputerSession now answers a missing id with this chat's open sessions of that kind: browser_open and computer_open when attaching, the browser clipboard, downloads, download save, recording save, publish and lifecycle tools, computer lifecycle, and the native computer tools. Tools that need an id only list the ids to use; open tools also offer to open or reuse one. Session labels are shortened by character, so an emoji is never cut in half. A browser launch that fails no longer discards the record of the tabs its stopped predecessor had, so the retry still says which reopened tab shows each old tab's page.
- d3d8ccf: A computer_open or browser_open that moved the chat to another machine and then failed now says the chat moved, so the agent does not assume it is still on its old machine. Moving a chat in the UI to a machine that has not reported its workspace folder, or whose workspace does not contain the chat's working folder, shows what to do instead of "Try again."
- cf22870: The documents and presentations Skills now match the managed sandbox: PDFs are printed from HTML with the preinstalled Chromium and checked with one screenshot, PowerPoint files are checked by reading them back, and a requested file no longer sets a goal, probes the sandbox or installs LibreOffice, pandoc or PDF libraries.
- 1d2b021: The older-controller guard now also covers the browser action command envelope: a test fails when the server adds a command field that agents up to the baseline release did not accept, until the field is listed with how the server keeps it from controllers that predate it.
- 82a9da9: When a browser controller from an older release rejects an action's format, the agent is told which newer option the controller does not accept and what to use instead, that nothing ran, and that updating the Opengeni agent adds support, instead of being told to update a controller image that connected machines do not have. A test now fails when the browser action contract gains an option without naming it for older controllers.
- 5f332c1: Fewer prompt-cache misses. Claude portable checkpoints and Codex remote compaction now send the exact ordinary request withheld at the compaction boundary, so they extend the cached request instead of re-projecting history that diverged at the first tool disclosure. Workspace governance moves from the system prompt to a durable history item written before the turn that first sees a new value, and Codex cache affinity is keyed by the session scope subject, so recovery attempts, steers and turns by other people no longer rewrite the start of every request. Each model call fact now records a request fingerprint, Claude's dropped-thinking counts and a warm-miss class in `prompt_cache_diagnostics`, with matching worker metrics.
- 3cd4985: Passkeys kept in a connected password manager now work for agents. A Bitwarden or Vaultwarden login with a passkey, a Keeper login record with a passkey, or a Proton Pass login with a passkey shows `hasPasskey`, matches a `passkey` search, and signs in through the agent's managed browser like a hosted passkey. Only which items hold a passkey is mirrored (credential id, site, account name); the private key is read live from the provider when a browser needs it and is never stored. After a sign-in the signature counter is written back to Bitwarden and Keeper unless the vault is linked read-only; for Proton Pass, whose CLI cannot edit items, Opengeni keeps the count itself. Providers implement the new optional `readPasskeys` and `updatePasskeySignCount`, and `capabilities().passkeys` becomes a boolean. 1Password's SDK does not expose passkeys, so 1Password passkeys stay unusable. Items that need approval for each use are no longer loaded into a browser, hosted passkeys included.
- 7f9c06b: When a browser or computer tool is called with a session id that names no session, and the id is only a few characters off one of the chat's open sessions, the error now says so ("The browserSessionId you sent, …, is not …: they differ in 2 characters.") before listing the open sessions, since a slip in a long id is easy to read past. A session the API did not find is no longer listed among the open ones even when the chat's listing still shows it.
- 1320698: Agents can link another chat as `[title](session:<sessionId>)`. `parseOpenGeniLink` returns a `session` target and `openGeniConsolePath` maps it to the chat's console route. A link resolver may now return `{ href, open }`: a plain click runs `open` in place while modified clicks keep the browser's handling of `href`. The console opens chat references in place, and a reference no host resolves shows just its title.
- 616950d: A Site can now use a connection tool that is set to Ask by default once someone sets it to Allow, for example Gmail "Send message". Before, the Site still said the tool was unavailable.
- f5b8289: An image provider that is out of credit, rate limited, refusing or down no longer fails the turn as if the chat model were out of credits. `generate_image` returns its own short error and the turn continues, so the agent can tell the person and offer something else. Nothing is charged and held credits are released at once. Operators get the `opengeni_image_generation_provider_failures_total` metric and an `image generation provider failed` warning with the provider's detail; the agent and the person never see provider account text or billing links. Any other tool error that carries a provider 402 or 429 now stops the turn as `tool_provider_refused` instead of `provider_quota_exhausted` or a chat-model rate limit.
- 7a02989: Hand off retained commands with unavailable foreground observations before exposing their background command IDs, so finished turns can clean up without waiting for an unavailable observer. Preserve physical writer and capture fences, classify forgotten Modal exec state as uncertainty, and retain bounded probe diagnostics. Identify outstanding writer kinds during finalization and label deliberate worker containment even when Temporal masks its force-stop exception.
- Updated dependencies [931325b]
- Updated dependencies [23e7e1e]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [f884a9b]
- Updated dependencies [a57cfa8]
- Updated dependencies [9db3491]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [2a181e7]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [801743c]
- Updated dependencies [01188c9]
- Updated dependencies [415c32b]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [a2ae2ce]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [51915c3]
- Updated dependencies [5f332c1]
- Updated dependencies [3cd4985]
- Updated dependencies [e4eaded]
- Updated dependencies [24b71c6]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [7a02989]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/config@5.4.0
  - @opengeni/sdk@5.4.0
  - @opengeni/network@5.4.0
  - @opengeni/codemode@5.4.0
  - @opengeni/interaction@5.4.0
  - @opengeni/capabilities@5.4.0
  - @opengeni/observability@5.4.0
  - @opengeni/vaults@5.4.0
  - @opengeni/codex@5.4.0
  - @opengeni/tool-gateway@5.4.0
  - @opengeni/xai-subscription@5.4.0
  - @opengeni/agent-proto@5.4.0
  - @opengeni/decisions@5.4.0

## 5.3.1

### Patch Changes

- c8ddf55: A browser or computer action batch that legitimately runs longer than a minute (for example waiting for an upload, filling a field, pressing Enter and then waiting up to 90 seconds for a reply) now completes and returns its normal receipt instead of failing with "The workspace is temporarily unavailable". Each action request gets a deadline derived from its own declared waits: the sum of each action's longest wait, plus the settle after page input, plus a fixed margin. It is never less than the previous one minute and never more than 20 minutes. Every layer that carries the request honours that deadline: the API's controller request on every transport, the Connected Machine runner (whose cap rises from 15 to 20 minutes) and its reply timer, the socket idle timers of the API-to-controller and tool-to-API requests, and the API and browser controller servers, which no longer apply their idle timeout to a running action. A request that still outlives its deadline (or an older runner's 15-minute cap) is not retried and returns `504 action_timeout`, telling the agent that the action may still be running and to check the page or window before doing anything again. `@opengeni/contracts` exports the shared wait and settle bounds and `browserActionDeadlineMs` / `computerActionDeadlineMs`.
- 1988e97: A person can now have the agent do in the chat what they would otherwise do in settings: switch this chat's model, invite someone or share the chat, check their plan, credits and usage, or change a workspace preference. In a chat a person started, `admin_actions_search`, `admin_action_describe` and `admin_action_call` are listed by default and run as the person who sent the message, never with more than that message itself could do: what it may do is frozen with its turn when it is accepted, capped to the chat's workspace. Reads run at once; every change first shows that person a plain confirmation card in the chat ("Invite anna@example.com to your organization as an admin?", one line of the key values, Allow and Cancel, the raw call behind Details), and the API refuses a change that person did not confirm. Only someone signed in to the app itself can confirm changes; with any delegated sign-in (an embed's host-issued token, an external user, another integration's person token) the route only reads unless the deployment sets `OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES=true`, which applies to all of them. An Allow given through an API key, a Slack button or a delegated sign-in that isn't turned on never confirms: approvals now record who decided (`decision_by_kind`) and whether they were signed in to the app (`decision_by_signed_in_person`), both fixed with the decision. Calls that create, show, copy or rotate keys, passwords, tokens or other secrets, or carry one in their body, are left to the app unless the session has full access. Contract schemas mark secret fields with the new `secretValue(...)` helper (registry `secretValues`); the catalog generator records them, plus secret-sounding field names, as `secretFields` on catalog entries. Codex and SuperGrok device sign-in starts now have a response schema (`SubscriptionDeviceSignInStart`). A session with full access behaves as before. Scheduled, goal and other unattended turns, API-key and service turns, child sessions and service sessions gain nothing.

  This is on by default for every organization, including existing ones: migration `0971` adds `chatActionsAllowed` (default true) to the agent admin-access setting. Owners and admins turn it off under Security & data > Agents, or with `PATCH /v1/organizations/:organizationId/agent-admin-access` (which now accepts either field). Embedding hosts that draw approvals with `ApprovalSurface` get the same card, with `approvalSurface.allow` and `approvalSurface.cancel` messages to translate; a host can leave the route off by not selecting these tools. The app-action catalog moved to `@opengeni/contracts/app-actions`. `SESSION_ADMIN_ACCESS_TOOL_NAMES` and `SESSION_ADMIN_ACCESS_TOOL_NAME_SET` are deprecated aliases of `SESSION_APP_ACTION_TOOL_NAMES` and `SESSION_APP_ACTION_TOOL_NAME_SET`. `toolReviewFields` takes an optional tool name.

- 4b3f4b7: Closing the last tab of an attached Chrome profile no longer disconnects the profile. Chrome closes a profile with its last window, which stopped the extension and ended the profile's connection while Chrome kept running; the extension now opens a new tab page in that window before closing the profile's only tab. A new tab in a Chrome that is running with no window open (common on macOS) opens in a new unfocused window instead of failing. A tab close whose profile connection ends before the extension answers is reported as `outcome_unknown` (HTTP 409) telling the agent to list the tabs again, instead of an unexpected internal error, and a tab Chrome says is already gone is `target_not_found`. `interaction_discover` now shows the model a compact inventory: each BrowserSession and ComputerSession keeps what is needed to reuse it (id, name, lifecycle, placement, engine or platform, identity, last use, whether it belongs to this chat and the capabilities it lacks), and at most 50 sessions and identities of each kind, this chat's own first and then usable ones by most recent use, with a note naming how many were left out; the whole result stays within a fixed byte budget (768 KiB) and each session keeps only its association with this chat, so it never needs a spill. A large workspace used to produce a result of megabytes that the model could not read. Closing a tab that is already gone no longer makes the agent forget its current browser, and a close whose connection ends before the remaining tabs are listed is `outcome_unknown` too. Code Mode programs still receive every full record.

  A tool result too large for the model (over 1 MiB) is now always readable where the agent runs. Its receipt names the copy's absolute path on the machine it was written to (a Connected Machine's own folder or the sandbox's root), so it opens from any working directory; before the turn's sandbox has started it names the path the copy gets when it starts, instead of none; and a text line after the receipt says to read parts with the shell and, when there is no copy, to fetch the file by its id with `files_get_download_url`.

- e7f5d38: A new chat that starts with a file attached now reuses the cached prompt of a chat without one. Before, a turn with a file added an "Attached files" section to the system instructions and the sandbox's mount policy and filesystem layout listed the file, so the whole request missed the provider's prompt cache. The instructions no longer depend on the turn's files; that guidance now ends the turn's attachment notice, after history. Uploads completed without a client sha256 now get one computed from the stored bytes (files up to 20 MiB), so an image uploaded through the plain REST flow reaches the model inline like an SDK upload instead of only as a mounted file.
- 4c6bf32: An organization's Azure OpenAI connection can now sign in with Microsoft Entra ID instead of an API key, so Azure resources that turn key authentication off can run agent turns. Admins choose the sign-in method when connecting: an API key (unchanged), the organization's own Entra app registration with a client secret, or, when the operator sets `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true` and configures the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET` variables, the deployment's own workload identity. Tokens for the `https://cognitiveservices.azure.com/.default` scope are cached per credential and renewed before they expire. The upsert request accepts `authentication` in place of `apiKey`, connection responses report `authMethod`, and the client config reports `azureOpenAIDeploymentIdentity`. `@opengeni/network/azure-entra` exports the shared token source.
- f6f112a: Saving a browser recording now works when the browser runs on a machine with a slow link to storage. Previously a save waited for the whole recording to upload inside one request; anything that took longer than a minute failed, and every retry started the upload from scratch.

  The browser host now uploads the recording in the background. A save waits up to 45 seconds and then answers `202` with `retryAfterMs`. Repeating the save with the same `operationId` joins the upload that is already running. The SDK's `saveBrowserRecording` repeats the request until the save completes, or until its signal aborts.

  Staged recording objects are scheduled for deletion on a durable deadline, so a save that is never repeated leaves nothing behind. Controllers that predate background uploads are still waited on in a single request.

- 2ae88c7: browser_act now tells the agent to run the remaining records of a repeated procedure several to a batch, or in one Code Mode loop, instead of one batch per record.
- 6e50f56: browser_act and computer_act accept `role:name` as a bare locator string (`"link:Sign in"`, `"push button:Save"`), meaning the element with that role and exact name, next to a bare element ref. In browser_act, `label:` and `placeholder:` name those locator kinds instead. computer_act actions may also leave out `type`: an action with a locator is semantic and one with actions is a batch. Exact names now compare whole names in any case and spacing, the same way in the browser and in computer readings. A repeated form fill needs about a third fewer output tokens per record.
- 8b08c70: Computer readings on Linux and Windows now show whether a checkbox or switch is on (value "1" or "0", as on macOS); before, browserd dropped the state CUA reports, so agents could not see it and set_value true or false on one was refused. Linux switches and toggle buttons now report their state too. The computer_act description says that set_value true or false on a checkbox or switch leaves it in that state and presses it only when needed, so one batch can cover a whole record without reading the checkbox first.
- 7023400: computer_act batches on a computer that runs them as one operation no longer read two recorded receipts before every batch (each one a 404 on a first try); a retry is answered by the computer's journal, or by its recorded receipt when the journal refuses the retry's new fence or the window is gone. CUA batch steps named by role and name now find their element again when the page re-renders just before the press, and several matches of the named role wait for the window to settle before they are reported (without searching other windows), so a list a search is still filtering narrows to the one meant; a later action of a batch whose name its observation shows on several elements now reaches that wait instead of failing at once. computer_act's description mentions looping over many records in one Code Mode program once one has worked.
- cccd692: Computer tools that omit targetId now keep working in the window the computer was last observed or acted on in, also in a later turn. The remembered window lived for one turn attempt, so the first such call of a follow-up turn ("do the rest") failed with computer_target_required and the agent had to resend both identifiers. A computer's target list now marks that window with `current: true`, and a call that omits targetId before its attempt used a window of the computer uses it. A window this attempt used still wins, and when the computer has no current window the call still asks for targetId.
- 3e52c3c: Computer tools may omit `computerSessionId` and `targetId` to keep working in the computer and window the agent used last, the way browser tools keep using the current tab. With nothing used yet in the turn, `computerSessionId` resolves to the session's most recently used live computer; a window must be named once. An action that opens a window makes that window the current one. `computer_act` also takes a bare element ref as a locator, including inside a batch. Fewer identifiers per step means fewer output tokens and faster steps.
- 7ccc761: computer_observe without a targetId on a computer the agent has not used yet starts in its focused window, or its only screen when no window is focused, instead of failing. Actions still need a window the agent has seen or named.

  On macOS and isolated Linux desktops, the frontmost ordinary window (highest stacking order, menus, overlays and minimized windows aside) is now marked focused in computer target lists. Windows desktops mark none yet, because their window listing stacks cloaked and always-on-top windows as ordinary ones.

- f8ed9e5: When a computer call that relied on the remembered window finds the computer itself gone, the next call without identifiers now resolves the computer afresh, instead of answering that no window of the gone computer has been used yet. A call that finds only its window gone keeps the computer, as before.
- 22cfb09: Computer readings list a macOS menu bar's plain items on one line (`- AXMenuBarItem "Apple" [e3], "File" [e5], …`) instead of one line each. An item with a state, value or action of its own keeps its own line.
- a59ecc1: A macOS table no longer reads as three tables. macOS lists every cell again under each AXColumn, as new elements with the same role, label and bounds. A computer reading now lists such an element once, and a step that names it by role and name finds one element instead of an ambiguous pair. This holds in browserd's own lookup and in CUA's (fork pin 7e98e221e). Same-named elements at different places still count as separate elements.
- 392db50: Native CUA run_steps calls work again on macOS and Linux: their bundled tool definitions now include the `toggle_to` step field the pinned CUA worker publishes, so the worker's schema matches this release instead of every run_steps call being refused as a version mismatch. Windows runs the published driver, which has no such field, so its definitions are unchanged.

  The model's one native run_steps schema merges a step field only some platforms have into the step schema, instead of repeating the whole steps schema once per platform.

- 5c4cf54: Gmail search, thread and draft-list results now reach the model as compact mail cards (sender, recipients, date, subject, labels, attachment names and the start of the body, with `contentTruncated` when cut), sized to the current model's tool-output budget, so a 50-message full-content search is about 47 KB of model-visible text instead of a 3.5 MB result that had to spill to a file. `get_message` stays complete but drops the HTML body when a plain-text body exists, and replaces an HTML-only body that does not fit the budget with its readable text. Codemode and the spill file still receive the exact results. Local MCP bridges can supply such a model-only copy through the new optional `projectModelToolResult` hook. Cards keep a Reply-To that names another address than the sender. A spilled tool result that arrives before the turn's lazy sandbox has started now starts it and copies the file, so its receipt gives the shell path instead of `null`; the path is given only once the copy is really there.
- 627b2f1: Google Calendar can now be connected from the chat or the Capabilities page, like Gmail: each person connects their own calendar with the deployment's existing Google sign-in app, and the agent can list events in a time range, read one event, check free/busy times, and create, move or delete events. Changes ask first by default, guests are emailed only when asked, and every answer uses the calendar's own time zone. Operators enable it with `OPENGENI_GOOGLE_CALENDAR_ENABLED=true` after enabling the Google Calendar API and adding the `calendar.calendarlist.readonly`, `calendar.events` and `calendar.freebusy` scopes to their Google consent screen.
- ae5963e: `computer_open` and `browser_open` with a placement naming a Connected Machine reuse an earlier session there only while the chat is working on that machine. Before, they reused a session left on a machine the chat had moved away from, and the agent got "This Desktop belonged to a previous task placement and was retired. Open a new Desktop.", which a new open could not fix. Now the open goes straight to the message that says to move the chat to that machine first.
- 8bd2c99: macOS asks about fewer privacy permissions. The desktop window grants the microphone (dictation, voice chats and meeting recordings) but no longer the camera, refuses USB, serial, HID and Bluetooth devices, and turns off Web Bluetooth; the app's own local pages get no permissions. On a Connected Mac whose agent works from the home folder, code search skips Library, Music, Pictures, Movies and the Trash unless a path names them, and each of Desktop, Documents and Downloads until the owner has allowed the app to open it. Repository discovery does the same as a safeguard. The Connected Machine instructions tell the agent not to scan those folders unasked.
- e0f94c2: Record credential preparation, client publication and sandbox client readiness in startup timings. Overlap independent lazy post-provision prerequisites while awaiting all started work before failure or cleanup. Batch timing receipts without changing model input or credential authority.
- f9f0607: Event sources that need no setting up are ready to use. An MCP server the person is signed in to that offers events, a Gmail account they connected and "This workspace" are listed by `GET /v1/workspaces/:workspaceId/event-sources/ready` (`client.listReadyEventSources`) with a key such as `mcp-server:<serverId>`, `gmail:<connectionId>` or `workspace`. A trigger's `sourceId` can be that key: saving adds the person's own source behind it, or reuses the one they have. Agents see them under `readyToAdd` in `event_sources_list` and can set up an automation on one without anyone adding a source first. `AutomationsPanel` and the web app's form offer them in the source picker; `useEventSourceStandIns` takes `readySources`, and stand-in ids are now the ready keys.
- 48cb71a: Preserve run_on secret references through the tool gateway so the existing target-shell delivery path sends values only through per-command environment variables or private files, never inline command text. Restore secretfile support and single-pass escaping for one-off machine operations.

  Return the canonical gateway secret-error envelope and preserve its missing-secret or per-use approval cards at the run_on MCP boundary, with correct target attribution.

- a6f6c56: An agent that searches the web before answering now first writes one short sentence about what it will check, so the person sees text within a few seconds instead of only "Working" until every search has finished.
- a9809ee: A blocked "ask before each use" secret use now reaches the person through Opengeni itself instead of depending on the agent to relay a card. The resolver posts Opengeni's own approval card as a human-input request with the new `origin: "secret_use_approval"`, so it appears in the chat, the inbox, a phone notification (without an inline answer) and the Slack thread; an identical blocked use while the request is pending reuses it and never notifies again. The card outlives the turn that hit it. When the signed-in person answers, the grant or denial is recorded and the agent receives the new immediate `secret_use_approval_decided` update telling it to retry the call, or not to, which wakes an idle chat. `SessionHumanInputRequest` gains optional `origin`, `SessionSystemUpdateKind` gains `secret_use_approval_decided`, and `SecretReferenceError` carries `approval: { approvalId, asked }` instead of `approvalCard`; the `approval_required` tool output no longer includes a card and its hint says the person was asked. `request_human_input` refuses `secret-approval:` questions, and agent-relayed approval questions no longer carry authority. Migration 0961 (rolling) adds the request `origin` column and the new update kind, and keeps pending approval cards open in the inbox when a turn ends.
- f3d19a2: Vault items, or single fields of them, can be marked "ask me each time". Agents still see and reference a marked item, but a use that no approval covers stops before any value is read and fails with the new `approval_required` code, and Opengeni asks the person with its own card describing the blocked use (item and field, surface, tool and destination). Only the person the run acts for can answer it, and the answer becomes a grant: allow once, allow in this chat, allow for an hour across the person's chats in the workspace, or deny. The check runs in the shared resolver, so hosted and connected vaults and every surface behave the same. New routes `GET`/`PUT /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval` and `POST …/approval/grants/:grantId/revoke` (people only for changes), SDK methods `getItemApproval`, `setItemApproval` and `revokeItemGrant`, an "Ask before each use" section on the item page, and migration 0952 (rolling) adding the `secret_approval_rules` and `secret_use_approvals` tables. `SecretUseContext` gains optional `destination` and `lookupDestination`, and secret-use audit rows list the approvals a use relied on.
- 0383280: User messages can now carry the sender's IANA time zone (`timeZone`) on `user.message` events, steer requests, composer submits and the initial message of a new session. The server validates the name, freezes it with the accepted turn, and the agent sees the sender's local time first, for example `[Message sent Sunday 2026-10-25 09:08 Europe/Oslo (08:08 UTC) by Ada]`. Messages without a zone render exactly as before. The zone is not part of a message's idempotency identity, so a retry that names another zone (or none) replays the original message. Published Sites forward their viewer's zone the same way.

  The SDK client fills the zone automatically on a person's device (browser, desktop app, React Native) from `Intl.DateTimeFormat().resolvedOptions().timeZone` when the caller did not pass one. Server-side callers never attach their own zone. Pass `messageTimeZone: false` in the client options to opt out. When an older server rejects the field, the client retries the message once without it.

  Schedules an agent creates or edits without a `timeZone` now use the zone of the message that asked for them instead of UTC (or, in a turn no person's message started, the chat's latest message that had a zone); an edited schedule keeps its current zone, and UTC applies only when there is neither. The create and update receipts report the zone that was used (`facts.scheduleTimeZone`). Requests from people and schedules that name a zone are unchanged.

- 1a7c434: An answer the agent gives before waiting is now shown exactly as written. `wait_for_input` takes a `reply` argument that becomes the agent's message, and agents are told to use it whenever the turn answers someone. Before, Claude Opus 5.5 and Sonnet 5.5 returned an answer written just before the wait as a progress update, so people saw only a one-paragraph summary of it, without its images or tables.
- 7c02dbd: Windows computer use can type into and click the app it just opened. Before input, the Windows backend brings the target window to the front itself: it dismisses Start or Search if one of them holds the foreground, restores a minimized window, activates it while attached to the foreground thread, and as a last resort clicks the window's own title bar. Only when all of that fails does it refuse, naming the window that kept the front, and none of the action's input is sent. After keyboard input the foreground goes back to the window that had it, as CUA itself does. After a click the clicked window deliberately stays in front, unlike CUA, so a menu or popup the click opened is not closed. Nothing is given back to a dismissed Start or Search, the desktop or the taskbar. A Windows "window was not in front" error from CUA is reported as retryable with nothing sent only when CUA says no input was sent; after a click CUA already sent, it is an unknown outcome to check before acting again.

  The Windows CUA tool catalog is regenerated from the bundled CUA 0.37 driver, so the native `cua_*` tools no longer fail with "CUA tool schema differs from this release". Each generated catalog now records the CUA version it came from, and a test fails unless every catalog names the `@trycua/cua-driver` version browserd pins.

  `computer_open` accepts `includeScreenshot`, like `browser_open`: the result then also carries a still image of the screen with its frame id and pixel size. With several screens it captures the one the computer works in, else the focused one or the one showing the focused window, and it returns no image when the screen changed while it was captured.

  A rejected computer session request body now names the first rejected field, for example `invalid request body: expectedFrameId: pointer action frameId must match expectedFrameId`.

- Updated dependencies [c8ddf55]
- Updated dependencies [e0b3ccf]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [c5974ea]
- Updated dependencies [15b4701]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [eb30cb4]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [cccd692]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [bbc8f6d]
- Updated dependencies [dca33ef]
- Updated dependencies [392db50]
- Updated dependencies [3b9f0e5]
- Updated dependencies [dcbe25d]
- Updated dependencies [31bca3c]
- Updated dependencies [1d5bc4e]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [fb90446]
- Updated dependencies [5c4cf54]
- Updated dependencies [0826dfd]
- Updated dependencies [627b2f1]
- Updated dependencies [bd57ea7]
- Updated dependencies [c307566]
- Updated dependencies [a97c71b]
- Updated dependencies [8bd2c99]
- Updated dependencies [406d1b9]
- Updated dependencies [2c34440]
- Updated dependencies [c992791]
- Updated dependencies [87d1b8a]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [68b195d]
- Updated dependencies [f9f0607]
- Updated dependencies [75348a5]
- Updated dependencies [cc319f3]
- Updated dependencies [314522c]
- Updated dependencies [3b1d8c1]
- Updated dependencies [ee4df07]
- Updated dependencies [3c486ea]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [b7a14bd]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [1534f12]
- Updated dependencies [286058a]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/observability@5.3.0
  - @opengeni/config@5.3.0
  - @opengeni/sdk@5.3.0
  - @opengeni/network@5.3.0
  - @opengeni/vaults@5.3.0
  - @opengeni/capabilities@5.3.0
  - @opengeni/codemode@5.3.0
  - @opengeni/codex@5.3.0
  - @opengeni/interaction@5.3.0
  - @opengeni/tool-gateway@5.3.0
  - @opengeni/xai-subscription@5.3.0
  - @opengeni/agent-proto@5.3.0
  - @opengeni/decisions@5.3.0

## 5.2.1

### Patch Changes

- Updated dependencies [e1126c2]
- Updated dependencies [fb72b9d]
- Updated dependencies [2d6484c]
  - @opengeni/codex@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/sdk@5.2.0
  - @opengeni/config@5.2.0
  - @opengeni/capabilities@5.2.0
  - @opengeni/codemode@5.2.0
  - @opengeni/interaction@5.2.0
  - @opengeni/observability@5.2.0
  - @opengeni/tool-gateway@5.2.0
  - @opengeni/vaults@5.2.0
  - @opengeni/agent-proto@5.2.0
  - @opengeni/decisions@5.2.0
  - @opengeni/network@5.2.0
  - @opengeni/xai-subscription@5.2.0

## 5.1.2

### Patch Changes

- 442354f: A `computer_act` batch on macOS and in Linux sandboxes can now cross a page or form change. A later action whose role, label or text locator names an element the batch's observation does not show yet is sent to CUA by role and name; CUA finds it when that step runs, after waiting up to 10 seconds for it to appear and enable. Element-targeted actions after it are found by name too (an exact name for a ref), since CUA's lookup retires the observation's tokens. CUA is pinned to a revision whose lookups and checks accept `exact`. The tool description tells agents to do each record of a repeated procedure in one batch.
- Updated dependencies [5d377a7]
  - @opengeni/sdk@5.1.0
  - @opengeni/codemode@5.1.0
  - @opengeni/agent-proto@5.1.0
  - @opengeni/capabilities@5.1.0
  - @opengeni/codex@5.1.0
  - @opengeni/config@5.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/decisions@5.1.0
  - @opengeni/interaction@5.1.0
  - @opengeni/network@5.1.0
  - @opengeni/observability@5.1.0
  - @opengeni/tool-gateway@5.1.0
  - @opengeni/vaults@5.1.0
  - @opengeni/xai-subscription@5.1.0

## 5.0.2

### Patch Changes

- b331283: Connected ChatGPT apps (Outlook, SharePoint and the other Codex apps) are available in chats again. ChatGPT's apps server answers the newer protocol probe but returns tool lists in the older format, so every list was rejected and turns silently ran without those apps. Opengeni now connects to it with the older handshake, as it does for its own servers.
- 960ae8d: `excel_run` is no longer loaded up front in every chat. Agents in chats with no workbook read "here" as an open workbook and probed Excel; in the Excel add-in, each message names the tool, so the agent loads it by exact name.
- Updated dependencies [ca3f931]
- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [171cdb7]
- Updated dependencies [3083c1e]
- Updated dependencies [6d29c01]
- Updated dependencies [f975174]
- Updated dependencies [4afe92f]
- Updated dependencies [217ed52]
  - @opengeni/sdk@5.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/codemode@5.0.0
  - @opengeni/capabilities@5.0.0
  - @opengeni/codex@5.0.0
  - @opengeni/config@5.0.0
  - @opengeni/interaction@5.0.0
  - @opengeni/observability@5.0.0
  - @opengeni/tool-gateway@5.0.0
  - @opengeni/vaults@5.0.0
  - @opengeni/agent-proto@5.0.0
  - @opengeni/decisions@5.0.0
  - @opengeni/network@5.0.0
  - @opengeni/xai-subscription@5.0.0

## 4.8.0

### Patch Changes

- 85fb89e: Live views of a Connected Machine (browser, desktop, terminal) work when the machine is connected in a different workspace than the chat using it. The relay viewer token used to carry the chat's workspace, so the relay refused it with "viewer token workspace does not match the channel key". The token now names the machine's relay channel (its workspace, machine and stream), and the relay only accepts it for that exact stream.
- Updated dependencies [3089aaf]
- Updated dependencies [e2a641c]
- Updated dependencies [85fb89e]
  - @opengeni/sdk@4.8.0
  - @opengeni/contracts@4.8.0
  - @opengeni/codemode@4.8.0
  - @opengeni/capabilities@4.8.0
  - @opengeni/codex@4.8.0
  - @opengeni/config@4.8.0
  - @opengeni/interaction@4.8.0
  - @opengeni/observability@4.8.0
  - @opengeni/tool-gateway@4.8.0
  - @opengeni/vaults@4.8.0
  - @opengeni/agent-proto@4.8.0
  - @opengeni/decisions@4.8.0
  - @opengeni/network@4.8.0
  - @opengeni/xai-subscription@4.8.0

## 4.7.2

### Patch Changes

- c6499fc: An agent asked to use the person's own Chrome without naming a profile now opens a connected profile on the computer the agent's session runs on, when there is one, instead of the most recently active profile on any computer. The opened profile and the other connected profiles now say which computer each is on, and mark the one the session runs on, so an agent can tell when it landed on another machine and pick a different profile. Discovering attached Chrome profiles shows the same. The attached-browser list gives each bridge's `sandboxId` and `machineName`.
- 9efd9b3: On Claude Opus 5.5 and Sonnet 5.5, a progress update is no longer shown or recorded as the agent's message or reply. Claude returns only a summary of it, which could claim things the agent never wrote. It now shows as a thought, and when a person's turn has no real reply before `wait_for_input`, the agent is asked to write one instead of the summary being used.
- a6a1dac: Once an agent uses the native `cua_*` computer tools in a session, `computer_act` and `computer_observe` stop reading elements themselves so the native element tokens stay valid. Their results used to say "The accessibility tree has no readable elements; use the screenshot", which sent agents to pixel clicks on windows full of controls. They now say the session reads elements with `interaction__cua_get_window_state` and to call it, and two such readings are no longer reported as "no element changed". Semantic snapshots carry this as `readByNativeTools: true`.
- 8301382: A sub-session's question can now be answered by the person or by the parent agent, and the first answer wins. The parent's `child_requires_action` notice now carries each question's id, kind, prompt and option ids and labels (never secret specs), so the parent can answer with `session_human_input_respond` without reading the sub-session's history. The notice now also wakes an idle parent that has no goal. An agent whose answer arrives after someone else's gets `outcome: "unchanged"` with `alreadyAnswered: true`, who answered, and a warning not to answer again; before, it got a success-looking `replayed` result. The `user.humanInputResponse` event records whether a person, API key, agent or the system answered. The agent instructions and the `request_human_input` and `session_human_input_respond` descriptions now say that a parent answers when it can from its task context, leaves questions only a person can answer (decisions, preferences, credentials, approvals) to the person, and never answers on the person's behalf. The conversation now says "Agent answered" instead of "You answered" when an agent gave the answer.
- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2
  - @opengeni/sdk@4.7.2
  - @opengeni/codemode@4.7.2
  - @opengeni/capabilities@4.7.2
  - @opengeni/codex@4.7.2
  - @opengeni/config@4.7.2
  - @opengeni/interaction@4.7.2
  - @opengeni/observability@4.7.2
  - @opengeni/tool-gateway@4.7.2
  - @opengeni/vaults@4.7.2
  - @opengeni/agent-proto@4.7.2
  - @opengeni/decisions@4.7.2
  - @opengeni/network@4.7.2
  - @opengeni/xai-subscription@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/agent-proto@4.7.1
- @opengeni/capabilities@4.7.1
- @opengeni/codemode@4.7.1
- @opengeni/codex@4.7.1
- @opengeni/config@4.7.1
- @opengeni/contracts@4.7.1
- @opengeni/decisions@4.7.1
- @opengeni/interaction@4.7.1
- @opengeni/network@4.7.1
- @opengeni/observability@4.7.1
- @opengeni/sdk@4.7.1
- @opengeni/tool-gateway@4.7.1
- @opengeni/vaults@4.7.1
- @opengeni/xai-subscription@4.7.1

## 4.7.0

### Minor Changes

- 31095f1: Add a single personal Google Drive MCP connection with reviewed file-management extensions and ordinary agent scheduling. Retire native Drive source-sync and publishing setup while preserving historical connections, imported documents and run history. Keep Drive MCP setup disabled by default until provider prerequisites and OAuth verification are complete.

### Patch Changes

- bf88717: Native CUA tools are easier to find and batch. Disclosing any `interaction__cua_*` tool now also discloses `interaction__cua_get_window_state` and `interaction__cua_run_steps`, so an agent that found `cua_click` can send a whole form as one batch instead of one call per field. Their descriptions say how the CUA tools they mention are named (`interaction__cua_<name>`, `interaction.cua.<name>` in Code Mode, plain names inside `run_steps` steps), and their Code Mode path moves from `computer.<name>` to `interaction.cua.<name>`. A computer observation whose accessibility tree has only hidden or unlabeled elements now says so instead of claiming the tree has no readable elements.
- 0e9e59e: Reuse the JSON already serialized for model-context inspector byte accounting when estimating its tokens. This avoids repeated schema and provider-body traversals without changing model requests, captured bodies, token estimates or persistence.
- Updated dependencies [31ef5b7]
- Updated dependencies [31095f1]
- Updated dependencies [7308de5]
  - @opengeni/config@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/capabilities@4.7.0
  - @opengeni/codemode@4.7.0
  - @opengeni/codex@4.7.0
  - @opengeni/interaction@4.7.0
  - @opengeni/observability@4.7.0
  - @opengeni/sdk@4.7.0
  - @opengeni/tool-gateway@4.7.0
  - @opengeni/vaults@4.7.0
  - @opengeni/agent-proto@4.7.0
  - @opengeni/decisions@4.7.0
  - @opengeni/network@4.7.0
  - @opengeni/xai-subscription@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [e7ca55f]
  - @opengeni/sdk@4.6.0
  - @opengeni/codemode@4.6.0
  - @opengeni/agent-proto@4.6.0
  - @opengeni/capabilities@4.6.0
  - @opengeni/codex@4.6.0
  - @opengeni/config@4.6.0
  - @opengeni/contracts@4.6.0
  - @opengeni/decisions@4.6.0
  - @opengeni/interaction@4.6.0
  - @opengeni/network@4.6.0
  - @opengeni/observability@4.6.0
  - @opengeni/tool-gateway@4.6.0
  - @opengeni/vaults@4.6.0
  - @opengeni/xai-subscription@4.6.0

## 4.5.0

### Minor Changes

- f838cb7: A deployment that ships its own branded build of the browser extension can now name and link it. Set `OPENGENI_BROWSER_EXTENSION_NAME` and `OPENGENI_BROWSER_EXTENSION_INSTALL_URL`. Agent tool descriptions, setup notes and errors, `/v1/config/client` (`browserExtension`), the machine card's Chrome step and the browser panel's install hint then use that name and install link. Without them, everything still says Opengeni Browser and links its Chrome Web Store page, unchanged.

### Patch Changes

- 6c7b552: Downloads now work in attached Chrome. A file that a tab Opengeni controls downloads appears in `browser_downloads` like a managed browser's download, and `browser_download_save` saves it into the session's workspace. Chrome still saves it in the person's own downloads folder, where it stays untouched; the session keeps a verified copy. The extension asks for Chrome's `downloads` permission so it can tell where Chrome saved a controlled tab's download (it looks up only completed downloads of that address since the download began). With an older extension, such a download is listed as failed with `download_location_unavailable`.
- 65fc9ab: `sandbox_file_publish` is on the first model request, like the other harness control tools, so a task that hands the person a file no longer spends a tool search to find it. Its description is also shorter (about 20% fewer characters) and names the session's workspace instead of a fixed /workspace path.
- Updated dependencies [6c7b552]
- Updated dependencies [f838cb7]
- Updated dependencies [e142b9e]
- Updated dependencies [debd64e]
- Updated dependencies [3e4426e]
- Updated dependencies [68c3907]
- Updated dependencies [e38f20d]
- Updated dependencies [e22eeca]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/codemode@4.5.0
  - @opengeni/config@4.5.0
  - @opengeni/contracts@4.5.0
  - @opengeni/sdk@4.5.0
  - @opengeni/interaction@4.5.0
  - @opengeni/capabilities@4.5.0
  - @opengeni/codex@4.5.0
  - @opengeni/observability@4.5.0
  - @opengeni/tool-gateway@4.5.0
  - @opengeni/vaults@4.5.0
  - @opengeni/agent-proto@4.5.0
  - @opengeni/decisions@4.5.0
  - @opengeni/network@4.5.0
  - @opengeni/xai-subscription@4.5.0

## 4.4.1

### Minor Changes

- e697879: Make Knowledge search eager for new configured sessions where search is already
  available, without changing existing sessions' saved tool selections. Reduce
  search schema overhead and default MCP searches to five results instead of 20.
  Model callers receive discovery cards with short snippets; use knowledge_get
  for full text, citation revision IDs and update versions. Codemode retains the
  complete result shape, HTTP list defaults are unchanged, and previously stored
  model results are never re-rendered. Existing explicitly eager search tools can
  incur a one-time schema-prefix cache miss after upgrade.

### Patch Changes

- d948555: Browser actions with a role, label, text, placeholder, test id or CSS locator now wait up to 10 seconds for their element to appear, and input actions wait while the element is disabled. One browser_act batch can therefore open a record, wait for its form and save it across page changes. browser_act's description tells agents to do a repeated procedure's later records as one batch each, or as a Code Mode loop.
- 11e56da: The computer targets note and the off-screen error now say what off screen means on macOS since minimized and hidden windows became readable: a window on another Space, such as a full-screen app. The note no longer points a browser from browser_open to linkedComputerSessionId, because its page windows are no longer listed.
- 7c8a57d: Avoid unused Skill preparation for turns with Skills disabled or no bundled Skills selected, reuse caller-scoped metadata within full-detail session MCP reads, and repair stranded reasoning runs in one pass. Existing tool selection, live authority checks, model inputs and recoverable tool-call pairing remain unchanged.
- 926e0b8: The Excel add-in now has its own Capabilities tile, "Microsoft Excel". The tile explains the add-in, shows the three setup steps and links to the deployment's install page. It uses the deployment's own add-in name and install URL (`OPENGENI_OFFICE_ADDIN_NAME`, `OPENGENI_OFFICE_ADDIN_INSTALL_URL`).

  Agents can find it with `capability_catalog_search` (excel, spreadsheet, xlsx) and post its install card with `capability_authorization_request` (`api:excel-addin`). The card reports ready when the person already has a workbook open with the add-in. `excel_run` and the spreadsheets Skill tell agents to offer the add-in when someone works on a spreadsheet and no workbook is connected. `excelAddin`, `excelAddinCatalogItem` and `EXCEL_ADDIN_CAPABILITY_ID` are exported from `@opengeni/core`.

- a9a54f4: When Modal loses the sandbox readiness check during startup, the failure now reads "lost its command-readiness probe" instead of the raw gRPC `FAILED_PRECONDITION: Failed to poll exec process: exec not found` reply. The original reply is kept on the error cause for diagnostics. Retry and recovery behaviour is unchanged.
- f1a619f: When an optional integration can't connect or list its tools because its connection was rejected with HTTP 401 or 403, tool search now says so and suggests signing it in again. Before, these rejections showed only as "code 401" without that suggestion, because the MCP client's HTTP transport reports the HTTP status as an error code. A JSON-RPC error code returned by the server is still shown as a code, even when it is a number like 403.
- 9979e45: When an optional integration (a connected MCP server) can't connect or list its tools during a turn, tool search and tool list results now name it with a short reason, such as "connected but could not list its tools (HTTP 401); its connection may need to be signed in again". Before, its tools simply vanished: a search found nothing, and the agent told the person it had no access instead of saying the integration was failing.
- 81e817c: Sandbox agents are no longer told to look for AGENTS.md files, so a task in a sandbox with no repository no longer spends its first step scanning for them.
- 2581842: Requested Word, Excel and PowerPoint files are made with fewer steps. The documents, spreadsheets and presentations Skills now say that managed sandboxes already include python-docx, openpyxl and python-pptx, so agents use them directly instead of checking first, and that document artifacts are not exported to DOCX or PDF, so agents no longer load artifact tools just to check.
- ea21aa0: Browser, computer and file work on a connected machine no longer fails while its agent updates itself. The agent now downloads and verifies the new release before it stops taking new work, so it refuses new requests only for the few seconds the swap takes instead of for the whole download. Requests refused during that window are retried patiently until the updated agent takes them, whatever their kind.
- a75f55e: A lost sandbox now recovers by itself on every managed backend, not only Modal. Docker, compute and the other hosted providers restore their latest verified checkpoint automatically, with the same "files may be older" warning Modal already gives. A session continues on an empty workspace only with proof that the lost sandbox is really gone: the compute control plane's own answer, a Docker workspace directory that the same daemon shows deleted, or a provider lifetime that has run out. A single transient or false "not found" (for example during host memory pressure) can therefore at most restore a checkpoint and never empties a workspace by itself. A failed rebuild after a loss keeps that loss on record instead of silently starting the session on an empty workspace, so the person who controls the chat can still choose Retry or an empty workspace without any database repair. `SandboxRecoverySelection.artifactId` is now nullable, because a portable checkpoint has no native artifact.
- 9850b5b: The documents and presentations Skills no longer say that managed sandboxes already include pandoc and LibreOffice. Only python-docx, python-pptx and openpyxl are preinstalled, so those are the only tools agents are told to use without checking first.
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [524ddde]
- Updated dependencies [b58a428]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [d295544]
- Updated dependencies [614c744]
- Updated dependencies [81a516c]
- Updated dependencies [60e031c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84c8b32]
- Updated dependencies [84b1a18]
- Updated dependencies [47dbfdf]
  - @opengeni/contracts@4.4.0
  - @opengeni/sdk@4.4.0
  - @opengeni/config@4.4.0
  - @opengeni/tool-gateway@4.4.0
  - @opengeni/capabilities@4.4.0
  - @opengeni/codemode@4.4.0
  - @opengeni/codex@4.4.0
  - @opengeni/interaction@4.4.0
  - @opengeni/observability@4.4.0
  - @opengeni/vaults@4.4.0
  - @opengeni/agent-proto@4.4.0
  - @opengeni/decisions@4.4.0
  - @opengeni/network@4.4.0
  - @opengeni/xai-subscription@4.4.0

## 4.3.1

### Minor Changes

- 49f2177: Agents can record a browser flow as a video. The new `browser_record` tool starts a recording of a managed or attached browser tab and stops it into an MP4 in the chat's workspace, with a log of when each action happened beside it, and publishes the MP4 so it plays in the chat. Frames are captured only when the page changes, so recording costs almost nothing while a page is still, and the video is encoded on the server, so browser hosts need no video encoder. The SDK adds `startBrowserRecording`, `getBrowserRecording` and `saveBrowserRecording`.
- 5e32e0f: Improve deferred tool discovery with field-aware retrieval, best-match-first schema
  loading and compact alternatives, an optional generic decision model for ambiguous
  queries, exact-name loading,
  and a paginated tool-group directory. Freeze disclosures in append-only history and
  keep the first-request tool block stable. Preserve native Responses search and direct
  function loading. Add retrieval and live generic discovery evaluations.

  Introduce a shared typed decision-model category for tool discovery and code search,
  with the existing Jev client and OpenAI/OpenRouter Decisions adapters. Use explicit
  deployment credentials, preserve legacy code-search configuration, and retain
  provider usage provenance without customer-credit debits. Code-search stats, usage
  events and metrics use decision rather than Jev names.

- 2acb52c: Add deployment-wide environment instructions that survive workspace and session persona overrides.

### Patch Changes

- 75101c9: Agents answer requested briefs, letters, plans and reports in chat, and create a document only when the person asks for a document or file (for example a DOCX or PDF), asks to edit an existing document, or the result is too long to read comfortably in chat. Before, "clearly meant to be kept or shared" let an agent turn a request like "write a one-page project brief" into a document: about 80 seconds and several document tool calls instead of a 15-second chat answer, with only a link left in the conversation.
- 3d83bfd: On Claude Opus 5.5 and Sonnet 5.5, a note the agent writes for the person right before a tool call now shows as a normal assistant message and counts as a visible reply. Before, it showed as a collapsed thought. These models request Claude's progress-update thinking display, and each update's signed block is replayed unchanged in its original position.
- d142e5b: A fresh managed box installs the Codemode client in one command. The worker publishes the release's client bundle once to object storage under its digest and hands the box a short-lived signed URL; the box checks its existing copy, otherwise downloads, verifies the digest and installs, all in one provider command. Before, the 1.15 MB bundle was staged through the provider file API in about eight sequential round trips on every new box. If the download fails for any reason, the box falls back to the old staging path, and Connected Machines are unchanged.
- f1fd83b: Attached files now arrive on sandbox backends that cannot mount object storage, such as the compute backend. Capability descriptors replace `nativeBucketMount: boolean` with `bucketMount: "native" | "in-container" | "none"`; a `"none"` backend always receives files as pre-signed downloads before the first model request, as Connected Machines already did.
- ed3a64c: On computers whose CUA driver supports it (macOS and Linux), a computer_act batch of semantic and keyboard actions now runs as one CUA operation checked against one observation, instead of one operation per action, which roughly halves the time of a long batch. Whether a computer session runs batches this way is fixed for the session's life, so every try of one batch, including tries on either side of an agent update, runs it the same way and never repeats its actions. CUA Driver is updated to 0.37.
- 659c01a: Computer targets now mark a macOS window that is off screen (minimized, hidden, or on another Space or display), which can be neither captured nor read, so an agent sees it in the listing instead of finding out from a failed read. When any listed window is off screen, the listing adds one fixed note that a browser from browser_open runs off screen and can be shown on the computer by opening it with linkedComputerSessionId.
- c8c2ca9: Attached files reach the sandbox faster. Each attached file used to download in its own sandbox command, one after another, and each command cost a full provider round trip even for a tiny file, so a turn with ten attachments waited about ten seconds before the model could start. Independent files now download up to six at a time. Downloads that write the same path still run in order, and any failures are reported in the same order and wording as before.
- d776a1f: Sandbox setup before the first command is shorter. The artifact runtime check and the managed Codemode client install used to run one after another with credential setup and the repository clone, and each costs at least one provider round trip (on a fresh Modal box the client install alone takes several). They depend on no other setup step, so they now run alongside the ordered steps. Ordered steps keep their order, setup still waits for everything it started, and a failure is reported for the earliest failing step in the same order as before.
- bf39d5e: Show ambiguous Connected Machine command outcomes as uncertain instead of successful, including when command details are hidden. Preserve the existing warning to inspect effects before retrying; command execution and retry behavior are unchanged.
- fda625e: Upgrade the Bun runtime, bundler, test runner and package-manager pins to 1.4.3,
  and use exact-pinned tsrs for CLI typechecks while retaining stable TypeScript
  for declaration emission and editor/tooling compatibility. Preserve strict
  protobuf partial-constructor checks under TypeScript 7.1 without changing the
  wire codec, and make existing source annotations compatible with the new checker.
  Regenerate the checked-in Site browser runtime with the pinned Bun bundler.
- c2cbeae: An idle sandbox now drains even when an API request (Files, Terminal, Browser and similar) died mid-operation and left its request open. Before, the holder reaper removed the dead request's holder but kept its request, and that request refused every capture of the box: Modal boxes ran until the provider deadline, and Docker boxes stayed draining forever. Docker drains also capture requests left by a crashed turn worker now: the drain removes the exact container before it reads the host workspace, so the capture is a point-in-time image, as Modal snapshots already are.
- d1de8b4: Honor explicit provider-dispatch catalog preparation even when all MCP servers
  are already connected. Keep eager schemas available before the first request,
  and join the same catalog completion fence before tool execution and cleanup.
  Use the shared transport's dispatch notification after admission and transport
  setup on both native subscription and generic model routes.
  Compile a tool's input and output validators together on its first call, before
  authorization or execution, instead of compiling every unused tool at startup.
  Malformed schemas now fail that tool's call rather than catalog preparation.
- ec0855c: Stop trusting the compromised emSign root certificates in every runtime Opengeni ships. In October 2026 the private keys of eight eMudhra intermediate CAs chaining to emSign roots became recoverable, so anyone on the network path could impersonate any HTTPS host to a client that still trusts those roots. Bun and Node trust a root list compiled into their executables regardless of the operating system store, and Bun 1.4.3 and Node 22.22.0 still include all four emSign roots. Image builds now rewrite those four certificates inside the shipped Bun and Node binaries (and verify the compiled browser controller and artifact materializer) so no chain can reach them, while every other root keeps working. The Rust agent and relay move to webpki-roots 1.0.10, and the sandbox and desktop images pin Python certifi 2026.10.19; both drop emSign ECC Root CA - G3, the root of the compromised intermediates.
- 46a2ef3: A computer or browser driver failure (`driver_failed`) now tells operators what failed. The controller sends the failing error class and function beside the unchanged error, and server logs record them with the driver message's code-written part, with window titles, page text, paths and free-text reasons redacted. The controller's own log line for a failed request is redacted the same way and now also covers known driver failures. What callers and agents are shown does not change.
- ffe09c2: An embedding product can give its agent a few of its own tools from the first request: `toolServer.eager` (and `eager` on a session's `mcpServers` entry or tool reference) now takes a list of tool names. Listed tools are visible from the start and stay visible; the server's other tools remain behind tool search.
- 8c58607: Without a placement, computer_open and browser_open reuse only a live session on the machine the chat is routed to now, so a chat that swapped machines no longer reattaches to a session left on the previous one.
- eeab39f: Keep accepted turns recovering while required first-party MCP setup cannot reach the internal API, instead of failing after five attempts during a deployment outage.
- 5934780: Remote MCP servers that answer the 2026-07-28 `server/discover` probe but send 2025-era results (no `resultType`) are reconnected over the 2025 handshake instead of losing every tool. This covers agent turns, connector tool permissions, capability probes and OAuth connection checks. A best-effort server's failed `tools/list` warning now names its structural cause (error class, SDK or numeric code, validation violation) without message text.
- 9eae8df: A Modal command whose output reads keep failing now reports that its output is unavailable instead of quietly looking like it is still running. After a failed read, the retry often had only a few milliseconds of the read's budget left, so it timed out before the provider could answer, and that timeout was treated as "no new output". Setup commands could then poll indefinitely without surfacing the outage. A retry now counts only when it actually returns output, end of output or the exit code.
- d3996f9: Share one Modal client per credential across sandbox creates and resumes, and cache the Modal app and image lookups, so creating a sandbox no longer pays a fresh auth handshake and three lookup round trips, and reattaching a warm sandbox no longer builds a new client.
- fa5347a: Use prefetched receiver-issued monotonic delivery tokens for Connected Machine reply recovery and streamed command deadlines, without an extra round trip on warm calls. Machine clock skew and corrections no longer reject valid control requests or poison replay admission. Expired and conflicting deliveries return prompt, non-retryable errors preserving uncertain prior outcomes. Mixed protocol versions retain conservative one-shot delivery.
- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- 9ff7e74: Retain long-running attempt-owned Connected Machine one-offs in the existing command ledger, returning a command ID after a bounded observation without imposing a process deadline or tying cancellation to HTTP lifetime. Preserve terminal result fields, Unix update handover, existing update diagnostics and the Windows exec_command shell default.
- 726c332: Repository setup on a fresh sandbox now takes one command. The clone program travels compressed inside the launcher, which installs it under its content hash and runs it in the same command; programs unique to one turn (Smart-Git broker routes) decode, run and remove themselves in one command too, and a successful run no longer pays a separate seed-cleanup round trip. Before, a fresh box probed for the program, then bootstrapped, uploaded 2 KiB chunks, decoded and launched again: seven sequential sandbox round trips. On a Modal box in the EU, cloning three small repositories on a new box went from about 2.8–3.3 s to about 2.0–2.2 s (six fewer round trips, about 0.9 s); the rest is the box finishing its boot and the clone itself. Boxes without gzip keep the staged path, and staged chunks are now 12 KiB instead of 2 KiB.
- b1a2e5b: Agents now edit a Word, Excel, PDF or PowerPoint file the user sends to be changed directly in the sandbox with ordinary tools (python-docx, openpyxl, pandoc, LibreOffice), check it and publish it, and make a newly requested file in such a format the same way unless the artifact export tool lists that format. Before, an agent asked for a Word or Excel file built a native artifact and then reported that export was unavailable, and a sent file the document importer could not read was returned unchanged.
- 4199cd5: A move to another machine that the running turn attempt cannot serve (another workspace root, or a home it cannot reach) now ends the attempt cleanly between tool batches, before the model is asked for its next step. Previously the next batch's first sandbox call failed the attempt, discarding that whole model response, including sibling calls that had already run. A sandbox call in the same batch as the move that is refused before it reaches any machine now returns a result saying it did not start, so every call in the batch has a certain outcome.
- 7851b64: Changing the sandbox image no longer strands sandboxes that were running during the upgrade. Docker checked that it still owned a running container by comparing it with the newly configured image, so after an image change every live container failed that check: chats could not save their sandbox state and the reaper could not drain the container, and every turn failed until the database was repaired by hand. OpenSandbox likewise refused to resume, save or delete a sandbox whose recorded image or pool differed from the new configuration. Both now verify an existing sandbox against the image (and ports or pool) it was created with; the new image applies to sandboxes created after the upgrade, including the replacement started when a live sandbox rotates to the new image.
- cc0d008: Keep the Modal sandbox leaf free of agent-loop imports when it reports that a stopped sandbox cannot be resumed.
- 72e00f6: Sandbox setup makes far fewer round trips. Run credentials used to take five sandbox commands per file plus six more, each a full provider round trip, so a session with several repositories spent tens of seconds writing credentials before its first command. A credential generation is now packed into as few commands as fit the provider's command-size limit, usually one, with the same atomic activation and verification. The shell wrapper that makes commands cancellable now carries each command once instead of three times, which is what kept those commands small. Modal command starts also reuse the sandbox's task id instead of asking Modal's control plane for it on every command.
- 72e032c: Sandbox setup step timing now covers fresh Modal boxes. Modal creates boxes through its lifecycle-aware create call, which the setup-operation metric did not wrap, so `opengeni_sandbox_setup_operation_duration_seconds` stayed empty for every newly created Modal sandbox. Every client method that returns a new session is now measured.
- b95784c: Support multiple personal Slack identities with exact-account reconnect, selected-workspace bot availability, and the same bot posting capabilities in scheduled and interactive work. Preserve existing schedule destinations as defaults without adding excluded tools.

  Keep role provisioning compatible with database schemas that predate selected-workspace bot access.

  Add workspace default machines for new chats and schedules that follow the workspace. Preserve accepted execution placement across retries and report unavailable machines without silently choosing another computer.

- 22e3585: A tool call that fails while it is being prepared for approval no longer ends the whole turn with "The session stopped unexpectedly". Before, an error in that step, such as Gmail rejecting a malformed message ID while loading the approval preview, a connector's argument check, or a temporary policy lookup failure, failed the turn and left the call marked as having an unknown outcome even though nothing ran. Now the call returns to the model as an ordinary tool error saying it was not run and nothing was changed, so the model can correct it and continue. Gmail's approval preview also leaves out a message it cannot read for a malformed ID, rate limit or outage instead of refusing the action; authentication and access refusals still stop the call.
- db09421: The web and artifact outbox dispatcher images trust Debian's current CA store, which distrusts the compromised emSign ECC Root CA - G3 and Comodo AAA Services roots, instead of their base image's older one.
- Updated dependencies [e907c46]
- Updated dependencies [49f2177]
- Updated dependencies [bb438b0]
- Updated dependencies [3d83bfd]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [5e32e0f]
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [bf39d5e]
- Updated dependencies [fda625e]
- Updated dependencies [d1de8b4]
- Updated dependencies [2acb52c]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [c236847]
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [fa5347a]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [427f2a5]
- Updated dependencies [724b529]
- Updated dependencies [2058cd3]
- Updated dependencies [3915617]
- Updated dependencies [908c0d3]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [017121f]
- Updated dependencies [b95784c]
- Updated dependencies [83a467d]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/observability@4.3.0
  - @opengeni/sdk@4.3.0
  - @opengeni/config@4.3.0
  - @opengeni/decisions@4.3.0
  - @opengeni/contracts@4.3.0
  - @opengeni/agent-proto@4.3.0
  - @opengeni/network@4.3.0
  - @opengeni/tool-gateway@4.3.0
  - @opengeni/codex@4.3.0
  - @opengeni/codemode@4.3.0
  - @opengeni/capabilities@4.3.0
  - @opengeni/interaction@4.3.0
  - @opengeni/vaults@4.3.0
  - @opengeni/xai-subscription@4.3.0

## 4.2.0

### Minor Changes

- 641e179: Add an opt-in `compute` sandbox backend for Opengeni compute. Each compute sandbox runs the Opengeni machine agent with no credential; its host carries the agent's traffic over one link to a new agent gateway in the API, so the sandbox gets the same session as a Connected Machine and a message to a sleeping sandbox wakes it. Opengeni creates the sandbox's enrollment itself (kind `sandbox`, bound to its sandbox group, never listed or attachable as a Connected Machine), treats the sandbox as a managed sandbox, and deletes it and revokes the enrollment when its group ends. Configure it with `OPENGENI_COMPUTE_API_URL`, `OPENGENI_COMPUTE_API_KEY`, `OPENGENI_COMPUTE_LINK_URL` and `OPENGENI_COMPUTE_IMAGE`; the default backend is unchanged.
- 641e179: A finished command's stored output is now released on its runner in one answered exchange, for foreground and background commands alike. The agent serves a new `OpRelease` request (advertised as `capabilities.op_release`): it drops the operation at once and confirms the release in its answer, so the release settles right where the output is stored, while the agent is live from the command, and nothing about the command is left for a later maintenance pass. When the storing process dies first, the agent's own operation inventory recovers the release, so maintenance never sends such an agent anything to release output. Every request Opengeni sends on its own behalf carries `Opengeni-No-Wake`, which a compute host answers itself instead of waking a sleeping sandbox; an unanswered one records nothing and is left to the agent's next inventory. The agent remembers every operation it has started for longer than Opengeni may resend a start for it, independent of output retention and across an in-place update, so a released operation never runs again. Connected Machine agents without the capability keep the existing final acknowledgement and later observation; a compute sandbox whose agent lacks it is refused as an image built with an older agent.

### Patch Changes

- 641e179: A command or file operation in flight when a Connected Machine's agent restarts,
  or when a compute sandbox's VM dies and boots fresh, now ends as soon as the new
  agent connection is live instead of retrying the old one for minutes. A command
  that may have started is handed to the session's command ledger with a stop
  request and reported with an unknown outcome, a read is read again from the new
  agent, and a request that never reached the old agent is sent to the new one
  with only the time it has left. A streaming command's timeout now also covers
  its start, so abandoned work no longer keeps a sandbox lease warm or blocks
  deleting the chat.
- 641e179: Stopping a background command on a Connected Machine or compute sandbox now sends
  the cancellation to the runner at once instead of waiting for the next maintenance
  pass, so the process ends within moments of Stop. Stop answers within its five-second
  budget; the reconciler still delivers the cancellation when that attempt fails, and
  the runner's pushed exit settles the command. A stop to a compute sandbox that no
  host currently serves wakes the sandbox, as any other request to it does.
- e189078: A JavaScript dialog (alert, confirm, prompt) that a browser action opens no longer leaves the call hanging or silent. The action returns at once with the dialog's type and text, even when no page view was requested; a batch stops at the dialog and says how many of its actions ran; and page reads, fenced batch steps and screenshots that the dialog blocks end immediately with the same guidance to answer it with `handle_dialog`, instead of waiting out their timeouts. This holds in managed browsers and in the user's own Chrome.
- 49b121d: Browser observations now show what form fields contain (text inputs, text areas, search boxes, number fields), as the page shows them on screen, so an agent can read a draft or a prefilled form and check what it typed without a screenshot or an extra read. Password fields stay redacted. Every secret value a browser or computer session typed from a secret reference is now remembered for that session and redacted from all its later observations, page reads, dialogs, clipboard reads and window titles, not only from the result of the action that typed it. Field values longer than 2,000 characters are clipped in the page outline with their full length noted; `browser_read` with `mode: "dom"` returns more.
- b02f045: List the observed tab once in browser_tabs results and browser resume notices; its outline already starts with the tab's line.
- aebb860: Browser tools now resume a browser that stopped between calls, the way browser_open already does. A browser is suspended while idle when its machine needs room for another one, and is lost when its controller restarts, for example after an agent update. Before, the agent's next browser_observe, browser_act or browser_tabs call failed with "BrowserSession is not active", and an agent that did not think to call browser_open again opened a fresh browser and lost its signed-in state.

  Now the call resumes the same browser from its saved working copy; concurrent calls share one resume. Reads of the current tab (observe, read, screenshot), listing tabs, and opening a tab the browser refused to open then run on the restored browser. Calls that name a tab from before the resume, actions, diagnostics, and a tab operation that already changed the browser do not run (again), because tab IDs changed and unsaved page input may be gone: they return a `browser_resumed` error with the restored tabs and the selected tab's outline, so the next call can continue directly. An action admitted before any result reported the resume never runs on the reloaded page. A failed resume returns its own reason, and any other refusal is unchanged.

- c27cffc: Make bulk browser work easy to script with Opengeni's own browsers. `navigate` takes an optional `waitUntil` (`load` or `network_idle`), and `viewport` defaults to desktop layout when `mobile` is omitted. `tab.navigate(url, { waitUntil })` passes it through in Code Mode. An explicit `load` wait now waits for the page's load event (images and other subresources finished), not just a parsed document. `ogtool call` and the native `codemode call` now write image blocks such as screenshots to files and print their paths instead of base64 pixels, and `--save-image <path>` saves the single image at an exact path. An existing `--save-image` path is refused before the call; a completed call whose image cannot be saved still prints its result with `imageSaveError` and exits with status 4. Expired temporary image directories are removed only when private and owned by the same user.
- 1830cf0: computer_act can run a batch of semantic and keyboard actions in one call: they run in order on the same window, each acting on the state the one before it left, stop at the first that does not complete, and return the window's state after the last. A known sequence, such as pressing a run of Calculator buttons or filling several known fields, now takes one tool call instead of one per step. Each action stays its own durable operation, so a retried call repeats the same operations instead of acting twice.
- a336e51: Keep session title generation independent of conversation handover. Steer and cancellation no longer wait for a title or cancel it; a durable metadata operation retains the accepted provider account, request custody, usage accounting and human-title precedence across recovery.
- 4c90154: Agents handle the person's own computers better. `sandboxes_list` describes the person's Connected Machines, so tool search finds it. Its description says to check the list before saying a computer cannot be reached, to use the only fitting machine without asking which, and to work on a machine by swapping to it, where staying afterwards is fine. Agents never mention internal terms, tool names or ids to the person. The `sandboxes_list` result carries a short notice: when no machine is connected, some are offline, or the computer the person means is not listed, it asks for one `capability_authorization_request` call for `api:connected-machine` instead of described setup steps. Opening the screen on a machine with no display now says this may not be the person's own computer and points to `sandboxes_list` and `sandbox_swap`, instead of leading the agent to tell the person their computer has no display. A `run_on` command that times out says it may be waiting on a dialog on the person's screen. Nothing tells agents to swap back any more: the wrong-machine message for computers and browsers only says to swap to the requested machine, and a swap to `session` on a deployment without a managed sandbox says to keep working on the current machine. `computer_open` says to swap to another machine to use its screen and to operate apps through the computer tools rather than `osascript`, which makes macOS ask for permission and hang.
- 523bac6: Clear a Connected Machine session's saved working directory when it is the filesystem root `/` or a Windows `System32` service launch directory left by older agents, so attachments, tool results and generated images work again in those chats. A filesystem or drive root, or anything inside the Windows directory, is never used as a working directory; the machine's reported root applies instead. The agent also moves out of the Windows system directory into the user's home, as it already did for a filesystem root.
- 47eeb80: Site and console chat turns now use the same native authority, tools and execution settings. Remove automatic Site-agent restrictions and forced member profiles; retain normal access checks, approvals and outside-workspace visitor identities. Existing saved member settings and accepted turns are not rewritten. Site authors can explicitly choose narrower ordinary chat settings.
- da09a6e: Recover pending Connected Machine requests immediately when the machine's control transport reconnects, preserving exact delivery identity and operation deadlines instead of waiting for a lost reply to time out.
- dfd0ce5: Release turn cleanup after a refused command when the exact runner confirms a terminal operation with no output frames. Preserve the original command error and retain cleanup custody when the runner's outcome is uncertain.
- Updated dependencies [c27cffc]
- Updated dependencies [641e179]
- Updated dependencies [8c38fe4]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
- Updated dependencies [641e179]
- Updated dependencies [641e179]
- Updated dependencies [25c316a]
  - @opengeni/codemode@4.2.0
  - @opengeni/contracts@4.2.0
  - @opengeni/config@4.2.0
  - @opengeni/sdk@4.2.0
  - @opengeni/agent-proto@4.2.0
  - @opengeni/observability@4.2.0
  - @opengeni/capabilities@4.2.0
  - @opengeni/codex@4.2.0
  - @opengeni/interaction@4.2.0
  - @opengeni/tool-gateway@4.2.0
  - @opengeni/vaults@4.2.0
  - @opengeni/network@4.2.0
  - @opengeni/xai-subscription@4.2.0

## 4.1.3

### Patch Changes

- 1e77fbc: browser_open now returns and observes the tab it opened. Before, it picked the first tab in the profile showing the requested URL, so on a person's own Chrome an older tab, or another session's tab on the same URL, could be handed to the agent. Parallel sessions then acted on one shared tab and failed.
- 3beb7bc: browser_open on a browser that was lost because its controller restarted, or because its resume expired, now resumes it through the browser resume route, as it already did for a suspended browser. The route continues the same browser and profile from its preserved working copy, or refuses with the reason, and never falls back to an older checkpoint. Before, browser_open returned the lost browser with no tabs and no way forward, so an agent could not continue its own browser after an agent update or restart.
- Updated dependencies [404e017]
  - @opengeni/sdk@4.1.2
  - @opengeni/codemode@4.1.2
  - @opengeni/agent-proto@4.1.2
  - @opengeni/capabilities@4.1.2
  - @opengeni/codex@4.1.2
  - @opengeni/config@4.1.2
  - @opengeni/contracts@4.1.2
  - @opengeni/interaction@4.1.2
  - @opengeni/network@4.1.2
  - @opengeni/observability@4.1.2
  - @opengeni/tool-gateway@4.1.2
  - @opengeni/vaults@4.1.2
  - @opengeni/xai-subscription@4.1.2

## 4.1.1

### Minor Changes

- 373f408: browser_act accepts `includeScreenshot: true` and then returns a still image of the tab after the action in the same call, so screenshot-driven flows no longer need a separate browser_screenshot call after every action. A failed capture keeps the action's receipt and says why the image is missing.

  An upload action also accepts `paths` of files in the session's workspace. The tool publishes each path the same way sandbox_file_publish does and uploads the resulting files, so a file the agent just wrote no longer needs a separate publish call (and a tool search to find it) before the upload. `workspaceFileIds` keep working unchanged.

- 6156fab: browser_open accepts `includeScreenshot: true` and then returns a still image of the opened tab in the same call, so visual tasks no longer need a separate browser_screenshot call right after opening the browser. A failed capture keeps the opened browser's result and says why the image is missing.

### Patch Changes

- afff3f9: Managed browsers on Linux machines no longer fail requests with ERR_NETWORK_CHANGED when containers, bridges or VPN interfaces come and go on the machine. Each managed Chromium now runs in its own network namespace bridged to the host by pasta, keeping the person's UID, host localhost servers, DNS and the DevTools endpoint working. Machines without pasta or user namespaces launch as before, and browser_open then adds one plain line saying page loads can fail when the machine's network changes.
- e6f56a1: Agents that can drive a browser or computer now always know that CAPTCHAs are theirs to solve. The rule moved from the secrets instructions, which only some sessions receive, into the `browser_open` and `computer_open` tool descriptions, which every session with those tools sees from its first request.
- cf899f4: Commands on the e2b sandbox backend now finish. E2B's terminal always runs an interactive bash, and the command was typed into it, so the shell went on running after the command ended: a tty command never reported its exit status, and every turn that waited for one hung until the sandbox timed out. Its whole wrapper script was also echoed back as output. The command is now staged in a file, and the one short line typed replaces that bash with a shell running the file, which runs the command as a job of its own and reports its status in the terminal. A tty command therefore ends when it does, with its status: also when it is interrupted with Ctrl-C (exit status 130), and also when it leaves a process running in the background, which keeps running and keeps E2B's terminal open. Its output no longer includes bash's prompt or the typed line.

  The backend also works with images whose workspace root is owned by root or lacks write permission. E2B runs commands as its default user, so in such an image every write to the workspace failed. Creating a sandbox now checks that the default user can write and enter the workspace root and, if not, hands it to that user as root with full access for them, then checks again as that user; if either step fails, creating the sandbox fails with the reason.

- cf899f4: The e2b sandbox backend now works and can point at any E2B-compatible API. The E2B SDK (2.56.0) is installed, and the API key, now with `OPENGENI_E2B_DOMAIN`, `OPENGENI_E2B_API_URL` and `OPENGENI_E2B_SANDBOX_URL`, is passed to it explicitly on every create and resume instead of relying on ambient `E2B_*` variables. Before, the key was checked but never reached the SDK, and the SDK itself was missing. The connection is kept out of saved session state.
- c602300: Fix large Connected Machine writes for machine-addressed operations, including run_on. Negotiate epoch-zero transactional upload support without inventing session epochs or replaying mutations. Older transactional agents receive a preflight 256 KiB limit and update guidance; nonzero session transfers remain compatible. Large machine-addressed transfers require the corresponding native agent release.
- e4e30b8: Reuse integrity verification for the exact immutable catalog snapshot produced by `createAttemptToolEnvironment`, reducing repeated turn-start parsing and hashing. The factory's catalog is now deeply frozen and detached from caller-owned schemas; callers constructing modified fixtures should clone it first. Deserialized catalogs and database reads retain full integrity checks. Catalog bytes, tool definitions and execution authority are unchanged.

  Allow an owning runtime to start deferred tool preparation at provider dispatch rather than during first-request setup. Earlier tool demand starts the same operation, while closing before either event releases resources without starting unused preparation. Existing embedded callers retain immediate background preparation by default.

- 89ac8a8: When an agent opens a browser or computer, the tools it can now use reach the model as an honest declaration instead of a made-up tool_search call. The declaration follows the step's results: an `additional_tools` item on Responses routes verified to accept it (the Codex subscription), a developer message with the definitions on every other Responses route, and a system message with the definitions on Claude and Chat Completions, or a machine-origin user message on Gemini routes, which move system messages. The tools can be called by name or through tool_invoke; on built-in OpenAI and Azure, which have no tool_invoke, the message asks the model to load them with tool_search. Claude and Chat no longer need the request-time pass that kept a step's results together, so it is removed. browser_act shows its locator and batch item once instead of three times, which cuts a browser declaration by about a third. Existing chats take one prompt-cache miss when they switch.
- 91dc10d: Carry producer-selected relay owner routes through stream descriptors so multi-replica terminal and frame streams connect without ingress affinity. Relays authenticate and proxy directly to the channel owner, preserving its replay and epoch fences; scoped terminals refresh the route after owner loss without restarting the shell.
- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- 3b980e6: A Steer now cuts the in-flight model answer within 200 ms even when the model transport ignores the abort signal or is stalled between events. Before, the handover waited until such a stream ended on its own, so a Steer could take as long as the rest of the answer. The cut-off answer is kept exactly as before.
- Updated dependencies [afff3f9]
- Updated dependencies [84688e2]
- Updated dependencies [04019de]
- Updated dependencies [cf899f4]
- Updated dependencies [c602300]
- Updated dependencies [e4e30b8]
- Updated dependencies [57e3a3e]
- Updated dependencies [91dc10d]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0
  - @opengeni/sdk@4.1.0
  - @opengeni/codex@4.1.0
  - @opengeni/config@4.1.0
  - @opengeni/agent-proto@4.1.0
  - @opengeni/codemode@4.1.0
  - @opengeni/capabilities@4.1.0
  - @opengeni/interaction@4.1.0
  - @opengeni/observability@4.1.0
  - @opengeni/tool-gateway@4.1.0
  - @opengeni/vaults@4.1.0
  - @opengeni/network@4.1.0
  - @opengeni/xai-subscription@4.1.0

## 4.0.4

### Patch Changes

- 35dcfa0: Use Azure's API-key header for configured API-key credentials on HTTP and Responses WebSocket connections, while preserving Entra bearer authentication and explicit header overrides. Treat a redirected WebSocket upgrade as a refusal and use the existing turn-scoped HTTP fallback without following credential-bearing redirects.
- 26b4c24: Lead the compact browser outline with what needs attention on dense pages. An opened menu, dialog, listbox or tooltip, live messages such as toasts, and the focused or acted-on element with its small enclosing group now come first, the page's own content next, and site navigation last; empty live regions are left out. The omitted-element note names the largest regions it left out. A role or text locator that matches several elements now picks the single one whose whole name is the requested text, and an ambiguous locator lists its candidates with refs. A covered target names the element on top of it, and a failed step in a batch says which step failed.
- a819a58: A browser that cannot start now says why. A machine without Chrome or Chromium reports that plainly as an unsupported placement, other launch failures carry the driver's own reason, and `browser_open` returns that reason as an error instead of a bare failed session.
- e428801: Completed browser downloads stay saveable after the browser is suspended. Suspension removes the browser's working directory, so before an explicit suspend or an automatic idle or deadline save, each completed download is now kept as a workspace file. Listing, reading and saving a download then work while the browser is suspended, after it resumes on a new controller, and after the task moves to another machine, which imports the file from storage. A download that cannot be kept is logged and never blocks the suspension.
- a8c5057: Claude response streams that go silent or end without `message_stop` now raise `AnthropicStreamInterruptedError` (code `anthropic_stream_interrupted`), so callers can tell a dropped connection from a protocol violation.
- 6e8ab51: Claude conversations no longer fail when history contains a tool call ID with characters Claude does not accept, such as the search step shown after opening a browser or computer.
- 88459ff: A Codex turn now opens its conversation's Responses WebSocket while the rest of the turn prepares, so the first model request no longer waits for the handshake (about half a second on a new connection). A request that arrives while that handshake is still in progress waits for it instead of opening a second connection, and the model SDK's own telemetry headers no longer split a conversation's connection.
- 3f21c12: Computer tools now give the model a compact text view instead of their full JSON. An observation lists one line per element it can read or act on (role, name, ref, value and meaningful states such as focused, disabled, collapsed or offscreen) and leaves out platform metadata, unlabeled containers and widgets that are not rendered. A Chromium window observed on Linux drops from about 85,000 characters to about 3,400. computer_open, computer_targets and computer_act use the same view, and the complete typed value stays in the structured result for Code Mode. computer_observe also reads the accessibility tree and the screenshot at the same time instead of one after the other.
- 575b127: computer_observe on an app target now returns its accessibility tree when the app has no screenshot, instead of failing the whole observation. Apps span several windows, so macOS and Linux adapters cannot photograph them; window and screen observations still fail clearly when their screenshot cannot be captured.
- 2f6b8bd: A desktop observation now says when the accessibility tree is partial. When CUA stops reading a window early (a slow or very large app runs out its time budget, or the element limit is reached), the semantic snapshot carries `incomplete` with the reason and how many found elements were not read, and the model's text view ends with a line saying the tree is partial and to use the screenshot for anything not listed. Before, a partial tree looked complete, so a model could conclude a visible control did not exist.
- 01b790e: Desktop screenshots from `computer_observe` and the native CUA tools are re-encoded from PNG to JPEG (quality 85, full chroma) once, before the model or screenshot retention sees them. Pixel dimensions are unchanged, so coordinates stay exact; a capture that would not get smaller stays PNG. This makes each retained desktop screenshot about three times smaller, so workspace screenshot storage lasts its full retention period.
- 9482fe0: Report observed command-scope cleanup of background child processes with an
  append-only result notice, preserving structured output and process containment.
- 2708a32: Settle Connected Machine background commands promptly from authenticated runner
  completion events after verified output capture, with retained notification replay
  across reconnects, independent liveness capacity, shared race-safe settlement,
  reconciliation as fallback and independently retryable output release. Delivery-only
  receipts stop redundant notifications without releasing output; failed collection
  retains reconciliation backoff rather than replaying on every notification.
- 09758fd: Claude and Chat Completions requests now keep a step's parallel tool results together when history holds other items between them (for example a browser or computer tool family disclosure after an entry call that was not the step's last). Such chats previously failed every turn with "Claude tool results are incomplete"; they now continue on their existing history.
- 2a81601: Computer use now runs on CUA Driver 0.36. On macOS, drags are delivered to background windows without bringing them forward, background typing reaches editor surfaces and multi-window apps, and background actions no longer raise Chrome or re-activate the user's app. The batch tool `run_actions` is replaced by upstream's `run_steps`, which adds targeting by role and name, per-step waits and checks, and a diff of what changed (`observe: {}`). The new `run_script` tool runs a short sandboxed script against the same computer session for flows that need loops or branches; it has no filesystem, network or process access.
- bd35473: A native computer tool call (list_windows, get_window_state, click and the other CUA tools) that the API refuses before dispatch, for example because the ComputerSession was retired when the agent moved to another machine, now returns that refusal as a tool error with its code and message. Before, a direct call reported it as a generic failure asking the model to try again, and a Code Mode call reported an operation of unknown outcome.
- 42f4213: Enable automatic prompt caching for OpenRouter Anthropic Chat models without changing earlier message or tool content, while preserving explicit caller cache controls. Preserve provider input-token details, including cache writes, through streamed and non-streamed Chat usage accounting.
- e278e4d: A file edit (`apply_patch`) now runs in model order relative to the other tool calls in the same model response. It starts after every earlier call has finished, and later calls start after it has finished; other calls still run concurrently. Previously a batch such as "edit a file, then `git add` it" ran both at once, so the command could run before the file existed.
- 79ec9fd: Let a machine owner move a running chat to their personal Connected Machine. Record the click as consent for the current logical turn, retain it across replacement attempts, and recheck ownership and access before each operation without exposing other personal machines or resources. Remove the obsolete busy-chat refusal.
- ddaebe9: Skip malformed or conflicting repository Skills with agent-visible index warnings instead of failing the entire turn. Keep valid repository Skills available and managed or explicitly selected Skill validation unchanged.
- a34aebb: Responses WebSocket requests continue the previous response on the same connection: when a request extends the last completed response exactly, it sends `previous_response_id` and only the new input items, and falls back to the full request otherwise or when the provider no longer holds that response. The transport now serves the OpenAI API (`/v1/responses`) and Azure OpenAI's v1 API (`/openai/v1/responses`) as well as the Codex subscription, with one connection per conversation (`OPENGENI_OPENAI_RESPONSES_WEBSOCKET_ENABLED`, default on). Other OpenAI-compatible hosts stay on HTTP. Each request's transport label and the model-request phase metrics say whether the input was full or incremental.

  Share lifecycle and failure policy in the network package. Use the JavaScript WebSocket implementation to release sent buffers, retain only continuation fingerprints, coalesce concurrent handshakes, and retire idle connections when credentials change. The existing durable model-step retry budget owns dropped responses; its final retry uses HTTP, with no additional retry budget or timer-based cooldown. HTTP remains selected through turn recovery and subsequent successful steps, but a new turn tries the socket again. Definitive continuation refusal settles and re-admits request custody before a full-input resend. Transport diagnostics distinguish first-request cache behavior and final-prefix startup overlap; no speculative model prewarm is sent.

- 6ab7b55: sandbox_file_publish now publishes files of any size object storage accepts in one upload (up to 5 GB), not only files under 25 MiB. Files up to 25 MiB are still read through the API. A larger file is hashed where it lives and uploaded by the sandbox or Connected Machine straight to a signed storage URL, so its bytes never pass through the API. The signed URL stays in a private file outside the workspace, and the file is checked against its digest before and after the upload, so a file that changes mid-upload is reported, not published. The resulting workspace File ID works for browser uploads like any other, so an agent can upload, for example, a 190 MB app bundle through a web form.
- 7b7b2b5: A recovering turn now honors its retry backoff: the deadline is stored on the turn and armed as a delayed wake, so the session's own wakes no longer cut it short and only new user input ends it early. A required MCP server that answers 503 (for example during a deployment) is waited out for up to ten minutes instead of using up the five quick retries.
- Updated dependencies [e7113e3]
- Updated dependencies [35dcfa0]
- Updated dependencies [9c0c567]
- Updated dependencies [26b4c24]
- Updated dependencies [a0c07e5]
- Updated dependencies [958d157]
- Updated dependencies [b4a3b7f]
- Updated dependencies [88459ff]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2708a32]
- Updated dependencies [08a7a88]
- Updated dependencies [2a81601]
- Updated dependencies [b1b51e2]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [6f005fa]
- Updated dependencies [b1c5753]
- Updated dependencies [79ec9fd]
- Updated dependencies [1d24639]
- Updated dependencies [7bac0d9]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
- Updated dependencies [0ce7609]
- Updated dependencies [5b10fc9]
- Updated dependencies [e2e75c0]
- Updated dependencies [24b346d]
- Updated dependencies [9ddadf6]
  - @opengeni/contracts@4.0.0
  - @opengeni/network@4.0.0
  - @opengeni/interaction@4.0.0
  - @opengeni/codemode@4.0.0
  - @opengeni/agent-proto@4.0.0
  - @opengeni/codex@4.0.0
  - @opengeni/sdk@4.0.0
  - @opengeni/observability@4.0.0
  - @opengeni/config@4.0.0
  - @opengeni/capabilities@4.0.0
  - @opengeni/tool-gateway@4.0.0
  - @opengeni/vaults@4.0.0
  - @opengeni/xai-subscription@4.0.0

## 3.4.0

### Minor Changes

- ceaf911: Browsers: a browser whose working directory was copied or restored (for example after a machine's disk was replaced) can now be continued from that copy instead of staying unavailable. `inspectBrowserSessionWorkingCopy` reports why the copy is refused and, when it can be adopted, the exact digest of its bytes; `adoptBrowserSessionWorkingCopy` adopts exactly those bytes under the browser's existing control authority, and `getBrowserSessionWorkingCopyAdoption` reports an adoption's recorded outcome, without changing it, when a reply was lost; retrying the same adoption settles one that stopped part way and never repeats a step. How recent the copy is stays explicitly unknown. Only controller-owned derived entries are left out of the copy, and inspection lists them. An adopted copy is never replaced by an older checkpoint afterwards, the directory it replaced is kept, and every step is journaled so a crash at any point is finished or reported, never guessed. Supported on Linux machines only for now. When a preserved browser is refused, its error now says why and what to do next.

### Patch Changes

- e5a48d2: Browser tool calls are much shorter. `browser_act`, `browser_observe`, `browser_read`, `browser_screenshot`, `browser_debug` and `browser_tabs` may omit `browserSessionId` and `targetId` to keep working in the browser and tab the agent used last (after a fresh start, this session's most recently used live browser and its selected tab), and a locator may be an element ref given as a bare string (`"locator":"e1a2b3c4d"`). A typical click drops from about 59 to 17 output tokens, and output tokens dominate a browser step's model latency. When no browser is open or the tab is ambiguous, the tool says what to pass instead of guessing.
- a544972: Browser tool results now reach the model as a compact page outline instead of JSON: one line per element (`role "name" [ref] value states`), indented by nesting, with refs on controls and actionable elements and omitted on text and layout lines. Noise states are dropped. `browser_open`, `browser_tabs`, `browser_observe`, `browser_act` and accessibility `browser_read` use it; `structuredContent` keeps the complete typed value for Code Mode, the API and the UI. Element refs are shorter (`e`/`a` plus 8 hex digits, with the full digest on a collision within a snapshot). Together this roughly halves the tokens of browser tool output.
- 0ed367a: Browser and computer tasks start without a tool search. `browser_open` and `computer_open` are visible from the first request, and opening one shows the rest of its tools (observe, act, screenshot, tabs) right after the open result, frozen so later requests reproduce the same prefix. Tagged-union summaries also list a tag once when several variants share it.
- fbb2765: Browser and computer tool definitions are about four times smaller for the model. Each tagged union, such as a browser action and its locator, is now shown once as a single object with one line listing the fields each variant takes, instead of repeating the locator in every action. Limits that only matter for validation are left out of what the model sees; the tools still enforce them. When arguments are invalid, the error now names the exact field, such as `action.locator.role: expected string`, instead of only saying the arguments are invalid.
- 462fa87: Connected-app tools no longer start with an account line when the turn has only one account for that app. The line ("Account: … Use only this account …") was added to every tool of every connected account, which repeated the same text across hundreds of tools and gave the model nothing to choose between. It now appears only when the same app has several accounts in the turn, where it tells them apart.
- ad17c9e: An invalid human-handoff request no longer fails the agent's turn. The handoff tool pauses for a person before it runs, and its arguments were only checked after that pause, so a request with a wrong value type (for example a number sent as a string) stopped the whole turn with a raw validation error. The arguments are now checked before the pause, like the human-input question tool, and the model gets a tool result naming the fields to correct, with nothing requested.
- 8053c9b: A Connected Machine that stops answering in the middle of a command now fails only that command. Previously the turn could not finish: it kept trying to cancel the command on the unreachable machine until the worker's quiescence watchdog drained the whole worker, ending the turn and every other turn on it. The command is now recorded in the session's command ledger with a stop request, the turn finishes normally, and the reconciler stops or settles the command when the machine returns or its runner is retired. The error the model sees is unchanged, and the later stop adds no model input. If the ledger cannot record the command, the turn keeps ownership as before.
- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [42caae1]
- Updated dependencies [2f370c3]
- Updated dependencies [60191f6]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/sdk@3.4.0
  - @opengeni/codex@3.4.0
  - @opengeni/config@3.4.0
  - @opengeni/capabilities@3.4.0
  - @opengeni/codemode@3.4.0
  - @opengeni/interaction@3.4.0
  - @opengeni/observability@3.4.0
  - @opengeni/tool-gateway@3.4.0
  - @opengeni/vaults@3.4.0
  - @opengeni/agent-proto@3.4.0
  - @opengeni/network@3.4.0
  - @opengeni/xai-subscription@3.4.0

## 3.3.0

### Patch Changes

- 190a322: Browser and computer actions on Connected Machines and attached Chrome are faster. The agent now forwards each controller request itself over loopback, instead of starting a shell, curl and base64 for every click, screenshot or state check. Large responses such as screenshots are read back in pieces, so they stay within the message size limit. Older agents that do not advertise this keep using the previous path.
- 38ac98e: Run Site AI privately per viewer through native sessions, with optional headless
  inline results and app-defined prompts. Keep app work out of ordinary workspace
  discovery, preserve native permissions and accounting, and expose private-safe
  per-Site AI costs and separate platform metrics in Insights. Usage retains limits.
- Updated dependencies [190a322]
- Updated dependencies [38ac98e]
  - @opengeni/agent-proto@3.3.0
  - @opengeni/sdk@3.3.0
  - @opengeni/contracts@3.3.0
  - @opengeni/codemode@3.3.0
  - @opengeni/capabilities@3.3.0
  - @opengeni/codex@3.3.0
  - @opengeni/config@3.3.0
  - @opengeni/interaction@3.3.0
  - @opengeni/observability@3.3.0
  - @opengeni/tool-gateway@3.3.0
  - @opengeni/vaults@3.3.0
  - @opengeni/network@3.3.0
  - @opengeni/xai-subscription@3.3.0

## 3.2.2

### Patch Changes

- d5858bb: Give new Sites readable typography defaults in the central bundled authoring Skill, including responsive text scaling checks, without overriding existing Sites or deliberate user designs.
- Updated dependencies [7e50b4a]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
  - @opengeni/config@3.2.0
  - @opengeni/vaults@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/sdk@3.2.0
  - @opengeni/capabilities@3.2.0
  - @opengeni/codemode@3.2.0
  - @opengeni/codex@3.2.0
  - @opengeni/interaction@3.2.0
  - @opengeni/observability@3.2.0
  - @opengeni/tool-gateway@3.2.0
  - @opengeni/agent-proto@3.2.0
  - @opengeni/network@3.2.0
  - @opengeni/xai-subscription@3.2.0

## 3.1.2

### Minor Changes

- 1e67711: An MCP server can recommend Ask for a tool with `_meta: { "opengeni/recommendedPermission": "ask" }` in `tools/list` (`MCP_TOOL_RECOMMENDED_PERMISSION_META_KEY`). It applies on model and Codemode calls from the next attempt of every session, and only when the workspace has saved no choice for the tool. A tool asks when either this or the session's `requireApproval` says so. Connector permission settings show the same recommendation.

### Patch Changes

- 0bdb953: Photo-heavy chats no longer compact over and over. After compaction only the newest user message that has attachments keeps its images inline; photos of older retained messages move to the dated attachment catalog, where the agent can reopen them, and those messages are charged only for their text. Newly sent photos are shown to every model at most 2000 px on the longest side (the file itself stays full resolution, and the receipt says so); photos sent before this change keep their original projection, so requests already sent are unchanged. The local image token estimate now prices images by the patches they cover at the sent resolution, so a full-resolution phone photo counts as about 15k tokens instead of 765.
- Updated dependencies [17d61c6]
- Updated dependencies [74a259d]
- Updated dependencies [0b164a9]
- Updated dependencies [99d545d]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0
  - @opengeni/sdk@3.1.0
  - @opengeni/observability@3.1.0
  - @opengeni/codemode@3.1.0
  - @opengeni/capabilities@3.1.0
  - @opengeni/codex@3.1.0
  - @opengeni/config@3.1.0
  - @opengeni/interaction@3.1.0
  - @opengeni/tool-gateway@3.1.0
  - @opengeni/vaults@3.1.0
  - @opengeni/agent-proto@3.1.0
  - @opengeni/network@3.1.0
  - @opengeni/xai-subscription@3.1.0

## 3.0.0

### Minor Changes

- db3efc5: Sites can now be published to the web. A Site's owner or a workspace admin can give it its own address under the deployment's Sites domain (for example `team-crm-4k9x.opengeni.site`) and choose who can open it: workspace members, invited people who sign in with their email, or anyone, with anonymous visitors as guests. Published Sites keep their Site Data and embedded agent, but their direct tool calls return 403 (tools need a person's session in the console), and only a workspace admin can give the embedded agent workspace tools (guests get them only with `agent.guestTools`). Site code reads the viewer with `site.viewer` and starts sign-in with `site.auth.signIn()`, and no Opengeni credential reaches the Site. Collections gain a guest rule (`none`, `read`, `append`, `own`). Embedded agent use is paid by the organization under a limit profile (free, credits, unlimited or custom) per workspace and per Site. Visitors can report a Site, and managers can take it down and restore it. Breaking: Site HTTP is limited to an explicit operation allowlist (`SITE_OPERATIONS`) in every host, so a console Site that called other API routes through the bridge is now refused; an agent started from a Site page may send workspace API writes only to its tools, its conversations, files and content, and other writes return 403. The SDK adds `getSitePublication`, `updateSitePublication`, `unpublishSite`, `checkSiteHostname`, `takeDownSite`, `restoreSite`, `listSiteAbuseReports`, `updateSiteAbuseReport`, `getSiteLimitProfile`, `updateSiteLimitProfile` and `authorizeSiteViewer`; `ArtifactSandbox` and `SiteView` accept a `viewer`; agents get `site_publication_get`, `site_publication_update` and `site_hostname_check`. Publishing is off until `OPENGENI_SITES_DOMAIN` is set.
- 957f6ee: Sites can have their own SQL database. Where a deployment turns on Cloudflare storage (`OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED`, `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` and the gateway secret), a Site's owner can enable a per-Site SQLite database, one Durable Object per Site in the Sites gateway, next to Site Data. Agents define schema migrations and named queries with the new `site_sql_*` tools (`site_sql_inspect`, `site_sql_enable`, `site_sql_migrate`, `site_sql_define_query`, `site_sql_query`, `site_sql_run`, `site_sql_execute`, `site_sql_export`, `site_sql_import`, `site_sql_reset`), and Site code runs those queries with `site.sql.run(name, params)` from `@opengeni/sdk/site`. Sites never send SQL; each query has an audience (`everyone`, `signed_in` or `managers`), and `:viewer` is bound from the verified viewer. Statements are checked against an allowlist (one statement per named query; no ATTACH, VACUUM, extensions or PRAGMA writes; no recursion in named queries; no reserved `_cf_`/`_og_` names, even as string literals; schema changes only through migrations), results are bounded, unique and primary-key violations return `conflict`, and rows read, rows written and storage are metered in `usage_only` mode under the Site's limit profile (`OPENGENI_SITES_SQL_*` settings). Data can always be exported as SQL, CSV or JSON, in pieces with a cursor for large databases (`exportSiteSql` takes `cursor` and `maxBytes` and returns `nextCursor`); export, inspect and dropping a database keep working after the flag is turned off while the gateway stays configured. `signed_in` queries need a viewer signed in as a person, guests' write queries count against the Site's guest write limit, and only Site page calls count toward the monthly caps. An agent started from a Site page gets the page's reach: it cannot manage Site SQL and `site_sql_run` runs only the named queries the page itself could run. Postgres keeps the settings, migrations and queries in new FORCE-RLS `site_sql_*` tables so a database can be rebuilt. The SDK client adds `getSiteSql`, `updateSiteSqlSettings`, `migrateSiteSql`, `defineSiteSqlQuery`, `deleteSiteSqlQuery`, `runSiteSqlQuery`, `querySiteSql`, `executeSiteSql`, `inspectSiteSql`, `exportSiteSql`, `importSiteSql` and `resetSiteSql`. Without the settings nothing changes.
- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

- d367818: Agents using a personal Slack connection can now read files people share in Slack. A new `slack_download_file` tool fetches one file by its ID and saves it into the agent's workspace like an attachment, so PDFs, images and documents can be opened with the agent's usual tools. The Slack connection now asks for `files:read`; the tool appears only for connections that granted it, so existing connections are unchanged until they reconnect. The user token is sent only to Slack's private file host, Slack's sign-in page is reported as missing access rather than saved, and file bytes and private URLs never appear in tool results.

### Patch Changes

- a1d31ec: Agent-facing account-picking descriptions and the bundled help reference now say Primary first instead of Primary only, and describe Spread as sharing new chats evenly across accounts that can serve them rather than picking the account with the most usage left.
- b0f5351: Resuming a browser whose earlier resume timed out no longer gets stuck. Before, the resume first tried to end that interrupted attempt, and when the machine still held the attempt's working copy it refused in order to protect it, so the browser could neither be continued nor resumed.

  Now, when the attempt's browser launch completed (still running, or launched and then the machine restarted), the resume asks the machine to re-adopt that exact attempt from its own profile directory, on the same machine instance and under the same controller generation, and marks the browser active again under the same record and history. Nothing is restored over the working copy and nothing is discarded.

  When the launch never recorded completion (for example the machine went down mid-launch), the attempt can't be adopted. If a complete process scan proves no browser is running its profile (Linux), the machine moves the attempt's whole session directory aside intact, under `set-aside/<browser>/<generation>` in its browser state directory, and the browser resumes from its saved checkpoint under the same record. A launch that completed, or whose profile may still be in use (including any platform without that proof), keeps refusing and stays preserved. Machines on agents without this option keep their original refusal.

  Set-aside directories are kept until an operator removes them; nothing deletes or restores them automatically, because they can hold a private signed-in profile.

- 501bb83: Stop presenting old attachments as if they came with the latest message after context compaction. Compaction used to add the files of summarized messages as an undated user message right after the latest request, so an agent could read a days-old image as something the person had just sent. New catalogs are a platform record placed before the retained messages, state that they are not user input, and list each file's upload time, frozen when the catalog is created. Catalogs created before this change replay exactly as before, so text already sent to a model is unchanged.
- d7da8e4: An idle sandbox drain no longer piles up workspace captures. When a capture outlives the drain snapshot budget, a retry in the same worker now waits for it instead of starting another full read and temporary spool of the same box. The slow capture still publishes late and the box then drains. Host-backed captures also stop promptly when aborted during the archive re-read and verification passes.
- aa5b7d8: Only a person's explicit end discards a browser whose controller lost it. Previously any end that removed state did, including the cleanup a failed or expired resume runs, so resuming such a browser could silently throw away its preserved working copy and restart from an older checkpoint. Now that cleanup keeps refusing and preserving it, as before. The end action first asks for a normal end and, only when the machine reports the browser's runtime preserved, asks again with an explicit discard. Machines on agents without the discard option keep their original refusal.
- 664368a: Browser and computer session list requests accept optional `associatedSessionId` and `includeTerminal` filters, applied in the database. Agent `browser_open`, `computer_open` and `interaction_discover` request only live sessions tied to their own chat instead of the whole workspace history, so opening a browser no longer slows down as a workspace accumulates sessions.
- f7abc0b: Images returned by any tool, such as an integration's capture tool, are now kept the same way as viewed images and screenshots: stored once in object storage with a compact reference in session history, instead of base64 inside each history row. The timeline shows them as images, and the model receives the same image bytes, in the same form, as before. Each image in a result is stored separately, and an image that cannot be stored stays inline exactly as today. Only new tool results change; existing history is untouched. Stored tool images follow the existing screenshot retention period and workspace quota.
- Updated dependencies [9a15dda]
- Updated dependencies [501bb83]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/sdk@3.0.0
  - @opengeni/contracts@3.0.0
  - @opengeni/config@3.0.0
  - @opengeni/codemode@3.0.0
  - @opengeni/capabilities@3.0.0
  - @opengeni/codex@3.0.0
  - @opengeni/interaction@3.0.0
  - @opengeni/observability@3.0.0
  - @opengeni/tool-gateway@3.0.0
  - @opengeni/vaults@3.0.0
  - @opengeni/agent-proto@3.0.0
  - @opengeni/network@3.0.0
  - @opengeni/xai-subscription@3.0.0

## 2.0.1

### Patch Changes

- Updated dependencies [2ea5f7b]
- Updated dependencies [e8d18da]
  - @opengeni/contracts@2.0.1
  - @opengeni/sdk@2.0.1
  - @opengeni/capabilities@2.0.1
  - @opengeni/codemode@2.0.1
  - @opengeni/codex@2.0.1
  - @opengeni/config@2.0.1
  - @opengeni/interaction@2.0.1
  - @opengeni/observability@2.0.1
  - @opengeni/tool-gateway@2.0.1
  - @opengeni/vaults@2.0.1
  - @opengeni/agent-proto@2.0.1
  - @opengeni/network@2.0.1
  - @opengeni/xai-subscription@2.0.1

## 2.0.0

### Minor Changes

- 71c42bf: Configured agents are no longer told to call first-party tools that their attempt cannot reach. `BuildAgentOptions.agentPromptToolAvailability` (derived with `deriveAgentPromptToolAvailability` from the accepted first-party selection and permission ceiling) removes only instruction clauses that name a tool proven absent; deferred, external and unknown tools keep their guidance, and omitting it keeps today's bytes. `@opengeni/contracts` now exports the first-party tool registration table (`FIRST_PARTY_TOOL_AUTHORIZATION`, `permissionsRequiredByFirstPartyTools`) previously private to the API.
- fe9bbb4: Secret references follow one rule in every tool call: a reference resolves where it is written, including Opengeni's own tools such as admin actions, messages, schedules and goals, and an escaped reference passes on unresolved for later work. Interaction tools (resolved by the API at dispatch) and the secret tools, whose arguments name references, keep their arguments unchanged. The agent instructions and the secrets skill describe the escape for handing a reference on.

### Patch Changes

- 12bcb8e: Keep authorized first-party harness control tools (goal lifecycle, `command_read`, `command_wait`, `wait_for_input`) visible from the first request on every progressive-disclosure transport, so the model no longer spends a `tool_search` round trip to find them. Other first-party tools stay deferred and a disabled family stays absent.
- 14a9340: A person's question asked while the agent is working or waiting always gets a visible answer. `wait_for_input` is refused (as a tool error, at most twice per turn attempt; a resumed or retried attempt starts again, and the check fails open if it cannot decide) when the turn answers a person's message and the agent has not written any visible reply yet, so a status drafted only in reasoning is written out before the turn yields. `prepareAgentTools` accepts the new `inputWaitReplyGuard` option for this check.

  In the timeline, a reply the agent wrote before more tool work and a wait stays visible after the "Worked for" row instead of folding into it: a turn that answers a person and ends with only progress notes keeps its first and last message visible, and the notes between them still fold.

- 608e907: `apply_patch` `*** Add File` now creates files that end with a newline, matching Codex: each `+` line is followed by `\n`. Previously the last line had no trailing newline. Update and Delete File sections are unchanged, and internal sandbox writers keep their exact-content behavior.
- 0380bc5: Recover confirmed Claude overload on the same accepted turn for at most 15 retries
  within a 15-minute durable recovery window. Require structured provider evidence,
  honor Retry-After only inside that window, and reject expired retries before
  dispatch. Preserve the selected budget and delay through checkpoint database
  outages without replaying completed tools or changing account/model selection.
  Other failure classes retain their existing recovery behavior.

  Ship runtime and turn/control workers with the workflow bundle from the same
  source release; no database migration or configuration change is required.

- 9eccfe5: Stop a warm (periodic or turn-end) host-backed Local/Docker workspace capture at
  `OPENGENI_SANDBOX_SNAPSHOT_TIMEOUT_MS` and release its exact capture claim once
  the local reads have ended. A slow host no longer holds the workspace write
  fence for the whole capture, which failed writes with
  `SandboxWorkspaceMutationFencedError` and stalled turn finalization until the
  worker was contained. A capture still queued behind provider operations is
  abandoned the same way. Provider-native captures, archive publication and the
  lease drain capture are unchanged.

  The editable artifact materializer now retries an identity probe that timed out
  at startup, with 1x, 3x and 9x the probe budget, instead of failing on one slow
  start. Other probe failures are not retried.

- 055015d: Browser action receipts now say which element each locator resolved to: its role, name, reference, and the nearest dialog, landmark, menu or toolbar around it. A "Close" that hit the page header instead of a dialog is now visible in the receipt. Controllers add the field only when the caller asks for it, and never store it in their operation journal, so older and newer API and controller versions keep working together.
- b969da0: Saving a browser download to a workspace path now creates missing folders on that path, instead of failing with "mutation path not found". Every existing folder on the path must still be inside the workspace.
- 8df9e66: Clarify browser action guidance for batches of known form edits, reuse of returned page observations, and inspection of uncertain outcomes.
- 4b2d2c5: Browser press accepts the function keys F1-F24 and the navigation keys Home, End, PageUp, PageDown, Insert and ContextMenu, plus the common short spellings (Esc, Return, Del, PgUp, PgDn, Up, Down, Left, Right). Before, any of these was refused as an unsupported key even though the tool schema accepts any key string, so an agent could not, for example, press F2 to edit a grid cell. Genuinely unknown keys are still refused before focus moves or any input is sent. The browser action tool description now lists the accepted key names.
- 4cccd33: Return the existing compact page observation from browser tab open/select tools so agents can reuse its references and generations without another observation request.
- e8a3d83: Bound Claude's final serialized request and inline image bytes. Recover a first
  request-size rejection through one durable checkpoint while preserving the
  latest complete input/tool batch, signed thinking, and original history. Keep
  the recovery allowance across attempt restarts and report content-free size
  diagnostics instead of retrying an unchanged oversized request.
- 63140a3: Claude context compaction now reuses the ordinary request's cached prefix (tools, instructions, thinking, effort and tool choice), so a checkpoint reads the prompt cache instead of rewriting the whole conversation. A Claude subscription rate limit during compaction now recovers through account rotation or a capacity wait instead of failing the turn as a used-up quota.
- 69a3f42: Prepare Claude subscription chat turns for the shared subscription core. A Claude turn reads its provider route once: without the Claude cutover it runs exactly as before; during maintenance it fails with typed copy; on the core it is placed, leased and funded like the other subscriptions, every model, web-search continuation and session-title request is reserved and settled before and after it goes out, an unknown outcome is never replayed, and an unauthorized response is retried at most once, on the same account, after one forced refresh. On the core, workspace model policy must allow a workspace-scoped Claude model under both its own and the organization's provider identity. Nothing changes today: no organization has the Claude cutover, so Claude, SuperGrok and Codex behave exactly as before.
- f5ad69f: Claude models get Anthropic's server-side web search when web search is enabled. Searches, results and citations are kept in history and sent back exactly as Anthropic requires, deferred and paused searches continue correctly, other providers and compaction see readable search facts, and the search tool is part of the stable cached prefix. A cited answer is one reply, a paused turn's context size is its last request, failed searches never wait as pending tool calls, and billed searches are counted.
- 32528f8: Fix Claude conversations failing with "Invalid `encrypted_content` in `search_result` block" after they move to another Claude account. Anthropic encrypts web search results for the account that ran the search, so a conversation that later ran on a different account (an exhausted account in a subscription pool, a replaced key) was rejected on every turn. Each stored search now records an opaque account scope (the Claude account UUID, or a one-way digest of the API key) and is replayed natively only to that same account; on any other account, and for searches stored before this change, it is sent as readable facts (query, titles, URLs) without encrypted data or citations. Searches still continue natively within a turn, including paused turns, and the request prefix stays stable while the conversation stays on one account.
- 6372501: The Codemode directive no longer says every available tool is callable programmatically. It now names the Codemode catalog (`ogtool list`) and says the built-in sandbox tools for the shell, file patching, image viewing and terminal input are outside it, so the agent uses the shell and filesystem directly for those.
- 4532435: Codex Apps keeps working when a workspace routes models through its organization's Codex accounts. The workspace's designated Apps account now loads, and its token refreshes persist, through the Apps designation itself instead of the model-routing pool; that authority still reaches only the designated account, owned by this workspace and its current owner. Turning Apps off (`DELETE /v1/workspaces/:workspaceId/codex/apps`) now works in every routing mode, so `apps.canDisable` is accurate.

  Apps no longer posts an authorization card every time it sets up a turn. A card appears only when an Apps tool call needs one, at most once per turn, and an unusable designated account is reported with the new `tool.auth_needed` reason `designated_credential_unavailable` instead of `refresh_failed`. Clients should treat unknown reasons generically, as before.

- 1d3019e: Read browser page structure and requested screenshots concurrently. Keep generation checks and wait for both reads to settle before reporting an error.
- f96605f: Connect a machine from the chat. Agents can post a Connected Machine card (`capability_authorization_request` with `api:connected-machine`, or `sandbox_provision` with `kind: "selfhosted"`) the way they request integrations. The person copies a one-line Mac/Linux or PowerShell command minted in their browser, the card notices when the machine comes online, and **Use in this chat** moves the conversation there. Once a machine is connected, the card links the Opengeni Browser Chrome extension and shows when Chrome is linked. Agents that can already reach a machine install it themselves with `connected_machine_enroll_token`, and their tool guidance now names the extension link and the machine-first requirement.

  Enroll tokens are now single-use: each carries a `jti` that the exchange records (migration 0696), so one token connects one machine. The same machine may repeat the exchange while it is still enrolled; another machine, or a machine removed since, gets `401`. Tokens minted before this release stay multi-use until they expire. The Machines page connect dialog shares the new command component, adds Windows, and no longer calls a multi-use token "one-time".

- 21d64c1: Align autonomous Knowledge retention across prompt paths and new Slack chats,
  show accepted learning modes and destination scope, and improve selective
  retrieval and feedback correction guidance.
- 6a237fc: Recover Connected Machine control replies across NATS reconnects and credential rotation using negotiated, process-scoped delivery receipts. Retries share one immutable delivery and cannot repeat a mutation. Requires a native agent containing the reply journal; older agents retain conservative one-shot mutation behavior. Tool schemas, result text, and existing history are unchanged.
- aab88de: `NatsControlRpc` accepts an optional `recoveryMs` transient-failure recovery allowance. The default is unchanged (two minutes beyond the operation timeout).
- c47d199: Chats archived by a Local or Docker sandbox now continue after a deployment switches to a remote sandbox backend such as Modal. The host-backed workspace archive is converted into a portable tar, hydrated into the new sandbox, and every restored directory and file is verified against the archive before the sandbox is used. Previously the restore was refused and the chat became unrecoverable.
- 225fcfc: Docker sandbox: draining an idle box to cold no longer leaves its whole host workspace directory (`openai-agents-docker-sandbox-*`) behind. After the workspace archive is published and the exact container is removed, the drain re-checks its ownership evidence and deletes the directory, including read-only Go module caches. A retry after a crash finishes without recapturing, and `bun run dev:clean` also removes the workspace directories of the sandbox containers it removes. Object-storage restore downloads now use owner-marked temporary directories as well, so a process killed mid-download leaves nothing behind once the next process starts.
- adf96dc: Shell commands in managed sandboxes now honor a model-requested foreground wait up to 4 minutes (was 30 seconds; Connected Machines keep their 30-second background yield), so a long build or test run returns its result in one `exec_command` call instead of repeated empty `write_stdin` polls. A command that printed output and then went quiet still returns after the ordinary 30-second window, and one that ends in an input prompt returns after 2 seconds of silence. `exec_command` also uses a lean non-strict schema that requires only `cmd` and `max_output_tokens`; omitted `login`, `tty` and `yield_time_ms` run as `false`, `false` and `10000`. Both are on by default; set `OPENGENI_EXPERIMENT_CUT_POLLING=false` or `OPENGENI_EXPERIMENT_OUTPUT_COST=false` to disable either.
- aeabfec: Stop failing turns when the deployment's own API is briefly slow. Opengeni's built-in MCP servers (`opengeni`, `files`, `docs`) inherited the MCP client's 5-second default for `initialize` and `tools/list`, so during a rolling restart or a busy period every turn start timed out, and turns exhausted their recovery budget within a few minutes. MCP server configs now accept `setupTimeoutMs`, which bounds only session setup (and the outer connect fence); the built-in servers use 30 seconds. Tool-call timeouts are unchanged.
- 445baf4: Default generic native calls to fresh sessions while preserving explicit session entry. Add non-authoritative selected-session context and exact Send/Steer delivery-to-result tracking without transferring the call.
- 2becf01: Workspace archive spools no longer pile up in TMPDIR when a worker stops while a capture, upload or restore is in flight. Each spool directory now records its owner process, a normal exit removes the live ones, and the next worker start (or its first capture) removes spools whose owner process is gone. Spools of live workers sharing the same TMPDIR are never touched.
- 17374c1: An idle deployment no longer starts five Temporal workflows on every sandbox reaper tick (every 30 seconds by default): the reaper router, the drain inventory, its maintenance pass, the idle checkpoint sweep and the browser checkpoint sweep. The control worker now drives three work-checked cadences on the same reaper period:

  - The lease reaper starts the unchanged drain inventory, which starts its maintenance pass, only when a lease is warming, warm, draining or held, when any reconciliation the pass runs has a due row, or when Modal is configured and its app still runs a sandbox.
  - The idle checkpoint sweep starts only when a warm box may be due at the snapshot interval.
  - The browser checkpoint sweep starts only when a checkpoint-capable browser on a warm box is suspending or facing its provider deadline.

  An idle reaper tick still refreshes the reaper's read-only gauges in the control worker, so inventory freshness alerts keep working. The reaper period and its boot invariants are unchanged, and a failed check still starts the workflow.

  The old `opengeni-sandbox-lease-reaper` Temporal Schedule is deleted at startup, and `registerSandboxReaperSchedule` is removed. The router workflow and activity stay registered so in-flight histories and a rollback still replay. New migration 0732 adds the read-only checks, each with the same owner and grants as the claim it previews.

- e29b641: Preserve connected-machine failure details and request references in agent tool errors. Retain uncertain outcomes and guide inspection before another action instead of suggesting an automatic retry.
- c13d080: Add canonical sparse row-height and column-width set/reset commands with live
  spreadsheet projections and immediate, frame-coalesced drag and keyboard
  resizing. Preserve existing dimension-free artifacts and shared artifact
  authority, collaboration, and history.

  Preserve sparse dimensions through native workbook reconciliation and verified
  XLSX materialization, including empty-sheet geometry. Refresh all modality
  kernel distributions together to retain their shared build identity.

  Keep spreadsheet input responsive during delayed saves, retain pending cell
  drafts when refocused, surface independent failures without unsafe overlapping
  retries, and show server sync state separately from local command acceptance.

  Center resize targets on header borders and retain valid covered cells while
  viewport queries change. Show submitted cell input immediately without inventing
  formula results. Support canonical worksheet renaming by double-click or F2,
  with validated Enter/Save, Escape/Cancel, and readable pending/failure feedback.

- 810d1d9: Add targeted current-human tool resolution and invocation without whole-workspace
  provider discovery. Fence caller, pinned Site and selected live action policy
  after awaited physical credential authorization. Preserve success/unknown
  outcomes through cleanup failures, prevent stale retries on contradictory
  transport flags, and retain Site entry pins through Codemode refresh. Preserve
  live account authority, versioned executable-effect one-shot approval
  bindings, optional full-definition preconditions, and explicit legacy discovery.
  SDK calls use the targeted path by default; older APIs require explicit catalog
  mode. Upgraded Site hosts adapt saved legacy bundles using bounded manifests.
  Raw/local target approvals bind existing executable/configuration authority
  instead of public catalog presentation. Retained catalog clients also veto
  uncertain stale retries; explicit malformed pins are never silently omitted.
  The host also separates executed stale-named provider diagnostics from legacy
  Site retry control without rewriting saved bundles or changing success outputs.
  Deploy rolling migration 0686 before enabling the new API and matched SDK/host.
- c7165c2: Preserve unknown own properties during deferred argument type restoration and leave overflowing numeric JSON untouched for normal validation instead of converting it to null.
- f718376: When a file cannot be staged on a Connected Machine session whose working directory is the filesystem root (`/`, read-only on macOS), the failure now says the root is likely the cause and how to fix it, followed by the underlying error, instead of only a raw `mkdir: .opengeni: Read-only file system` error. The check uses the effective backend and working directory, not the command's localized output. The original command output and exit code are kept, managed sandboxes keep their raw reason, and files are never redirected to another host folder.
- 8e878ac: Turn screen control on for an already-connected machine, in place, with no reconnect, token or human click. `POST /v1/workspaces/:ws/machines/:enrollmentId/screen-control` (SDK `enableMachineScreenControl`; agent tool `connected_machine_enable_screen_control`) records the consent on the enrollment without a new credential generation. It then sends the live agent the new `credential_renew` control op, and the agent renews its credentials with its install-key proof. The response is `active`, or `pending` with `offline`, `agent_update_required`, `renewal_failed` or `reconnect_required`. Pending consent applies automatically on the machine's next Hello. Each change records a `connected_machine.screen_control.allowed` audit event with the actor.

  Agents advertise `Capabilities.credential_renew`. Mac agents report Screen Recording, Accessibility and Input Monitoring (`MacDesktopPermissions`) on Hello and desktop heartbeats, which surface as `runtime.macPermissions`. `runtime.capabilities.screenControl` says whether the live agent holds the consent. `POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings` (SDK `openMachinePrivacySettings`) opens one of those System Settings panes on the Mac. The Connected Machine card shows **Turn on**, then walks the missing Mac permissions from what the machine reports.

- a876a1d: `useOpenNativeLink` moves to its own module so the native environment module no longer imports `react-native` at runtime, and the API derives the session MCP permission identity through the approved `@opengeni/runtime/workspace-tool-gateway` entrypoint instead of the runtime barrel.
- d842107: MCP tool results reach the model as native content: images arrive as image input instead of base64 text, text arrives as plain text, structured content is added once, errors are marked, and `_meta` stays in the retained audit result.
- c43f174: MCP tool-call metrics (`opengeni_mcp_tool_calls_total`, `opengeni_mcp_tool_call_duration_seconds`) carry a bounded `tool` label: the tool name for a first-party Opengeni catalog tool, and `external` for every connector, API-integration, and custom tool. The `OpenGeniMcpToolLatencyHigh` alert now fires per tool and names it.
- 6819496: Preserve complete Modal output for synchronous filesystem commands that exit on their first read, without retaining terminal receipts beyond the collector's lifetime.
- d15e8e9: Modal router reads no longer report a finished command as still running when the exit poll is answered just before both output streams reach EOF; the page polls again within its existing read budget. Internal callers that read once (file writes, Skill checkout) now see the finished command's exit instead of failing, so the command is not retained and later adopted as an agent-visible background command.
- 6a510ec: A session whose Connected Machine is offline (or whose control requests time out) no longer fails every turn before the model runs when it has repository resources. Repository Skill discovery now degrades to a short "repository skills unavailable" instruction for that run, so the agent can still answer and explain the outage; the next run discovers again. Other discovery failures still fail the turn.
- 906d3c2: Preserve the exact scheduler authority label and immutable curated Skill artifacts during the branding refresh so scheduled dispatch and pinned library discovery remain compatible.

  Refresh the canonical browser artifact kernels to match the branding-updated Rust source identity.

- 38b1ba1: Use Opengeni in product copy and Slack manifest defaults, add a clearly labeled staging icon, and accept both current and historical Slack installation names without rewriting saved credentials or receipts. Expose the Opengeni chat facade while preserving the existing `OpenGeni` export and public identifiers.
- 42c87e4: Spell the product Opengeni in agent prompts, bundled Skills, tool descriptions and vault messages. Code identifiers, header names, wire values, persisted labels and pinned curated Skills keep their existing spelling.
- 1da17d9: The deployment Opper rail now offers Claude Opus 5.5 (EU) (`opper/aws/claude-opus-5-5`, AWS Bedrock eu-north-1, no provider logging) instead of the Gemini 3.8 Flash and Claude Sonnet 4.6 EU starters. Reasoning is runnable (`low` through `max`, default `medium`), image input is enabled, and every Opper request without its own output cap gets the route's `maxOutputTokens`, because Opper otherwise stops at 4,096 tokens, which hidden thinking can use up. Opper streams use a 60-minute keepalive-only progress bound, because hidden thinking sends only keepalives and `max` effort exceeded the default 10 minutes. Billing still uses Opper's reported cost +5%. Workspace and organization custom Opper ids now get runnable reasoning, image input for the Claude and Gemini families, and a Claude output cap; an id that names a configured route inherits that route's definition. New `OPENGENI_MANAGED_MODELS_JSON` replaces the managed Gateway, OpenRouter, and Opper model lists in code catalog mode without a code deploy, using the catalog document's entry schemas. Database catalog mode ignores it.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- 7b825ec: Organization administrators can see and redeem Codex usage limit resets for organization-managed subscription accounts on the organization Models account page, including accounts that serve no workspaces. Organization account rows show the reset count. Redemption stays a signed-in human administrator action; agents and non-administrators are refused.
- 32851ac: Allow the contracted 50-second command polling wait in the MCP latency alert while retaining detection of slow polls and the existing latency budget for other tools.
- a15f487: Preserve included hosted web-search URLs and snippets across client-tool continuations and portable compaction without depending on provider-stored item IDs. Azure native search requests now include supported evidence; request-local history exposes only bounded, untrusted provider-returned facts while canonical history remains unchanged.
- 63bf721: Prepare a complete personal or workspace MCP connection once, with non-secret headers and protected secret-field mappings. People enter only the missing key in the conversation card; authorized agents that already have credentials use the same native Connect verification and storage lifecycle without another confirmation card.

  Connection, installation and receipt writes are atomic. Exact retries do not repeat verification or create duplicate accounts. The agent path intersects frozen attempt permissions with live ownership, selection, policy and execution fences, and never makes new tools available inside an already accepted attempt. Existing OAuth and explicit account selections remain separate and unchanged.

  Deploy matching API and worker packages before using direct agent setup. Historical attempt catalogs without the frozen permission snapshot do not gain new setup authority.

- 6d5b2ba: Reduce Connected Machine browser and computer controller request overhead by streaming small requests and binary responses through one existing command operation. Keep authority on stdin, preserve controller binding validation, and never retry an uncertain mutation.
- db51750: Preserve authenticated host credential-provider Git helper chains during managed repository clones. Repository-scoped renewable helpers now work for multiple installations on one host, while ambient helpers stay excluded and explicit native connection selections remain isolated.
- 70332a4: Turn-startup diagnostics: `model_prepare_runner_before_mcp_tools` is recorded only when the MCP tool snapshot happens before the first model request. A lazily prepared catalog snapshotted after that charged the model's own time to the gap (it read 14 s p50 while real first tokens took ~3 s).
- 732a788: Send each distinct session goal context to the model once per request. Every accepted turn still freezes its goal onto its input, but a context identical to the most recent one earlier in the request now becomes a one-line "unchanged" stand-in; a changed revision, state or text is rendered in full. The projection depends only on earlier items, so request prefixes stay cache-stable. Compaction charges its retention budget on the collapsed form, keeps the goal in full on the oldest retained message, and no longer retains answered status-only machine updates (command results, wait timeouts, child progress, goal nudges) verbatim, since the summary already carries them. The newest input is always retained.
- 11946c9: Say that files attached to a session stay mounted on every turn and belong to the current request only when the latest message refers to them, and name `session_events` in session-target guidance only when that tool is available.
- a9a0395: Add a stateless OpenAI-compatible Chat Completions endpoint for single model calls without tools (`POST /v1/workspaces/:workspaceId/chat/completions`, `GET /v1/workspaces/:workspaceId/models`). Calls route through the workspace model catalog, including Codex, Claude and SuperGrok subscription accounts, admit on a positive credit balance, and settle actual usage once per request. Session titles use the same single-call path and stay on the turn's subscription account (Codex titles with `codex/gpt-6-luna`, Claude with Haiku 5.5).
- e712954: Observe each already-started internal filesystem command to confirmed terminal completion before returning checkout, read, or mutation results. Preserve complete output, exact command custody and cancellation, and report unknown completion without replaying writes or advising a new retry. Interactive and background shell behavior is unchanged.
- 443ac28: Recover a turn when a managed sandbox command fails to start before dispatch
  inside an `exec_command` call. On every subscription-core route, checkpoint the
  answered model request first so the turn recovers with the existing
  connectivity backoff and limits instead of failing. The provable call is
  settled as not started (replay safe) rather than outcome unknown. Recoveries
  that interrupt a running tool now count toward the same budget until the turn
  makes tool progress, so they cannot loop without bound.

  A retryable failure that cannot recover automatically now says so instead of
  promising a retry. When recovery is exhausted, Retry stays available. Retry
  refusals now separate work that is still settling (`RETRY_EXECUTION_UNRESOLVED`)
  from a permanent unknown tool outcome (`RETRY_TOOL_OUTCOME_UNKNOWN`), and the
  web app tells the person what to do in each case. No migration or configuration
  change is required.

- dd82a5c: Correct modular tool-discovery guidance: a tool found with `tool_search` stays callable by its exact name, several capabilities can be searched in one response or loaded together through `names`, and goal tools are searched only when their input schema is not in context.
- 0b5bf2c: Tell agents that the artifactId returned by `sandbox_file_publish` is also the file's workspace File ID, so a published sandbox file can be passed straight to a browser upload action.
- d7b947e: A running background command (a dev server, a long benchmark, a command whose output is still draining) no longer stops workspace checkpoints. Warm checkpoints taken during a turn were refused while a background command held the sandbox, potentially leaving later changes without a recovery point if the provider instance was lost. When the checkpoint is a Modal native snapshot (a point-in-time image of the paused box), it now runs around the exact active, unsupervised retained commands on the same box. A file a command was writing at that instant can be saved half-written; that is the accepted trade-off. Tar-style checkpoints still wait for commands. Such a checkpoint is recorded one generation behind the workspace, so it is never reported complete: periodic checkpoints continue, and a restore after provider loss shows the usual discontinuity warning. Rolling migration 0659 records the claim so a drain, a drain takeover or a late adoption can never publish it as the final workspace. Viewers, sibling turns, in-flight requests and supervised commands still block a checkpoint. The worker exports `opengeni_workspace_capture_skipped_total{backend,reason}` for warm checkpoint attempts that could not start.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [ab03f44]
- Updated dependencies [dbb2cb6]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [6861501]
- Updated dependencies [e8a3d83]
- Updated dependencies [ab1ea00]
- Updated dependencies [f5ad69f]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [92b6aef]
- Updated dependencies [851cbdc]
- Updated dependencies [d393b9b]
- Updated dependencies [6d5f287]
- Updated dependencies [0eae048]
- Updated dependencies [17b262f]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [c08dfcd]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [8017d94]
- Updated dependencies [adf96dc]
- Updated dependencies [aeabfec]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [121f6ed]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [0c6f5c4]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [8e878ac]
- Updated dependencies [c502add]
- Updated dependencies [72b0312]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [9ffe528]
- Updated dependencies [c7f468c]
- Updated dependencies [4435af0]
- Updated dependencies [eb68b58]
- Updated dependencies [945c247]
- Updated dependencies [38b1ba1]
- Updated dependencies [1da17d9]
- Updated dependencies [6960770]
- Updated dependencies [4c73e2e]
- Updated dependencies [e125c0c]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [1489689]
- Updated dependencies [71c42bf]
- Updated dependencies [a390b9e]
- Updated dependencies [945c247]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [5441ac9]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [cb9e426]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [7852cda]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [a51c96e]
- Updated dependencies [7f3f19f]
- Updated dependencies [7ce535f]
- Updated dependencies [ce61681]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [fa73fc0]
- Updated dependencies [0bc3889]
- Updated dependencies [003cd3d]
- Updated dependencies [945c247]
- Updated dependencies [c676ae8]
- Updated dependencies [51c2be9]
- Updated dependencies [aa0f483]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0
  - @opengeni/sdk@2.0.0
  - @opengeni/interaction@2.0.0
  - @opengeni/config@2.0.0
  - @opengeni/agent-proto@2.0.0
  - @opengeni/observability@2.0.0
  - @opengeni/codex@2.0.0
  - @opengeni/tool-gateway@2.0.0
  - @opengeni/codemode@2.0.0
  - @opengeni/vaults@2.0.0
  - @opengeni/xai-subscription@2.0.0
  - @opengeni/capabilities@2.0.0
  - @opengeni/network@2.0.0

## 1.4.4

### Patch Changes

- 62e718d: A yielded shell command whose last step is a bare interactive shell (for example `bash --noprofile --norc`) now stays turn-scoped and is stopped when the turn ends. It is no longer adopted as a session background command that keeps the sandbox busy indefinitely.
- Updated dependencies [6384dbd]
- Updated dependencies [2edfa4c]
  - @opengeni/contracts@1.4.4
  - @opengeni/sdk@1.4.4
  - @opengeni/observability@1.4.4
  - @opengeni/capabilities@1.4.4
  - @opengeni/codemode@1.4.4
  - @opengeni/codex@1.4.4
  - @opengeni/config@1.4.4
  - @opengeni/tool-gateway@1.4.4
  - @opengeni/agent-proto@1.4.4
  - @opengeni/network@1.4.4
  - @opengeni/xai-subscription@1.4.4

## 1.4.3

### Patch Changes

- 19a16ef: Malformed `apply_patch` arguments no longer stall a session on a human approval. The function `apply_patch` used on Chat Completions and Codex function transports now carries a static never-approval policy, so unparseable arguments return the ordinary model-visible parse error and the model can retry. An argument object without a recognized patch field returns a corrective error naming the expected shape. The tool now presents one required string field, `patch`, with a format description and example; the legacy structured and tuple forms are still accepted.
- 63c7473: A tool call whose model-emitted arguments are not a JSON object (truncated output, a leaked provider control token) no longer poisons the session. Model requests now replay such a call with its arguments wrapped request-locally as `{"_invalid_arguments": "<raw text, bounded to 4,000 characters>"}` on the Chat Completions, Responses, and Claude wires. Before, Chat Completions providers rejected every later request with "function.arguments must be valid JSON". Canonical history keeps the exact text, and the wrapper is deterministic, so prompt caching stays stable.
- 1a05862: A model stream that stalls mid-response no longer leaves a turn `running` indefinitely. Generic OpenAI-compatible streams (built-in OpenAI/Azure and registry chat/responses providers) now fail after 5 minutes without a response byte, or 10 minutes of keepalive-only traffic without model progress, measured only while the consumer is waiting. Both reset on activity and are configurable (`OPENGENI_MODEL_STREAM_IDLE_TIMEOUT_MS`, `OPENGENI_MODEL_STREAM_PROGRESS_TIMEOUT_MS`, or per registry provider `streamIdleTimeoutMs` / `streamProgressTimeoutMs`). The stall, and a fetch-layer "The operation timed out." error, now classify as retryable provider failures, so the same turn recovers within the existing finite five-attempt budget instead of failing terminally.
- Updated dependencies [1a05862]
- Updated dependencies [c0c0f74]
  - @opengeni/config@1.4.3
  - @opengeni/sdk@1.4.3
  - @opengeni/codemode@1.4.3
  - @opengeni/agent-proto@1.4.3
  - @opengeni/capabilities@1.4.3
  - @opengeni/codex@1.4.3
  - @opengeni/contracts@1.4.3
  - @opengeni/network@1.4.3
  - @opengeni/observability@1.4.3
  - @opengeni/tool-gateway@1.4.3
  - @opengeni/xai-subscription@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/agent-proto@1.4.2
- @opengeni/capabilities@1.4.2
- @opengeni/codemode@1.4.2
- @opengeni/codex@1.4.2
- @opengeni/config@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/network@1.4.2
- @opengeni/observability@1.4.2
- @opengeni/sdk@1.4.2
- @opengeni/tool-gateway@1.4.2
- @opengeni/xai-subscription@1.4.2

## 1.4.1

### Patch Changes

- 82cd591: Gemini upstream models (any OpenAI-compatible route, e.g. Vercel AI Gateway to Vertex) no longer fail a turn with `400 The referenced name ... in function_response.response does not match to a display_name` when a JSON tool result contains a `$ref` key, such as the parameter schemas returned by `tool_search`. The request-local provider view renames those object keys to `_$ref`; durable history is unchanged.
- d14de0c: The Modal orphan sweep now reports what it reconciled: running Modal boxes, boxes running without a live lease, and live leases whose box is gone. The worker publishes these as `opengeni_modal_sandbox_inventory{state}`, and Modal deployments alert when unleased boxes or lease-less instances persist for 15 minutes, or when the sweep stops completing a full listing.
- 55bddfe: A `write_stdin` poll that races the reaper's settlement of an exited background command now returns the durable exit result instead of failing the turn with `sandbox_mutation_output_rejected`. The provider call is still made once and never replayed, and its output stays rejected.
- Updated dependencies [fe1f64d]
- Updated dependencies [9145bad]
- Updated dependencies [be95071]
- Updated dependencies [1f112d5]
- Updated dependencies [784e862]
- Updated dependencies [f290348]
- Updated dependencies [e852eb7]
  - @opengeni/codemode@1.4.1
  - @opengeni/contracts@1.4.1
  - @opengeni/sdk@1.4.1
  - @opengeni/config@1.4.1
  - @opengeni/capabilities@1.4.1
  - @opengeni/codex@1.4.1
  - @opengeni/observability@1.4.1
  - @opengeni/tool-gateway@1.4.1
  - @opengeni/agent-proto@1.4.1
  - @opengeni/network@1.4.1
  - @opengeni/xai-subscription@1.4.1

## 1.4.0

### Minor Changes

- 673bb53: Add provider-agnostic web search. When a deployment names a search provider (TinyFish, Exa, Tavily, Firecrawl, Brave, Jina, or self-hosted SearXNG), models without hosted search receive `web_search` and `web_fetch` tools; hosted search stays the default where it exists, and `replace` mode can swap it. Priced calls are credit-billed at provider cost plus 5%. Off until configured.

### Patch Changes

- 664eabf: Stop offering features whose backend this deployment does not run. The new `OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED` setting (default `false`; Helm sets it from `artifactMaterializer.enabled`) removes `editable_artifact_export` and `editable_artifact_export_status` from the first-party tool ceiling when no materializer drains export jobs, and an explicit session request for them is dropped rather than rejected. The Gmail bridge offers `watch_mailbox` only when `OPENGENI_GMAIL_WATCH_TOPIC_NAME` is set.
- 48c5eec: Send an MCP tool result's payload to the model once. A plain text block that only repeats `structuredContent` as JSON is omitted from the model-facing result; prose, differing text, and non-text blocks are kept, and the durable tool-output event keeps the exact result.
- 08ce841: `ogtool call` prints a tool result's payload once: a text block that only repeats `structuredContent` as JSON is omitted, and `--full` prints the exact result. The rule is exported from `@opengeni/contracts` as `omitStructuredContentTextDuplicates` and is shared with the runtime's model-facing MCP projection and the native Connected Machine client.
- 92a5024: Preserve readable reasoning when switching model API families without sending foreign signatures or ciphertext, and retain structured Chat reasoning details through streaming, persistence and tool continuation.
- ee1c07e: Checkpoint programmatic approvals with no pending SDK calls without serializing the full conversation history.
- 5451b38: Distinguish an exact committed sandbox mutation receipt from rejection of its output after authority changes. Preserve the non-retryable typed failure through SDK tools and stop later dispatches in the same invocation without hiding uncertain batch items. Missing, mismatched, rolled-back, and caller-owned transaction receipts remain unknown; existing history and recovery authority are unchanged.
- Updated dependencies [bd9521c]
- Updated dependencies [5a0c6f3]
- Updated dependencies [e0ccba8]
- Updated dependencies [8e11301]
- Updated dependencies [664eabf]
- Updated dependencies [ef0f1c8]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
- Updated dependencies [e01662a]
- Updated dependencies [2a65d6e]
  - @opengeni/contracts@1.4.0
  - @opengeni/sdk@1.4.0
  - @opengeni/config@1.4.0
  - @opengeni/capabilities@1.4.0
  - @opengeni/codemode@1.4.0
  - @opengeni/codex@1.4.0
  - @opengeni/observability@1.4.0
  - @opengeni/tool-gateway@1.4.0
  - @opengeni/agent-proto@1.4.0
  - @opengeni/network@1.4.0
  - @opengeni/xai-subscription@1.4.0

## 1.3.0

### Patch Changes

- 62006f1: Preserve image attachments and tool image results on image-capable Chat Completions models, omit response-only metadata from replayed assistant content, and explicitly request Claude thinking summaries.
- fd4346c: Preserve Chat Completions reasoning across streamed and non-streamed replies, tool continuations, and saved history. Surface streamed reasoning in the thinking timeline and keep response-only metadata out of follow-up text blocks.
- 178b5ae: Unify connector Allow, Ask first and Block decisions across tool transports and settings. Add durable programmatic approval handles, exact stored-operation continuation, and shared review facts with portable React presentation and paginated protected details.

  Add lightweight Gmail message selection and bounded pagination/chunk helpers. Preserve exact access checks, uncertain outcomes and existing client compatibility. Deploy matching API, worker and native runtime artifacts through the documented maintenance migration.

- 757a7e4: Preserve Chat reasoning as historical assistant context when switching to Responses or native Claude, and prevent Chat reply metadata from leaking into Responses text blocks and tool calls.
- Updated dependencies [178b5ae]
- Updated dependencies [2aed1a1]
- Updated dependencies [414d416]
  - @opengeni/contracts@1.3.0
  - @opengeni/capabilities@1.3.0
  - @opengeni/codemode@1.3.0
  - @opengeni/observability@1.3.0
  - @opengeni/sdk@1.3.0
  - @opengeni/tool-gateway@1.3.0
  - @opengeni/codex@1.3.0
  - @opengeni/config@1.3.0
  - @opengeni/agent-proto@1.3.0
  - @opengeni/network@1.3.0
  - @opengeni/xai-subscription@1.3.0

## 1.2.0

### Patch Changes

- 21c8904: Support optional HTTPS model catalog logos with safe image fallbacks, and declare the item type of the SDK filesystem function tool's command tuple.
- Updated dependencies [11c4d3c]
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/sdk@1.2.0
  - @opengeni/config@1.2.0
  - @opengeni/contracts@1.2.0
  - @opengeni/codemode@1.2.0
  - @opengeni/codex@1.2.0
  - @opengeni/observability@1.2.0
  - @opengeni/tool-gateway@1.2.0
  - @opengeni/agent-proto@1.2.0
  - @opengeni/capabilities@1.2.0
  - @opengeni/network@1.2.0
  - @opengeni/xai-subscription@1.2.0

## 1.1.0

### Patch Changes

- 5fd6c55: A session whose agent starts from `capabilities: "none"` no longer receives the
  bundled Opengeni guides (`opengeni-help`, `opengeni-client`, ...) when
  `bundledSkillIds` is omitted; an explicit list still opts in exactly, and
  `"all"` or legacy configurations keep the bundled defaults. Session create
  freezes the empty selection so the record, replay, and children agree.

  `command_read` and `command_wait` are now owned by attached compute
  (`FIRST_PARTY_MCP_TOOL_CAPABILITIES` reports `"sandbox"`) and are attached, and
  listed in `effectiveTools`, only when a managed sandbox or Connected Machine is
  attached to the turn. `wait_for_input` and `set_session_title` are unchanged.
  New exports: `AgentFirstPartyToolOwner`, `isDerivedAgentToolOwner`,
  `AGENT_SANDBOX_MECHANIC_TOOL_NAMES`, `bundledSkillSelectionForAgentConfig`, and
  the `sandboxAttached` tool-environment flag.

- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [411b3b5]
- Updated dependencies [4d5053f]
- Updated dependencies [208dec1]
- Updated dependencies [4cd01cd]
  - @opengeni/contracts@1.1.0
  - @opengeni/sdk@1.1.0
  - @opengeni/config@1.1.0
  - @opengeni/codemode@1.1.0
  - @opengeni/codex@1.1.0
  - @opengeni/observability@1.1.0
  - @opengeni/tool-gateway@1.1.0
  - @opengeni/agent-proto@1.1.0
  - @opengeni/capabilities@1.1.0
  - @opengeni/network@1.1.0
  - @opengeni/xai-subscription@1.1.0

## 1.0.2

### Patch Changes

- 6fccfa0: Release completed Connected Machine command output once its exact tool result is
  durable, instead of retaining it until a long turn ends. Preserve parallel and
  background output ownership, and allow failed final acknowledgements to retry.
  Persist independent background output custody after verified PostgreSQL capture,
  then reconcile release on its original connection even after worker loss.
- Updated dependencies [43da85e]
- Updated dependencies [4476ca7]
- Updated dependencies [f9e33b5]
- Updated dependencies [e16aa17]
- Updated dependencies [cbe4357]
  - @opengeni/sdk@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/observability@1.0.1
  - @opengeni/codemode@1.0.1
  - @opengeni/codex@1.0.1
  - @opengeni/config@1.0.1
  - @opengeni/tool-gateway@1.0.1
  - @opengeni/agent-proto@1.0.1
  - @opengeni/capabilities@1.0.1
  - @opengeni/network@1.0.1
  - @opengeni/xai-subscription@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 4.8.1

### Patch Changes

- Updated dependencies [627ff68]
  - @opengeni/sdk@7.8.1
  - @opengeni/codemode@0.7.2

## 4.8.0

### Minor Changes

- a651f55: Complete the reviewed Gmail tool surface under the existing OAuth scopes: exact attachment and original message downloads, individual message search, draft updates/deletion, label lifecycle, atomic and batch organization, trash/restore, imports, history, optional operator-configured watches and settings reads. Bind draft sends and workspace-file attachment inputs to reviewed hashes, preserve MIME metadata and report bounded body projections explicitly.

### Patch Changes

- aa41b15: Use hosted Atlassian MCP for Jira and Confluence agent access. Retire native API tools and Knowledge sync admission while preserving historical wire types, encrypted grants, imported Documents and cleanup paths. Existing native schedules no longer fetch provider content; pending authorization attempts settle without exchanging a native grant. Google Drive integration is unchanged.
- 981ba72: Allow automation and session startup with an empty first-party permission ceiling without minting a delegated token or connecting to OpenGeni MCP. Preserve host-owned adapters, independent connection credentials, and existing nonempty permission behavior; requested first-party capabilities without authority remain unavailable.
- fe2aa8c: Batch ordinary agent messages with compatible pending results when their originating turns have the same human and frozen access settings. Preserve each update's lineage and separate different access, unresolved origins, and Steer commands. Clarify that a child session's final answer is automatically delivered to its parent.
- b710f5e: Recover an active managed Chromium working directory through the existing authorized controller lifecycle after restart. Preserve profile data and accepted operation receipts; retain uncertain launch and cleanup state instead of repeating input or removing unsettled state.

  Attest headless managed Chromium through its exact profile, CDP PID and direct pinned-daemon lineage. Retire both proven processes after recovery and retain cleanup state when predecessor identity is uncertain.

- e103581: Accept long opaque Gmail attachment IDs and retrieve them directly without requiring a match against a newer metadata snapshot. Preserve stable MIME-part selection, bounded inputs and message-scoped provider requests.
- 2f09c54: Add unified workspace/organization usage and visible-call readers over recorded
  facts without changing debit or access semantics.
  Distinguish deleted retained usage from private amounts and expose the prior
  cache denominator and historical telemetry coverage.
  Bound successful responses to a 60-second, authorization/visibility-fenced server
  cache and return an actionable friendly error for statement timeouts.
- 3395acc: Automatically reuse the existing send credential hook for approval/human-input responses, with atomic write-only MCP header updates and no integration changes.
- f38dac6: Add a nonactivating, synchronous compiler for the explicit known-ID native fresh-create recipe. Retain the full pre-election origin, stable operation IDs, declared sleep entrypoint and create workdir, pinned SDK defaults, and exact normalized create-JSON correlation.

  Compilation performs no provider, database or configuration I/O and supplies no credential, reservation, dispatch permission, physical receipt or helper-continuation authority. Export the compiler, descriptor and their types passively from `@opengeni/runtime/sandbox`; existing Modal helpers remain unchanged and no production caller is activated.

- 5b809eb: Add a dormant private Modal read-only TLS transport with an explicit credential snapshot, no ambient profile or retries, and callback-joined cancellation and closure. It supplies no host custody, capture or effect authority and has no production caller.
- 7705d65: Add a passive, issuer-bound preflight descriptor for the exact native Modal readiness Start profile without consuming the prepared handle or changing dispatch behavior.
- ac20181: Recognize documented OpenAI and Claude spend limits, ramp/overload and safety failures. Keep payment refusals distinct from exhausted credits and unknown Claude stream errors conservative, preserve authoritative HTTP refusals, and honor Azure millisecond retry hints without changing side-effect recovery boundaries.
- 53b2c83: Use Gmail's message collection endpoint for insertion and verify supported REST routes against the published API discovery contract.
- 6cdc0aa: Agent configuration is always on. The `OPENGENI_AGENT_CONFIG_ADMISSION_ENABLED` and `OPENGENI_AGENT_CONFIG_DEFAULT_FOR_NEW_SESSIONS` settings are removed: `agent` is admitted on every surface, and a top-level session that omits it resolves to the workspace default or `{ capabilities: "all" }`. The client config still reports `agentConfig.enabled` and `defaultForNewSessions` (deprecated, always `true`).
- 0fba21e: Schedule messages in existing chats without duplicating execution settings. Default conversational scheduling to the calling chat, add lossless message edits and guarded retargeting, and preserve captured account authority. Improve destination controls, exact prompt retrieval and filtered history paging; remove obsolete deployment guidance.
- 97d4f07: Require an explicit server-enforced screen grant for managed ComputerSession RFB input. Preserve viewing with pixel-only grants, recheck controller and target authority before forwarding packets, and use canonical frames and actions with older controllers. Desktop viewers default old attachments to view only.
- 8323e90: Run Slack account MCP tools through a reviewed Web API bridge while preserving OAuth, exact account authority, and tool approvals. Add scope-aware discovery and shared app/workspace request quotas for unlisted pilots. Preserve bot reaction and message tasks under throttled optional context, and remove unavailable generic Real-time Search.

  Migration 0597 requires stopped application processes and matching role provisioning before starting this release.

- f23caa9: Keep inline Claude images within dimension and encoded-byte limits using stable request projections. Preserve original image storage and cached prefixes as conversations gain images.
- 44d5ee5: Clarify the bundled client Skill's stock-versus-custom appearance guidance: use theme tokens for custom-branded embeds, and keep stock UI free of cosmetic host CSS or token overrides.
- Updated dependencies [aa41b15]
- Updated dependencies [af57cf9]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [e6036b3]
- Updated dependencies [395becb]
- Updated dependencies [a651f55]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3cc26b5]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [81a5d9d]
- Updated dependencies [00000d7]
- Updated dependencies [aa41b15]
- Updated dependencies [746464c]
- Updated dependencies [272c016]
- Updated dependencies [fa0a9ef]
- Updated dependencies [6cdc0aa]
- Updated dependencies [b32b5f6]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [1826595]
- Updated dependencies [b4d1c5b]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
  - @opengeni/contracts@5.8.0
  - @opengeni/config@3.4.0
  - @opengeni/sdk@7.8.0
  - @opengeni/tool-gateway@0.1.20
  - @opengeni/network@0.3.2
  - @opengeni/observability@0.8.39
  - @opengeni/capabilities@0.3.7
  - @opengeni/codemode@0.7.1
  - @opengeni/codex@0.2.33
  - @opengeni/xai-subscription@0.1.6

## 4.7.0

### Minor Changes

- 479ec20: Add the selectable opengeni-schedules bundled Skill for schedule creation. The
  Schedules chat shortcut keeps setup guidance in the Skill and sends only the
  user's scheduling request and time zone.

### Patch Changes

- 09289aa: Bound credential-file transfer chunks, quote-heavy path encoding and repeated activation identifiers so cancellation and run-as shell wrappers remain within Modal command argument limits without truncating material, restricting accepted paths or changing generation pruning.
- 1ac93e3: Admit richer nested MCP tool schemas within a 512 KiB per-definition bound, and allow one such definition plus its disclosure envelope through tool search. Server, aggregate catalog, HTTP response, and tool-result limits remain unchanged.
- da4ba6f: Expose exact managed browser download discovery and workspace save through attempt-scoped tools and the typed Code Mode facade, retaining existing authority, integrity checks and operation identity.
- b052ad3: Retain recent system-role conversation inputs during portable and Codex remote compaction, preserving accepted agent-message batches and their frozen goal context within the existing retention budgets.
- 76ff363: Support workspace OpenAI and Azure OpenAI API keys with provider verification, isolated encrypted credentials, and externally billed model selection. Add the optional model verification flag to connection creation and preserve shell cancellation on macOS local sandboxes.
- d2fe11d: Add capability-gated media instructions and bounded discovery hints so agents can find deferred image tools after an unmatched literal-prefix lookup. Preserve tool-family authorization, approval checks, and deferred schema visibility.
- 7f70820: Stage large repository setup scripts in bounded chunks and pass run-as command payloads once in provider arguments to stay within Modal's command size limit. Preserve partial Modal output at quiet-stream deadlines without extending retry admission, accept identity-only first-observation receipts without advancing cursors, and reuse captured complete terminal observations after provider handles expire. Commands are never replayed.
- fb55322: Retain original Modal command observation and cancellation ownership across transport failures without replaying Start or reporting false quiescence.
- 82b6358: Continue fixed Modal capability and file-visibility probes through transient transport failures by observing their original invocation. Report uncertain retained stdin acknowledgements without encouraging another input write.
- 9b70b4a: Expose bounded native Modal output bytes and deterministic UTF-8 cursor reduction while preserving the existing decoded read interface.
- f146f78: Preserve genuine Modal command observation errors through the SDK adapter and prevent incomplete stdout or stderr from being reported as successful output.
- 1f3e11a: Separate read-only native Modal Start preparation from single-use transport dispatch while preserving existing command-start compatibility and outcome-unknown handling.
- 91cc03e: Correct native Claude model effort levels and defaults, apply per-model context
  and output limits, and preserve terminal provider rejections and prompt stream
  cancellation.
- 328eaaa: Retain narrow private file staging and cleanup on the exact resolved provider during routed workspace imports, including providers that transfer bytes through stdin instead of a file-writing API.
- 404854d: Let turn cleanup consume exact retained-command terminal proof committed by another worker, including when the original control transport hangs. Drain the worker gracefully when finalization stalls so concurrent turns checkpoint and resume without spending their unexpected-worker-death recovery allowance. Keep standalone host exit as a final backstop; bare activity hosts supply the worker drain edge and embedded services own their termination policy.
- 70af8bb: Fence subscription lease renewal against expired ownership under lock contention. Share account selection and worker lease deadlines between subscription providers. Preserve Claude model-specific quota evidence and exact dispatched-token identity through concurrent responses, refreshes and delayed finalization.
- 103faae: Reuse subscription account lifecycle and table definitions while retaining existing SuperGrok behavior. Bind Claude response observations to the immutable credential receipt prepared with each physical request.
- Updated dependencies [12ef019]
- Updated dependencies [7798558]
- Updated dependencies [45e1b4f]
- Updated dependencies [351cd79]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [c60d38a]
- Updated dependencies [4a63d4f]
- Updated dependencies [91cc03e]
- Updated dependencies [5dacdd7]
- Updated dependencies [131eda2]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [351cd79]
- Updated dependencies [70af8bb]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/sdk@7.7.0
  - @opengeni/codemode@0.7.0
  - @opengeni/config@3.3.0
  - @opengeni/capabilities@0.3.6
  - @opengeni/observability@0.8.38
  - @opengeni/codex@0.2.32
  - @opengeni/tool-gateway@0.1.19

## 4.6.0

### Minor Changes

- 3a688de: Expose `getModalCommandStartInvocation`, `withModalCommandStartSignal`, and the `ModalCommandStartInvocation` type through `@opengeni/runtime/sandbox`, alongside the runtime-owned `ProviderCommandStartOutcomeUnknownError`.

  Add the exported `SandboxSetupOutcomeUnknown` database type, an optional recovery-input flag, and optional details on the existing `admission-blocked` work result to park incomplete sandbox setup without replay.

  In repository builds that apply the pinned Modal SDK patch, recover lost command-start acknowledgements through bounded, cancellable observation of the original invocation. Preserve uncertain setup commands as durable locators without replay or fabricated supervision, and keep failed-create cleanup fenced.

  SDK adoption and cancellation depend on that repository patch. Vanilla npm `modal@0.9.0` does not acquire this behavior merely by installing `@opengeni/runtime`; the runtime's optional own-symbol integration does not require patch-only SDK error exports.

### Patch Changes

- Updated dependencies [3f7ff5b]
  - @opengeni/sdk@7.6.1
  - @opengeni/codemode@0.6.8

## 4.5.0

### Minor Changes

- e5b0123: Release the developer-setup API-key preset and SDK mirror with its credential ceiling preserved across sessions, delegated tools, automations and scheduled runs. Include the scheduled setup-policy identity migration and the bundled skills-only developer setup guide.

### Patch Changes

- e5b0123: Preserve genuine non-dispatch proof when Modal readiness task or router-access preparation fails, without granting replay authority to cancelled or late readiness replies.
- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/sdk@7.6.0
  - @opengeni/codemode@0.6.7
  - @opengeni/codex@0.2.31
  - @opengeni/config@3.2.1
  - @opengeni/observability@0.8.37
  - @opengeni/tool-gateway@0.1.18

## 4.4.0

### Minor Changes

- f874217: Make browser sign-in the default Claude subscription connection flow, with profile access for current usage/reset times and encrypted automatic token renewal. Reuse native workspace/organization connection ownership and access policy, bind one-use PKCE attempts to the human/browser/current generation, and preserve original model-request bindings across token renewal. Keep inference-only setup tokens as a clearly labelled fallback, and send JSON for browser usage-refresh mutations.

### Patch Changes

- c8830e0: Keep verified managed Codemode client installations usable when non-secret staging cleanup fails, and preserve original delivery failures without wrapping or replaying them.
- 0bbe2e7: Point the bundled `opengeni-help` and `opengeni-client` guides at the new public "Embed manually" page (`https://docs.opengeni.ai/embed-manually.md`) instead of the retired "Integrate your product" page.
- c7bb6f1: Stop deterministic goal retries for terminal or unavailable-model sessions,
  preserve frozen connector authority through voice delegation and handoff, and
  request advertised OAuth offline access for generic native MCP connections.
  Distinguish MCP teardown warnings from connection failures in safe telemetry.

  Freeze initial-turn connector accounts against executable workspace defaults,
  matching follow-up admission while preserving explicit selections and exclusions.

  Validate scheduled generated sessions against the full accepted agent
  configuration and instruction alias during queued recovery.

- 79f4635: Fix Mac browser text replacement by sending Chromium's select-all editing command, including explicit Command+A. Attached Chrome retains its connected machine's keyboard platform. Empty fills and Unicode replacements use normal browser input events and existing outcome verification.
- f26c4f5: Recover transient Modal sandbox readiness failures before command dispatch and observe uncertain probe starts without replay.
- 665e849: Exclude connection-backed MCP servers from credential-provider targeting and
  header application, including historical turns without account-binding snapshots.
  Native connection authentication and attribution cannot be replaced by provider
  credentials, and native-denied targets are not disclosed to the provider.
- 45d1301: Preserve bounded exact OpenAI/Azure streamed failure diagnostics separately from safe error messages, and classify provider terminal codes for existing bounded same-turn recovery. Invalid requests, safety refusals, and unknown terminal codes remain non-retryable; Codex and SuperGrok keep their transport-owned behavior.
- 45d1301: Keep streamed safety diagnostics terminal even under server-error codes, recognize bounded diagnostic-only context overflows for compaction, and retain HTTP Retry-After evidence on yielded Responses failures so long quota waits do not enter automatic recovery.
- 45d1301: Clarify that goal completion records ledger proof, not the user-facing answer, including when late child results arrive after completion.
- 45d1301: Project structured developer/system text into Chat-native history without mutating canonical messages, recognize completed hosted tools for final-reply handoffs across recovery, and keep DB helper imports within the foundation boundary.
- Updated dependencies [a6ff780]
- Updated dependencies [6a97313]
- Updated dependencies [0bbe2e7]
- Updated dependencies [6a97313]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [04640d1]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [b45621d]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [709eef2]
- Updated dependencies [5b48f00]
- Updated dependencies [0bbe2e7]
- Updated dependencies [6a97313]
  - @opengeni/sdk@7.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/agent-proto@0.6.1
  - @opengeni/capabilities@0.3.5
  - @opengeni/codex@0.2.30
  - @opengeni/config@3.2.0
  - @opengeni/xai-subscription@0.1.5
  - @opengeni/codemode@0.6.6
  - @opengeni/observability@0.8.36
  - @opengeni/tool-gateway@0.1.17

## 4.3.0

### Minor Changes

- 056997b: Make `skill_checkout` fast. The worker now writes a Skill's files through one Channel-A `fsWriteFiles` batch, normally a single sandbox command with one workspace mutation admission and one `fs.changed` event, instead of about five sandbox commands per file. On a real Docker sandbox an 11-file, 31 KB Skill went from 61 sandbox commands, 35 mutation admissions, and 13 events (about 4 s) to 1 command, 1 admission, and 1 event (about 0.1 to 0.2 s). Checkout never overwrites: files already holding the same bytes are kept and reported `unchanged`, and any different existing entry fails before anything is written, so repeating a checkout into the same directory is safe. New optional `paths` copies exactly those files, for example one script to run. Only a complete checkout that created its directory returns the `skill_publish` base; other results say `publishable: false`. The default `skill_read` also returns a bounded `scripts` index (path and first usage line) so commands are visible without a checkout. The worker records `opengeni_skill_checkouts_total`, `opengeni_skill_checkout_duration_seconds{phase}`, and `opengeni_skill_checkout_files_total`. `@opengeni/runtime` exports `SandboxChannelAService.fsWriteFiles`, `FsWriteFilesRequest`, `FsWriteFilesResponse`, and `skillScriptIndex`.
- a1b6b8e: An automatically attached (optional) repository that loses access after a task started no longer fails the task's later turns. Before the strict per-turn GitHub App allowlist recheck and installation-token mint, the worker drops, for that turn only, each optional repository the workspace allowlist no longer admits or the GitHub App installation can no longer reach, and reports it as `skippedOptionalRepositories` on a `sandbox.operation.completed` event named `optional-repository-access`. It only ever removes repositories; explicitly attached repositories keep the strict behavior.

  Optional repository clones are also bounded (60 seconds each, 90 seconds together) when the sandbox has a `timeout` binary, so a hung fetch is skipped with the usual warning instead of failing sandbox setup. Explicit clones are unchanged.

  `@opengeni/github` adds `findInaccessibleGitHubAppInstallationRepositories`. `@opengeni/runtime` exports `OPTIONAL_REPOSITORY_CLONE_TIMEOUT_SECONDS`, and `repositoryCloneCommand` and `runRepositoryCloneHook` accept an optional per-repository timeout.

  `@opengeni/react` keeps the `optional-repository-access` report out of the transcript, like the routine repository-clone event.

- a82657f: Register signed credential providers and webhooks once per organization with explicit external-source filters and workspace overrides, excluding Personal workspaces. Include authorized initiating-human identity, registration lane, workspace routing and selected remote targets. Bind renewable MCP headers to normalized URLs only, restrict transport headers, skip unavailable targets and fail closed on expiry. Add immediate signing-secret rotation and canonical browser/organization-key administration. Server-only organization helpers, individual webhook reads, and secret rotation are opt-in functions from `@opengeni/sdk/workspace-integrations`, taking `client` first rather than expanding the eager browser client.
- 514f8ea: Count Skill reads and record a content-free Skill-use fact on each model `skill_read` event. The worker increments `opengeni_skill_reads_total{source, skill, kind, caller}`, where `skill` is a built-in id or `custom`, so tenant Skill ids, names, and requested identifiers never become labels. A successful model read also carries `_meta["opengeni/skillUse"]` (resolved id and source, ledger revision or whole-artifact digest, result kind, returned bytes, whether the Skill was in this turn's model-visible index, and whether `skill_search` returned it earlier in the attempt). MCP `_meta` never reaches the model, so the model-visible result and model history stay byte-identical; only the `agent.toolCall.output` event projection keeps the fact. Codemode results never carry it, and it is dropped rather than let a result cross the 1 MiB model-visible cap. `@opengeni/contracts` exports `SkillUse`, `SkillUseSource`, `SkillReadKind`, `SKILL_USE_META_KEY`, and `skillUseFromToolOutput` (the writer schema is closed; the reader drops fields a newer writer adds instead of the whole fact); `@opengeni/runtime` exports `skillCatalogEntryIds` and `modelToolResultFits`.
- 14990d0: A task started from Slack now starts from what the workspace offers every new session instead of the person's last website composer selection. Connectors follow the workspace default connector policy (including the person's own personal connections when that policy includes connected servers, still executable only through the frozen delegation snapshot), OpenGeni tools follow the workspace default selection, and the Sandbox Environment and its Variable Sets follow the workspace default. Only an explicitly chosen model carries over. Mentions, commands, DMs and shortcuts now always add the read-only Slack context tools, including when the workspace has its own default OpenGeni tool selection; reactions still do not.

  Repositories are the person's own recently used repositories in that workspace: those on the top-level sessions they started there in the last 30 days, most recent first, at most five, and only through their current entry in the workspace GitHub App catalog (same catalog and `github:use` permission as the website picker), on the default branch. Archived and empty repositories are skipped. A person with no recent repositories gets none; GitHub is asked only when there is something to look up, and an outage starts the task without repositories. These repositories are attached best effort.

  Repository resources gain an optional `optional: true` flag (contracts and SDK). A failed clone of such a repository logs a warning, is reported as `skippedOptionalRepositories` on the `repository-clone` operation event, and no longer fails sandbox setup; a repository without the flag keeps the strict behavior. `GitHubRepository` gains optional `archived` and `sizeKb`, filled from GitHub when reported.

  The Slack acknowledgement adds one line naming what the task started with, for example `Using connectors: Gmail, Linear; repos: opengeni.` It names only connectors the first accepted turn can reach, so a personal-only connector the person never connected is not claimed. The line is frozen on the interaction when its session binds (rolling migration 0529 adds the nullable `slack_interactions.session_defaults_line`), so a repaired acknowledgement re-renders identical bytes. A Slack message or a reacted-to message that links a workspace or session on a different deployment under the same parent domain (for example staging versus production) now carries a model-context note, so the agent says the link is for the other deployment instead of reporting the session as not found.

  Breaking: `@opengeni/core` removes `getActorNewSessionDefaults`. Use `getActorNewSessionModelChoice`, which returns only an explicitly chosen model policy. `@opengeni/db` adds `SlackInteraction.sessionDefaultsLine`, an optional `sessionDefaultsLine` input to `bindSlackInteractionSession` (written only by the bind that wins), `listRecentSessionRepositoryResources`, and `getSessionFirstTurnConnectionAuthority`.

- d1f4724: Every accepted turn now records the product surface its request entered through: `web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`, `voice`, `site`, `automation`, `mcp`, or `system`. Slack, realtime voice, automations and maintenance name their surface; other requests derive it once from the verified access path (a managed or local browser session is `web`, an API or configured key is `api_key`, signed delegation or an external actor is `embedded`, workspace MCP OAuth is `mcp`, an agent attempt is `agent`, and a validated Site origin is `site`, including follow-up Send and Steer from the Site bridge). A scheduled occurrence records `scheduled` and another agent's message records `agent`, so scheduled runs no longer look like generic system work; other machine turns inherit the session's latest surface. `origin` is unchanged. Embedding hosts that call core directly can pass `surface` to `createSessionForRequest` and `acceptSessionUserMessage`.

  The durable host export carries `surface` and `modelProvider` (the provider family from the turn's execution policy, with operator-configured providers reported as `registry`) on session events and usage facts, and `toolFamily` on `agent.toolCall.created` (a first-party tool name, `integration:<reviewed domain>`, or `custom`). The worker stamps `toolFamily` on the tool-call event payload. All values come from fixed lists and carry no content. Rolling migration 0533 adds the immutable, checked `session_turns.surface` column, the three export columns, and the `host_export_claim_analytics_sidecars` companion, which inherits the claim function's exporter grants. Published export function signatures are unchanged.

### Patch Changes

- 3dc46a8: When a step needs a Variable Set the current session does not have, agents run that step in a child session created with it instead of asking the user to attach it.
- 378327b: Emit one `agent.message.completed` per assistant message with its `phase` and, when the provider sent one, its `messageId`. Runtime normalization read a text field that Agents SDK message items do not have, so no per-message completion or phase ever reached events. Deltas now carry the phase a Responses provider declares, also through compact delta coalescing. An undeclared message gets the SDK's own rule: `commentary` when the same response asks for client tool work (including a client tool search) or ends with a later message, `final_answer` for the message the SDK returns. A Responses message completes as soon as it finishes, before the next message streams, instead of after the whole response. The worker skips the phase-less settlement copy once the stream completed the final text.

  Commentary is activity: it no longer marks a session unread (rolling migration 0527 indexes the new attention predicate), wakes `session_wait` change mode, becomes a Slack post, or enters the SDK chat reply. A turn that settles with only commentary still replies with its latest note. When a human or API message's turn ends waiting for input (`wait_for_input`), settlement records its latest assistant message on `turn.completed` as `reply` (the output stays empty; a child an agent spawned and a scheduled, automation or maintenance session's first turn record none), so a status answer given before waiting again marks the session unread and becomes a Slack post with the requester mention while delivery stays open for the result; stored history keeps the provider's phase. The SDK chat fold completes each segment by `messageId`, so a note completed after its answer streamed never repeats the answer. The MCP conversation view labels commentary, `latest: "terminal"` skips it, and the React timeline knows a streaming note is commentary from its first delta. `phase` stays optional.

  Older SDK clients see the new completions too: their live reply now separates a note from the answer that follows it in the same response with a blank line (it was run together before), and `history()` lists each completed note as its own assistant message. Roll the API before the workers: an older API process next to a newer worker can briefly post notes to Slack, wake `session_wait` change mode on them, and mark sessions unread for them.

- aad6598: Claude subscription setup and replacement require only the setup token. Observe
  provider usage and reset windows from ordinary model responses, including quota
  errors, and expose scoped cached reads and authorized refreshes. Preserve the last
  reading when inference-only tokens cannot use the separate usage endpoint; fence
  cached readings against credential replacement and revocation.
- 6146167: `code_search` never searches or returns platform credential material. `.opengeni/` (Codemode tokens, Git credential files and bindings), `.azure/` (the Azure CLI login cache) and `.config/opengeni/` (Connected Machine enrollment credentials) are excluded at any depth from every ripgrep call, and an explicit path into one of them, in any spelling or through a symlink, is ignored.
- 8d2bcdf: Keep agents in the current execution attempt while awaiting Codemode calls, and explain how to inspect retained receipts after an attempt expires without replaying mutations.
- a5e93ba: Background commands that finish quickly but print a lot of output are now recognized as finished on the next background check instead of staying "running" for hours. Their sandbox can then save its workspace and go idle normally, instead of being held until the provider's 24-hour limit ends it. A command's saved output keeps its first 16 MiB and its final part, with a note where output was skipped.
- cb25b14: Agents skip the opening progress update only when they expect to answer within about 20 seconds, down from about a minute, so a request that takes longer shows its first message sooner.
- d480872: Agent links to OpenGeni objects now work inside an embedding product. `artifact:` files download by default from `SessionConversation`; sandbox-path downloads require explicit proxy `sandboxFiles: true` and use bounded, no-symlink reads within the session working directory. Editable artifacts and Sites route through a new `resolveLink` prop (`MessageTimeline`, `SessionConversation`, `Markdown`, `OpenGeniLinkProvider`) instead of rendering console paths that 404 on the host origin. Invalid reserved references render unavailable. `parseOpenGeniLink` in `@opengeni/sdk` classifies the same hrefs for non-React clients and preserves validated console return hints. Editable-artifact export uses configured exporter capabilities and preflights the exact format and options before creating a snapshot or pinning a version. Stock deployments serve spreadsheet XLSX; the artifact Skills stop promising unsupported PDF/DOCX/PPTX exports.
- a6644b6: Bundled integration guidance now defaults to embedding the full React
  `SessionConversation` behind the packaged SDK session proxy, lists headless
  hooks, SDK-only, the workbench, and the text-only chat facade as deliberate
  deviations, and no longer suggests linking to stock OpenGeni as an embed.
- a6644b6: Bundled integration guidance adds build gotchas (always pass `baseUrl`,
  per-session MCP servers must also be selected in `tools` and be publicly
  reachable, `sandboxBackend: "none"` for pure chat/tool agents, pause vs
  cancel for Stop, scheduled tasks for background agents), a single bundled
  question for the user-owned choices, and the per-user workspace option.
- 6f28afd: A definitively lost managed Modal sandbox no longer dead-ends its sessions. Shared sandbox groups (a parent with its children) now get the automatic checkpoint fallback, and every member receives the durable filesystem-discontinuity warning. When no checkpoint can be restored automatically (no archive, an unverified or legacy archive, an invalid artifact, or a definitive, non-retryable content-integrity failure of the selected checkpoint), the whole quiescent group continues on a new empty workspace after a separate audited decision that warns every member the previous files are not available. Loss must be proven by a loss transition (a failed replacement box never counts), the empty workspace waits until the lost box is past its hard provider lifetime, other restore failures (including a missing archive object, now `archive_object_missing`, or unconfigured archive storage, now `archive_storage_unavailable`) retry the checkpoint with backoff and then wait for an operator, and a complete archive is never bypassed. Ambiguous provider states and live writers in any member still block, unknown command outcomes are never replayed, and the lost archive evidence is kept. Sessions stuck before this release recover on their next turn or Retry. The recovery projection adds `automaticLane` (`checkpoint` or `fresh_workspace`) and, for a timed wait, `availableAt` (when a Retry or a new message can decide again), and the failed-session banner says what Retry will do and when. Rolling migration 0548 requires warning protocol v3 to claim a session with an empty-workspace receipt.
- 32598eb: Expose content-free MCP phase timings and host-owned outbound trace correlation across gateway, credential, transport and persistence boundaries. Preserve W3C sampling flags, credential header semantics, exact execution authority and existing retry behavior.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- f68b176: Preserve workspace model access restrictions when renewing or reconnecting Claude, Anthropic, OpenRouter and Gateway credentials. Bound Claude HTTP error-body reads so stalled diagnostics cannot hide rate-limit/retry information. Associate Claude account-import help and validation errors with its accessible control.
- 126a395: Make agent effort proportional to the request. The operational contract now asks for a direct answer with minimal tool use on simple asks, reuse of the earlier approach on repeat asks, one-sentence progress updates without a forced opening update, answer-first final responses, answers from web or published sources that are short but not partial (the best-supported finding, figures in the user's terms, and a source link beside each study or figure), and reading each Skill once without announcing it. A question asked mid-run gets an answer instead of restarting work; while work is still in flight the agent answers in one or two sentences in the user's terms, naming a blocker only when the user must act on it, and registers the wait again with the earlier reason and remaining time, even with an active goal, so its result still resumes the agent without pushing back a timed recheck, and a question alone no longer resumes a paused goal. Answers stay in chat by default; a document Artifact is created only when the user asks for one or the deliverable is large or meant to be kept or shared, and a session no longer creates a goal only to declare a document. The default persona is a general assistant; it works on a branch with a pull request only when the repository has a remote and git provider credentials, and otherwise leaves changes in the working tree without branch or pull request talk unless the user asks, saying only that the changes are not pushed when the repository has a remote, and the Sites and visualize Skill descriptors apply when the user asks or clearly benefits.
- 359382e: Add attached-browser-only discovery so finding a personal Chrome profile does not load unrelated workspace sessions and saved identities. Expose discovery scope and bridge metadata in the Codemode facade.
- 7a08660: Make a finished child's result carry its answer. An idle `child_terminal_result` now includes optional `payload.finalAnswer`: the child's newest result-bearing answer, frozen by the idle settlement, bounded to 8 KiB UTF-8 with a head/tail truncation marker and a `session_events` pointer to the full text (`childTerminalResultFinalAnswer`, `CHILD_TERMINAL_RESULT_FINAL_ANSWER_MAX_BYTES`). No answer is copied when the child's newest turn failed, was cancelled or superseded, or stopped at a segment limit. A turn claimed only to continue the child's goal (for example one that confirms and completes the goal after the answer) no longer replaces the answer: the answer is reported with that turn's output after it as `finalAnswer.goalContinuations`, whole when the parts fit the bound (`childTerminalResultFinalAnswerWithGoalContinuations`). Parts that do not fit are reported as the newest part, marked truncated, with `omittedSequences` and a `nextAction` that reads every part, so a child working across goal continuations still reports its final report. The walk stops at a non-answer outcome and at the child's newest goal activation, and a window holding only continuations reports the newest answer alone. The worker's enrichment upsert now keeps the committed answer and evidence instead of replacing them, and an untruncated answer serves as the parent claim's consumption evidence. When a parent's exact live attempt reads a direct child's complete answer through `session_wait` or `session_events` in its own model call (the worker now marks first-party calls with `_meta.opengeniCaller`, `FIRST_PARTY_MCP_CALLER_META_KEY`; Codemode calls do not count), the answer is recorded on the reading turn (`metadata.consumedChildAnswers`, `recordConsumedChildAnswers`) and `session_wait` stops counting that child's result as own pending input (`listOutstandingSessionSystemUpdatesForAttempt`). The attempt's successful completion settlement supersedes each still-pending idle result whose every part it received (`consumed_by_parent_read`), and a result the child commits after that completion is inserted already consumed, without a wake. A read by an attempt that fails or is interrupted suppresses nothing. The operational contract and the `session_create`, `session_wait`, `session_get`, `session_send_message`, and `wait_for_input` descriptions now price a child, prefer a direct answer or reusing an existing child, and steer multi-minute waits to `wait_for_input` instead of alternating `session_wait` and `session_get`. No tool is capped or removed.
- b28d5fa: Reading a session's stored bundled Skill selection now drops ids this build does not know instead of failing the whole session read. Dropping only narrows the stored selection; API input still rejects unknown ids, and keyed create replay still compares the exact stored selection. The bundled `document-parsing` guide now ships the upstream AnyDoc MIT license and a `SOURCES.md` attribution, the runtime package notices cover both AnyDoc-derived guidance copies, and the `skill_install` description no longer claims that `skill_search` returns library ids.
- bcd9988: Give the model the current time without a tool call, and ask supported models for shorter answers. Each claimed user message now carries a separate `[Message sent <weekday> <date> <HH:MM> UTC]` part taken from the turn's durable acceptance time, and each delivered machine-input batch states its `deliveredAt` and every member's `createdAt` (scheduled occurrences add `Delivered:` and `Created:` lines). The times are persisted with the history row, never computed at inference time, and never enter `Agent.instructions`. Agent turns on the Codex subscription, direct OpenAI Responses and Azure OpenAI Responses routes send `text.verbosity: "low"` for GPT-5-family and later models; the new optional `textVerbosity` agent option is omitted everywhere else, so Gateway, OpenRouter, SuperGrok, chat and other compatible routes are unchanged. `reasoning.summary` is unchanged. Realtime voice-call history now keeps a user message's separate parts on separate lines.
- b5a77df: Make rejected tool arguments actionable. When a call does not match the tool's advertised input schema, the gateway error now names each missing, mistyped, or unexpected property (for example `missing required property "context"`), reports up to eight problems plus a count of the rest, and never quotes argument values. `ToolGatewayInputValidationError` gains `issues`, `omittedIssueCount`, and `summary`. The accept/reject decision still stops at the first error; the all-errors pass runs only after a rejection, only for arguments up to 64 KiB serialized, and never runs a `pattern` on a string longer than that subschema's `maxLength`.

  A model MCP call rejected this way now reads "The tool was not called because its arguments do not match the tool's input schema: ... Correct the named properties and call the tool again." instead of "Please try again", so the model fixes the arguments rather than resending the same call. Other thrown MCP failures keep the existing wording. The workspace tool HTTP call and approval routes return the same summary on their `422` (`code: "validation_failed"`, `details.code: "invalid_tool_arguments"` with `issues` and `omittedIssueCount`); the previous body carried only the bare code as its message.

- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [304ddc5]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [a6644b6]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [8019cac]
- Updated dependencies [e14db2a]
- Updated dependencies [e917ce3]
- Updated dependencies [a6644b6]
- Updated dependencies [a6644b6]
- Updated dependencies [d480872]
- Updated dependencies [3f9c757]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [32598eb]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [a6644b6]
- Updated dependencies [a82657f]
- Updated dependencies [3f9c757]
- Updated dependencies [cabfc5e]
- Updated dependencies [8669490]
- Updated dependencies [126a395]
- Updated dependencies [359382e]
- Updated dependencies [2088678]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [12bc3de]
- Updated dependencies [30414a0]
- Updated dependencies [a6644b6]
- Updated dependencies [514f8ea]
- Updated dependencies [8a9d19e]
- Updated dependencies [b28d5fa]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [bcd9988]
- Updated dependencies [b5a77df]
- Updated dependencies [d1f4724]
- Updated dependencies [c823664]
  - @opengeni/contracts@5.4.0
  - @opengeni/sdk@7.4.0
  - @opengeni/config@3.1.1
  - @opengeni/codex@0.2.29
  - @opengeni/observability@0.8.35
  - @opengeni/tool-gateway@0.1.16
  - @opengeni/codemode@0.6.5

## 4.2.0

### Minor Changes

- 585f2c1: Add an operator-disabled ephemeral Chromium BrowserSession mode for disposable sandbox verification. Explicit requests use isolated browser contexts within a trusted actor and placement partition, preserve existing private-profile defaults, and become terminal after shared process loss instead of silently recreating or replaying work.

### Patch Changes

- 74e0dfb: Refresh the default Modal desktop image to the verified publication supporting
  viewport actions and focused DOM reads. Report exact legacy controller schema
  and route mismatches as unsupported controller features without replaying browser
  actions or restarting live sessions.
- 1fa1216: Bind browser viewer input to the frame actually painted, cancel stale queued input
  across navigation and target changes, and preserve ordered scroll input. Treat
  plain upstream gateway failures as transport errors without blindly replaying
  browser mutations.
- d83d5d0: Distinguish Connected Machine self-update drains and admission breakers in errors instead of labeling every refusal as capacity exhaustion. Preserve typed reasons through retry exhaustion without changing retry or execution behavior.
- 9d0c1bb: Clarify that closing a tab does not release its browser process. Guide agents to
  end their completed disposable browser sessions or suspend supported sessions
  that need continuation, while preserving shared and user-owned browsers.
- ec707de: Negotiate bounded viewer typing batches from the active browser controller. Preserve
  individual text events and input order while reducing request overhead; recheck the
  original document fence before each action and discard uncertain queued input
  without replay. Older controllers retain sequential input.
- 82fa577: Use supported transactional file transfers for small in-place editor updates and file creation, avoiding interruption-prone direct replacement writes. Preserve legacy-agent and small-move compatibility.
- 3aab8f9: Allow a single MCP provider to use the existing aggregate tool-count allowance instead of dropping otherwise bounded catalogs above 1,000 tools. Align permissions discovery and explicit tool selections with the same allowance. Preserve definition, response, per-provider and aggregate byte limits and shared count accounting.
- Updated dependencies [74e0dfb]
- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [3aab8f9]
  - @opengeni/config@3.1.0
  - @opengeni/contracts@5.3.0
  - @opengeni/sdk@7.3.0
  - @opengeni/codemode@0.6.4
  - @opengeni/codex@0.2.28
  - @opengeni/tool-gateway@0.1.15

## 4.1.0

### Minor Changes

- 1a427e0: Add the optional Jev-backed `code_search` agent tool. It finds where something is implemented, configured or decided in the workspace in one call and returns verbatim, line-numbered passages with a coverage status. It is controlled by `OPENGENI_CODE_SEARCH_MODE` (`off` by default, `opt_in`, `default_on`, or `experiment` for a fixed per-session half), the `OPENGENI_JEV_*` settings, and a per-workspace `codeSearchEnabled` setting (`null` follows the deployment). Each session freezes its decision when it is created (`sessions.code_search_enabled`, rolling migration 0520, exposed as `codeSearchEnabled` on the session), and children keep their parent's, so later setting changes never add the tool to a running session's cached prompt; only the deployment switch-off and a workspace Off, and undoing them, reach running sessions. Each call records Jev usage per workspace. The Jev key stays on the server (API and worker processes) and never reaches a sandbox or Connected Machine, which only run allowlisted read-only ripgrep and file reads. Windows Connected Machines do not get the tool. `tool_search` now lists every tool the query names exactly before BM25 results.

### Patch Changes

- f3d178b: A model tool call to `knowledge_search` (first-party and Docs MCP) or `knowledge_prepare_save` now receives a compact copy of the result: the same JSON without timestamps, rank score, revision lineage, session and review-batch IDs, default-valued flags, a collection descriptor's `revisionId`, or a `revision.preview` that is empty or already begins a content excerpt starting at offset 0. Every entry and collection ID, `version`, `revision.id`, scope, publication status, title, kind, group and parent ID, description, excerpt, index status and cursor is kept, and a preview with unique text is kept in full. Codemode scripts and every other programmatic caller still receive the exact result. The projection runs at the existing per-caller seam (`projectAttemptToolResultForCaller`, which gains an optional tool identity), after the MCP transport has bounded the exact result; a result still over 1 MiB for the model spills its exact bytes. It affects only new tool outputs and passes any result that does not strictly match the contract through unchanged. On fixtures sized to staging medians a search result shrinks by 44% and a save preparation by 35%.
- 9cdeef1: Git credential provisioning scripts (the repository clone setup and both token refresh commands) now refuse to run unless the sandbox lifecycle hook marks the command as targeting a sandbox. Executed directly on a developer or host machine they exit with status 78 before touching `$HOME/.opengeni` or the global Git configuration, instead of replacing that user's credential helpers. The runtime's clone and renewal hooks add the marker, so sandbox behavior is unchanged.
- 48a8774: Generate automatic session titles on chat-completions providers, such as OpenRouter connections, through one direct request outside the agent runner instead of a runner-only traced call that always failed. Routes without a resolved provider client now take the same direct path. The title request uses the model's lowest runnable reasoning effort and a larger output budget, a response stopped by the output limit keeps only whole words, and inline `<think>` reasoning before the answer is dropped. Automatic titles no longer keep a dangling closing quote or markdown mark from a wrapped title such as `"Pod Crash Debugging"` or `**Pod Crash Debugging**`. The managed OpenRouter free route (`isManagedOpenRouterFreeRoute`: the deployment-funded OpenRouter provider serving a `:free` variant) sends no title request, because it would spend the deployment key's shared per-minute and per-day request limits that users' turns need; those sessions keep the prompt preview until a turn on another route titles them.
- fa12bd4: Keep detached NATS subscription loops from rejecting the process: a poison message or throwing consumer is dropped and logged, and a subscription error such as a permissions violation ends only that subscription instead of reaching the API's fatal unhandled-rejection boundary. A session or workspace-control SSE stream whose live subscription ends fails retryably so the client replays from Postgres, and the auth-callout, Codemode request, and agent-event responders resubscribe with bounded backoff; every unexpected end is counted in `opengeni_nats_subscription_terminations_total` and alerts. Long-lived NATS connections keep reconnecting through repeated auth errors. A freshly created sandbox that misses its command-readiness budget is terminated and replaced at most once per turn attempt after a jittered pause, with outcomes in `opengeni_sandbox_readiness_replacements_total`, and Codex/xAI capacity-wait wakes are spread by a bounded replay-safe jitter so a capacity reset no longer resumes every waiting turn at once.
- 36e1764: An exhausted model-provider quota no longer retries. A daily or monthly allowance (for example OpenRouter's `free-models-per-day` cap or a requests/tokens-per-day limit), a used-up quota (`insufficient_quota`), an account out of credits (HTTP 402), or a 429 whose provider retry hint exceeds 15 minutes now fails the turn at once with the new `provider_quota_exhausted` code, `retryable: false`, a `quotaScope`, plain-language copy, and the provider's text as `detail`, instead of five paced same-turn recoveries. Ordinary per-minute rate limits, and quota wording whose provider retry hint is a minute or less, remain `provider_rate_limited` and retryable. `@opengeni/runtime` exports the classifier (`classifyProviderQuotaError`), and model clients that let the OpenAI SDK retry classify the exact SDK error for a 429 and mark an exhausted one `x-should-retry: false`, so the SDK does not replay it either and both decisions always agree. Google's generic `RESOURCE_EXHAUSTED` status and snake_case per-minute metric ids (Vertex `requests_per_minute_per_project`) stay retryable. A quota-refused compaction request records the same `quotaScope` marker, and failed session detail projects it. Codex and SuperGrok subscription transports keep their credential-rotation and capacity-wait semantics.
- c1756ef: Make operational signals truthful: the session recovery backlog no longer counts effectively paused sessions as stale, a read-only first sandbox probe that finds no path is recorded as a completed startup phase, Knowledge index deferrals log a content-free cause, and repeated warnings can be throttled per key with a suppressed count.
- Updated dependencies [084616e]
- Updated dependencies [b6d65a1]
- Updated dependencies [1a427e0]
- Updated dependencies [d582db0]
- Updated dependencies [6eb431b]
- Updated dependencies [48a8774]
- Updated dependencies [e422b62]
- Updated dependencies [f48191e]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0
  - @opengeni/sdk@7.2.0
  - @opengeni/config@3.0.0
  - @opengeni/codemode@0.6.3
  - @opengeni/codex@0.2.27
  - @opengeni/tool-gateway@0.1.14

## 4.0.3

### Patch Changes

- 6de2d5d: Clarify bundled integration guidance with lightweight product choices and actionable credential, deployment, and verification steps.

## 4.0.2

### Patch Changes

- c41aecd: Fix attached-browser event pagination and dedicated-tab creation, isolate concurrent macOS native capture helpers, separate still screenshots from live-stream reads, and serialize exact frame bytes. Preserve bounded controller diagnostics, read legacy browser capabilities conservatively, and respect explicit placement and identity when reusing interaction resources. Install matching agent and controller builds together; native capture uses protocol version 3.

  Clean up partially allocated virtual desktops when a required executable is missing instead of letting an unhandled spawn error terminate the controller.

- e65a4ac: Document the Connected Machine native client's offline document-ID helper for
  artifact authoring when the JavaScript client is unavailable. This workflow
  requires an agent binary with the `codemode document-id` command; existing
  artifact authorization and inspected-head edit requirements are unchanged.
- 22b2dd5: Recover Modal command-router DNS failures when the provider omits the default port.
- Updated dependencies [31cf6ac]
- Updated dependencies [3d33f17]
- Updated dependencies [c41aecd]
- Updated dependencies [23f4717]
- Updated dependencies [d0b5efd]
  - @opengeni/config@2.1.1
  - @opengeni/sdk@7.1.1
  - @opengeni/contracts@5.1.1
  - @opengeni/codex@0.2.26
  - @opengeni/codemode@0.6.2
  - @opengeni/tool-gateway@0.1.13

## 4.0.1

### Patch Changes

- 701ea95: Preserve the original shell command when adopting background processes, so running command rows and completion notices show the command instead of execCommand. Keep long command rows ellipsized and expose their saved preview on hover and expansion.
- e9c4379: Resolve published-file Markdown links through host navigation, expose message presentation in SessionConversation, and document exact retained-file link/embed syntax.
- d92af11: Keep original command text through ambiguous launch recovery and persist it separately from bounded previews. Preserve whitespace, mark clipped previews with an ellipsis, and show complete commands on expansion and hover.
- f60ca2b: Raise Skill folder limits eightfold to 1,024 files, 2 MiB per file, and 8 MiB total, while retaining bounded reads and existing validation.
- 86c710a: Expose a first-party Connected Machine enrollment-token tool with existing enrollment-management authority, short-lived tokens and deployment-bound installer commands. Include agent guidance without introducing an additional approval flow.
- 2f8bc58: Use bounded readable MCP tool aliases while preserving exact account routing and historical approval rehydration. Retain action and account display metadata in native and Codemode timeline events and approval cards without changing execution or approval identity. Legacy opaque calls resolve only against the current authorized tool catalog.
- a184108: Teach agents that a Site reaches OpenGeni models and tools through the host bridge and never needs its own server. Ask about external commitments or material architecture changes beyond the authorized scope while preserving established and delegated choices.
- Updated dependencies [a642885]
- Updated dependencies [793a6c9]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [a11d810]
- Updated dependencies [86c710a]
- Updated dependencies [ab3adb3]
- Updated dependencies [2f8bc58]
- Updated dependencies [a11d810]
- Updated dependencies [90e089a]
  - @opengeni/codex@0.2.25
  - @opengeni/config@2.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/sdk@7.1.0
  - @opengeni/codemode@0.6.1
  - @opengeni/tool-gateway@0.1.12

## 4.0.0

### Major Changes

- 1bfb6a4: Remove Packs and their Workflow templates from the application, public clients,
  runtime, and active database schema. Plugins, Skills, Connections, sandbox
  environments, Knowledge, scheduled tasks, and event automations remain independent.

  PR Review now has its own setup authority and fixed automation template. Generic
  automation routes cannot mutate review-owned sources or triggers. The API contract
  revision changes; deploy matching server and client versions together.

  Migration 0482 is a destructive maintenance cutover: drain all API and worker
  database clients, settle Pack-related operations and queued Pack automation work,
  then apply migrations and provision roles before starting only matching binaries.
  It removes Pack data without a compatibility layer or data-preservation migration.
  Historical events mixing Pack and independent automation work block the cutover
  for explicit operator resolution; independent execution history is never silently deleted.
  Customized, shared, and re-scoped Skills, Connections, and session history are
  preserved; source-only Skills lose their active distribution owner.

### Minor Changes

- 6d0a4de: Include opengeni-client in the default Skill catalog in local, self-hosted and
  managed deployments. The repository guide is the sole authored source; generated
  runtime assets include every reference and require no Pack, installation, network
  fetch or sandbox to read. Explicit bundledSkillIds selections still narrow it.

  Improve adaptive resource discovery, UI selection, runtime behavior, tool data
  semantics, and outcome-based verification without prescribing a fixed product
  architecture or answer format.

- c64a94f: Support simultaneous authorized personal and workspace MCP account attachments with immutable account-qualified routing, sender isolation, and scheduled execution binding. Move attachment controls inside Connectors with readable ownership labels; keep account setup on the Capabilities page.

### Patch Changes

- a6d3e4a: Route persistent behavior to scoped workspace instructions or applicable Skills
  instead of retrieval-only Knowledge. Make the routing and safe instruction-edit
  guidance unconditional, reinforce it in save tools and Skill guidance, and retain
  the existing scope and Agent learning controls.
- c31a951: Add connection-bound MCP tool permission discovery and Allow/Ask/Block management through the existing approval ledger, enforced consistently for direct tools and Codemode.

  Let workspace-default sessions inherit newly connected apps while retaining per-session connector exclusions and exact explicit selections. Present connected apps, logos, health, and reconnection in the composer connector menu. Keep internal runtime controls out of workspace settings and use Capabilities consistently in settings navigation.

- 348e54d: Use Sandbox Environment terminology in user-facing controls, errors, tool descriptions, and runtime guidance. Existing rig routes, tool names, IDs, permissions, and stored definitions remain unchanged.
- d1ab270: Persist configured skill catalogs as versioned conversation context, preserving prior prompt history across catalog updates, retries, compaction, and forks.
- c3f1705: Handle an explicitly disabled MCP approval policy when rebuilding connection-backed agents. Preserve connector authorization and action-policy checks while avoiding a startup TypeError after approval settings change.
- 9de8e51: Route missing integration setup through provider-neutral catalog discovery and the shared human authorization card, with an explicit next action for every eligible catalog integration. Continue account selection and installation through owner authorization without an extra launch click, and open repository configuration in a separate tab.
- a74ea02: Await release-matched client preparation before publishing a supported mid-turn
  managed home replacement, fenced against its exact lease and provider. Join
  concurrent home resolutions, preserve the prior route on preparation failure,
  and leave unchanged identities and Connected Machine clients untouched.
- 9a7931c: Observe the fixed Modal materialization visibility probe through its own
  cancelable provider cursor instead of borrowing the parent mutation's retained
  command handle. Preserve actual failures and unconfirmed deadline evidence
  without retrying materialization or agent work.
- 3fa175e: Provide bundled OpenGeni product help with official documentation links,
  integration and billing boundaries, and dependency recovery guidance. Hosts can
  exclude it with the existing bundledSkillIds selection, including an empty list
  for embedded agents. Update the canonical integration guide.
- 332a02d: Accept an explicit null skill-review reference for ordinary structured human-input questions while retaining strict validation of real review references and their host-owned confirmation presentation.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- 0a41330: Reuse the fully prepared model request for remote compaction, including sandbox instructions, filtered tools, and model settings. Prepare operator and pre-turn compaction through the same model boundary without sending ordinary inference. Capture compaction requests in model diagnostics.
- e261b39: Retain background command outcomes without starting a new agent turn unless the session is explicitly waiting for input. Let compatible command notices accompany later input without blocking messages behind a command backlog. Coalesce different originating turns only when their resolved human and complete inherited execution authority match, retaining original lineage and existing batch limits.
- f90d628: Add durable native supervision for supported stock Modal non-PTY commands. Retain
  the idle invocation before provider dispatch and user-code release, verify native
  capability on the exact warm instance, persist descendant-quiescence proof
  before supervisor acknowledgment, and fence canonical settlement on provider exit
  plus captured output. Deadline cancellation keeps a monotonic stdin fence without
  cancelling ordinarily adopted background commands. Unsupported and legacy paths
  remain explicit and cannot manufacture supervision proof.
- ac006ef: Add opt-in durable GPT-6 Astra reasoning effort updates with a stable request-level baseline, retry fencing, SDK replay, and explicit compaction restoration. Disabled by default pending live backend verification.
- d3672c0: Measure workspace capture gate waits on every routed sandbox operation, including
  mid-turn and API-direct operations, without changing provider-call accounting or
  admission guarantees. Record physical warm capture and publication duration at
  actual settlement, including captures that outlive the initiating caller.
- d84b1a3: Preserve sandbox visibility-check command evidence in durable turn failures and
  expose bounded, explained failure categories on the Runtime Failures dashboard.
- 7e2436a: Keep ordinary chat attachments out of Knowledge unless selected as useful evidence or a reusable reference. Distinguish supporting evidence from discoverable references, preserve exact originals and revisions, and add read-only collection and duplicate discovery before saving. Includes maintenance migration 0469; old runtimes must be drained before activation.
- bfc92c2: Preserve reasoning configuration during remote compaction, retain turn-scoped operational notices in conversation history, and keep attachment receipt text stable across metadata refreshes.
- bd6319b: Detach standalone compaction from the completed SDK Runner trace without changing its provider-visible request prefix.
- c66ba31: Unify interactive and trusted-backend OAuth setup on native workspace connections
  with optional canonical-user ownership, persisted lifecycle bindings, native
  credential refresh, and captured execution authority.

  Remove the superseded host binding, delegation, and credential-resolver API/SDK
  surfaces and runtime configuration. Migrate integrations to ordinary OAuth
  connections before upgrading; retired host selections are rejected rather than
  translated or silently replaced. Apply the matching database migrations and role
  provisioning with the runtime. Historical records remain preserved. See
  `docs/remote-mcp-credentials.md` for the cutover contract.

  Share connection setup, provider identity, loading states, conversation cards,
  composer, and activity surfaces between the console and React SDK. Preserve
  personal-account consent and native sharing authority, and keep interaction-only
  connection and command panels outside the initial session bundle.

- 0ea365c: Route user-facing reports, including secondary audit outputs, to native document
  Artifacts before authoring. Persist explicit report requirements and require
  server-verified current-head inspection evidence at goal completion, preserving
  ordinary chat, internal worker findings, code navigation and explicitly requested
  local-file workflows. Keep unavailable or failed report delivery incomplete
  instead of silently substituting sandbox links.
- a74ea02: Deliver verified release-matched CLI and ESM Codemode clients during managed
  sandbox setup, including warm boxes with older baked clients. Select immutable
  content-addressed client paths per command without changing sandbox manifests,
  catalog integrity, authorization, or the public operation journal.
- Updated dependencies [6d0a4de]
- Updated dependencies [c64a94f]
- Updated dependencies [c387603]
- Updated dependencies [3b73fc0]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [c702159]
- Updated dependencies [c8bb974]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [1cb688d]
- Updated dependencies [9d9b94b]
- Updated dependencies [621201d]
- Updated dependencies [f90d628]
- Updated dependencies [a6251eb]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [1641006]
- Updated dependencies [c9e2743]
- Updated dependencies [7e2436a]
- Updated dependencies [0bf014d]
- Updated dependencies [c2b66d5]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
  - @opengeni/contracts@5.0.0
  - @opengeni/sdk@7.0.0
  - @opengeni/codex@0.2.24
  - @opengeni/config@2.0.0
  - @opengeni/codemode@0.6.0
  - @opengeni/tool-gateway@0.1.11

## 3.0.1

### Patch Changes

- 7746251: Prevent agent-authored workspace instruction changes from replacing the complete active policy, fence unsafe older pending revisions at approval, and show reviewers the current and proposed instruction text before approval.
- 85cafd0: Add a shared workspace/session artifact catalog over existing Sites, editable artifacts, generated images, and published files. Keep file bytes and content authorization in their existing domains, expose bounded filtered discovery through the SDK, and retain explicit sandbox-file publication provenance. The web Artifacts library includes type/search/sort controls, grid/list views, retained image previews, and file viewers that do not wake compute. Published images use the shared chat image/lightbox presentation; ordinary HTML file downloads remain non-executable.
- Updated dependencies [084e56b]
- Updated dependencies [7746251]
- Updated dependencies [37f16c2]
- Updated dependencies [85cafd0]
  - @opengeni/capabilities@0.3.4
  - @opengeni/contracts@4.1.0
  - @opengeni/sdk@6.1.0
  - @opengeni/codemode@0.5.9
  - @opengeni/config@1.2.2
  - @opengeni/tool-gateway@0.1.10

## 3.0.0

### Major Changes

- efeaa9c: Replace autonomous Memory and reviewed Knowledge authoring with structured Knowledge entries, exact revisions, evidence, groups and nonblocking review. Add centralized Agent learning defaults with chat and scheduled-task overrides, private original-file ownership, canonical source preparation and rebuildable retrieval. Retire legacy Memory/learning mutation APIs and SDK methods; migration 0461 requires a drained maintenance cutover and the matching runtime. See docs/knowledge.md and docs/deployment.md.

### Patch Changes

- 750060c: Support inline HTML visualizations, retained images, and embedded Sites in chat. Add a plain HTML Site client, preserve application request headers through the shared bridge, document visualization workflows, and use Image 2.5 Sunburst for Codex image generation.
- 123cf57: Make agent-authored workspace instruction changes non-destructive: append new rules by default, require one exact anchor for edits or removals, and reserve complete replacement for an explicit mode while preserving baseline conflict checks and instruction budgets.
- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/config@1.2.1
  - @opengeni/sdk@6.0.0
  - @opengeni/codemode@0.5.8
  - @opengeni/codex@0.2.23
  - @opengeni/tool-gateway@0.1.9

## 2.6.0

### Minor Changes

- e41027c: Add opt-in MCP operation outcome recovery through a configured read-only provider receipt tool. Persist exact operation identity before dispatch, retain original invocation outcomes separately from late receipts, and revalidate current authority across accepted attempts without replaying mutations. Preserve arbitrary SDK call IDs as correlation rather than replacing UUID operation identity.

  Apply the additive operation-ledger migration and runtime-role provisioning, and upgrade all claim-capable workers to the membership-first lock order before enabling provider mappings. Providers must implement the documented observation contract; unsupported providers and historical operations without captured authority are not automatically recoverable.

- d08dbb6: Support capability-gated transactional large-file edits on Connected Machines,
  with bounded transfers, verified outcomes, and live authorization checks. Keep
  legacy agent writes compatible and report oversized outbound requests accurately
  instead of marking a healthy agent offline. Native agent support is required;
  unsupported filesystem semantics fail closed.

### Patch Changes

- 4661bbd: Recommend a 10-second default wait for foreground commands in agent instructions.
- 8a60104: Record Gmail startup authorization failures in diagnostics and let agents request in-conversation consent for enabled personal integrations whose tools are unavailable. Personal access continues to require the owner's explicit session grant.
- 1598498: Read repository Skill descriptions as YAML and advertise exact source-qualified identifiers with a live repository reader. Preserve sandbox-free managed Skill reading and sandbox attempt authorization. Valid multiline YAML descriptions retain their text; symlink entrypoints are excluded consistently with repository reads.
- Updated dependencies [4e2b59d]
- Updated dependencies [4e2b59d]
- Updated dependencies [e41027c]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [d08dbb6]
  - @opengeni/sdk@5.1.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@1.2.0
  - @opengeni/tool-gateway@0.1.8
  - @opengeni/codemode@0.5.7
  - @opengeni/agent-proto@0.6.0

## 2.5.3

### Patch Changes

- e1a50ba: Spool Linux host-backed workspace archives through capture, object storage, and cold restore instead of materializing whole JSON/base64 payloads. Isolate each upload at a fresh physical locator and verify stored bytes without assuming conditional-PUT support. Preserve legacy locators, archive format, configured restore limits, and lease capture/publication authority; retain candidates after ambiguous publication outcomes.
- Updated dependencies [e1a50ba]
  - @opengeni/contracts@3.0.2
  - @opengeni/codemode@0.5.6
  - @opengeni/config@1.1.2
  - @opengeni/sdk@5.0.5
  - @opengeni/tool-gateway@0.1.7

## 2.5.2

### Patch Changes

- 6a60a58: Canonicalize typed Skill review cards using host-owned choices. Allow explicit
  authorized Save/Don't save responses to existing exact-bound cards with the
  legacy Other flag and null option descriptions, without rewriting cards,
  manufacturing consent, or weakening human, tenant, turn, or revision fences.
  Apply rolling migration 0458; pre-0435 runtimes remain unsupported.
- Updated dependencies [6a60a58]
  - @opengeni/contracts@3.0.1
  - @opengeni/codemode@0.5.5
  - @opengeni/config@1.1.1
  - @opengeni/sdk@5.0.3
  - @opengeni/tool-gateway@0.1.6

## 2.5.1

### Patch Changes

- be17b8e: Remove the SDK Skill loader capability and use eager sandbox-free Skill reading
  with a turn-prepared descriptor index. Keep on-demand checkout and repository
  Skill discovery separate, and render Skill tool calls consistently in the timeline.

## 2.5.0

### Minor Changes

- cffd21b: Add organization-scoped external users, explicit native identity linking, shared
  white-label Connect flows and Site lifecycle/bridge surfaces. Add opt-in durable
  host-MCP delegation and renewal while preserving simple short-lived credentials,
  existing schedule authority and approval behavior. Share native/embedded device
  polling and setup components, and synchronize developer integration Skills with
  the installable Product Integration Pack.

  Database migrations 0437–0457 require the documented maintenance/cutover procedure;
  older API and worker writers must not be restarted after activation. Provider
  OAuth applications and host resolvers remain deployment configuration, not
  automatic external provisioning. No package is published by this changeset.

### Patch Changes

- Updated dependencies [cffd21b]
- Updated dependencies [f8be7df]
- Updated dependencies [cffd21b]
  - @opengeni/contracts@3.0.0
  - @opengeni/sdk@5.0.0
  - @opengeni/config@1.1.0
  - @opengeni/codemode@0.5.4
  - @opengeni/tool-gateway@0.1.5

## 2.4.5

### Patch Changes

- 5b17932: Make bundled runtime skills authoritative and remove their duplicate repository-agent skill sources.

## 2.4.4

### Patch Changes

- 5249b0d: Detach provider response item identities from portable checkpoint requests while preserving inline history and tool call/result correlation. This prevents Azure from rejecting a message whose opaque reasoning identity was omitted during compaction. Classify the known rejection without persisting provider message content.

  Explicitly disable tool selection for Azure-profile Responses checkpoints so historical tool records cannot yield a new tool call instead of summary text. Empty/provider failure safeguards remain unchanged.

## 2.4.3

### Patch Changes

- 8a55774: Preserve the original Modal SDK observer when setup or readiness commands yield, without colliding with retained command handles or replaying commands.
- Updated dependencies [1b0f4f2]
  - @opengeni/contracts@2.15.2
  - @opengeni/sdk@4.0.2
  - @opengeni/codemode@0.5.3
  - @opengeni/config@1.0.4
  - @opengeni/tool-gateway@0.1.4

## 2.4.2

### Patch Changes

- 068be26: Complete a Skill save in the same transaction as its one verified human chat decision. Show the full immutable Skill folder, preserve exact scope and revision checks, and refuse delegated, stale, or mismatched approval. Autonomous saves activate directly; declining a proposal preserves existing active guidance.
- 69924e8: Preserve structured model-history ordering through PostgreSQL replay and pending-tool recovery. Retain authorized uploaded images across turns and compaction input, preserve images in retained messages, and include their projected token cost in compaction retention budgets. Migration requires draining writers.
- d1cb266: Keep automatic history filling from evicting the latest reply or cycling between older and newer pages. Preserve explicit history navigation and stable jumps back to latest. Retain provider message identity so assistant chunks interleaved with tool activity remain one message without merging distinct replies.
- 2fa33e4: Unify installed and authored workspace Skills behind one versioned text-folder
  store and shared editor. Derive names and descriptions from mandatory SKILL.md
  frontmatter, provide eager sandbox-free reading with exact requested paths, and
  expose lazy search, install, save, checkout, and publish tools under workspace
  Learning policy. Preserve workspace customizations on source updates and let
  embedding hosts narrow bundled guidance independently of lazy tool discovery.

  Migration 0433 is a maintenance cutover: drain old runtimes and use the
  parser-backed migration runner. Preserve historical snapshots and archive legacy
  configuration before conversion; invalid or pinned headerless configuration
  requires explicit repair before migration. See docs/skills-lifecycle.md for the
  deployment procedure and compatibility boundaries.

- Updated dependencies [068be26]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1
  - @opengeni/sdk@4.0.1
  - @opengeni/config@1.0.3
  - @opengeni/codemode@0.5.2
  - @opengeni/tool-gateway@0.1.3

## 2.4.1

### Patch Changes

- 392c575: Retain Modal command handles, provider execution identities, output, and exact exit status across provider-client reconstruction. Persist stream pages before acknowledging their cursors, and treat unavailable historical locators as unknown rather than proof of process loss. Execution status is provider-owned and never read from sandbox-writable files.
- befd389: Preserve prompt-cache reuse across turns with unchanged governance by keeping attempt-specific snapshot receipt UUIDs out of system instructions. Stable content hashes, policy revisions, and skill retrieval handles remain model-visible; exact-attempt snapshot IDs remain in durable audit records.
- f3bd0d0: Preserve unknown Modal command observations instead of falsely settling local SDK handle loss as physical process loss. Retain exact command holders with explicit deferred/quarantine diagnostics while allowing the original owner's terminal proof to settle normally.
- 5904fd1: Remove the Site SDK endpoint allowlist. Workspace API requests now reach ordinary authorization handlers in published Sites and sandbox previews; tenant routing, agent permission limits, and direct integration-tool checks remain unchanged. Clarify the distinction between authoring, preview, and viewer access in the Sites skill, including honest reporting of viewer-only verification.
- 29551cb: Clarify that ancestor Pause interrupts the calling agent and that accepted coordination messages require identity-correlated delivery and result verification. Preserve existing recursive controls and discourage duplicate unconsumed messages.
- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [9827c25]
- Updated dependencies [5904fd1]
- Updated dependencies [14dd6fe]
  - @opengeni/contracts@2.15.0
  - @opengeni/sdk@4.0.0
  - @opengeni/codemode@0.5.1
  - @opengeni/config@1.0.2
  - @opengeni/tool-gateway@0.1.2

## 2.4.0

### Minor Changes

- fa12951: Separate command interaction from session history. Add bounded retained-output command reads and use the same operation for command waits. Terminal reads observe completion and suppress only still-pending completion notifications; running reads, claimed notifications, and historical tool results remain unchanged.

  Make session history conversation-first with complete-message pagination and explicit results, tools, and debug views. Preserve cursor detail selection, provide oversized-message continuation, and keep queued prompts distinct from processed conversation. Update concise model guidance for the new surfaces.

  `command_wait` now uses `waitSeconds`, an output cursor, and the same flat result as `command_read`; clients using the previous command wrapper must update. Apply the additive command-observation migration before starting the new readers.

- 575af5b: Expose workspace project management through MCP, including shared pins/order, session filing, project-filtered discovery and project selection at session creation. Bundle concise, on-demand project organization guidance for every agent, independent of compute backend and retain existing session authorization checks.

### Patch Changes

- 7dac7e3: Clarify that default CLI discovery lists every authorized tool with compact per-tool summaries, without schemas or an output-size cutoff.
- 22a6704: Correct oversized session-message continuation with bounded source slicing, preserve typed runner terminal failures during command observation, and keep retained command output readable when live refresh encounters a recognized temporary transport failure. Refresh fallback rechecks API authorization and explicitly marks unavailable freshness; it does not mask integrity or authorization errors.
- c1dc59b: Guide agents through compact Codemode discovery followed by explicit single-tool schema inspection before calling an unfamiliar tool. Preserve the same authorized execution path for stock and Connected Machine CLIs.
- 09de906: Open absolute file links outside a Connected Machine session's working directory, including sibling worktrees. Preserve route identity checks and managed sandbox confinement.
- d8a70ec: Enforce the first-party MCP tool ceiling on current-human gateway and OAuth consent surfaces, propagate MCP OAuth deployment settings, and hide the undeliverable Sites Skill on Connected Machines.
- d06450c: Capture final provider HTTP request bodies for the context inspector, including conversation input and provider-normalized tools/settings. Keep unsupported or oversized captures explicitly unavailable, label section/item token estimates, and preserve transport cancellation and streaming behavior.
- c69ad5f: Preserve externally managed history across opaque compaction checkpoints and verify conversation persistence before continuation. Reject shifted history prefixes and conflicting saved items instead of silently losing completed work.
- 1c4b707: Expose goal_resume so agents can resume any paused goal without a pause-reason restriction; include it for existing sessions with goal_pause.
- 712967e: Recover typed Undici socket disconnections during safe first-party MCP initialization and tool discovery, while preserving terminal authentication failures and avoiding retries of tool invocations.
- ccbf227: Pin the project-local Site CLI alongside SDK packages so sandbox image age cannot select an incompatible catalog client.
- 66326b3: Compose Site package-version metadata in the skill manifest without writing into the worker application directory.
- b272df2: Explain how to correct repository fetch failures, including abbreviated commit references, while preserving valid branch, tag, PR ref, and full SHA behavior.
- eac6a61: End model execution after a successful trusted `wait_for_input` call, including
  calls routed through native shell and Codemode. Preserve settled tool receipts
  and normal worker completion without requiring a final assistant message.
- 2fb17fd: Track published Site session origin automatically; add origin-filtered session
  listing and skill defaults for reusable in-Site conversations. Site provenance
  remains independent of project placement and session authorization.
- 107aa14: Support standard SDK/React conversations in Sites and sandbox previews, direct
  HTML/source uploads, exact deployment package pins, and embedded layout/queue
  defaults. Refresh exhausted Grok capacity after external resets.
- 9e412ef: Add bounded tool listing and exact-name schema disclosure as a recovery path for keyword-search misses across native and generic transports. Backfill search results after schema-budget exclusions without changing authorization, approvals, or eager-tool policy.

  Prefer the connection-bound native Codemode client when available so an older installed CLI does not mask the supported Connected Machine path.

  The native Connected Machine client now sends the compiled API contract acknowledgement, with a cross-language parity test, and reports flat contract-mismatch errors rather than hiding their explanation.

  Native Codemode errors retain operation identity, observed outcome, and error details as JSON on stderr. A read-only journal command supports inspection without resubmitting tools. Packaged-client fixture verification covers JavaScript imports, CLI calls, and native recovery without probing customer tools.

- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [52cf486]
- Updated dependencies [1fc0889]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [1c4b707]
- Updated dependencies [cc1bfe0]
- Updated dependencies [3db0b05]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [0c39126]
- Updated dependencies [ba890d1]
- Updated dependencies [0c39126]
- Updated dependencies [4708cfb]
- Updated dependencies [575af5b]
- Updated dependencies [6de9fe3]
- Updated dependencies [cda46e8]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [92cdc31]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/contracts@2.14.0
  - @opengeni/sdk@3.8.0
  - @opengeni/codex@0.2.22
  - @opengeni/config@1.0.1
  - @opengeni/network@0.3.1
  - @opengeni/codemode@0.5.0
  - @opengeni/xai-subscription@0.1.4
  - @opengeni/tool-gateway@0.1.1
  - @opengeni/capabilities@0.3.3

## 2.3.0

### Minor Changes

- 6b65383: Replace goal-scoped long waits with self-only session-level `wait_for_input`, add provider-neutral `command_wait`, and deliver terminal background-command proof as exactly-once durable agent input with workflow wakes for nonterminal sessions while preserving event-only audit for terminal sessions.

### Patch Changes

- Updated dependencies [876396d]
- Updated dependencies [6b65383]
- Updated dependencies [6f84c02]
  - @opengeni/network@0.3.0
  - @opengeni/contracts@2.13.0
  - @opengeni/sdk@3.7.0
  - @opengeni/config@1.0.0
  - @opengeni/capabilities@0.3.2
  - @opengeni/codex@0.2.21
  - @opengeni/xai-subscription@0.1.3
  - @opengeni/codemode@0.4.27

## 2.2.1

### Patch Changes

- 599a64e: Keep model-visible context capture idempotent when an agent is reused across retries or runs.

## 2.2.0

### Minor Changes

- b420912: Show the exact model-visible system instructions, tools, skills, and token counts in the session Debug inspector.

### Patch Changes

- d63ee0f: Keep Connected Machine file links in the target's canonical filesystem namespace, including Windows drive and UNC roots, and reject stale file requests with a retryable route conflict.
- d8f84ac: Report repository Skill discovery timing without double-counting nested routed sandbox work.
- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
  - @opengeni/contracts@2.12.0
  - @opengeni/sdk@3.6.0
  - @opengeni/codemode@0.4.26
  - @opengeni/config@0.23.3

## 2.1.2

### Patch Changes

- 0214875: Price model usage with a 5% default markup and dedicated cache-write rates, and show provider estimates, equivalent OpenGeni credit prices, and actual credit-path prices separately in Insights.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
  - @opengeni/contracts@2.11.1
  - @opengeni/sdk@3.5.1
  - @opengeni/config@0.23.2
  - @opengeni/codemode@0.4.25

## 2.1.1

### Patch Changes

- Updated dependencies [32b9de4]
- Updated dependencies [8f81b57]
  - @opengeni/sdk@3.5.0
  - @opengeni/contracts@2.11.0
  - @opengeni/codemode@0.4.24
  - @opengeni/config@0.23.1

## 2.1.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.
- 9fe5c5b: Add organization-scoped Vercel AI Gateway and OpenRouter BYOK/custom models for shared workspaces while preserving independent workspace connections.

### Patch Changes

- 8e2f71d: Contain pre-execution connector authority mismatches as model-visible tool errors instead of failing the whole agent turn.
- 6934f99: Prevent an active-goal status update from immediately spawning a continuation that repeats the same unchanged external wait. Status turns now establish an available goal hold when progress is genuinely blocked, while continuation turns avoid restating an already-reported wait before calling `goal_wait`.
- aa19556: Require agents to copy user-facing screenshots and artifacts into the workspace before emitting sandbox file links, preventing inaccessible links to temporary or host paths.
- 9e21a09: Generate pending semantic session titles in a bounded parallel model request so the main assistant response no longer waits on a title tool round trip, while retaining the serialized compatibility path for custom runtimes.
- c356468: Add explicit host authority provenance for opaque MCP connection references so embedding hosts can resolve any binding identity, including UUID values, without native delegation, catalog, attachment reauthorization, or reconnect flows reinterpreting it. Preserve the legacy non-UUID host-binding lane during rolling upgrades, retain host provenance after successful credential resolution, make auth-needed events inert in legacy browsers, and gate newly marked refs behind a default-off two-phase fleet activation.
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [c356468]
- Updated dependencies [dd98677]
- Updated dependencies [5ef0757]
- Updated dependencies [9af1666]
  - @opengeni/config@0.23.0
  - @opengeni/contracts@2.10.0
  - @opengeni/sdk@3.4.0
  - @opengeni/codemode@0.4.23

## 2.0.1

### Patch Changes

- 59b286a: Add optional Modal CPU and memory reservations and preserve them through sandbox creation, exact resume, and snapshot replacement.
- 3a7fe2f: Reconcile retained-process terminal settlement races without leaving completed routes pinned.
- 7e67729: Prevent parent agents from duplicating delegated work. Child creation now requires an independent integration plan, and `session_wait` can ignore messages, goal/progress events, maintenance turns, and continuation segments until a child produces a result-bearing final turn or blocks.
- 9b844c8: Recover Modal command starts that fail on task-router DNS before connecting, while leaving generic unavailable, HTTP-status-bearing, mixed-tool, and sandbox-shutdown failures non-retryable.
- Updated dependencies [59b286a]
- Updated dependencies [4fb337b]
- Updated dependencies [5b9acd1]
  - @opengeni/config@0.22.5
  - @opengeni/codex@0.2.20
  - @opengeni/contracts@2.9.2
  - @opengeni/sdk@3.3.2
  - @opengeni/codemode@0.4.22

## 2.0.0

### Major Changes

- 96624a7: Move agent computer interaction to managed ComputerSession tools. The legacy runtime desktop API remains exported only as a deprecated, fail-closed migration shell; because direct sandbox desktop control and model-bound tools are no longer functional, release `@opengeni/runtime` as the next major. Managed observations now carry bounded native image content for visual model input while preserving viewer control, explicit manual/on-verify recording, and historical contract parsing.

### Patch Changes

- 973b1dd: Keep a rejected best-effort MCP connection group fail-open and preparation-telemetered without downgrading required MCP connection failures.
- e41285f: Overlap optional MCP preparation with first inference even when artifact tooling is enabled, keep optional eager integrations off the first-token critical path, reuse immutable large-history projections incrementally, and expose fenced event-append phase latency without changing durable ordering.
- Updated dependencies [b471a90]
- Updated dependencies [96624a7]
- Updated dependencies [4bacdd3]
  - @opengeni/contracts@2.9.1
  - @opengeni/sdk@3.3.1
  - @opengeni/config@0.22.4
  - @opengeni/codemode@0.4.21

## 1.5.0

### Minor Changes

- 699477a: Restore autonomous agent Workspace Memory writes whenever workspace Memory is enabled. Agents can save and correct active facts, decisions, incidents, fixes, and outcomes independently of Learning mode while all existing Memory kinds remain retrieval-only through search. Autonomous learning may activate eligible concise Workspace instructions and focused Skills through their governed, auditable, undoable lifecycles; Review first keeps proposals inactive and Off creates no derived change.

### Patch Changes

- ec1aebc: Use the provider-valid workspace root for managed Browser and Computer controller commands while preserving the native `/tmp` cwd for Connected Machines.
- 3ef2488: Coordinate immutable Rig setup once per exact sandbox lease epoch and provider instance while keeping credentials, repositories, and files turn-private.
- Updated dependencies [699477a]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0
  - @opengeni/sdk@3.3.0
  - @opengeni/codemode@0.4.20
  - @opengeni/config@0.22.3

## 1.4.6

### Patch Changes

- 3c75347: Keep Agents SDK MCP lifecycle failures inside owned promises and reserve shared-worker process termination policy for OpenGeni.
- 551cead: Return durable retained-process exit or loss results to shell tools instead of rendering a retryable platform fault for an already-terminal command handle.
- 499cc48: Keep MCP lifecycle work on the awaited SDK path so optional server failures cannot leak from detached parallel workers.
- 37faec3: Replace the Agents SDK default batch trace exporter with OpenGeni's in-process preparation processor.

## 1.4.5

### Patch Changes

- Updated dependencies [fd05df1]
- Updated dependencies [7988c84]
  - @opengeni/sdk@3.2.1

## 1.4.4

### Patch Changes

- c705de3: Bound session-control settlement reads to the requested session subtrees, avoid redundant workspace refreshes for session-scoped control events, and add low-cardinality MCP lifecycle telemetry with failure, latency, and runtime reliability alerts and dashboards.
- 95d3971: Use native Connected Machine browser control without bootstrapping a Linux display stack, and accept Modal's workspace-root diagnostic when selecting the secure streamed private-write fallback.
- Updated dependencies [595939e]
- Updated dependencies [80d7594]
  - @opengeni/config@0.22.2
  - @opengeni/contracts@2.8.0
  - @opengeni/sdk@3.2.0
  - @opengeni/codemode@0.4.19

## 1.4.3

### Patch Changes

- 17d253b: Complete personal GitHub identity support across managed, self-hosted, and local modes. Add a compact connect-and-repository UI, exact local-human authority persistence, Docker-safe credential brokering, durable child and goal propagation, and reviewed GitHub tools for pull-request reviews and merges without exposing provider tokens to agents.
- c116379: Recover sessions containing legacy duplicate native tool-search pairs and prevent crash settlement from appending another pair when the provider correlation id is stored only in provider data.
- Updated dependencies [17d253b]
- Updated dependencies [c116379]
  - @opengeni/config@0.22.1
  - @opengeni/sdk@3.1.1
  - @opengeni/contracts@2.7.1
  - @opengeni/codemode@0.4.18

## 1.4.2

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/config@0.22.0
  - @opengeni/contracts@2.7.0
  - @opengeni/sdk@3.1.0
  - @opengeni/codemode@0.4.17

## 1.4.1

### Patch Changes

- 9ef491b: Add the Agent Knowledge product surface, Personal workspace knowledge views and defaults, workspace learning-autonomy administration, explicit routing guidance between Memory, Skills, and Workspace instructions, authority-first organization Document search, exact replay-safe confirmed Memory materialization, and the narrower organization identity/mission boundary with richer facts retrieved from organization knowledge.
- f6375f2: Accept sparse Responses output indices while preserving numeric provider order and duplicate-index rejection.
- a521e65: Preserve provider-reported tool-search call identities across durable receipts, runtime events, and replay sanitization.
- Updated dependencies [a7912ea]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [6e12f3a]
- Updated dependencies [9a8c822]
  - @opengeni/config@0.21.0
  - @opengeni/contracts@2.6.0
  - @opengeni/sdk@2.6.0
  - @opengeni/codemode@0.4.16

## 1.4.0

### Minor Changes

- 76d6396: Generate concise topic-oriented session titles with a prompt-free fallback, automatic-title safety normalization, custom-role and old-image rolling-compatible least-privilege database posture, and UI projections that never use raw initial prompts as display names. Durable title fanout now requires a versioned subscriber-recovery capability: managed NATS and supported embedded brokers coalesce one Postgres catch-up after reconnect, while legacy buses without that contract fail readiness/worker startup before durable rows can be acknowledged.

### Patch Changes

- Updated dependencies [76d6396]
- Updated dependencies [d741f38]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0
  - @opengeni/sdk@2.5.0
  - @opengeni/codemode@0.4.15
  - @opengeni/config@0.20.1

## 1.3.2

### Patch Changes

- c10f396: Keep one completed commentary reply visible when a tool-bearing turn settles without a final answer, including goal-wait holds, while preserving ordinary finals and avoiding disclosure duplicates.
- Updated dependencies [47b88d3]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
- Updated dependencies [dc6cfff]
  - @opengeni/contracts@2.4.0
  - @opengeni/sdk@2.4.0
  - @opengeni/config@0.20.0
  - @opengeni/codemode@0.4.14

## 1.3.1

### Patch Changes

- a78124f: Adopt the canonical Bun 1.4 toolchain, build the standalone ogtool CLI with Bun, and use Bun 1.4's corrected UTF-8 byte-length behavior in runtime context compaction.
- 16387c3: Keep ordinary MCP connections pinned to the complete vetted DNS answer under Bun and prefer IPv4 when a public dual-stack destination is available.
- 92324b5: Preserve lazy tool preparation while fencing every actual local tool call on the shared attempt preparation promise. Codemode now distinguishes a catalog that is still preparing from invalid or stale attempt authority, and repeated same-turn provider or MCP recovery stops after five automatic replacements with explicit terminal exhaustion evidence.
- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [47ccfab]
- Updated dependencies [b74e557]
- Updated dependencies [16387c3]
- Updated dependencies [6fd5aee]
- Updated dependencies [0fbf6b0]
- Updated dependencies [b2cd0f0]
  - @opengeni/contracts@2.3.0
  - @opengeni/sdk@2.3.0
  - @opengeni/network@0.2.3
  - @opengeni/codemode@0.4.13
  - @opengeni/config@0.19.1
  - @opengeni/capabilities@0.3.1
  - @opengeni/codex@0.2.19
  - @opengeni/xai-subscription@0.1.2

## 1.3.0

### Minor Changes

- a9cd9e7: Add the default-off first-party GitHub REST MCP bridge with separate workspace-App and personal-OAuth actors, exact accepted-repository authority, reviewed read/write tools, connector-policy defaults for writes, Codemode parity, bounded credential-free results, and no replay after ambiguous mutations.

### Patch Changes

- c5c7e5a: Keep already-published eager and in-process model tool servers alive when deferred MCP preparation fails, so recovery surfaces the original preparation error and finalization still releases every resource exactly once.
- 5e9795c: Derive Connected Machine list state from the durable heartbeat cursor instead of a live ControlRpc ping on every `GET /machines`, and share one `useMachines` poll per workspace+session.
- 3398c2f: Retain the failed MCP request method, JSON-RPC phase, and bounded exact cause chain in durable recovery diagnostics without changing retry behavior or source error identity.
- e91d89e: Open Markdown `sandbox:` file links in the current session's Files workbench, preserve exact decoded paths through the selected filesystem authority, reveal deep lazy-tree ancestors, and handle malformed references safely.
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [de3f376]
- Updated dependencies [a9cd9e7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [bbd19e0]
- Updated dependencies [e91d89e]
- Updated dependencies [5d664d8]
  - @opengeni/config@0.19.0
  - @opengeni/contracts@2.2.0
  - @opengeni/sdk@2.2.0
  - @opengeni/codemode@0.4.12

## 1.2.1

### Patch Changes

- Updated dependencies [b2dd2f7]
- Updated dependencies [ab81e47]
  - @opengeni/config@0.18.1
  - @opengeni/contracts@2.1.1
  - @opengeni/sdk@2.1.1
  - @opengeni/codemode@0.4.11

## 1.2.0

### Minor Changes

- 438e476: Add explicit anonymous OpenAI-compatible model providers with credential-free
  transport, external billing attribution, catalog readiness, and an External
  picker rail while preserving older client parsing by classifying the route from
  existing billing metadata instead of widening closed client enums. Anonymous
  providers reject all configured request headers and query parameters, and the
  runtime strips credential-like headers as a defense in depth. Document the
  temporary OpenCode Zen free-preview configuration.
  Generic Chat Completions routes also reject an `unknown` finish reason before
  accepting a terminal response, so the same accepted turn recovers from durable
  history without executing tools from ambiguous output.
- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- 8cb165d: Add the default-off personal GitHub smart-HTTP broker and managed-sandbox runtime consumer.
  Short encrypted attempt-bound bearers and stable repository-bound routes keep broad OAuth
  credentials server-side while exact connection, selection, live provider permission, and
  read/write authority are revalidated before every streamed Git request.
- 29a44c2: Spill oversized model-visible tool results to a workspace File instead of failing the tool or stuffing huge JSON into history. Codemode keeps the 16 MiB journal cap.

### Patch Changes

- 7d15265: Make eager-vs-lazy a function of tool origin, not provider transport: the base sandbox tools stay in the first request on every path, and Browser/Computer plus `generate_image`/`generate_video`/`get_video_generation_capabilities` hide behind search on Codex and OpenAI too.
- 1cd0eb0: Omit Responses output-only item `status` when persisting conversation history, and omit opaque `encrypted_content` from the portable compaction temporary copy, so SuperGrok-origin portable sessions can continue and compact on Codex. Keep the Codex wire strip as defense for already-stored rows and mid-turn SDK items. Durable history is not rewritten on a model switch.
- 3999dd5: Fail closed when Modal Computer/Browser is enabled without a digest-pinned desktop image, and classify a missing `opengeni-browserd-up` as unsupported instead of a retryable driver failure.
- cc2fa1b: Keep a live sandbox turn holder alive through a provider-deadline rotation: the resume-side holder-liveness loop releases only when the holder itself is gone or its attempt is superseded (`heartbeatLeaseHolderStatus` separates holder liveness from lease extension), the turn-side rotation checkpoint reinstates its exact lost holder at the same epoch/instance before the warm capture, mutation admission under a requested rotation reports `rotation_in_progress` instead of `lease_fenced` and starts that checkpoint, `write_stdin` to a retained PTY renders admission faults as the tool result instead of failing the turn, and `sandbox.box.terminated` carries the drain reason.
- 3141b5d: Clarify that first-request tool visibility is a closed non-MCP allowlist, and cover image/video adapter schemas in the lazy-transport tests.
- 650d6f9: Route OpenSandbox browser and computer streams through the API frame-proxy so the workbench can show live JPEG/RFB when the lifecycle proxy cannot carry browserd WebSocket grants.
- f51adf8: Add the reusable first-party local MCP bridge contract and adapter registry,
  and route Gmail's reviewed REST bridge through the generic adapter selection
  seam.
- 009b947: Teach agents to emit `sandbox:/workspace/...` markdown file links with an optional line number, matching the session renderer.
- 5b509be: Advertise cwd-relative sandbox file paths to the model, and return the SDK execCommand banner (exit code + stdout/stderr) from Connected Machines.
- 5a651c8: Add the blocking first-party `session_wait` MCP tool so an agent can wait for new durable events on child or peer sessions, or for its own pending machine input, in one bounded call instead of sleeping and polling `session_events`/`session_get`/`sessions_list`.
- Updated dependencies [3e1ad07]
- Updated dependencies [438e476]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [3999dd5]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [52456f9]
- Updated dependencies [f51adf8]
- Updated dependencies [5b509be]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [48b9f09]
  - @opengeni/contracts@2.1.0
  - @opengeni/sdk@2.1.0
  - @opengeni/config@0.18.0
  - @opengeni/codex@0.2.18
  - @opengeni/capabilities@0.3.0
  - @opengeni/codemode@0.4.10

## 1.1.3

### Patch Changes

- 3d451bf: Put session-coordination doctrine in the non-bypassable operational prompt: use session tools for user-requested session management, and spawn a child worker for a subtask instead of hijacking an unrelated existing session.
- Updated dependencies [81d2da0]
- Updated dependencies [6f61d6e]
  - @opengeni/config@0.17.1
  - @opengeni/sdk@2.0.1

## 1.1.2

### Patch Changes

- f4afa19: Expose computer-use as ordinary `computer_*` function tools on every proven visual route. Stop advertising OpenAI's hosted computer tool.
- f4afa19: Resume requires_action only from the open suffix plus paired history. Pause stores the sentinel instead of a leftover SDK RunState heap.
- 994a743: Stage connected-machine browser-control request files inside the placement-private path accepted by the self-hosted agent, restoring browser and computer-use session creation without weakening the private filesystem boundary.
- 51123b4: Bind a remembered authorized tool name through one Agents SDK `resolveMissingFunctionTool` hook instead of a fake client `tool_search` inject. Codex/OpenAI native raw calls and generic `tool_invoke` share that path; unknown or revoked names return a typed model error instead of killing the turn.
- 8583779: Resume `requires_action` from paired history plus a bounded open suffix instead of materializing an oversized SDK RunState blob.
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [8583779]
- Updated dependencies [79ee99b]
- Updated dependencies [2cb04e0]
- Updated dependencies [f4afa19]
- Updated dependencies [4541ab2]
- Updated dependencies [6d22ab5]
  - @opengeni/contracts@2.0.0
  - @opengeni/sdk@2.0.0
  - @opengeni/config@0.17.0
  - @opengeni/codemode@0.4.9

## 1.1.1

### Patch Changes

- Updated dependencies [0a6c577]
- Updated dependencies [f804057]
- Updated dependencies [b05130a]
- Updated dependencies [55e0417]
  - @opengeni/config@0.16.8
  - @opengeni/contracts@1.4.0
  - @opengeni/sdk@1.2.0
  - @opengeni/codemode@0.4.8

## 1.1.0

### Minor Changes

- 4c2d958: Scoped stream tokens (`ogs_`, 120 s TTL unchanged) now carry the authenticated viewer subject and the session's live authority epoch (migration 0281). The viewer lease holder records the same pair monotonically, the API re-verifies a human viewer's current workspace membership at every mint and degrades the stream to `transport:null` when membership is gone, and the selfhosted relay fences an attach whose authority claim is below the channel's recorded floor. Pre-0281 tokens keep working during the rolling window and enforce nothing new.

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0
  - @opengeni/codemode@0.4.7
  - @opengeni/config@0.16.7
  - @opengeni/sdk@1.1.1

## 1.0.3

### Patch Changes

- 91d5caf: Add a provider-neutral operational instruction contract for consistent agent collaboration, execution safety, file editing, and skill usage across every OpenGeni persona. Keep persistent system instructions prompt-cache stable, project goal continuations once as canonical user messages, let authoritative human input supersede a pending continuation, and remove the unreliable inferred-progress pause.
- 987742d: Skip the redundant in-box rig marker probe when a live Modal session reports
  the exact immutable image that already passed the rig's content, source,
  provider-binding, and independent cold-boot verification. Missing or mismatched
  image identity retains the existing fail-closed marker and setup path.
- 987742d: Reduce turn-start overhead without reducing admitted history, rig variables, or
  user-visible content. Active history loads in one admitted query, automatic
  compaction skips duplicate history work below threshold, unchanged Codex
  credential pointers avoid redundant session-activity writes, rig defaults
  load at bounded concurrency for admitted worker attempts, and the attempt-scoped
  MCP wrapper no longer reuses a broader process-global tool list.

  Improve large-session interaction by measuring rich-message disclosure without
  a second React commit, showing truthful pending queue actions immediately, and
  replacing the false zero-step placeholder with the session's real lifecycle.

- c297fc0: Complete governed goal rewrites with strict agent change metadata, immutable
  proposal rejection and CAS-fenced rollback, bounded revision pagination, and
  accepted-turn root constraints that child agents may inherit or narrow. The
  original raw-array goal-revision list remains unchanged; bounded pagination is
  available through a separately named API and SDK surface.
- 6c45ceb: Start fresh progressive-disclosure turns with only local tools, `tool_search`,
  and MCP servers explicitly marked eager by the session. Prepare every other
  strict or optional MCP concurrently, join the exact catalog only when searched
  or invoked, and keep worker first-party MCP traffic on an internal endpoint
  instead of a sandbox-facing public route while preserving the distinct root,
  documents, and files MCP paths.
- Updated dependencies [1aa02d4]
- Updated dependencies [ca75ed9]
- Updated dependencies [c297fc0]
- Updated dependencies [91d5caf]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
  - @opengeni/config@0.16.6
  - @opengeni/contracts@1.2.0
  - @opengeni/sdk@1.1.0
  - @opengeni/codemode@0.4.6

## 1.0.2

### Patch Changes

- e0e0102: Unify browser, computer, identity, realtime, and Codemode behavior across managed sandboxes and connected machines.
- 4d1ed07: Preserve complete bounded lazy-search tool schemas across durable model history, expose Linux desktop application launch when the image supports it, suppress the managed Chrome sandbox warning, label Computer sessions as Desktops in the UI, and keep AnyDoc available in headed desktop sandboxes.
- ce3b370: Restore the MPL-2.0 license and notice for the curated HashiCorp Terraform Skills in the published runtime package, and forward-repair the persisted Terraform Stacks provenance URL.
- e98daf6: Measure physical MCP tool calls by bounded structural outcome and lock the existing provider-declared error path with an HTTP-200 SDK/durability regression.
- e9e1016: Allow agent `goal_set` to replace completed goals while continuing to protect
  active and paused goal intent.
- d34dd9a: Add revision-fenced per-command memory and CPU policies for Connected Machines, exact live runner capability gating, and lifecycle-safe Linux operation accounting without introducing default resource limits.
- c3f0598: Materialize authorized connector attachments as exact, hash-verified sandbox files while keeping provider bytes and private download URLs out of model, Codemode, and durable event output.
- 79f57b5: Keep interaction discovery scoped to the current agent session by default, with explicit workspace inventory opt-in, so stale peer resources, reusable identities, and attached profiles cannot flood model context.
- Updated dependencies [79f57b5]
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [d7dfc01]
- Updated dependencies [ec00479]
- Updated dependencies [ffbbf4c]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [c3f0598]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/codemode@0.4.5
  - @opengeni/contracts@1.1.0
  - @opengeni/sdk@1.0.2
  - @opengeni/agent-proto@0.5.1
  - @opengeni/config@0.16.5
  - @opengeni/xai-subscription@0.1.1

## 1.0.1

### Patch Changes

- Updated dependencies [8bb860b]
- Updated dependencies [448117d]
  - @opengeni/sdk@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/codemode@0.4.4
  - @opengeni/config@0.16.4

## 1.0.0

### Major Changes

- 083387e: Replace the removed per-turn `turnInstructions` system-prefix contract with generic per-message `modelContext` content. This is a breaking release-train cutover: old mutating clients are rejected after migration 0240. Context now enters canonical user history without standard timeline rendering, preserves the persistent prompt-cache prefix, and works across initial, queued, steer, realtime delegation, and transcript handoff paths.

### Patch Changes

- 11913b7: Add separately consented Google Drive editable-artifact publishing with an explicit writable destination, connector-action approval policy, Google-native conversion, and retry-safe provider reconciliation.
- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0
  - @opengeni/sdk@1.0.0
  - @opengeni/codemode@0.4.3
  - @opengeni/config@0.16.3

## 0.23.1

### Patch Changes

- 944be7f: Reduce and attribute turn startup latency with lazy sandbox defaults for local development, bounded validator reuse, parallel durable input reads, exact stale-Docker recovery, and low-cardinality worker, runtime, credential, and provider preparation diagnostics.
- Updated dependencies [944be7f]
  - @opengeni/codemode@0.4.2
  - @opengeni/codex@0.2.17
  - @opengeni/config@0.16.2
  - @opengeni/sdk@0.57.0

## 0.23.0

### Minor Changes

- 478d7fe: Persist exact accepted-turn goal authority, separate semantic goal revisions
  from execution progress, and add policy-controlled rewrite proposals with API,
  SDK, MCP, and runtime support.

### Patch Changes

- d86610d: Prevent deterministic model-generated worker-spawn failures, hide exhausted nested-agent creation, and show bounded structured session orchestration diagnostics in worker timeline rows while preserving the advanced public REST/SDK create contract.
- d86610d: Add opt-in document-parsing guidance for the pinned AnyDoc sandbox runtime.
- d86610d: Reissue the complete MCP result fidelity release source after the prior automated Version PR was merged without the required provider-native approval.
- 478d7fe: Add a reversible workspace memory prompt mode that removes the legacy standing memory block, keeps preference observations out of agent behavioral authority, contains company-profile context for child agents, and reports metadata-only model-context contribution telemetry.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0
  - @opengeni/sdk@0.57.0
  - @opengeni/config@0.16.1
  - @opengeni/codemode@0.4.1

## 0.22.0

### Minor Changes

- b0b2bed: Add unified browser and computer interaction APIs, reusable browser identities, native input, live streaming, and React viewer controls across managed sandboxes and connected machines.

### Patch Changes

- a01170c: Reissue the embedded distribution through corrected source-bound candidate receipt validation.
- Updated dependencies [b0b2bed]
  - @opengeni/agent-proto@0.5.0
  - @opengeni/codemode@0.4.0
  - @opengeni/config@0.16.0
  - @opengeni/contracts@0.49.0
  - @opengeni/sdk@0.56.0

## 0.21.2

### Patch Changes

- 61e0b89: Restore verified Modal workspace snapshots with the persistence mode recorded by the selected artifact.

## 0.21.1

### Patch Changes

- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0
  - @opengeni/sdk@0.55.0
  - @opengeni/codemode@0.3.3
  - @opengeni/config@0.15.1

## 0.21.0

### Minor Changes

- 1e78f58: Replace implicit optional Skill bundles and parallel Pack/session materialization paths with one explicit, provenance-bearing runtime Skill activation model. Curated Skills now require workspace installation, Pack ownership, or exact session selection; native artifact and video Skills remain available only with their matching executable tool surfaces.

### Patch Changes

- 1c4ac69: Preserve complete MCP tool results through the runtime, durable database settlement, and worker recovery path without changing model-visible output, including nested prefixed servers, compact approval snapshots, and bounded live-memory retention after durable capture.
- Updated dependencies [1e78f58]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/config@0.15.0
  - @opengeni/contracts@0.47.0
  - @opengeni/sdk@0.54.0
  - @opengeni/codemode@0.3.2

## 0.20.1

### Patch Changes

- Updated dependencies [73d34d6]
- Updated dependencies [3d74340]
  - @opengeni/codex@0.2.16
  - @opengeni/contracts@0.46.0
  - @opengeni/config@0.14.1
  - @opengeni/sdk@0.53.1
  - @opengeni/codemode@0.3.1

## 0.20.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.

### Patch Changes

- 314c7ba: Let bundled OpenGeni skills deterministically shadow same-name workspace copies while preserving fail-closed conflicts for user-configured skills.
- Updated dependencies [d2def0c]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [733c22f]
  - @opengeni/codemode@0.3.0
  - @opengeni/config@0.14.0
  - @opengeni/contracts@0.45.0
  - @opengeni/sdk@0.53.0

## 0.19.2

### Patch Changes

- b57d61f: Keep Codex image-tool schemas within the provider-supported regex subset and
  restore all bundled runtime skills to production API and worker process builds.
- 5c5ea4a: Add the universal capabilities platform with named API integration instances,
  provider-specific feature bindings, and local runtime adapters.
- 98e807e: Keep the normal remote context-compaction request unchanged, then recover once from an exact context-length rejection by temporarily reducing only tool-result bodies. Preserve the full durable history unless the retry returns a valid compaction checkpoint.
- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
  - @opengeni/contracts@0.44.1
  - @opengeni/sdk@0.52.1
  - @opengeni/codemode@0.2.2
  - @opengeni/config@0.13.2

## 0.19.1

### Patch Changes

- 8b6803a: Make Modal sandbox recovery command-ready and accurately diagnosed, use workspace-only snapshots for new sessions, enforce checkpoint cadence, and publish cached rig images only after an independent cold boot.
- Updated dependencies [87e9ae6]
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/config@0.13.1
  - @opengeni/contracts@0.44.0
  - @opengeni/sdk@0.52.0
  - @opengeni/codemode@0.2.1

## 0.19.0

### Minor Changes

- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- cccc2b3: Split the package-private model-provider implementation into acyclic client,
  error, request-policy, routing, and transport modules while preserving the
  existing public runtime surface and provider behavior.
- 96965c2: Retain explicit image-tool outputs before they enter live agent history, preventing inline image bytes from reaching durable session history during SDK event/state ordering skew.
- a8e44ae: Extract provider client construction, request policy, and model routing into a package-private runtime module while preserving the existing public entrypoint and exports.
- eade67f: Allow Modal cold filesystem-snapshot restores up to 60 seconds to become command-ready before failing lease warm-up.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [dcfe6eb]
- Updated dependencies [ad9123b]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/sdk@0.51.0
  - @opengeni/config@0.13.0
  - @opengeni/network@0.2.2
  - @opengeni/agent-proto@0.4.0
  - @opengeni/codemode@0.2.0
  - @opengeni/codex@0.2.15

## 0.18.39

### Patch Changes

- 2cd6dce: Build and reuse version-bound immutable provider images after clean rig verification, with content-hash invalidation and runtime-setup fallback for missing or unsupported providers.
- Updated dependencies [2cd6dce]
  - @opengeni/contracts@0.42.1
  - @opengeni/config@0.12.10

## 0.18.38

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0
  - @opengeni/config@0.12.9

## 0.18.37

### Patch Changes

- bea1e89: Resolve lazy sandbox command cancellation against the physical backend before execution.

## 0.18.36

### Patch Changes

- ef78ecf: Separate credential-free capability discovery from exact, permission-checked live-plane grants; mint terminal credentials just in time, preserve first input across connection setup, and bound pre-open terminal memory.
- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4
  - @opengeni/config@0.12.8

## 0.18.35

### Patch Changes

- 8485ff5: Fence approved session MCP tool execution against worker-shutdown replay.
- 1385585: Bound active turn memory, make worker admission cgroup-aware, and replace paused-prompt queue pressure with eligible Temporal backlog and slot saturation metrics.
- Updated dependencies [dfcf698]
  - @opengeni/contracts@0.41.3
  - @opengeni/config@0.12.7

## 0.18.34

### Patch Changes

- 435a4f2: Split model-input shaping and SDK run-event normalization into package-private runtime modules while preserving the existing public entrypoint and exports.

## 0.18.33

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.
- db82911: Keep teardown-owned workspaces capture-backed until explicit reacquisition reaches warm, and prevent historical events or capability reads from issuing provider I/O during teardown.
- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [7f70d33]
  - @opengeni/codex@0.2.14
  - @opengeni/config@0.12.6
  - @opengeni/contracts@0.41.2
  - @opengeni/network@0.2.1

## 0.18.32

### Patch Changes

- 56f612b: Isolate read handles from process-capable handles, replace Modal's transport in place when its command-router URL rotates, rebuild the exact lease-fenced handle once for side-effect-free reads after a typed provider outage, and correlate handle recovery safely across API and reaper logs.

## 0.18.31

### Patch Changes

- b59e5bd: Wait for concurrent structured sandbox reads to settle and retry only typed transient failures once.

## 0.18.30

### Patch Changes

- 2727236: Make sandbox draining crash-safe with durable capture and teardown ownership, idempotent Modal snapshots, scoped operator holds, parallel Temporal reaping, exact lifecycle errors, and verified Local/Docker workspace recovery.
- c8eb465: Add explicit provider-contained lazy-tool transports: preserve Codex native search, use native client tool search for direct OpenAI/Azure Responses, and use a cache-stable ordinary search/invoke dispatcher for other function-calling providers.
- Updated dependencies [2727236]
- Updated dependencies [c8eb465]
  - @opengeni/config@0.12.5
  - @opengeni/contracts@0.41.1

## 0.18.29

### Patch Changes

- bb9a346: Add token and cache coverage plus nullable provider-rate cost comparisons to Workspace Insights, preserving exact Gateway billing while keeping incomplete configured telemetry unpriced.
- Updated dependencies [bb9a346]
  - @opengeni/config@0.12.4
  - @opengeni/contracts@0.41.0

## 0.18.28

### Patch Changes

- a2099b1: Keep a stalled Modal cleanup-proof start and its provider cancellation inside the physical-quiescence fence until both settle.

## 0.18.27

### Patch Changes

- 74e7a31: Cancel Modal commands that stall before provider yield without bypassing physical quiescence, and show the truthful stopping state while replacement work waits.

## 0.18.26

### Patch Changes

- 909daef: Serialize SDK sandbox manifests once at the canonical lease-envelope field and normalize cross-realm provider JSON before persistence.
- Updated dependencies [dec7ada]
  - @opengeni/config@0.12.3

## 0.18.25

### Patch Changes

- Updated dependencies [7d13f51]
- Updated dependencies [7ac558e]
  - @opengeni/config@0.12.2

## 0.18.24

### Patch Changes

- fed43cf: Make embedded Files and Changes durable and responsive: capture complete branch comparisons, batch file-frontier and multi-repository Git reads behind one sandbox lease, preserve live stream responsiveness during reconciliation, harden portable sandbox reads, and polish the workbench's file tree, resizable panes, machine/terminal states, and embedded composer geometry.
- Updated dependencies [fed43cf]
- Updated dependencies [410835e]
  - @opengeni/contracts@0.40.0
  - @opengeni/config@0.12.1

## 0.18.23

### Patch Changes

- 5dfb93d: Persist sandbox session state without the redundant hydrated provider manifest when the canonical serialized manifest is already present, so durable turn reconciliation remains JSON-safe.
- 200586a: Allow workspace administrators to disable structured agent human-input requests while preserving ordinary user messages.
- 5dfb93d: Make Connected Machine command duration unbounded by default over replayable op-stream execution, preserve explicit positive deadlines for constrained deployments, wire and finalize streaming across direct and swapped machine routes, remove the generated service's aggregate memory throttle while retaining accounting and OOM isolation, and bound transient reordering memory by bytes without limiting command resources or output.
- Updated dependencies [f8eb9f9]
- Updated dependencies [200586a]
- Updated dependencies [5dfb93d]
- Updated dependencies [5dfb93d]
  - @opengeni/config@0.12.0
  - @opengeni/contracts@0.39.5

## 0.18.22

### Patch Changes

- 43fa8f4: Expose authorized Codex Apps through the server-authoritative tool catalog and make setup recovery actionable without widening explicit session policies.
- 2c83ce5: Normalize JavaScript-only undefined object fields from SDK tool receipts, approval snapshots, and durable event projections before lossless JSON persistence.
- Updated dependencies [70ced80]
  - @opengeni/contracts@0.39.4
  - @opengeni/config@0.11.5

## 0.18.21

### Patch Changes

- Updated dependencies [43d45c6]
  - @opengeni/codex@0.2.13
  - @opengeni/config@0.11.4

## 0.18.20

### Patch Changes

- b783f12: Keep optional MCP setup authentication out of unrelated chat timelines while preserving actionable tool-call reconnect events.
- ece124b: Normalize JavaScript-only undefined object fields from SDK history before durable JSON persistence while rejecting other non-JSON values with an exact path.
- 7a84e1b: Retry transient retained-process promotion transactions and hand ambiguous yielded processes to exact-route turn finalization so they cannot strand sandbox leases.
- af24281: Keep Connected Machine outages inside the agent loop and reserve automatic Toolspace setup for managed sandboxes.
- 34c5cdb: Retain validated computer screenshots as authenticated, integrity-checked session artifacts with bounded event/history receipts, SDK range assembly, and React rendering while preserving historical inline-image compatibility.

  Fence screenshot cleanup and quota accounting across parent deletion, duplicate settlement, expiry, compensation, and garbage-collection races so provider objects are deleted only after durable lifecycle ownership and quota is released exactly once.

- Updated dependencies [5d8bb99]
- Updated dependencies [af24281]
- Updated dependencies [34c5cdb]
  - @opengeni/contracts@0.39.3
  - @opengeni/config@0.11.3

## 0.18.19

### Patch Changes

- 1fbb6e7: Bound nested MCP transport error inspection and fail closed on pathological wrappers.
- 7dbd057: Preserve provider-defined repository clone paths and centralize provider-declared `.git` alias semantics across resource identity and credential routing.
- 78a1577: Separate expected sandbox path misses from actual provider-operation failures in metrics and alerts.
- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.
- 0b23696: Recover required first-party MCP setup across rolling API replacements when the route temporarily returns 404 or a statusless transport error, while preserving terminal authentication, external-server, tool-invocation, and typed protocol failures.
- 4c7b956: Read routed sandbox command stdout exactly once so Modal screenshot size and chunk output remain machine-parseable.
- 42c04ce: Bound sandbox screenshot readback size, provider calls, deadlines, cancellation, and cleanup with typed failures.
- Updated dependencies [7dbd057]
- Updated dependencies [30a0b9a]
- Updated dependencies [23de73b]
  - @opengeni/contracts@0.39.2
  - @opengeni/codex@0.2.12
  - @opengeni/config@0.11.2

## 0.18.18

### Patch Changes

- 41f7ae3: Treat the SDK's exact UnixLocal missing-workspace proof as provider loss so stale local leases can recover or drain cleanly, and expose ordinary sandbox-operation availability separately from live attach/swap readiness.
- Updated dependencies [ce823ce]
  - @opengeni/contracts@0.39.1
  - @opengeni/config@0.11.1

## 0.18.17

### Patch Changes

- 55f6ad0: Use one terminal-response ordinal for provider context binding, and clear the
  durable input-token signal when the latest provider response supplies no usable
  usage instead of retaining an older response's count.
- 18eea76: Apply the configured Modal snapshot timeout to new sandboxes, rebind legacy resume envelopes to the current operational timeout without changing provider identity, and normalize durable SDK backend identifiers before product-provider lookup.

## 0.18.16

### Patch Changes

- 5b6d36e: Use provider-reported usage rather than whole-request approximations for automatic context compaction, preserve provider-only input-token state across context rewrites, and label timeline counts as estimated conversation-history tokens.
- Updated dependencies [5b6d36e]
- Updated dependencies [6eb0b23]
  - @opengeni/config@0.11.0
  - @opengeni/contracts@0.39.0

## 0.18.15

### Patch Changes

- Updated dependencies [8135dbb]
  - @opengeni/config@0.10.14

## 0.18.14

### Patch Changes

- c6c9acb: Recover required MCP setup when a transient socket failure is wrapped by the MCP SDK, while preserving only secret-safe transport classification.

## 0.18.13

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.
- c0f8e40: Prevent model-visible GitHub installation credential exposure and duplicate brokered MCP side effects after ambiguous 401 responses.
- Updated dependencies [69bc207]
- Updated dependencies [c0f8e40]
  - @opengeni/codex@0.2.11
  - @opengeni/contracts@0.38.3
  - @opengeni/config@0.10.13

## 0.18.12

### Patch Changes

- 8105c25: Honor explicit non-TTY sandbox commands without injecting terminal control bytes while preserving marker-bound process-group cancellation.

## 0.18.11

### Patch Changes

- 1ea5e62: Honor explicit shell and login selections when commands run on Connected Machines instead of substituting the machine service's ambient default shell.
- Updated dependencies [4502474]
  - @opengeni/contracts@0.38.2
  - @opengeni/config@0.10.12

## 0.18.10

### Patch Changes

- Updated dependencies [664c1d8]
  - @opengeni/network@0.2.0

## 0.18.9

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1
  - @opengeni/config@0.10.11

## 0.18.8

### Patch Changes

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/config@0.10.10
  - @opengeni/contracts@0.38.0

## 0.18.7

### Patch Changes

- Updated dependencies [4976e1c]
  - @opengeni/network@0.1.2

## 0.18.6

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0
  - @opengeni/config@0.10.9

## 0.18.5

### Patch Changes

- Updated dependencies [abe0de6]
  - @opengeni/config@0.10.8
  - @opengeni/contracts@0.36.1

## 0.18.4

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0
  - @opengeni/config@0.10.7

## 0.18.3

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0
  - @opengeni/config@0.10.6

## 0.18.2

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0
  - @opengeni/config@0.10.5

## 0.18.1

### Patch Changes

- 74bd3a5: Project image content and image-only tools from the model capability catalogue without mutating durable session history.
- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [74bd3a5]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0
  - @opengeni/config@0.10.4

## 0.18.0

### Minor Changes

- e03397d: Freeze workspace instruction policies and structured preference descriptors at
  the accepted logical-turn boundary, add immutable per-session policy roles, and
  compose the resulting exact-attempt governance into agent and compaction prompts.

### Patch Changes

- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/codex@0.2.10
  - @opengeni/config@0.10.3

## 0.17.2

### Patch Changes

- b4982fa: Pin DeepSeek V4 Flash and Kimi K3 to ordered, approved Vercel AI Gateway
  provider routes, meter managed usage from Gateway-reported cost, and preserve
  Kimi Responses tool continuity without exposing provider details in the UI.
- 70e6d56: Preserve the intentional connected-machine manifest no-op while retaining
  in-provider materialization visibility checks for managed sandboxes.
- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
- Updated dependencies [b4982fa]
  - @opengeni/contracts@0.31.2
  - @opengeni/config@0.10.2

## 0.17.1

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.
- Updated dependencies [9c4d73d]
  - @opengeni/config@0.10.1
  - @opengeni/contracts@0.31.1

## 0.17.0

### Minor Changes

- 8b3e46f: Allow a digest-pinned capability-pack sandbox image to bind an immutable Modal image ID. OpenGeni now preserves the logical OCI digest on the lease, starts the provider-native image through `ModalImageSelector.fromId`, records the actual ID in the Modal session envelope, clears lower-precedence IDs when a rig overrides the image, and keeps catalog image metadata aligned with the runtime manifest.

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/config@0.10.0
  - @opengeni/contracts@0.31.0

## 0.16.3

### Patch Changes

- e07eb52: Enforce frozen Allow, Ask, and Block connector action policies before provider execution while persisting metadata-only approval, decision, and outcome evidence.

## 0.16.2

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0
  - @opengeni/config@0.9.3

## 0.16.1

### Patch Changes

- f4fa05c: Preserve structured exec results when routing to execCommand-only sandbox backends so file, Git, and PTY operations retain provider output and process authority.
- dd71248: Make workspace-owned MCP OAuth connections the default, add explicit personal
  connection ownership, and preserve exact delegated personal authority across
  turns, child sessions, goals, schedules, retries, and recovery with safe
  tool-level degradation when a personal connection is unavailable.
- Updated dependencies [dd71248]
  - @opengeni/contracts@0.29.0
  - @opengeni/config@0.9.2

## 0.16.0

### Minor Changes

- 38ba6bc: Add bounded routed-sandbox provider operation observations and the fail-safe
  Prometheus observer used by API-direct and worker turn execution.

## 0.15.3

### Patch Changes

- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1
  - @opengeni/config@0.9.1

## 0.15.2

### Patch Changes

- 3b8d653: Allow Modal-backed repository sessions to enumerate workspace skill directories so optional discovery does not fail before a turn and repository skills remain available after resume. Keep the shared filesystem confinement path functional on stock macOS as well as GNU/Linux.
- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0
  - @opengeni/config@0.9.0

## 0.15.1

### Patch Changes

- Updated dependencies [8243ffe]
  - @opengeni/config@0.8.1

## 0.15.0

### Minor Changes

- 1ec9912: Add generic, versioned workspace artifacts with content-addressed HTML storage, a static HTML/CSS renderer, rollback history, and first-party agent publishing tools. JavaScript and active or navigation-capable markup are removed from the initial renderer until executable artifacts have a stronger isolation boundary.

### Patch Changes

- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/config@0.8.0
  - @opengeni/contracts@0.27.0

## 0.14.16

### Patch Changes

- cb4d78d: Preserve exact-source CI dogfood image aliases when promoting versioned release candidates.

## 0.14.15

### Patch Changes

- c52acc0: Ship Fast latency mode with turn-column inheritance, Codex ChatGPT honor-skip for response service_tier, and model picker UX polish.
- Updated dependencies [c52acc0]
  - @opengeni/codex@0.2.9
  - @opengeni/config@0.7.22
  - @opengeni/contracts@0.26.1

## 0.14.14

### Patch Changes

- 11cdf20: Allow hosted Linux sandbox cancellation to validate process identity through `/proc` when a minimal image omits `ps`.

## 0.14.13

### Patch Changes

- Updated dependencies [f413e6c]
  - @opengeni/contracts@0.26.0
  - @opengeni/config@0.7.21

## 0.14.12

### Patch Changes

- 42428a2: Add per-session Codex remote compaction v2 (`remote_v2` / `portable`), with UI landmarks, Codex-only model locking, and opaque token accounting aligned to Codex CLI.
- b2e975f: Advance the merged knowledge release train to fresh publication identities without changing runtime behavior. This corrective source is derived from current main and does not reuse generated release output.
- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0
  - @opengeni/config@0.7.20

## 0.14.11

### Patch Changes

- b7df541: Prevent provider-native checkpoint capture from racing sandbox operations while
  the provider has paused the source box. Capture now owns a durable
  lease/epoch/instance/generation claim, blocks new holders and mutations, drains
  provider-local reads before entering the exclusive snapshot call, and retains
  ownership through late provider settlement and exact stale-claim recovery.
  Modal's typed completed-exec stdin race is also normalized into a side-effect-free
  terminal poll, so an exec that exits between local lookup and the provider write
  settles its retained process instead of failing the enclosing turn.
- Updated dependencies [710b081]
- Updated dependencies [b7df541]
  - @opengeni/contracts@0.24.3
  - @opengeni/config@0.7.19

## 0.14.10

### Patch Changes

- 96eb64b: Advance the reviewed knowledge release package graph to fresh publishable identities after the previous version projection was invalidated. This changes release metadata only and does not alter runtime behavior.
- Updated dependencies [96eb64b]
  - @opengeni/config@0.7.18
  - @opengeni/contracts@0.24.2

## 0.14.9

### Patch Changes

- 3450ee5: Estimate typed images as bounded native media only after validating PNG IHDR CRCs, preserve exact model-history prefixes across requests, and fail closed for computer use whenever hosted or structured-image transport is omitted or unproven so screenshots cannot become base64 function text.
- Updated dependencies [ddff8db]
- Updated dependencies [0a9a6eb]
  - @opengeni/contracts@0.24.1
  - @opengeni/config@0.7.17

## 0.14.8

### Patch Changes

- Updated dependencies [6d167f4]
  - @opengeni/codex@0.2.8
  - @opengeni/config@0.7.16

## 0.14.7

### Patch Changes

- a19971e: Treat native provider snapshot receipts as typed opaque artifacts instead of tar
  trees; track every Modal Image in a provider-bound, crash-safe checkpoint ledger;
  garbage-collect displaced and publication-losing Images; adopt only provable
  legacy ownership; bind retained processes to their exact Modal namespace and
  reconcile historical terminal boxes without touching successors; rotate finite
  Modal boxes through the canonical checkpoint/drain/rematerialization path before
  their persisted deadline without checkpointing across an active direct API
  mutation; memoize terminal recovery failures; and use Modal's
  documented 24-hour maximum as the default hard box lifetime. Frame confined
  filesystem/Git command output at both boundaries with a fresh attempt nonce and
  strict exit-status parsing so provider diagnostics, truncation, or delayed
  retries cannot corrupt Modal-like `execCommand` control records. Upgrade the
  Modal JavaScript SDK to 0.9.0 and explicitly retain native checkpoint Images
  until the provider-bound artifact ledger proves that their exact ids are safe
  to garbage-collect.
- Updated dependencies [a19971e]
- Updated dependencies [1f6f13f]
  - @opengeni/config@0.7.15
  - @opengeni/contracts@0.24.0

## 0.14.6

### Patch Changes

- 2a7900f: Make Channel-A Git capture hashing and descriptor confinement portable across Linux and stock macOS/BSD while preserving bounded, fail-closed repository-diff integrity.
- 821f664: Seed shared session-event cursors from loaded history to prevent historical replay storms, and preserve the MCP SDK's exact request-timeout classification through safe transport-error sanitization.

## 0.14.5

### Patch Changes

- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1
  - @opengeni/config@0.7.14

## 0.14.4

### Patch Changes

- 39b1b84: Keep MCP request timeouts distinct from recoverable connection authentication errors.
- bcb50cf: Thread the configured Connected Machine control and exec deadlines through
  `run_on`, and return truthful typed timeout/deadline command receipts without
  replaying ambiguous execution.

## 0.14.3

### Patch Changes

- 36451c6: Support an explicit shared workspace base directory for containerized Docker workers.
- Updated dependencies [33dc88f]
- Updated dependencies [36451c6]
  - @opengeni/contracts@0.23.0
  - @opengeni/config@0.7.13

## 0.14.2

### Patch Changes

- Updated dependencies [1c4018e]
  - @opengeni/config@0.7.12
  - @opengeni/contracts@0.22.1

## 0.14.1

### Patch Changes

- 29ad09b: Persist typed machine inputs into canonical model history at turn claim, expose
  authoritative pending-input queue projections and lifecycle events, render
  delivered batches in the timeline, and preserve append-only prompt-cache
  prefixes across tools, later turns, recovery, and explicit compaction.
- b2e23f3: Resolve Connected Machine Toolspace token files against the machine user's real
  home directory instead of the selfhosted capability root.
- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.
- Updated dependencies [29ad09b]
- Updated dependencies [b2e23f3]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0
  - @opengeni/config@0.7.11

## 0.14.0

### Minor Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.

### Patch Changes

- Updated dependencies [519d93c]
  - @opengeni/contracts@0.21.0
  - @opengeni/config@0.7.10

## 0.13.14

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.
- Updated dependencies [110bb77]
  - @opengeni/config@0.7.9
  - @opengeni/contracts@0.20.2

## 0.13.13

### Patch Changes

- f92af07: Remove Bun-global dependencies from the worker turn path and Docker network attachment so embedded workers run identically in Node and Bun.

## 0.13.12

### Patch Changes

- ffd246c: Keep workspace-capture Git status, diffs, and untracked files below provider retained-output limits, and publish an explicit degraded revision instead of an authoritative empty diff when repository reads fail.
- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1
  - @opengeni/config@0.7.8

## 0.13.11

### Patch Changes

- Updated dependencies [06a5801]
- Updated dependencies [9326255]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0
  - @opengeni/config@0.7.7

## 0.13.10

### Patch Changes

- 543bb26: Expose a secret-free Git credential binding inventory to managed-sandbox agents so multi-account provider CLI routing is discoverable outside an attached repository.
- 8356146: Scope progressive MCP tool search and context accounting to the authoritative configured server identities while keeping the mandatory OpenGeni tools eager.
- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
  - @opengeni/contracts@0.19.4
  - @opengeni/config@0.7.6

## 0.13.9

### Patch Changes

- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3
  - @opengeni/config@0.7.5

## 0.13.8

### Patch Changes

- Updated dependencies [85cb323]
  - @opengeni/config@0.7.4
  - @opengeni/contracts@0.19.2

## 0.13.7

### Patch Changes

- 1386679: Make context compaction provider-portable with Codex-compatible plaintext checkpoints, drop
  foreign account-bound reasoning during subscription rotation, and preserve the exact logical turn
  through durable all-subscriptions-exhausted capacity waits.
- de20184: Redact known runtime credentials and recognized authorization, cookie, signed
  URL, assignment, and provider-token shapes before model calls, durable session
  history, events, logs, and telemetry. Disable credential-bearing shell xtrace
  and raw Agents SDK model, tool, and MCP transport payload logging.
- Updated dependencies [5685f32]
- Updated dependencies [de20184]
  - @opengeni/config@0.7.3
  - @opengeni/contracts@0.19.1

## 0.13.6

### Patch Changes

- Updated dependencies [7c6aa7c]
  - @opengeni/config@0.7.2

## 0.13.5

### Patch Changes

- d03ee4b: Correct the Terraform Stack troubleshooting example to use a portable placeholder for an absolute module path.

## 0.13.4

### Patch Changes

- ac20b93: Use Bun's native fetch transport for MCP requests so external servers do not hang in the Undici compatibility path.
- Updated dependencies [55c6559]
  - @opengeni/config@0.7.1

## 0.13.3

### Patch Changes

- 43e3503: Honor configured MCP transport budgets during the outer Agents SDK connection lifecycle.

## 0.13.2

### Patch Changes

- 5b57a2d: Make provisioned-sandbox recovery truthful and atomic. Provider existence,
  lease liveness, route attachment, archive availability, restore progress,
  verified workspace readiness, and epochs are exposed separately; attach/swap
  must certify readiness. Definitive provider loss is exact-instance fenced,
  concurrent observers receive typed recovery/superseded outcomes, and ambiguous
  operations are never replayed. Rematerialization selects one verified archive
  revision under the lease lock, verifies archive bytes and restored tree contents,
  and fails closed as degraded or unrecoverable instead of publishing a partial,
  mixed, previous, or clean fallback workspace.

  Unify every persistable workspace mutation under durable turn, API-direct, or
  retained-process authority. Direct requests use exact request UUID holders;
  yielded processes retain their parent admission and exact pinned provider/route
  identity until durable exit/loss settlement. Direct/process authority blocks
  archive capture, process stdin receives a distinct mutation admission, and PTY
  control cannot be rerouted by active-pointer movement.

  Make terminal execution physically synchronous: `terminalExec` always returns a
  numeric `exitCode` with `running: false`, and timeout/error paths return only
  after exact process-group absence and retained settlement. Interactive PTYs open
  only after durable promotion, close only on exact terminal proof, and report
  provider loss truthfully.

  Activate the generation/process schema through maintenance migration 0117. All
  old API/control/turn writers must stop before the one-way cutover and may not
  restart afterward; archive completeness requires the exact closed generation.

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0
  - @opengeni/config@0.7.0

## 0.13.1

### Patch Changes

- Updated dependencies [744a93d]
  - @opengeni/config@0.6.10
  - @opengeni/contracts@0.18.1

## 0.13.0

### Minor Changes

- 0d60720: Add capability-first session tool policies with omission-as-discovery defaults,
  explicit per-turn narrowing and child inheritance, secret-safe effective-policy
  projections, stable lazy `tool_search` catalogs, and matching API, SDK, React,
  worker, embedding, and audit contracts.

  Harden credential-bearing MCP and OAuth traffic with destination-bound
  credentials, single-resolution DNS-pinned transport, bounded catalogs, schemas,
  results, request and response bodies, and independently validated manual
  redirects. Extend renewable, session-bound Toolspace access to connected
  machines while dynamically fencing every call to the session's active attempt.

### Patch Changes

- bdd531c: Make Codex subscription response timeouts recoverable without blindly replaying partially observed model work. The transport now assigns a durable request identity, records attempt-fenced start/headers/first-byte/terminal metadata, enforces explicit headers, stream-idle, and whole-request deadlines, and retries once only before any response is observed. Exhausted or partial-stream timeouts retain a typed failure class and return the durable session to its existing retryable recovery path instead of hard-failing it with the opaque OpenAI SDK `Request timed out.` error. External cancellation remains authoritative, the SDK retry budget remains disabled, and Codex subscription turns keep their existing zero-credit billing path.
- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/config@0.6.9
  - @opengeni/contracts@0.18.0
  - @opengeni/network@0.1.1
  - @opengeni/codex@0.2.7

## 0.12.6

### Patch Changes

- 524599e: Normalize model, provider, upstream deployment, credential source, billing,
  capability, health, and pricing identity; expose a secret-safe authenticated
  workspace catalog with separate fail-closed credential readiness for federated
  providers; and persist the accepted model/reasoning execution policy on new
  logical turns.
- Updated dependencies [524599e]
  - @opengeni/config@0.6.8
  - @opengeni/contracts@0.17.3

## 0.12.5

### Patch Changes

- Updated dependencies [229902b]
  - @opengeni/codex@0.2.6
  - @opengeni/config@0.6.7

## 0.12.4

### Patch Changes

- cb188f9: Protect clean rig verification sandboxes with canonical exact-instance leases, make Modal orphan termination revalidate durable ownership immediately before deletion, and add a default-off two-phase rollout flag.
- Updated dependencies [4966649]
- Updated dependencies [cb188f9]
  - @opengeni/contracts@0.17.2
  - @opengeni/config@0.6.6

## 0.12.3

### Patch Changes

- 2174006: Bound Modal display startup ownership, parse terminal state only from trusted provider metadata, poll yielded processes to completion, and prevent detached desktop processes from retaining startup locks.
- 4e16410: Preserve provider-reported prompt-cache writes through source-key-authoritative production usage paths, deduplicate mirrored and retried terminal responses before response-scoped side effects, derive billing and context totals from canonical input/output and complete SDK request aggregates, distinguish unknown cache reads from real zeros with call-traffic-aware availability alerting, and reject inconsistent or unsafe token values before billing or metrics.

## 0.12.2

### Patch Changes

- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1
  - @opengeni/config@0.6.5

## 0.12.1

### Patch Changes

- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0
  - @opengeni/config@0.6.4

## 0.12.0

### Minor Changes

- b9cec61: Let embedding hosts return exact HTTPS smart-Git broker transports for repository
  bindings whose provider credentials cannot be contained to the selected
  repositories. Keep broker bearers off manifests, Git configuration, repository
  metadata, and provider CLIs; renew bearers independently without changing the
  admitted route set.

### Patch Changes

- Updated dependencies [b9cec61]
- Updated dependencies [c978676]
  - @opengeni/contracts@0.16.0
  - @opengeni/config@0.6.3

## 0.11.0

### Minor Changes

- 9f84cc9: Add durable host-provided per-turn instructions, headless structured-input hooks, host-local queue
  focus, and reusable approval and human-input surfaces for embedded session consumers.

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0
  - @opengeni/config@0.6.2

## 0.10.0

### Minor Changes

- 136227e: Add an immutable, versioned curated skill library with explicit workspace selection and inspectable provenance, and preserve WCAG AA contrast for dark-theme primary actions.

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0
  - @opengeni/config@0.6.1

## 0.9.0

### Minor Changes

- 1fcd83d: Make repository mount paths provider-neutral and collision-free. Omitted paths
  now resolve to a canonical host-aware default that distinguishes GitHub,
  GitLab, Azure DevOps, and custom hosts, while one shared portable-path validator
  rejects traversal and case-folded collisions before sandbox execution.

  Hosts upgrading sessions persisted without `mountPath` should expect those
  repositories to materialize at the new host-aware location. To preserve an
  existing warm workspace location, stamp the session's former effective
  `repos/<owner>/<repo>` path explicitly before upgrading. Previously accepted
  explicit paths that are non-portable or collide after Unicode normalization and
  case folding now fail validation and must be renamed.

- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- c389adc: Add a provider-neutral host run-credential port with frozen turn/session lineage,
  off-manifest environment and file generations, proactive renewal, attempt-safe
  cleanup with bounded generation retention, output redaction hints, and structured
  reconnect UI support. Hosts can explicitly opt a frozen target out, and the
  POSIX materializer supports both Linux `flock` and a portable directory-lock
  fallback with cross-platform base64 decoding.
- 3ce795b: Route Toolspace token seeding, renewal, agent commands, and Channel-A terminal
  commands through deterministic per-session files when several sessions share a
  sandbox group. Preserve the box manifest's stable legacy pointer for warm-box
  compatibility, remove any legacy bearer during seeding, and prevent the
  group-global ttyd process from inheriting session-bound Toolspace authority.
- 334b63f: Publish the dependency-free Toolspace CLI, consume its canonical source from stock sandbox images, and expose an exact deployment-pinned bootstrap hint so custom rigs and connected machines can install it without ever guessing `latest`.
- a11a7fc: Support mixed GitHub, GitLab, and Azure DevOps repositories—including multiple
  accounts or installations for one provider—in a single session through bounded,
  host-opaque credential bindings and optional read/write access intent.

  Validate binding/provider/host echoes before token injection, isolate tokens in
  hashed binding files, select Git credentials by remote path, fail provider CLIs
  closed on ambiguous bindings, and renew each binding independently while keeping
  legacy one-binding-per-provider request and file aliases compatible.

- dda6398: Add durable structured human-input tool calls with exact-turn ownership,
  answer/skip/expiry/cancellation outcomes, restart-safe Temporal resumption,
  authorized API and SDK methods, and headless plus styled React embed surfaces.

### Patch Changes

- 94f2580: Keep sandbox Toolspace and Code Mode available during unbounded turns by
  proactively re-signing the session-bound delegated bearer and atomically
  replacing its off-manifest token file on managed and connected-machine backends.
- b9d6e58: Bundle the OpenAI Agents implementation together with its required Zod 4 runtime so embedding hosts can retain an independent Zod major without silently changing Agents' schema identity, while keeping transitive runtime dependencies explicit and Node-compatible.
- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [334b63f]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [5529945]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/contracts@0.13.0
  - @opengeni/config@0.6.0

## 0.8.2

### Patch Changes

- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.
- Updated dependencies
- Updated dependencies [dbb6232]
- Updated dependencies [3e65c23]
  - @opengeni/codex@0.2.5
  - @opengeni/config@0.5.3
  - @opengeni/contracts@0.12.0

## 0.8.1

### Patch Changes

- 28290a0: Make context compaction and pending tool-call recovery converge without reactivating superseded history or repeating failed internal turns.
- 9a7dec2: Keep captured workspace files and diffs usable when the live sandbox provider is temporarily unavailable, surface a truthful retryable degraded state, and distinguish provider failures from invalid workspace paths.

## 0.8.0

### Minor Changes

- ec0697a: Ship the production-hardened captured workspace workbench, physically verified Steer/Pause cancellation across cloud, local, and self-hosted model tools, pre-model preparation, sandbox provisioning, and lifecycle/setup commands, durable quiescence admission fencing, cancellation-aware SDK reads and turn cleanup, single-round-trip pruned workspace indexing, truthful shutdown states, a responsive and accessible review dock, Unicode coverage, and package-safe CSS/SSR integration.

### Patch Changes

- 14ce2e3: Bound model-facing textual tool output with Codex-compatible, replay-idempotent semantics, account
  for complete current model input, make compaction failure/progress transitions
  durable and convergent, and replace recursive session discovery with a compact
  paginated projection.
- Updated dependencies [14ce2e3]
- Updated dependencies [ec0697a]
  - @opengeni/codex@0.2.4
  - @opengeni/config@0.5.2
  - @opengeni/contracts@0.11.0

## 0.7.1

### Patch Changes

- Updated dependencies [6882ff2]
  - @opengeni/codex@0.2.3
  - @opengeni/config@0.5.1

## 0.7.0

### Minor Changes

- a0cb58f: Streaming exec to Connected Machines over the op-stream protocol (server half).
  When a runner advertises the `op_stream` capability (persisted from its connect
  Hello onto the enrollment) and `OPENGENI_AGENT_OP_STREAM_ENABLED` is on
  (default off), selfhosted exec streams as sequenced, acked, credit-flowed
  frames: no reply-size wall (retention-bounded, typed on overflow), blip-proof
  collection (re-attach + replay, blake3-verified byte-exact), and idempotent
  starts keyed by a durable per-tool-call op id so a re-dispatched turn attaches
  to the already-running command instead of re-running it. The legacy monolithic
  exec remains the permanent fallback wire form. The events bus gains an
  op-stream subscribe/publish accessor on the same managed NATS connection.

### Patch Changes

- ad4502a: Make the workbench and console dependency-safe, keep list identities stable, preserve caught error causes, isolate desktop consent tests from real transports, and enforce warning-free repository lint plus aggregate React tests in CI.
- ec508d4: Proactive context compaction now actually fires on the codex-subscription path: codex models declare their real (empirically measured) context window instead of inheriting the 1.05M global default, and the default compaction trigger moves from 60% to 90% of the declared window — compact as late as possible now that the window base is honest, with the reactive compact-on-reject ladder absorbing any overshoot.
- 477b2bb: Freeze the codex tool_search description for the whole turn once connectors are discovered, instead of re-rendering it from the live connector-namespace Set on every model call. A mid-turn Set change used to flip the tools block, which precedes the conversation history in the request prefix and so cold-started the entire prompt-cache prefix from that point on. The freeze locks the first discovered (non-empty) connector list and reuses it byte-stably for the rest of the turn; while the Set is still empty (discovery slow/failed) it falls back to a live render rather than freezing an empty list, so a turn's connectors are never silently disabled.
- 04d7595: Discover repositories at any workspace nesting depth, including linked worktrees whose `.git` marker is a file, while pruning dependency/build residue and enforcing timeout and repository-count bounds. An incomplete discovery now persists an epoch-fenced degraded capture revision, announces its typed reason, and makes clients prefer live workspace data instead of presenting a misleading empty capture.
- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
- 1132866: Surface the Connected Machine (selfhosted) exec-deadline hint on the stdout-only SDK path: when a command is killed at its exec deadline, `execCommand` now returns the "terminated at the N-second limit — run long jobs in the background and poll" hint as its output (alone when stdout is empty, appended after the partial output otherwise), instead of returning an empty string the model reads as "no output". The structured `exec()` result is unchanged (the hint stays on stderr for the Channel-A parsers); it now also carries a `timedOut` flag.
- faf1487: Add workspace-local, holder-fenced Codex subscription leases with deterministic
  fairness across worker replicas, explicit allocator eligibility, and
  failure-classified same-turn failover. All-exhausted active goals now persist one
  generation- and policy-fenced capacity waiter, wake from authoritative reset
  timers or revisioned capacity mutations, survive Temporal restart and
  continue-as-new, and enqueue at most one normal continuation without synthetic
  user messages, full-turn replay, provider/model rewriting, or automatic
  entitlement redemption.

  Expose a generic accepted-turn policy-scope and per-scope unavailable-diagnostic
  seam for future named pools while resolving exact live/frozen same-turn reuse
  before membership filtering. Preserve manual versus policy pin semantics and
  session-sharded cache affinity without moving an in-flight lease or the legacy
  workspace pointer for policy homes.

- 832f84c: Re-sign the first-party MCP delegated bearer per request so a long turn never 401s on an expired token. The first-party (`opengeni`) MCP server's delegated bearer is signed with a 1-hour TTL and was baked into the StreamableHTTP connection headers once, at turn start. A turn or persistent MCP connection that outlived the TTL re-sent the stale bearer on its next request (a tool call or the SDK's per-step tools/list re-list), the endpoint rejected it with a 401 "authentication required", and — because the first-party server is required — the whole turn died (observed as a session that "ran fine for about an hour, then failed"). The bearer is now re-signed on every request by a dedicated first-party auth fetch wrapper (the same per-request `fetch` mechanism the connection broker already uses), so the token on the wire is always fresh and the endpoint never 401s, for a turn of any length. The change is scoped strictly to the delegated token we mint ourselves; external OAuth credentials (connection-broker-backed capability MCPs) are untouched and still degrade or fail-loud with human re-auth. A genuinely broken first-party auth still fails loud — the wrapper always sends a valid fresh token and never retries, so a persistent rejection surfaces as a hard connect failure rather than being masked.
- b125213: Proactively renew GitHub, GitLab, and Azure DevOps credentials during multi-day managed-sandbox turns, atomically replacing stable token files without model action or manifest mutation.
- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- 37ade2c: Never serialize the internal resume-message marker (`opengeni_internal_resume` in item providerData) to any model provider. The @openai/agents SDK spreads providerData keys verbatim into the wire item and strict Responses backends reject unknown per-item fields — in production every turn whose input contained a marked resume message failed deterministically with `400 Unknown parameter: 'input[N].opengeni_internal_resume'`, and because the marker is durable in replayed conversation history, retries could never succeed (sessions stayed dead). The sanitizer now strips the key from every history item and from the fresh trailing resume message before ANY model request; unrelated providerData keys are preserved and untouched items keep reference identity. Resume-notice detection (isInternalResumeMessage) reads stored history and keeps its text-prefix fallback, so compaction housekeeping degrades gracefully instead of ever failing a turn.
- 4a25bfc: Connected Machines read OFFLINE immediately on a clean going-offline. When a machine announces a typed GoingOffline (user-stop / self-update / host-shutdown) it now records a nullable `went_offline_at` + `went_offline_reason` marker on its enrollment, and the liveness derivation gives an un-cleared marker precedence over last_seen aging AND over a lingering liveness probe — so the dashboard and any work-routing decision see the machine as offline right away instead of waiting out the dead-detect window. A lifecycle `revoked` status still trumps the marker, and any newer liveness signal (a reconnect Hello or a fresher heartbeat) clears it back to null. Adds the `setEnrollmentWentOffline` and `clearEnrollmentWentOffline` DB helpers, threads the marker onto `EnrollmentRecord` and the `selfhostedLiveness` input, and clears it inside `touchEnrollmentLastSeen`.
- 63f9113: Isolate optional/best-effort MCP servers so an expired credential can never fail an unrelated turn. A best-effort server (an optional ToolRef, a connection-broker-backed capability MCP, or codex_apps) whose `tools/list` throws at run time — most often an expired/failed connection credential surfacing as a StreamableHTTP "authentication required" 401 — now degrades to zero tools for the turn instead of propagating out of the SDK's run-time `getAllMcpTools` and hard-failing the whole turn. Previously the best-effort isolation only wrapped the connect handshake, so a server that connected fine but had its credential expire by tool-listing time took down turns that never even used its tools. Required (explicitly-requested, non-best-effort) servers keep the fail-loud default: a `tools/list` failure still fails the turn. The actionable `tool.auth_needed` signal is preserved — the connection-broker fetch publishes it before returning the 401 that provokes the throw, so the drop is fully observable and the user still gets prompted to re-authenticate.
- f4a25d9: Isolate best-effort MCP tool INVOCATION failures so an optional server can never fail an unrelated turn — the invocation sibling of #379's tools/list fix. When the model calls a best-effort server's tool (an optional ToolRef, a connection-broker-backed capability MCP, or codex_apps) and the call throws for any reason — a raw transport 401/403 that never became the broker's JSON-RPC auth-needed short-circuit (e.g. a bearer that expired mid-turn), a provider 5xx, or a network blip — `PrefixedMcpServer.callTool` now returns a tool-error result the model sees instead of propagating the throw. A required server keeps the fail-loud default. The model-facing copy is loop-safe (it says the tool is unavailable for the rest of the turn and to not retry it, so the model moves on instead of re-calling a dead tool), and both the model text and the structured warn carry only the safe error surface (JS error class + numeric HTTP status), never the raw response body — a broker 401/403 body can echo request detail. The existing auth-needed short-circuit and its `tool.auth_needed` signal are unchanged and take precedence. The same errorClass/status-only surface is applied to the #379 tools/list warn for consistency. The mid-turn tools/list RE-LIST path was already covered by #379 (the guard is on the `PrefixedMcpServer.listTools` instance method, which every re-list goes through); a regression test locks it.
- 726cf2c: Make Connected Machine (selfhosted) control ops resilient: bounded retry of pre-admission DRAINING backpressure (patient ~60s budget for exec, short ~5s for other ops) and of a single transient TIMEOUT (read-only idempotent ops only — a timed-out mutation is never re-issued), a separate exec deadline distinct from the short control timeout (new `OPENGENI_SANDBOX_SELFHOSTED_EXEC_TIMEOUT_MS` / `OPENGENI_SANDBOX_SELFHOSTED_CONTROL_TIMEOUT_MS`, default 2min/30s), and actionable, human-language error copy for over-limit payloads, capacity backpressure, and exec-deadline termination.
- 0f10413: Make Connected Machine (selfhosted) faults legible to the agent in-band. The `exec_command` tool now returns a four-field rendering (what happened / which layer / what was preserved / what to try) with a correct retry verdict — machine-offline and consent faults no longer reach the model mislabelled "Please try again". PAYLOAD_TOO_LARGE is typed with a distinguishing flag and rendered with the size wall plus recovery moves (redirect to a file, read in chunks). A transient offline blip the transport KNOWS occurred pre-send (no connection / no responder — the op provably never reached the machine) now heals with a short bounded retry for any op kind, while an ambiguous post-send fault is never blindly re-issued.
- 3148404: Add a transport-agnostic per-op observation seam (`SelfhostedOpObserver`) to the Connected Machine control path, plus a metrics sink and the fault taxonomy for the `machine.op.*` session events. `SelfhostedSession.call` invokes an optional injected observer once per completed op with op-shaped telemetry (op kind, ok/failed outcome, healed-after-retry flag, retry count, typed code/reason, never-sent, duration, machine id, a stable `selfhostedFaultClass`, and reply bytes on a payload-wall fault). The observer is guarded so a telemetry sink can never break an op, and it is threaded through the sandbox client/build + routing resolver so the worker can wire it. `RuntimeMetricsHooks` gains `onSandboxOp` for op-outcome counters/histograms; `selfhostedFaultClass` + `SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES` single-source the class taxonomy that gates the `machine.op.*` events (infrastructure faults + healed recoveries only). The op-engine's future op-stream client emits through the same observer interface.
- 1d57c33: Keep Connected Machine control liveness responsive under bounded host work, propagate finite exec deadlines to the machine, and retry transient control-bus connection acquisition.
- a5f58f9: Make "stop" mean stop, and stop the child-completion flood from outrunning it.

  - **Stop drains the queue.** A non-steer interrupt now cancels the active turn AND all queued turns, emitting one `turn.queue_drained` summary event. Steer still promotes exactly one steered message.
  - **A user-paused goal is sacred.** A machine child-completion turn can no longer re-activate a goal the user paused (`goal_set` is refused for such callers), and the wake text drops the "resume it now" nudge when the manager's own goal is user-paused. The caller is classified by its own signed turn identity (a new `turnId` claim on the first-party MCP token), not the session's live active pointer — so the guard cannot be raced into refusing a legitimate human `goal_set`.
  - **Child-completion notifications coalesce.** N spawned workers reaching terminal states now fold into ONE queued digest turn (one model run) instead of N turns, so the flood can no longer outrun a human's stop button. Each worker still gets its own result card.
  - **Human messages preempt machine notifications.** A person's message jumps ahead of any queued child-completion notification turns (behind the running turn and earlier human turns) — it never waits behind a flood of "worker FAILED" notices.
  - **Child-completion suppression opt-in.** A new first-party `set_child_notifications_mode` tool lets a manager switch spawned-worker completions to `passive`: they appear as timeline cards only and never queue a turn or a model run. `digest` remains the default.
  - **Honest steering copy.** The composer no longer claims steer "injects this message now"; it cancels the current step and runs the message next while the goal continues, and the stop button says it clears queued messages and pauses the goal.

- 27a114c: Record a provider-reported `cached_tokens: 0` as 0 in model-call usage telemetry instead of null. The previous >0-only filter made "the provider cached nothing" indistinguishable from "no telemetry returned" — which is exactly how 10k+ genuinely-uncached Azure gpt-5.6 calls masqueraded as a telemetry gap during the 2026-07-12 incident forensics. Absent detail objects still record null (unknown). Pricing is unaffected (null and 0 both bill the uncached rate); dashboards gain an honest zero.
- 9d4283d: Per-workspace model/provider hard-block policy. A new `workspace_model_policies` table (NULL = unrestricted) lets a workspace strictly allowlist which providers and/or exact model ids may serve its turns. Enforced twice: a 422 at every API model choke point (user message, queued-turn update, scheduled task, and session creation — where the EFFECTIVE model, `payload.model ?? deployment default`, is vetted, since an omitted model stamps the deployment default onto the session), and authoritatively in the worker immediately after turn model resolution, where a blocked provider/model throws `WorkspaceModelPolicyBlockedError` before any model call — including the legacy null-resolution fallback to the built-in OpenAI/Azure client, which is attributed to the built-in's own provider id so blocking the built-in also closes that path. Goal continuations that inherit a blocked model recover to the session's allowed default or pause the goal visibly with a truthful rationale. New `GET/PUT /v1/workspaces/:workspaceId/model-policy` routes (read / admin) manage the policy. Workspaces without a policy row behave exactly as before. This exists so a codex-subscription workspace can be fail-closed to codex: a turn may wait or fail loud, but can never fall through to a paid provider.
- Updated dependencies [ad4502a]
- Updated dependencies [ec508d4]
- Updated dependencies [58c78c6]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [faf1487]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [a0cb58f]
- Updated dependencies [3584f26]
- Updated dependencies [e4d3569]
- Updated dependencies [5942493]
- Updated dependencies [726cf2c]
- Updated dependencies [a5f58f9]
- Updated dependencies [9d4283d]
  - @opengeni/config@0.5.0
  - @opengeni/codex@0.2.2
  - @opengeni/contracts@0.10.0
  - @opengeni/agent-proto@0.3.0

## 0.6.1

### Patch Changes

- ac924ca: Fix Modal private-registry sandbox image handling for embedded deployments and republish the observability API surface.

  Modal registry Secrets are resolved through the authenticated OpenGeni Modal client, and Modal private-registry images are now warmed at turn time for pack-scoped sandbox images, not only at worker boot for the deployment-global image ref.

  `@opengeni/observability` is minor-bumped so the already-source-shipped `setGauge`, `incrementCounter`, `observeHistogram`, and `debug` methods are available to external consumers. The published direct dependents are patch-bumped so their 0.x caret ranges resolve to the new observability minor in a coherent install.

## 0.6.0

### Minor Changes

- 1e7a243: Support PRIVATE-registry Modal sandbox images via `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET`.

  The Agents-extension Modal backend resolves `OPENGENI_MODAL_IMAGE_REF` (and any pack
  `sandboxImage` that overrides it) with `Image.fromRegistry(tag)` and no secret, so it could
  only pull PUBLIC images. New optional setting `modalImageRegistrySecret` (env
  `OPENGENI_MODAL_IMAGE_REGISTRY_SECRET`) names a Modal Secret holding `REGISTRY_USERNAME` +
  `REGISTRY_PASSWORD`; when set, the runtime resolves that Secret and pre-builds
  `fromRegistry(tag, secret)` ONCE per worker process (`ensureModalRegistryImage`, awaited in
  `createOpenGeniWorker` boot) and the Modal provider selects it via
  `ModalImageSelector.fromImage(...)`. When unset the behavior is byte-identical to today's
  public-image path (and the modal SDK is never loaded for it). Resume/attach turns never pull
  the image, so they are unaffected.

### Patch Changes

- Updated dependencies [1e7a243]
  - @opengeni/config@0.4.0

## 0.5.0

### Minor Changes

- b34b912: Toolspace: selfhosted parity + generic programmatic-calling agent instructions.

  Connected-machine (selfhosted) turns now receive the toolspace token like every other backend. The git-token skip does not transfer: the platform GitHub token is inert on a user machine, but the toolspace token is the machine's only path to programmatic tool calling. It is safe to deliver because it grants no more than the machine owner's own authority — `toolspace:call` only, bound to its own session, turn TTL, budgeted, approval-tools excluded. Delivery mirrors the docker path: the token is seeded to `$OPENGENI_TOOLSPACE_TOKEN_FILE` over the machine's exec channel, off-manifest, targeting the public sandbox-routable API URL; the platform setup hooks (repository clone, az login) still never run against the user's machine.

  When a toolspace token is minted for a turn (feature enabled, any backend), the agent's composed instructions carry a short, generic substrate note: every MCP tool is also callable programmatically from the sandbox via `ogtool` (or MCP JSON-RPC to `$OPENGENI_TOOLSPACE_URL` with the bearer from `$OPENGENI_TOOLSPACE_TOKEN_FILE`), prefer programmatic calls for loops/polling/bulk filtering because those results do not consume model context, and approval-required tools must still be invoked normally. The note composes after the workspace persona + CORE but before the per-session instructions. The `@opengeni/core` and `@opengeni/api-router` bumps are the dependent-closure patch for the runtime minor.

## 0.4.0

### Minor Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

### Patch Changes

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0
  - @opengeni/config@0.3.0

## 0.3.2

### Patch Changes

- Updated dependencies [7bfe593]
  - @opengeni/contracts@0.8.0
  - @opengeni/config@0.2.6

## 0.3.1

### Patch Changes

- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0
  - @opengeni/config@0.2.5

## 0.3.0

### Minor Changes

- e513236: Add an optional per-session `instructions` field to `CreateSessionRequest`: a first-class, system-level agent persona lever composed AFTER the per-workspace `agentInstructions` (session-specific last, non-bypassable CORE preserved). It is org-visible session metadata (returned on the session record) but is never emitted as a timeline event, so hosts can deliver per-agent-type prompts without leaking prompt content into the user-visible timeline or weakening instruction authority. Absent ⇒ byte-identical to today's composition.

### Patch Changes

- 3c223ca: Route unique bare registry model ids through their registry provider even when a run-scoped turn model matches `openaiModel`.
- Updated dependencies [dbe3a19]
- Updated dependencies [e513236]
  - @opengeni/config@0.2.4
  - @opengeni/contracts@0.6.0

## 0.2.3

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0
  - @opengeni/config@0.2.3

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/agent-proto@0.2.1
  - @opengeni/codex@0.2.1
  - @opengeni/config@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0
  - @opengeni/config@0.2.1

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/agent-proto@0.2.0
  - @opengeni/codex@0.2.0
  - @opengeni/config@0.2.0
