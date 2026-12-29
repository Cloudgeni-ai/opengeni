# @opengeni/sdk

## 6.61.1

### Patch Changes

- @opengeni/connect@6.61.1
- @opengeni/contracts@6.61.1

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

- 6058c5a: Desktop control runs on CUA Driver 0.81.1 on macOS, Linux and Windows. The worker is built from upstream `cua-driver-rs-v0.81.1` merged with the fork's own changes, the SDK is `@trycua/cua-driver` 0.81.1, and the three platform tool catalogs are regenerated from that worker. A Linux host missing `libXtst.so.6`, which the 0.81 SDK now needs, is told to install `libxtst6`.

  A file or folder in the column view of a macOS Open or Save panel (or Finder) can now be selected without opening it: its name offers `select` when its nearest listed ancestor is the column's list, and the driver selects it through that list only for a click on the item, reporting it done only when the list's selected children show it. After a press that failed, only the pressed item itself can be selected, never the row around a button, and when the nearest list refuses an item nothing further up is selected instead. macOS window listings keep floating panels (inspectors, palettes) beside normal windows and modal panels, and a press whose window closes counts as done only when the press reached the app.

  The screen-sharing indicator macOS attaches to a captured app's window is no longer a computer target or the front window; native `list_windows` calls still return it.

  CUA can confirm a written value by the field reading it back while reporting that the app did not take it (`committed: "not_committed"`) or that nothing else shows it did (`"unproven"`, as for every value written into web content). A `set_value` CUA reports so now ends with its outcome unknown and an error saying the app did not keep the value, or that nothing shows it did, with the reading taken after it (of the window it opened, if any), so its receipt keeps that for good: a retried or replayed batch, a lost reply or a restarted controller never reads such a write as done and runs on to submit it. A batch run as one operation sends each action that sets a value before the next action, pausing without reading the window (so later steps keep their tokens), and stops at the first such write: that action's outcome is unknown, the actions before it completed and none after it ran, whether a press, another fill or nothing follows. When it is the batch's last action, the reading after the batch is checked first, so a field that does not show the value says so. Typed text CUA reports so still completes, since many fields take typed text only when the edit ends with Tab or Return: the computer action receipt has an optional `valueCommit` for it (returned to callers that pass `receiptValueCommit=1`), and the model is told to check what the app shows before typing it again.

- e0a076c: Members can sign in to a custom API (one created from an OpenAPI document or GraphQL endpoint) with their own account instead of pasting a token. A workspace administrator sets up the API's OAuth 2.0 sign-in app once per provider domain: authorization and token URLs, client ID, a client secret that is encrypted and never returned, the scopes, and whether to send the RFC 8707 `resource` parameter (off by default). A member then signs in with an explicit Only me or workspace choice, and the result is an ordinary OAuth Connection that refreshes through the existing token broker with the app's current client: a rotated secret applies without a new sign-in, and removing the app makes members sign in again. New routes: `GET`, `PUT` and `DELETE /v1/workspaces/:workspaceId/integrations/custom-oauth-apps[/:providerDomain]` and `POST /v1/workspaces/:workspaceId/integrations/custom-oauth/start`, with matching SDK functions on the `@opengeni/sdk/custom-api-oauth` entry point, each taking the client first (`listCustomApiOAuthApps`, `saveCustomApiOAuthApp`, `deleteCustomApiOAuthApp`, `startCustomApiOAuth`). Operator OAuth clients in `OPENGENI_INTEGRATIONS_OAUTH_CLIENTS_JSON` may now set `sendResourceParameter: false` to stop sending `resource` for MCP sign-ins through that client. Nothing existing changes.
- c82720a: Embedded chats can keep inference settings and usage private while offering public speed choices in web and native pickers. The text relay can serve existing chats only and opt into retained files, file reads, machine selection, sharing, browser viewing, connections and embedded apps. Apps use the viewer's permissions and host-selected tool results.

### Patch Changes

- 9409a8e: A meeting image is no longer lost when storage acknowledges its upload before it can read it back. Replicated object storage with relaxed read consistency can answer "not found" for an object written a moment earlier; confirming such an image failed with 409 `image_not_uploaded` and the app showed "Couldn't add the image". The confirm route now looks again for about two seconds while the object is missing (a stored object of the wrong size is still refused at once), which also covers older apps, and `addRecordingImage` confirms again after half a second and, uploading the bytes once more, after another 1.5 seconds before giving up.
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [6058c5a]
- Updated dependencies [e0a076c]
  - @opengeni/contracts@6.61.0
  - @opengeni/connect@6.61.0

## 6.60.0

### Minor Changes

- fce46ac: Let an organization owner or admin price the models a deployment configures itself when the deployment gives them no price, such as Azure OpenAI deployments a self-hosted deployment serves by deployment name. `GET /v1/organizations/:id/deployment-models` lists them with `listPrice`, `listPriceKnown` and `deploymentPriced`, and `PUT /v1/organizations/:id/deployment-models/:modelId/list-price` with `{ expectedVersion, listPrice }` sets a base model (with an Azure deployment type) or the organization's own rate, the same shape as connected models. The price feeds usage estimates, Insights, task limits and allowances counting unbilled usage for that organization only. An operator `OPENGENI_MODEL_PRICING_JSON` entry, a registry or catalogue rate always comes first; the price never becomes debit authority or part of a model's definition, and usage already recorded keeps its cost. New SDK methods `listOrganizationDeploymentModels` and `setOrganizationDeploymentModelListPrice`. The console's price dialog also gains an optional cache-write rate, so every rate the price accepts can be set.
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

- Updated dependencies [cb0301b]
- Updated dependencies [fce46ac]
- Updated dependencies [2d6cc67]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/connect@6.60.0

## 6.59.1

### Patch Changes

- @opengeni/connect@6.59.1
- @opengeni/contracts@6.59.1

## 6.59.0

### Minor Changes

- 95fbc4a: Browser diagnostics can now list a tab's finished requests, successful ones included. Ask `browser_debug` (or the diagnostics endpoint) for the new kind `request` to get the tab's page loads, fetch and XHR calls, each with its method, URL and HTTP status, in the order they ended. A request whose response arrived keeps its status even when the page stopped reading the body. Images, fonts, styles, scripts and the browser's own icon fetches are left out, and a failed one is still reported as a failed request. Requests are kept apart from errors and downloads (up to 500 per tab), so a busy page cannot push those out, and they are never returned unless asked for, so existing diagnostics read exactly as before.

### Patch Changes

- Updated dependencies [95fbc4a]
  - @opengeni/contracts@6.59.0
  - @opengeni/connect@6.59.0

## 6.58.0

### Minor Changes

- fb22da1: Let a chat's agent hear and see what happened in a voice call or a dictated message, when it decides it matters.

  Recording calls is opt-in: off by default in `@opengeni/react` and `@opengeni/react-native`, so upgrading does not start recording anyone's calls. Turn it on with `callRecording: true` (React call controller, `SessionRealtimeControl`) or `recordCalls` on `NativeAgentCallProvider` (or `callRecording: true` on `useNativeSessionRealtime`); on Android also set the config plugin's `call.recordCalls: true`, which writes the manifest flag that lets the module install its recording tap on WebRTC's audio device. Without it the Android audio device is unchanged.

  A recorded call (`purpose: "call"`) holds the caller's microphone for the whole call, including while muted, at about 32 kbit/s, and up to one frame a second of a shared camera or screen (a frame nearly identical to the last one is skipped, with at least one every ten seconds). It is stored in the workspace's object storage, private to the caller, and deleted a day after the server created it, never later than the workspace's `recordings.retention.audioDays` (with `0`, nothing is recorded). Upload is best-effort through `createCallRecorder`; only durations cross the wire (the client sends `startedMillisecondsAgo`, the server answers `{ recording, elapsedMilliseconds, created }`), so a device clock that is off moves nothing. A reload or second tab adopts the server's recording, call clock and chunk numbering. `chunks/complete` answers `refused` for a call's chunks it will never take, which the recorder drops at once; unconfirmed chunks are retried with backoff a few times, and uploads end at the flush deadline after the call. The recorder reports `interrupted` after repeated failed uploads or when an upload request has had no answer for 20 seconds (a request with no answer after a minute counts as a failed attempt), and the call controls in both libraries show a small recording mark, and "Recording interrupted" in words (`snapshot.recording`). The web recorder rotates `MediaRecorder` every two minutes with a one-second overlap and marks each run's first chunk `startsRun`. A call recording's duration and track counts follow its uploaded chunks.

  Hand-off transcript lines carry times on the call's clock. Two unlisted tools, `recording_audio` and `recording_frames`, fetch exact stretches with stated costs and hard limits, offered only when the chat's model takes that input (audio only on routes with evidence, today the OpenAI API). An excerpt is cut once into an immutable file kept with the chat and replayed byte-identically; anyone who can read the chat can see or hear an excerpt the agent fetched, and it is served only through the chat, never as a workspace file, download link, search result or listing. With `audioDays` N it stores an expiry N days after it was fetched; shortening N or setting 0 expires older excerpts at the next reaper pass, while lengthening never extends one already kept, so an excerpt that is gone shows a short "no longer kept" note from then on.

  Rollout window (accepted): an API pod still on the previous release does not know that an excerpt is read only through its chat, so for the few minutes of a rollout it could list or serve an excerpt cut meanwhile to another member of that workspace. It closes when the rollout finishes.

  A dictation taken into a chat (`POST …/recordings/:recordingId/take`, `useVoiceInput`'s `sessionId`) is bound to the message that carries its id (`dictationRecordingIds`), which gets a reference to its audio. With `audioDays` 0 the take deletes the dictation and answers `taken: false`.

  Possibly breaking for exhaustive switches: the SDK's `RetainedOutputKind` union gains `recording_audio` and `recording_frame`. Everything else is additive: new purpose, track source, chunk field `startsRun`, track field `nextChunkNumber`, routes, options and exports.

- 9719678: Error copy follows the host's language at every level. `OpenGeniMessagesProvider` now takes `formatError` and provides it to every hook and component below it, so hooks a host runs above its `OpenGeniProvider` (for example `useFileAttachments` with an explicit client) use the host's error wording too; a provider without `formatError` keeps the outer one. The default error copy is read from the message catalog (`errorMessage.*` keys), so a host's `messages` translate the generic sentences ("The request could not be accepted…") without a formatter, and a formatter that returns nothing falls back to that catalog text. The SDK adds `describeErrorMessage` and `englishErrorMessages`; `formatErrorMessage` output is unchanged.

### Patch Changes

- 6ff4131: Uploads to S3-compatible storage (including Cloudflare R2) now keep the signed `x-amz-meta-sha256` header that the server returns in `requiredHeaders`. Since presigned S3 PUTs sign the file's sha256 as that header, browserd refused such a grant as carrying an unknown header, so saving a browser download to the workspace failed, and the SDK's upload result dropped the header, so a client following it sent a PUT that storage rejected as not matching its signature. browserd now accepts the header and checks that its value is the download's expected digest, as it already did for the Google Cloud Storage and Azure names, and the SDK passes it through.
- Updated dependencies [fb22da1]
- Updated dependencies [41fcff4]
- Updated dependencies [412fd9f]
  - @opengeni/contracts@6.58.0
  - @opengeni/connect@6.58.0

## 6.57.0

### Minor Changes

- 7c35d1a: The Steer route accepts `delivery: "add_or_send"`: the message is added to the running turn, which reads it at its next model step and keeps going without being replaced; its pending approvals and questions stay open. It needs only Send's permission. When nothing is running, or the running turn cannot read it as its own sender's input, it runs as its own turn like a Send that never steers or replaces a wait. `steerMessage` in the SDK takes the new option.

  Hosts that authorize sessions themselves now see `session.append` at the `/steer` HTTP gate, as on `/composer-draft/submit`; `session.steer` is still checked for `steer` and `steer_or_send`.

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- c019bfa: The meeting screen picker works in any Electron app that shows Opengeni's meetings, not only in the Opengeni desktop shell. `@opengeni/desktop/screen-picker` has `createScreenPicker()` and `handleScreenPickerIpc()` for the main process, and `exposeScreenPicker()` from `@opengeni/desktop/preload/screen-picker` defines `window.opengeniScreenPicker` in the preload. `getDesktopScreenPicker()` in `@opengeni/sdk/desktop-bridge` finds it, and the picker can now ask for Screen Recording and say when it changes on its own. The Opengeni desktop shell uses the same handler.
- f61efe5: GPT-Live calls on the OpenAI API's default host start faster: while a chat with such a voice is on screen, its call connection is kept prepared in advance (OpenAI Instant Connect): refreshed as the conversation or voice settings change and released while the page or app is in the background, so pressing Start applies a ready answer instead of waiting for a new negotiation, and the events data channel is pre-negotiated. The microphone is still asked for only at Start, billing still starts only when the call starts, and the server limits preparations per caller. On React Native, `SessionComposer` prepares the call its `call.sessionId` names through `NativeAgentCallProvider` (`prepareCall`; with `beforeCall`, only when the host passes `prepareCalls`). Routes without these (the EU host, Azure, the Codex subscription) start as before. The voice catalog reports `capabilities.instantConnect` and `capabilities.preNegotiatedDataChannel`; the SDK adds `prepareSessionRealtimeWebrtcConnection` and `instantConnect` and `preNegotiatedDataChannel` controller options plus `refreshPreparation()` and `releasePreparation()`. Deployments can list GPT-Live models for EU residency with `OPENGENI_GPT_LIVE_RESIDENCY_JSON` without a release.
- 78fa43e: GPT-Live voice can now run on the OpenAI API directly, with the deployment's key or a workspace's own key on the default or EU data residency host, including `gpt-live-1.2`. On models that take video, the caller can turn on their camera (or, on the web, share a screen) during a call; it is off by default and minutes with video are billed at the video price. Each live voice model now declares its capabilities (video, standby, reply timing, delegation, residency and list prices), and the voice catalog reports `capabilities` per model. The SDK adds `createGptLiveTransportStarter`, `sessionRealtimeUsesWebrtc`, a `video` controller option with `setVideoSource`, and `videoActive` on renew and end requests. All additions are optional; existing calls behave as before.
- f61efe5: Video calls now show the caller what they share in a live self-view tile that floats in a corner over the call, as in phone voice apps. Drag it to another corner; a tap does nothing. Its X stops sharing like the call bar's button, and a switch-camera button flips between the front and back camera (phones start on the back camera). On the web, a shared screen shows in the same tile. If camera permission is denied, the call stays on voice with a short notice. The controller snapshot's `video` now includes the shared `track`; React Native adapters can provide an optional `VideoView` (the bundled `react-native-webrtc` adapter does).
- 88dcf8c: Pick a window or screen to add to a meeting. In a desktop app built on the Opengeni desktop kit, Add image on the live recorder and on a recording meeting's page opens a list of the windows and screens on the computer, each with a small picture; clicking one adds a screenshot of it at that moment. The app's own window stays where it is, so a window behind it can be picked too, and Choose a file still adds a picture from the computer. On macOS a picked window carries its app, title, text and a browser's page address, as the screenshot shortcut's capture does. The desktop bridge gains the `screenPicker` capability, with `screenPicker.sources()` and `screenPicker.capture(id)`.
- 308f03b: Session notifications record who wrote them. `session.notification.posted` and `session.notification.withdrawn` events and their webhook deliveries carry `origin`: `{ kind: "agent" }` for a notice an agent wrote with its notify tool, or `{ kind: "platform", type, facts }` for one Opengeni wrote about its own workings, with a stable snake_case `type` and the facts its English text is built from, so a product that relays notifications can word or suppress them itself. The origin is set by the code that writes the notification, never inferred from its key; a withdrawal carries the origin of what it withdrew. The platform types are listed in `NOTIFICATION_PLATFORM_ORIGIN_TYPES` (also exported by the SDK with `isKnownNotificationPlatformOriginType`); treat an unknown platform type as not relayable. Migrations 2029-2034 fill the origin of stored notifications from their key, in batches, and of notices written without one; readers tolerate a missing origin.
- 408194d: Add an opt-in text conversation relay with host-defined choices. It sends the host's public choices instead of execution settings and projects session events consistently on live streams and history reads. Web and native clients can use `createTextChoiceFetch` with their existing composer.

  The optional tool presentation hook matches durable events to the host's approved connections before projecting labels, localized approval reviews, refresh hints and screen-specific links. Deploy the matching API before enabling that hook.

- bfb4eda: Delete one meeting's audio and keep its transcript: `DELETE /v1/workspaces/:workspaceId/recordings/:recordingId/audio` deletes the stored audio of every track and keeps the transcripts, speakers, notes and images, as the workspace's `retention.audioDays` does, for one meeting. Only the person who recorded it can, as for deleting the meeting. It returns the `Recording` with `audioDeletedAt` set, and calling it again returns it unchanged. The SDK adds `deleteRecordingAudio(workspaceId, recordingId)` in `@opengeni/sdk/recordings`. Asking for a track's audio after its deletion now answers `409` `audio_deleted` instead of `audio_not_ready`, and the meeting page no longer says the audio went because of the retention setting.
- aeebe5f: Stop, end call and finish dictation no longer look alike in the chat composer.

  - Ending a voice call is a red "End call" button with a hang-up icon, grouped with the call's mute and speaker controls. Hanging up only ends the call: the last words of the call are now added without resuming a chat that was paused during the call.
  - While a voice call is live or reconnecting, the composer shows no Stop button: the call's own controls are the only ones in that row, and the person stops work by saying so. Stop comes back as soon as the call ends or fails while work still runs. `ChatComposer` takes `callActive` for this, and the realtime voice control reports it through `onCallLiveChange`. On React Native, `ComposerCall` takes `live` (the chat's call button stands in for Stop meanwhile) and `useNativeAgentCall()` reports `live`.
  - While dictation records, and while it transcribes after Done, it takes the whole composer toolbar row at every width: × to discard at the start, a live waveform and the clock across the middle, and a "Done" button with a check at the end (its accessible name reads "Done, add to message"). The model picker, the voice-call button, Queue, Stop and Send come back when it finishes.
  - Hosts can opt in to a Stop confirmation with `confirmStopBeyondReply` on `useComposer` (and `useOpenGeniNativeSession`). Stop then stays one click when only the chat's own reply runs; when it would also end working sub-chats or running background commands, the composer asks "Stop this chat, 6 agents and 2 commands?" with Cancel and Stop. Without the option Stop stops everything at once, as before.
  - The control route takes an optional `expectOnlyReply` with `stop`: when the stop would end more than the reply, nothing stops and the route answers 409 `stop_needs_confirmation` with the counts. `stopSession` in the SDK takes the option, and `stopNeedsConfirmation(error)` reads the counts. Servers without it ignore the flag and stop everything.

- f051e3b: Organizations can count usage that spends no Opengeni credits (their people's own model plans and keys, and models the deployment pays for where credits aren't billed) toward the per-person limit for Personal workspaces, at list price, with `personalWorkspaceUnbilledUsage: "list_price"` in the organization's privacy settings. It is off by default. Usage reads report the rule in effect as `unbilledUsage`, and the console's budget form keeps a budget's own `unbilledUsage` when saving. The composer's near-limit and at-limit notice now also shows the per-person limit in Personal workspaces.

### Patch Changes

- ee2dcc8: Self-hosted deployments can transcribe meetings, dictation and the live transcript with Amazon Transcribe in their own AWS account, signed with the deployment's AWS identity. `OPENGENI_AWS_TRANSCRIBE_REGION` turns it on; nothing changes without it.

  Recorders name the live protocols they speak, so a client from before Amazon Transcribe gets a clear "update the app" refusal instead of a live transcript it cannot open. The console now allows the live transcript connections of ElevenLabs, OpenAI and Azure OpenAI as well.

- f7081ae: When an agent is refused for a missing card (opening a browser or a computer on the Free plan), the chat now shows Add a card at that step right away, and still shows it when the chat is opened again later: the refusal is recorded as a new session event, `sandbox.card_required`. Back from adding the card it is verified without another step, and the chat it was added from continues by itself. A chat embedded in another product opens the card page in the person's browser instead, which confirms the card on the Billing page; the embedded chat says so up front, watches for the card, and is continued with a message once the card is added. The agent is told to point to that prompt instead of starting card setup itself or sending the person to payment settings.

  Verifying a card for the Free plan now works from a chat and from Billing. An agent acting as the organization's owner can start card verification and hand over the Stripe page; before, its call was refused with "Only the organization owner can add its card" even for the owner. Billing shows Verify your card while the organization still needs one, since a card saved under Payment details does not count.

- 8f2b2bb: When the connection drops, the composer shows one line under it that names the real cause: "Opengeni is updating" only when Opengeni answers with its maintenance marker, "You're offline" when the device has no network, and otherwise "Reconnecting…". The duplicate reconnecting banner inside the composer is gone. The startup screen, Site live labels and the action notice follow the same rule. Session event streams accept `onReconnectError` so a host can see why a stream is reconnecting.
- 944b52e: Desktop meeting cards wait for the person. The "Join and start recording" reminder now stays until 15 minutes after the meeting starts (or until it ends, if sooner) instead of 5, and its line keeps time ("Started 4 min ago"), growing the card if the line wraps. It is no longer lost when the active account switches and back, or when the previous call's "Meeting over?" question briefly takes its place; it comes back once that question is answered, unless a call has taken the microphone again. While it waits it follows the calendar: Join opens the meeting's current link, and a renamed meeting's card shows the new name. The card asks the system to keep it out of screen shares (some macOS capture apps still show it), and names a private meeting only "Private meeting". `listUpcomingMeetings` lists meetings that started up to 15 minutes ago (was 5), and with `complete: false` says which calendars couldn't be read in time (`unread`, matching each meeting's new `source`), so a moved meeting's old entry from a calendar that was read goes, even with two accounts on one service; a desktop app reading an older server still loses the card 5 minutes in, as before.

  The app no longer asks "Meeting over?" from the calendar alone while the call still holds the microphone: it asks only once the calendar meeting has ended and nobody else has been heard on the computer's audio for 15 minutes (`QUIET_CALL_MS`), and takes the question back if someone is heard again. That silence is read through the new `MeetingDetection` option `audioQuietSince`: an app embedding `@opengeni/desktop` that doesn't pass it (or records no computer audio) never gets this calendar question. Asking when the call app lets go of the microphone, and the automatic stop after 10 minutes unanswered, are unchanged.

- 3535671: A voice call no longer picks up a request the person stopped. When the chat's last turn was stopped, the call's startup context ends with a short note saying so, after the replayed conversation. A GPT-Live delegation that carries no request (no relay text and nothing the caller said since the last one) no longer starts an agent turn: the bridge answers the voice silently that nothing was handed over. On OpenAI and Azure GPT-Live, a delegation that arrives before the caller has said anything waits briefly (up to 3 seconds) for the caller's words before it is passed on.
- 1f3dab6: Starting a chat with a Console agent that exists but isn't available in the chat's workspace now says so: 404 `details.code` `agent_not_available_in_workspace`, telling you to add the workspace to the agent's Available in or use a workspace your product manages. Naming a version that isn't the published one answers `agent_version_not_published`. Only callers who may read the organization's agents (`agents:read`, `agents:manage`, owners and admins) get these; everyone else still gets `agent_not_found`. The HTTP status and the rest of the response are unchanged.

  Console lets owners and admins change where a code-managed agent is available, since deploys never set it. `listAgents` and `getAgent` now say they cover the workspace's own agents and point to `organizationAgents(client, organizationId)` for Console agents.

- 65b1206: Let an organization's API-key model route continue on another of its routes when the provider definitively refuses because the account is exhausted. A route entry in the model account fallback order (`"organization-openai/*": ["organization-azure-openai/*"]`) names the routes that serve the same model under the same upstream id. The refused request runs again at once on the next eligible route in the same model call, for the agent, compaction and session titles, and usage is recorded on the route that served it. The exhausted route is skipped for five minutes, then probed, and the first success switches back. State is shared through the new `model_route_exhaustions` table. The session's chosen model never changes, and turns without an eligible fallback behave as before.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- Updated dependencies [7c35d1a]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [ee2dcc8]
- Updated dependencies [f7f24ea]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [06e2474]
- Updated dependencies [944b52e]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [308f03b]
- Updated dependencies [1f3dab6]
- Updated dependencies [65b1206]
- Updated dependencies [ee9a6ad]
- Updated dependencies [bfb4eda]
- Updated dependencies [d4f4399]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [4e641c5]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [7a5d1be]
  - @opengeni/contracts@6.57.0
  - @opengeni/connect@6.57.0

## 6.56.1

### Patch Changes

- 5888465: A workspace can now add more than one identity per cloud: migration 2008 drops the old one-identity-per-cloud indexes (`workspace_cloud_identities_workspace_cloud_uq`, `workspace_aws_roles_workspace_uq`); the default-only indexes keep one default per cloud. Settings > Cloud identities offers Add on every cloud again, and `createWorkspaceCloudIdentity` for a cloud that already has an identity adds another instead of returning 409. Migration 2008 must run only after every running binary includes #8881 (release 6.54.0 or later), so upgrade through that release rather than skipping it. Boxes without the Google Cloud CLI get it on the first `gcloud` command when a GCP identity is set: a pinned release archive from Google, checked against its SHA-256, with only the core CLI, installed once per box outside the workspace. When several first `az` or `gcloud` commands start together, the ones that wait now take the other's result, including a failed install, instead of downloading again.
  - @opengeni/connect@6.56.1
  - @opengeni/contracts@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/connect@6.56.0
- @opengeni/contracts@6.56.0

## 6.55.1

### Patch Changes

- 4303499: Session list totals read with `scheduledRuns: "group"` add `groups[].foldedChats`: the rows the folded project page lists, with each automation's runs counted once, so a project's count can match its rows. `groups[].chats` is unchanged and still counts each run on its own. `scheduledTaskIdOf` and `scheduledRunsOf` move to `@opengeni/react/session-list-model` so native lists fold runs by the web rail's rule, and the native session row shows how many runs an automation's row stands for. The phone app's chats menu now folds automation runs into one row, as the web rail does.
- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/connect@6.55.1

## 6.55.0

### Minor Changes

- 3ecd3f2: Agents can now stop a sub-chat they control: `session_pause` with `stop: true` cancels its work and pauses its goal, and nothing is left waiting for Resume. A paused chat whose turn is held for Resume now reads as paused everywhere, including the archive check, so archiving no longer reports such a sub-chat as running. Session list entries carry a new optional `activity` field, and the SDK exports `sessionActivity()`, the one definition behind it.

### Patch Changes

- c8cc9dc: A workspace still keeps one cloud identity per cloud in this release; several per cloud come in a later release. Settings > Cloud identities offers Add only for a cloud that has no identity yet, and `createWorkspaceCloudIdentity` for a cloud that already has one returns 409.
- daead38: Session list totals (`includeTotals`) now also say how many active, unpinned top-level chats each project holds, as `groups[].chats`: what that project's page (`channelId`) lists of active chats with the same filters, except that each automation run counts on its own and Site conversations count one by one when `siteConversations` lists them. Archived chats never count. `total` keeps counting sub-agent chats too. Older servers leave `chats` out. The phone app's chats menu uses it to show each project's real count and load the rest of a long project.
- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/connect@6.55.0

## 6.54.0

### Minor Changes

- e329042: Workspaces can have more than one cloud identity per cloud, each with a name and one default per cloud. Agents can pick a non-default identity per cloud in Can use (`cloudIdentities`). New SDK functions: `createWorkspaceCloudIdentity`, `updateWorkspaceCloudIdentity`, `removeWorkspaceCloudIdentity` and `listAgentCloudIdentities`; `verifyWorkspaceCloudIdentity` takes an optional identity id. Existing routes and the single-identity response fields keep working and act on the default. Sandboxes without the Azure CLI install it on first use when an Azure identity is set, and background commands still running after their turn keep renewed Azure and GCP identity files. New `@opengeni/react/ui/cloud-marks` entry point with the AWS, Azure and Google Cloud logos.

### Patch Changes

- d162fe5: Add pictures to a meeting from the Meetings list while it records, not only from the meeting's own page: the live recorder now has an Add image button, and pasting a screenshot works there too. In a desktop app, a line under the recording controls names the screenshot shortcut, or offers to turn it on, and Meetings settings has its switch. Any app that records meetings with these components now adds shortcut screenshots taken during a meeting to that meeting, also when the app has no chats; the desktop notification then only says where the screenshot went.
- Updated dependencies [e93f90b]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
  - @opengeni/contracts@6.54.0
  - @opengeni/connect@6.54.0

## 6.53.1

### Patch Changes

- 0ff0917: Send the full context for an outgoing voice call before prompting the voice to speak once. Ask it to introduce itself by name or role, explain the purpose and check conflicting verification details before asking the person to act.
  - @opengeni/connect@6.53.1
  - @opengeni/contracts@6.53.1

## 6.53.0

### Minor Changes

- a1bc39f: A meeting is named after a calendar event only when it is that meeting. A recording started before an event begins is named once it ends, after the event at least half of it fell in, so a quick call that ended before the next meeting keeps its own name while a meeting joined a few minutes early still gets its event's. A new optional `callApp` on create (`CreateRecordingRequest`, `createRecorder`, `useRecorder` and the desktop bridge's record request) names the app the call is in, such as "Slack"; a calendar event whose links all join other services then never names the meeting. The desktop app sends it for call apps, not browsers.
- 2b9baf6: Model pickers can show only the newest version of each model. When it is on, a picker leaves out a model while a newer version of it on the same route (from the catalog's `newerVersionOf`) can be chosen. The current choice always stays visible, and nothing changes which models can run or which model is the default. It is off unless turned on: organization owners and admins set the default for their people with `newestModelVersionsOnly` on `PATCH /v1/organizations/:id/model-defaults`, and each person can override it with `GET`/`PUT /v1/me/model-picker` (`null` follows the organization). `GET /v1/workspaces/:id/model-catalog` reports the result as `newestModelVersionsOnly`. `@opengeni/sdk` adds `getModelPickerPreferences` and `updateModelPickerPreferences`. `projectPickerRows` takes a `newestModelVersionsOnly` option, and `@opengeni/react` exports `newestVersionRows`.

### Patch Changes

- Updated dependencies [202ba39]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [48de3a3]
  - @opengeni/contracts@6.53.0
  - @opengeni/connect@6.53.0

## 6.52.0

### Minor Changes

- 79ae8ba: An agent's repositories can be turned off without removing them. On the agent page, every row under When it works and Repositories now has the same ⋯ and switch in the same place, removing an entry for good is in the row's ⋯ menu instead of a trash button beside it, and Repositories adds with the same + on its title as When it works. `SelectMenu` takes `trigger="icon"` to open a combobox from a small + icon button.

  - `enabled` on an agent's repositories (`AgentRepository`, `AgentRepositoryInput`). Absent means on, so existing agents need no migration. A repository that is off stays on the agent, but new chats don't open it and its GitHub triggers don't start for events about it; with every one off they start for none. Like removing one, turning it off doesn't take it out of a chat that already has it. Turning one back on restores it.
  - `PATCH /agents/:id` with `repositories` takes `enabled` per repository; an item that omits it keeps the state the agent has (a new one is on), so older clients don't turn repositories back on. Turning one on or off is not adding one and needs no GitHub access.
  - A GitHub trigger that names its own repositories doesn't start for an event about one of the agent's repositories that is off.
  - Turning on a schedule of a ready-made agent that needs a repository is refused with "Its repositories are all off" when the agent has repositories but none is on; the Enable page and the Add automation dialog say so before.

- 2eb6fba: A BrowserIdentity now says where its default saved browser opens, in a new `opensOn` field (`{ platform, architecture }`, or null before anything is saved). Chromium encrypts a profile's sign-ins for the operating system that saved it, so a profile saved on Linux x64 cannot open on a macOS arm64 machine. Agents see `opensOn` in `browser_identity` and in workspace-scope `interaction_discover`, so they can pick a matching placement before they try to open the identity.

### Patch Changes

- Updated dependencies [79ae8ba]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [626b967]
  - @opengeni/contracts@6.52.0
  - @opengeni/connect@6.52.0

## 6.51.1

### Patch Changes

- @opengeni/connect@6.51.1
- @opengeni/contracts@6.51.1

## 6.51.0

### Minor Changes

- 68d6d49: Agents can now work in several GitHub repositories. Choose them once on the agent, in its form, on its page's Repositories section, or in a ready-made agent's setup, and every chat and run of the agent opens all of them: chats people start with it, scheduled and event runs, Slack chats and delegated chats. A job that spans several repositories needs one trigger, not one per repository.

  - `repositories` on agents (at most 10). Create, template add and `PATCH /agents/:id` take `{ githubRepositoryId, githubInstallationId }`; a new one must be in the workspace's GitHub connection and is stored with GitHub's name and default branch. Migration 1986 adds the column (empty for existing agents).
  - A schedule no longer asks for a repository. A GitHub trigger of an agent with repositories starts only for events about them unless the trigger names its own; the event's repository is still checked out.
  - A ready-made agent whose template needs a repository needs at least one, and Enable's step is now Repositories with a multi-select. Turning one of its automations on (create, edit, resume, an admin's resume) is refused with `agent_setup_incomplete` while neither the agent nor the automation has a repository (an automation that starts only on GitHub events opens each event's repository, and one that posts into an existing chat uses that chat's, so both count). An edit of an active automation is refused when it takes away the repository its runs had.
  - The agent page's per-repository trigger matrix is replaced by the agent's own list. Triggers saved with a repository condition, and schedules saved with a repository, keep working as before.

- 21a4479: `listEvents` and `listEventPage` accept an optional `signal` that aborts the request when the caller stops waiting for it.

### Patch Changes

- Updated dependencies [68d6d49]
  - @opengeni/contracts@6.51.0
  - @opengeni/connect@6.51.0

## 6.50.0

### Minor Changes

- b5cf9bd: Stop ends what a chat is doing without pausing it. The new session control action `stop` (SDK: `stopSession`) ends the running response as stopped, closes open questions and approvals, pauses an active goal, stops the sub-chats and background commands it started and returns waiting messages to the composer of whoever sent them. The chat stays idle and nothing starts again until a new message.

  In `@opengeni/react` the send button is the Stop control: while the chat works and the box is empty it shows a round Stop, typing brings Send back (Send queues), and Escape stops. `StopButton` is deprecated and renders nothing; remove it from custom composers. The composer is rounder, its + and send buttons are round, and it grows to 9 lines on desktop and 5 on phones before it scrolls (`--og-composer-max-lines`). `realtimeVoiceProps.modelMenu` accepts `"context"`: the voice button has no caret and its settings open on right-click or long-press, upward from the button. In `@opengeni/react-native` the one trailing button is Stop while it runs and Send once you type, and Stop uses the new action.

  Default change in `@opengeni/react`: `ChatComposer` and `useChatComposerController` now default `runControl` to `"stop"` (it was `"pause"`). That adds Stop-in-Send and a window-level Escape listener to composers that did not set it; Escape is left alone while a menu, dialog, popover, autocomplete or IME composition is open, or another text field has focus. Pass `runControl: "pause"` to keep the old behaviour.

  New in `@opengeni/react`: `ChatComposer` `idleAction` (takes Send's place while the box is empty and nothing runs, for example voice) and `actionsEnd` (right before Stop and Send); `primary` on the realtime voice controls (a filled round button like Send); `useSettlingStop` (keeps Stop showing "stopping" until the run is seen to end); and optional `EmbeddedSessionClientLike.stopSession` (without it, Stop pauses the conversation instead).

- dc3542d: Allowed models can include newer versions. An organization's or workspace's model list gains an optional `includeNewerModels` switch, off by default, so every saved list keeps its exact meaning. When its owner turns it on, a listed model also allows the newer models the deployment catalog declares as replacing it (the new optional `supersedes` field on catalog models), only on the same provider route, credential source, billing, cost class and residency. The organization and workspace lists are each checked with their own switch. Workspace catalog models report `newerVersionOf`, and Allowed models shows the newer versions a list allows as checked and locked.

### Patch Changes

- c94d160: Searching messages across a workspace (`searchSessionMessages` without `sessionId`) stays fast in large workspaces. Before, a short or common query read every matching message in the workspace before the first result, so it could take seconds or hit the statement timeout. A rare literal is now ranked from the trigram index in one statement; a common one walks chats in bounded chunks and stops when the page is full. Chats are found in key ranges sized from measured time, so a workspace where the searcher can see few chats still answers each page within the budget. Results stay exact and pagination still reaches all history; with `order: "newest"`, chats that become active while the search pages are visited at the end.

  `groupBy: "session"` now accepts `order: "newest"` (it returned HTTP 400), which returns the most recently active matching chats first. "Search messages for …" in ⌘K uses it, and falls back to the previous order against a server that rejects it. Existing requests keep their order: the default `oldest` and ungrouped `newest` stay in session id order.

  The optional `recentSessions` field (1–500, with `order: "newest"` and no `sessionId`) searches only that many of the searcher's most recently active chats. From three characters, ⌘K uses it to list a few matching messages from the 500 most recent chats as you type; choosing one opens the chat at that message. A server that doesn't accept the field lists none.

  Workspace cursors from older servers still finish in their original order. A workspace cursor from a new server sent to an older one during a rolling deploy is rejected as an invalid cursor (HTTP 400), so that search starts again.

  The agent tool `session_events` takes an optional `query`: it finds the chat's user and assistant messages containing that literal text, newest first, and returns each one's sequence and a snippet.

- Updated dependencies [44f6a85]
- Updated dependencies [b5cf9bd]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/connect@6.50.0

## 6.49.0

### Minor Changes

- b628998: Workspace cloud identities are now ready to set up without the API. Workspace admins open Settings > Cloud identities (under Advanced; listed for workspace admins of shared workspaces) to copy the issuer, subject and audience to trust in AWS, Azure or Google Cloud, save the cloud's settings, and verify them in one step. `WorkspaceSettingsSection` in `@opengeni/react` gains `cloud`.

  The Azure CLI now signs in by itself with the workspace's Azure identity: agent commands no longer need `az login`. Before each `az` command, a small wrapper signs in with the workspace's federated token when that token has changed, so long sessions keep working after the first token expires. The Azure CLI's sign-in state is kept with the run's credentials outside the workspace folder, so it stays out of workspace archives and directory snapshots. If Azure refuses the sign-in, the command still runs, with Azure's reason; a subscription the identity cannot use leaves the CLI signed out rather than on another subscription. Azure DevOps and local `az` commands skip the sign-in, and on boxes that mount `/tmp` noexec the wrapper runs from `$HOME/.opengeni/run-credential-bin/`. Signing in as another identity with `az login`, or `az logout`, turns the automatic sign-in off for that run. AWS Secrets Manager, Azure Key Vault and Google Secret Manager now show their cloud's mark in Secrets.

  `PUT /v1/workspaces/{id}/cloud-identities/{cloud}` without `enabled` (or, for AWS, without `durationSeconds`) now keeps the saved value instead of resetting it, so editing a paused identity no longer resumes it. Send `"enabled": true` to resume.

  `PUT …/cloud-identities/{cloud}` accepts `expectedUpdatedAt`: the write applies only while the saved identity's `updatedAt` is still that, otherwise 409, and it never creates one; `null` creates one only if none is saved (409 otherwise). These version conflicts answer 409 with `details.code` `cloud_identity_changed` (`WORKSPACE_CLOUD_IDENTITY_CHANGED_CODE` in `@opengeni/sdk/workspace-integrations`), apart from other 409s. The settings page sends it with every save and Resume of a saved identity, and `null` with every new setup, so a form left open never undoes another admin's change, replaces an identity set up meanwhile, or brings back a removed one. `DELETE …/cloud-identities/{cloud}` accepts an optional body with `expectedUpdatedAt` too: it removes only that version, otherwise 409, so the settings page never removes an identity another admin saved meanwhile. Without a body it removes whatever is saved, as before.

  `POST …/cloud-identities/{cloud}/verify` adds `brief`: the cloud's reason and the fix without the role, client, issuer, subject and audience the settings page already shows; `message` keeps the full, self-contained text. For Azure with a subscription, verify now also checks the identity can read that subscription, so it no longer passes for a subscription agents can't use. The app-action review for `putWorkspaceCloudIdentity` no longer says an omitted `enabled` resumes or an omitted AWS `durationSeconds` is cleared. Copy values in `CopyField`'s `field` variant now show one copy icon inside the value instead of a labelled button.

- 2e865cf: A session can ask for a larger Opengeni compute sandbox with `sandboxSize: "large"` on create, for heavy work such as a full typecheck or database test suites. A deployment offers it by setting `OPENGENI_COMPUTE_LARGE_MEMORY_MIB` (and optionally `OPENGENI_COMPUTE_LARGE_VCPUS`, `..._LARGE_MEMORY_REQUEST_MIB`, `..._LARGE_CPU_REQUEST_MILLIS`, `..._LARGE_DISK_MIB`; unset requests scale with the box), and bounds how many new large boxes one organization starts while it runs that many with `OPENGENI_COMPUTE_LARGE_MAX_PER_ORGANIZATION` (default 3). The standard size stays the default for everyone. A create is never refused over it: where the large size is not offered, the organization is on a Free or unpaid plan, it is at its cap, or a large sandbox cannot be placed, the session gets the standard size and is told so once. A large sandbox's warm time is metered and priced as that many standard sandboxes, so box-time limits and Insights weigh it, only for the sessions that ask. Migration 1952 (rolling) adds the nullable `sessions.sandbox_size` and lets agent-created children carry it. The per-organization cap counts running large boxes when a new box is admitted, under the organization lock, for turns and for opening a desktop, terminal or file editor; a sleeping large box holds no slot and always wakes at its own size. Migration 1982 (rolling) adds an organization-wide large-box count, created without runtime EXECUTE; until a later migration grants it, admission counts workspace by workspace. An invalid large size is not offered and is logged, never a boot failure.
- f809da2: Inbox badge numbers count only what waits on you: questions, approvals, paused goals and connection cards, read or not, so opening the Inbox no longer lowers them. This applies to the web rail, the desktop Dock, the phone's tab bar and its app icon. Unread notes, replies and notices show as a dot on the Inbox in the web rail and the phone's tab bar, with no number. A hidden Inbox entry in the web rail comes back only when something waits on you. `inboxBadgeCount` now returns the needs-you count. The SDK adds `inboxHasUpdates`, `@opengeni/react` replaces `inboxAttentionCount` with `inboxRailBadge` (`{ count, updates }`), and `@opengeni/react-native` adds `nativeInboxHasUpdates`. Which items send a notification is unchanged.
- 9b64628: The inbox counts the same everywhere and follows changes live. `GET /v1/inbox` adds `attention: { needsYou, updates }` (over items and notices; billing notices are not counted), items add `needsYou` and, for a schedule's current note, `thread` (how many earlier notes it replaced and the newest of them). The SDK exports `inboxAttention`, `inboxResponseAttention`, `inboxBadgeCount` and `inboxEntryNeedsYou` (also as `@opengeni/sdk/inbox-attention`), and the workspace live stream adds `workspace.inbox.changed`, sent to the inbox's owner whenever it changes and after a lost connection; the web app, the desktop app and the mobile app (while in front) re-read on it (`useNativeInbox` takes `liveWorkspaceId`, and its data carries `readStartedAt`, so the phone only clears notifications that reached it before the read). The web rail, the desktop Dock and the phone's badge count from the same shared rule (connection cards now count as needing you), and a timed or manual schedule's repeated notes collapse into one current note, and an unchanged repeat of the last unread alert sends no phone notification (a read or time-sensitive repeat still alerts). On iPhone a schedule keeps one notification; on Android the app clears a schedule's older notifications when it next reads the inbox. A late note from an older, overlapping run is kept under the newer one, silently; event-triggered runs stay separate alerts. Existing fields keep their meaning.

### Patch Changes

- 290c776: A `wait_for_input` deadline that fires after a person's message was answered no longer tells the agent that nothing newer arrived. The `session_wait_timeout` input then says when the person wrote, when the answer turn finished, not to repeat that answer, and to recheck only what the wait was for; its payload carries `answeredPerson` (`turnId`, `messageAt`, `finishedAt`). Without such a turn the input is unchanged. The wait itself still stays held through a person's turn, so the deadline still wakes the agent once to recheck. The `wait_for_input` description now says so.
- Updated dependencies [b628998]
- Updated dependencies [2e865cf]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
  - @opengeni/contracts@6.49.0
  - @opengeni/connect@6.49.0

## 6.48.0

### Minor Changes

- 424ac05: Azure OpenAI usage is priced by the deployment type that serves it. A Global Standard deployment keeps the catalogue rate; a Data Zone Standard deployment pays Azure's published Data Zone rate (+10% in the US data zone, and in the EU data zone +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding models). Regional Standard, and data zones other than the US and EU, have no verified rate and stay unpriced instead of borrowing one. A built-in or registry Azure route takes its type from its residency declaration; an undeclared one is priced as Global Standard. An organization's Azure deployment, or a workspace's Azure model key, priced from a base model can now name its deployment type (`listPrice.azureDeployment`: `global`, `data_zone_us`, `data_zone_eu` or `regional`), set in the price dialog's new Deployment type field. Explicit operator and administrator rates are never changed, and usage already recorded keeps its cost.
- 77d5478: Billing notices in the inbox can be dismissed, repeats of one notice show as one row, and notices about a moment that has passed stop showing. `dismissBillingCreditNotification(notificationId, { accountId })` calls the new `POST /v1/billing/notifications/:notificationId/dismiss`, which dismisses that notice and every earlier notice of the same kind for the signed-in person, plus the earlier notices it ended (a failed top-up or low credits before credits were added; low credits before they ran out; used-up credits before a low, non-zero balance); dismissed notices leave `GET /v1/billing/notifications` and the inbox's `billingNotifications`, and a later repeat still arrives. In `@opengeni/react`, `currentBillingNotices` keeps only current notices (a spending spike and credits added for 24 hours, low credits and a reached top-up limit for 7 days, a failed top-up and used-up credits until a later notice ends them) and `useInbox` applies it; `groupBillingNotices`, `isBlockingBillingNotice` and `billingGroupNeedsYou` group an organization's notices by kind, `useInbox` returns `dismissBilling`, and `inboxAttentionCount` counts a row of repeats once and takes an optional predicate for which billing rows need the person. The web inbox lists what needs the person first, with unresolved failed top-ups and used-up credits the person can act on at its top; other billing notices are rows last, below replies, read once shown, with See usage and Manage billing actions and an always-visible dismiss button. `GET /v1/inbox` shows used-up and low credits only for the current incident (while the organization's balance check still finds it so, newest crossing only) and leaves out a failed top-up once a later credit purchase went through; `GET /v1/billing/notifications` still lists every undismissed notice.
- 35cec06: Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1943), so the read takes one small row and never loads the captured request.
- e04f06b: Chats feel instant. The first message in a new chat shows as soon as it is sent, and the header no longer says "Done" while Pause still shows. Hovering a chat in the list prefetches its details and latest messages, so it opens faster. Uploads can record a pasted text's line count (`pastedText: { lines }`), which file reads return. GPT and Grok models no longer have a short label, so the model chip shows the full name instead of "6 Luna". `useFileAttachments().addFiles` accepts `{ pastedText }`. `productShortLabelForModelId` in `@opengeni/config` is deprecated; the catalog no longer uses it.
- 9ffd844: Codex usage boxes appear at once. The workspace overview (`GET /v1/workspaces/:workspaceId/codex/overview`) and an organization account's overview (`GET /v1/organizations/:organizationId/codex/accounts/:accountId/overview`) accept `?source=stored`, which answers from each account's last saved usage reading and reset count with no provider call; the default live read is unchanged in shape. `codexOverview(workspaceId, { source: "stored" })` in `@opengeni/sdk` reads it. The Models pages show the saved reading first and replace it when the live read lands.

  - Accounts no longer wait for each other. The four-reads-per-organization provider budget is gone, the workspace overview reads every account at once, and one caller's concurrent live reads of the same account share a single provider read while it runs.
  - An organization administrator's account reads take the organization membership fence shared instead of exclusive, so reads of different accounts never queue behind each other (membership writers still exclude them).
  - An organization account's usage check no longer holds a transaction or lock across the provider request: a short transaction admits the exact credential, the GET runs outside any transaction, and a second short transaction re-checks authority and generation before recording the reading. A disconnect no longer waits for an in-flight check; that check then records and returns nothing.

- 92930e6: Every credit debit now records where the spend came from, so usage can be broken down by source.

  - `credit_ledger_entries` gains `spend_source` (`interactive`, `schedule`, `app` or `other`) and `spend_worker`, stamped by the database on every debit (migration 1881) and immutable. The source is the origin of the root request: a person in a chat (web, Slack, voice) is interactive; a scheduled task or event-triggered automation is schedule; an API key, SDK or embedding host, MCP client or Site (and a Site's platform usage) is app; Opengeni's own work, or anything whose origin was not recorded, is other. `spend_worker` marks spend in a child session (a worker), which still counts under its root's source.
  - Debits written before the release are classified by a post-release backfill (migration 1883) from the same facts. Until it finishes, an unclassified debit reads as other.
  - `GET /v1/billing/credit-spend` adds `sources` to each day and to the hour: `[{ source, spendMicros, workerMicros }]`, in the order interactive, schedule, app, other, only sources with spend, adding up to `spendMicros`. `workerMicros` is the part workers spent. `@opengeni/contracts` adds `BILLING_CREDIT_SPEND_SOURCES`, `BillingCreditSpendSource` and `BillingCreditSourceSpend`, and `@opengeni/sdk` exports the two types; existing fields are unchanged.

- 66a28db: An agent's pull request mention trigger now says what to write. GitHub neither suggests nor links a GitHub App's handle after `@`, so people typed the product name or the agent's name and nothing started. `GET /v1/workspaces/:workspaceId/github/app` returns the handle as `mentionHandle` (`@<app slug>`, also in platform-managed deployments, null when the App is not configured), and the agent pages use it: "When someone mentions @opengeni-ai on a pull request", with "and says “PR reviewer”" when the trigger also needs the agent's name. A ready-made agent's own mention trigger now shows the hint before it is turned on, too.
- 5d37061: Connections say who they are signed in as (`accountLabel`). Automation account plans name each connection's address and say when its sign-in expired ("Signed out") instead of "No account connected". Each automation carries a summary of its recent runs and last failure (`runSummary`; on the list with `include: ["runSummary"]`), and a new `getWorkspaceAttentionCounts()` returns how many connections need reconnecting and automations need attention.
- 17e669e: Meetings can hold images pinned to moments of the recording. Add them on the meeting page (the image button while recording, Add image or paste afterwards), or with the desktop app-shot shortcut while a meeting records, which leaves the window in place and offers to send the screenshot to a chat instead. Images show in the transcript, on the player and in an Images list. New API routes under `…/recordings/:recordingId/images`, the SDK's `addRecordingImage`, React's `useRecordingImages`, and a `recording.images.updated` event.
- b68dfb7: Take photos for a meeting on the phone. While a meeting records, the recorder card has a camera button: the photo is pinned to the moment the button was pressed, recording goes on while the camera is open, and the photo is kept on the phone until the meeting has it (sent again after no network or a restart, never twice). The meeting screen now shows the live recorder (time, level, Pause and Stop) while it records, and shows the meeting's images and photos at their moments in the transcript, opening full screen. The SDK's `addRecordingImage` also takes raw bytes with their type and an optional `sha256` function.
- 580f8b7: A person can now make a schedule or agent trigger run as the workspace, so it keeps running after they leave. Add trigger on an agent's page and the Automations form offer "Runs as: You | The workspace" to people who can manage automations. The workspace makes a schedule nobody owns, like one an API key creates: its runs use only workspace connections and secrets, nobody is notified from them, and anyone who can manage automations can change it. Schedule pages, the Automations list and agent pages show it as running as the workspace, including ownerless schedules API keys created before (they showed "You" or "Someone else").

  - Schedule create takes an optional `runAs: "creator" | "workspace"` (default `creator`, unchanged). Only a signed-in person holding `scheduled_tasks:manage` may choose `workspace`; agents get 403 and the agents' schedule tool does not offer it. For a key, service or delegated bearer, whose schedules are ownerless already, it changes nothing. It is refused in a Personal workspace, and for a member whose own usage allowance has a ceiling (unless they are a workspace admin). Client config reports `scheduledTaskRunAsWorkspace: true` on servers that accept it. `scheduled-task:` is now a reserved service-initiator prefix.
  - Its creator is recorded as a service subject of the schedule's own (`scheduled-task:<id>`) labelled with the person's name, and an audit event records who set it up, so its runs can never use that person's own machines, Sandbox Environments, accounts, Your GitHub repositories or personal knowledge. Its runs get no more Opengeni permissions than that person holds, also when only tools are chosen. It can't post into an existing chat whose permissions go beyond them (422), and a run is refused if that chat is widened later.
  - Only me, posting into an Only me chat, a creator lock, Your GitHub repositories, personal memory or Agent learning, a personal Connected Machine or Sandbox Environment and private event sources are refused with 422. The form disables Only me and hides pins and personal machines once The workspace is chosen, and keeps You when the schedule uses an Only me chat or agent or a source only you see.
  - The choice is made at creation; editing shows it read-only. The web app creates such a schedule paused and turns it on only once the response shows nobody owns it; during a rolling deploy it removes a schedule an older server made owned and says so (naming it if it can't be removed), so it never runs as the person.
  - Editing a schedule nobody owns, by a person or their agent, no longer stops its later runs (they were refused as `scheduled_authority_unavailable`), and no longer ties it to the editor's linked account. A member whose own usage allowance has a ceiling, unless a workspace admin, can no longer change, turn back on or Run now a schedule nobody owns; renaming and pausing still work. For a schedule made as the workspace, a person or their agent changing what it does needs every Opengeni permission its runs get (403 otherwise); renaming, pausing and resuming don't.

- 8a877ea: Self-hosting is easier to install and run.

  - `docs/self-hosting.md` installs Opengeni on one VM (k3s) or an existing cluster in a few commands, with the essential settings, models (OpenAI, Anthropic, Claude on Amazon Bedrock), email, GitHub, sandboxes, upgrade, rollback, backups and troubleshooting.
  - The Helm chart adds an opt-in `values.self-host.yaml` profile: set `publicUrl` and the allowed sign-up addresses, and the chart derives the ingress, TLS and URLs and creates every Secret it needs, never overwriting existing keys. Missing required settings stop the install with the setting to fix.
  - `OPENGENI_FIRST_ACCOUNT_SETUP_CODE`: while a deployment has no account, email sign-up needs this code, so nobody who learns an allowed address can create the first account before you. The sign-up form asks for it (client config `setupCodeRequired`), and once an account exists it is no longer asked for. The self-host profile generates it and the install prints how to read it.
  - `helm test` runs a smoke check that the API, TLS, sign-in, a model reply and a sandbox command work, with PASS, FAIL or SKIP per check.
  - `deploy/stacks` adds production values for Temporal, NATS, ingress-nginx, cert-manager and external-secrets.
  - Managed email can send through Amazon SES: `OPENGENI_MANAGED_EMAIL_DELIVERY=ses` with `OPENGENI_SES_REGION` and `OPENGENI_EMAIL_FROM` uses the AWS SDK default credential chain, so no email key is stored. Resend stays the default.
  - Microsoft sign-in works with a single-tenant Entra app: `OPENGENI_MANAGED_AUTH_MICROSOFT_TENANT_ID` limits sign-in and SSO admin consent to that tenant. `OPENGENI_ENTRA_SSO_FOR_ALL_ORGANIZATIONS` offers Entra ID single sign-on to every organization; it is on in the self-host profile and off by default.
  - Existing deployments render and behave as before.

- 634f78c: A self-hosted install can create its own GitHub App from inside Opengeni. With `OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (on in the chart's `values.self-host.yaml`) and no GitHub App configured yet, organization admins see a "Create app" button in the repository picker. It runs GitHub's manifest flow against the install's public URL and then shows the exact `kubectl` command that stores the App's settings in the runtime Secret and restarts Opengeni. Members who aren't admins don't see it, and it goes away once an App is configured. Hosted and local installs are unchanged.

  - `githubAppSettingsFromManifestConversion` in `@opengeni/github` returns the App settings from a manifest conversion as name/value pairs.
  - The free OpenRouter default moves from `nvidia/nemotron-3-super-120b-a12b:free`, which OpenRouter no longer serves for free, to `nvidia/nemotron-3-ultra-550b-a55b:free`. The old product id stays accepted as an alias.
  - Settings search finds organization pages (such as Models) that the simplified settings rail hides, and the sign-up hint no longer refers to a "local stack".
  - `OPENGENI_ALLOWED_USER_EMAIL_DOMAINS` lets people at a company domain (an exact match) sign up once their address is verified, by Microsoft, Google or email verification. `OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true` creates new accounts only with Microsoft sign-in (refusals answer `403 SIGNUP_MICROSOFT_ONLY`, client config `signUpMicrosoftOnly`); the first account made with the setup code is unaffected. Both default off, are wired into the Helm chart and the VM Terraform roots, and leave hosted installs unchanged.
  - A self-hosted install can create its Slack app from inside Opengeni too. With `OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED=true` (on in `values.self-host.yaml`, off on the VM stacks, which Slack can't reach) and no Slack app configured, a workspace admin who administers the organization sees "Create Slack app" on the Slack page. It opens Slack's create-from-manifest page with this install's manifest, or copies the manifest, and then names the settings to set. The SDK adds `getOpenGeniSlackAppSetup` (`GET /v1/workspaces/{workspaceId}/connections/slack-bot/app-setup`). `docs/self-hosting.md` gains a Slack section. Hosted installs are unchanged.

- 9737669: The session list can fold repeat runs of one automation into a single row on the server. Pass `scheduledRuns: "group"` to a page read: each automation is one row, its first run in the list's order (the newest by activity or creation) with `scheduledRuns: { count, truncated? }` (counting stops at 100), and the cursor pages by rows; the response carries `scheduledRuns: "group"`. Only chats the scheduler started count as runs. A new `scheduledTaskId` filter (an automation id, page reads only) lists one automation's runs, and its response confirms it (`scheduledTaskId`), so the SDK refuses an unconfirmed read from an older server. The sidebar uses both: "Show N more" adds rows with one small read however many runs come first, background refreshes reread only the rows shown, and expanding an automation row loads its older runs fifty at a time with the same "Show N more" control groups use. Against older servers it keeps the previous behaviour.
- 6d14672: Agents can use AWS through an IAM role, with no long-lived keys. A workspace admin sets the role with `PUT /v1/workspaces/:workspaceId/aws-role` (`putWorkspaceAwsRole` in `@opengeni/sdk/workspace-integrations`); Opengeni generates the external ID for the role's trust policy. The worker assumes the role with its own AWS identity (EC2 instance profile, EKS IRSA or Pod Identity, or environment) and gives agent commands `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` and, when set, `AWS_REGION`, renewed before they expire. A refused AssumeRole shows the agent and the person why and how to fix it, without blocking the turn. Operators opt in with `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED=true`; the worker honors `AWS_ENDPOINT_URL_STS`. Setup: `docs/credentials.md#aws-iam-roles`.
- cca5130: Workspace cloud identities for AWS, Azure and Google Cloud, and cloud secret stores as vaults. Opengeni signs a short-lived token for each workspace (subject `workspace:<id>`) as its organization's OpenID Connect issuer; the customer's cloud trusts it for that workspace and agent commands get the cloud's standard variables and files, renewed before they expire: AWS keys through `AssumeRoleWithWebIdentity` (no worker AWS identity or `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` needed), an Azure federated token file (`AZURE_FEDERATED_TOKEN_FILE`, `ARM_USE_OIDC`), and a GCP workload identity federation configuration (`GOOGLE_APPLICATION_CREDENTIALS`). Admins set them with `GET/PUT/DELETE /v1/workspaces/:workspaceId/cloud-identities[/:cloud]` and test them with `POST …/:cloud/verify` (`getWorkspaceCloudIdentities`, `putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity`, `verifyWorkspaceCloudIdentity`). AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect as read-only vault providers that authenticate with the same identity, link per workspace like any provider vault, and resolve values at execution time. The `/aws-role` routes and external-ID roles keep working unchanged. Setup: `docs/credentials.md#cloud-identities`, `docs/external-vaults.md#cloud-secret-stores`. Installs on a private network can publish the issuer's discovery document and public keys to a public bucket (`OPENGENI_IDENTITY_ISSUER_URL`, `OPENGENI_IDENTITY_ISSUER_BUCKET`); the signing key stays in Opengeni. Organization admins rotate the signing key with `POST /v1/organizations/:organizationId/identity/rotate` (the next key is always published ahead and starts signing a day after clouds can read it; the previous one stays published) and publish again with `POST …/identity/publish` (`rotateOrganizationIdentityIssuer`, `publishOrganizationIdentityIssuer`).
- 3d4986c: The workspace list can be read in pages. `GET /v1/workspaces?view=page&limit=&cursor=` returns `{ workspaces, nextCursor }` with at most `limit` workspaces (default 100; a limit above 200 returns 200), newest first, and reads only that page's workspaces, so the request no longer grows with how many workspaces the caller has. A `limit` or `cursor` alone also selects the page view. Without any of them the route still returns the complete array.

  - SDK: `listWorkspacesPage({ limit, cursor })` returns one page; an older API's historical array comes back as a single last page. `listWorkspaces()` still reads the complete list in one request.
  - `WorkspaceListPage` is exported from `@opengeni/contracts` and `@opengeni/sdk`.
  - Database: rolling migrations 1893 (a concurrent index on workspaces by organization and creation time) and 1917 (`opengeni_private.list_organization_workspace_page_v1`, created without a runtime grant). Until a later release grants it, an organization key's pages each read the organization's workspace inventory.

### Patch Changes

- 5c2a4cc: An agent can have its own model and its own reasoning level. Its Settings page has a new **Model** section with both: choose either or both for the agent, or leave them on the workspace default as before. A reasoning level works without a model, so an agent can stay on the workspace default model and still have its own level. A chat started with the agent, a Slack chat with it and every run of its triggers use them when they name no model; a chat or an automation that names its own model keeps its own choice. Agents gain `model` and `reasoningEffort` (both null by default), and `createAgent` and `updateAgent` accept them. A model must be one the workspace offers; if the workspace later drops it, or whoever starts the chat can't run it, the workspace default is used instead. A level the model that runs doesn't offer comes down to the highest it offers.
- 2d4bdd5: A connection card's button now says only what it does ("Connect", "Reconnect"), since the card's title already names the service; its accessible name keeps the full "Connect <name>".

  Connection cards no longer flash a step that isn't needed, and a chat no longer says it is waiting on you after its connection is done. A card for a server the agent asked to add shows that server's connection card from the first paint when the server is already in the workspace, and a quiet "Checking connection…" while that isn't known yet, instead of "Review server" before turning Connected. A card that finds its setup already finished when it loads (finished in the system browser after the card closed, in another window or on another device) now settles its chat's wait, so the chat stops reading "Waiting on you". The capability continuation request takes an optional `alreadyDone` for this; the server settles only that chat, and only for the person the card asked.

- 5a03283: The desktop app's reminder to join a calendar meeting now shows 30 seconds before the meeting starts, instead of up to a minute early. It is never early: a reminder due between the app's periodic checks gets its own timer and shows at that moment. It still stays up until five minutes after the start. Which meeting a recording belongs to, and how often the calendar is read just before a meeting, are unchanged.
- 3bff237: Two more deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` stops public Skill search and import: the API and workers never contact `skills.sh` or `api.github.com`, the search, preview and install routes answer 404 with the reason, the agent tools and `skills_sync` refuse a public source, the web app hides the public catalog and the import from a URL, and `/v1/config/client` reports the new optional `publicSkillSources: false`. Skills uploaded directly and the built-in library keep working. `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` stops the API fetching images from other hosts for the console: the image proxy and the sidebar link icon route answer 404 without fetching, an icon a custom MCP server names by URL is not requested, the web app shows its own fallback without asking, and `/v1/config/client` reports the new optional `remoteImageFetch: false`. The console's image policy is unchanged, so the browser does not load those images directly either. Both default to `true`, so nothing changes unless an operator sets them.
- 7a982a4: Two deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` stops the public MCP registry search: the discovery route answers an empty list without contacting `registry.modelcontextprotocol.io`, the web app stops offering the search, and `/v1/config/client` reports the new optional `mcpRegistryDiscovery: false`. `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false` stops the API asking GitHub for the newest desktop release: a pinned `OPENGENI_DESKTOP_STABLE_VERSION` is still served, and without one the `/desktop` routes answer 404, `/v1/config/client` reports the new optional `desktopDownloads: false`, and the web app stops offering desktop downloads. Both default to `true`, so nothing changes unless an operator sets them.
- 5c90dd0: Ending a voice call while it is still starting no longer reports the call as failed.

  - The realtime controller's `start()` now resolves, instead of rejecting with the stop's own abort, when `stop()` or `close()` ended the call before it connected. The stop ends the server's call and releases the microphone and connection itself, so there is nothing to report. Real start failures still reject as before.
  - A microphone wait that a stop cuts short is no longer recorded as a microphone failure, also where the runtime's abort carries no reason (React Native).
  - A stop while the server is still admitting the call now also abandons the microphone that startup warms up, so a permission grant that arrives after the stop is released instead of leaving the microphone open.
  - In React Native, ending a call in the app or on the system call screen while it connects ends it quietly, with no "Couldn't start the call" alert, and a call the system was still reporting when it was ended is hung up once the system shows it.

- 8dd0422: The browser recorder opens the microphone again when its recorder fails or stops handing over audio for six timeslices without saying so, and records on in the same track. A recorder that never reports stopped no longer holds up the reopen or Stop.
- 9c839d3: The `earlierTurnToolOutput` workspace setting is retired. Chats always keep every earlier turn's tool output in the model's copy, as before the setting existed. The settings API still accepts `"keep"`, `"clear"` or `null` for the field so no caller breaks, but nothing reads it any more. Its types are marked deprecated, and the `OPENGENI_EARLIER_TURN_TOOL_OUTPUT` deployment variable is no longer read.

  The internal exports added with the setting are removed again: `Settings.earlierTurnToolOutput` in `@opengeni/config`, and `getSessionHistoryItemById` and `getSessionFirstRequestToolsRevision` in `@opengeni/db`. They only appeared in canary releases and are not part of the public SDK surface.

- Updated dependencies [0c0b9a0]
- Updated dependencies [5c2a4cc]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [92930e6]
- Updated dependencies [66a28db]
- Updated dependencies [5d37061]
- Updated dependencies [17e669e]
- Updated dependencies [845d1f0]
- Updated dependencies [57b4c48]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [b5244bb]
- Updated dependencies [9c839d3]
- Updated dependencies [580f8b7]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [9737669]
- Updated dependencies [8397eb4]
- Updated dependencies [3b66823]
- Updated dependencies [b68265e]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
  - @opengeni/contracts@6.48.0
  - @opengeni/connect@6.48.0

## 6.47.0

### Minor Changes

- bb9580e: Spending notices open where the credits went.

  - "Spending is higher than usual", "Credits are running low" and "General credits are used up" now open the organization's usage view, not billing. Their inbox action reads "See usage", with Manage billing as a quiet second action, and their emails list "See usage" before "Manage billing". Notices about payments and top-ups still open billing.
  - The usage view (`?section=insights&view=credits`) shows credits per day for 14 days against a usual day (the median of earlier days). A spike's link carries the instant it was noticed, so the view states the hour before it in the notice's own figure and lists that hour's top chats, people, models or agents, with links to the chats. Images, video, voice and search count in the figures and are named as an amount. Other people's private chats stay amounts only.
  - Billing's Usage row opens the same view.
  - New `GET /v1/billing/credit-spend` (billing:read): credits spent per UTC day, up to 31 days, and optionally in one hour, counted like the notices count them. `@opengeni/sdk` adds `getBillingCreditDailySpend`; `@opengeni/contracts` adds `BillingCreditDailySpend` and `BillingCreditDailySpendQuery` (at `@opengeni/contracts/billing-credit-spend`), and `billingCreditUsagePath` and `isBillingCreditUsageKind`. `@opengeni/react` adds `billingInboxUsagePath`. The notice's public `action` (label "Manage billing") is unchanged.

### Patch Changes

- Updated dependencies [bb9580e]
  - @opengeni/contracts@6.47.0
  - @opengeni/connect@6.47.0

## 6.46.1

### Patch Changes

- a33cfa9: Let chat cards connect a different account when a previous connection was revoked, without moving the old integration or changing another account's permissions. When repairing a particular account, prefill it at sign-in where possible and name it if the wrong account was selected.
- Updated dependencies [a33cfa9]
  - @opengeni/contracts@6.46.1
  - @opengeni/connect@6.46.1

## 6.46.0

### Minor Changes

- 6e8b232: Apps can show a badge on their sidebar row. A collection's optional `badge` rule (`app_data_define_collection`, `defineSiteDataCollection` or an app package's `collections`) counts the records that need the person, with the query filter language, and `dot: true` marks changes others made since the person last opened the app. The server keeps the matches on write and counts only records each person can read, so badges stay current while the app is closed; `GET /v1/workspaces/:workspaceId/app-badges` (`listAppBadges` in the SDK) returns them and the workspace live stream sends `workspace.apps.badges.changed` when they may have changed. Each person can mute an app's badge (`badgeMuted` on the sidebar state; Mute badge in the row's menu). Badges use the Inbox count style on web, desktop and the phone app, and never reach the Inbox. All fields are optional; older clients and servers ignore them.
- 3b5a4e9: Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

  Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.

- aa863a7: Documents and presentations also download as PDF where the deployment converts them. The materializer makes and verifies the DOCX or PPTX as before; a control worker then converts that exact file to PDF with the LibreOffice already in the worker image, one conversion at a time, in a fresh directory and profile, with no macros or network, kernel resource limits and a wall timeout. A failed source, a file that references anything outside its package, and a conversion that fails, runs too long or grows too large fail the export at once; only infrastructure errors retry, a bounded number of times. `pdf` appears in `exportFormats` only where `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is set (Helm sets it with the materializer and workers), so older servers and deployments without the step are unchanged.

  `exportEditableArtifact` accepts `format: "pdf"` (with a seven-minute default deadline, `EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS`). `EditableArtifactView` accepts `exportArtifact(opened, format, signal)`; with it, Download in a document or presentation opens a small menu with the Office format and PDF whenever the server lists PDF, and stays one click otherwise. `downloadArtifact` keeps working and offers only the Office format. The worker image now runs `tini` as PID 1, so exited LibreOffice helper processes are reaped.

- d3122ae: Workspaces can make long, reused chats cheaper with the new `earlierTurnToolOutput` workspace setting. With `"clear"`, the model's copy of a chat replaces larger text outputs of earlier turns' tool calls (file reads, diffs, API listings) with a short note saying how to read them again with `tool_result_read`, or to run the tool again for the current state. The current and the previous turn always keep their outputs, and so do Skill and tool-search results. Older outputs are cleared only at a turn that starts 30 minutes or more after the chat's last activity, when the prompt cache has expired anyway, so no clearing ever throws away a warm cache. Stored history never changes. The default stays `"keep"` (deployment default `OPENGENI_EARLIER_TURN_TOOL_OUTPUT`), so nothing changes for anyone who does not opt in.
- 2abbfc8: `EditableArtifactView` takes `presentationDisplay: "slides"` and `EditablePresentationArtifactSurface` takes `display: "slides"` to show a presentation as a read-only slide viewer instead of the editor: one slide at a time, fitted to the frame in portrait or landscape, swiped or stepped with the arrow keys, with a quiet "3 / 12" counter, and each slide's text available to screen readers. The default stays the editor.

  `exportEditableArtifact` exports an editable artifact as its Office file (XLSX, and DOCX or PPTX where the deployment serves them): it pins the saved head, has the server make the file, waits for it and downloads it, and can be cancelled with an `AbortSignal`. `EDITABLE_ARTIFACT_OFFICE_FORMAT` lists the format for each kind.

- 641c896: Let an organization's direct administering API key save and remove organization Skills, with optional initial reach applied atomically on creation. The legacy attempt Skill reader now respects organization Skill reach.
- 92a123a: People can choose their own look under Settings → Preferences → Appearance: light, dark or system mode, and a theme for each mode (a preset — Opengeni, Slate, Sand, Sage or High contrast — with their own accent, background and foreground colors from a color picker), the interface font (curated faces or a font installed on the device), and under Advanced the code font and text size. Themes can be copied and imported as a short string. Choices apply at once across the whole app through the design tokens; every combination keeps text, controls, status, error and link colors at readable contrast (custom colors are adjusted when needed and the page says so), and Reset returns to today's look, which stays the default. Signed-in people get the same look on every device: `GET` and `PUT /v1/me/appearance` (SDK `getAppearance` and `updateAppearance`) store it on their account. The React package adds `ColorPicker`, `ColorField` and the thumbnail `SwatchGroup`.
- 61ee612: Event automations can start one run per subject and wait for a quiet period. `events.runPerSubject` splits pending events by their subject (a pull request, an issue, a thread) into separate runs and holds a subject's next run while its previous run's chat is still working; `events.quietSeconds` (0 to 900) waits until no new event about a run arrived for that long, and at most three times that after the first. Both are optional and off by default, so existing automations behave as before; the automation form offers them under Advanced ("One run per subject", "Wait for quiet"). The PR reviewer's ready-made trigger now also listens for new commits and reopened pull requests, with one run per pull request after 120 quiet seconds, so it re-reviews after pushes. A new bundled `code-review` Skill (`builtin:code-review`), adapted from OpenAI Codex's Apache-2.0 review rubric, gives every chat a review procedure: pin the head, review the whole merge-base diff, hunt for commonly missed defect classes, verify findings, and handle re-reviews.
- fe60567: A product's end users are no longer listed as organization members. The users an embedding product manages through the API (`external_user:` subjects from `asUser` or an external member add) keep their organization membership for their workspaces and lifecycle, but `GET /v1/organizations/:organizationId/members` now leaves them out (migration 1716), so the People and Console Members pages show only people and invitations, and its 1000-member bound no longer counts them. Seats, member names and people pickers already counted people only; the workspace access picker, the machine owner picker and the inbox's shared-workspace check now do too.

  Owners and admins find them on a new Product users tab, shown once the organization has any: one page at a time from `GET /v1/organizations/:organizationId/product-users` (`listOrganizationProductUsers` in the SDK), ordered by the product's source and then name, with search over name, email, the product's id and source. Each row shows the name the product sent, else its email or id, the product's source and the user's shared workspaces, and can be suspended, restored or removed through the existing member update. A user whose label write failed is still named by their identity. Existing memberships need no backfill: the subject decides.

- 8d971d0: Organization Insights lists visible automations and their run counts, even when they did not use a model. Insights usage and calls also support filtering by recorded source, and usage can group by source. Each automation row also carries its trigger kind, status, owner, chat, last run and its runs, failures and estimated provider cost over the last 24 hours, 7 days and 30 days.
- 1cb7489: The organization identity and the workspace agent identity are retired. The Instructions page, workspace Agent defaults and organization settings no longer show their editors, and neither reaches a prompt: new chats take no identity from `settings.sessionAgentDefaults.identity`, and workspace governance no longer includes the company profile. A migration moves each workspace's existing identity text into its workspace instructions and clears the setting. A chat that started with an identity keeps its system prompt unchanged and gets a short note once. For chats with an agent configuration, the earlier-settings workspace `agentInstructions` persona now applies as it does for other chats: only while no workspace instructions are active. The agent tools `company_profile_propose` and `company_profile_confirm` are no longer offered. `sessionAgentDefaults.identity` stays accepted but is deprecated and ignored, and the company-profile REST routes and SDK methods are deprecated; set a distinct agent's identity per session or through Agents.
- 11788d3: Sidebar items and the rail's built-in entries share one order. A sidebar layout's `navOrder` option may now hold `item:<id>` keys for top-level sidebar items, placing an app, link, group or list among the entries (for example above Inbox); items it doesn't name follow the entries, as before, so existing layouts look the same. Each key puts that item just after the entry before it; changes keep the layout's item order and `navOrder` in step (`reanchorSidebarNavOrder`, `sortSidebarItemsByNavOrder`, `pruneSidebarNavOrder`), and `navSetup` takes rail entries only. Resolved app and agent links say whether their label is their own (`renamed`), and a group whether some of its items are left out because the reader can't open them (`incomplete`). `sidebarNavItemKey`, `sidebarNavItemId` and `SIDEBAR_NAV_ITEM_PREFIX` read and write those keys, and `SIDEBAR_NAV_ORDER_MAX` is now 100. Older clients ignore keys they don't know.

### Patch Changes

- f7f8bcb: Links to Opengeni's workspace pages and chats open where the person already is, in the web app and in the desktop and mobile apps that show it.

  - In an app (Site), a plain click on such a link on the app's own origin, or on a `session:`/`meeting:` link, opens the page in place instead of a new browser tab.
  - A plain click on such a link in a chat message does the same.
  - The Site only asks. The page acts on a message from that frame alone, and only for a click in it: the frame has focus, or it is the page's only frame and the page itself saw no input.
  - One click opens at most one page in place. A refused link opens in a new tab as before.
  - Pages outside a workspace (sign-in, consent, passkey), other origins and `//host` paths are never opened this way.
  - ⌘/Ctrl/Shift/middle clicks and every other link keep their browser handling, and `@opengeni/react` embeds keep today's behaviour.
  - `@opengeni/sdk/app-links` adds `workspacePagePath`, the shared rule for which links open in place.

- 6bd83aa: Dictation and meetings say when the microphone sends no sound. The browser recorder now watches each microphone for digital silence (exact zeros, which a working microphone never sends, even in a quiet room): after 2.5 seconds with nothing heard it opens the microphone again from scratch, once per recording, which usually brings back a Bluetooth headset whose microphone link didn't come up; if it is still silent, the track is marked `silent` in the recorder snapshot. `useVoiceInput` exposes `microphoneSilent` and `microphoneLabel`, and a dictation that comes back with no words now ends in an error (`no_sound` when the microphone sent nothing, `no_speech` otherwise) instead of silently inserting nothing. The composer shows the warning while recording and the error after; the desktop dictation pill shows the warning in place of its label and names the microphone in the failure. The meeting recorder panel reads the snapshot's `silent`. `SILENT_MICROPHONE_LEVEL`, `SILENT_MICROPHONE_AFTER_MS`, `SILENT_MICROPHONE_REOPENS`, `MicrophoneSilence` and `microphoneSilenceWatch` move to `@opengeni/sdk/recordings` and are still exported from `@opengeni/react`. Client timings take an optional `microphoneSilent`, logged as `recordingMicrophone`; the worker logs each completed transcript's segment and character counts (never its words) and counts empty ones in `opengeni_recording_empty_transcripts_total`, and audio refused for running past its declared length logs both lengths.
- 03f8484: Inline HTML visuals in chat no longer turn into an empty white panel.

  - When a turn finished, the chat moved the answer below its work summary. Moving an iframe makes the browser load it again in a new window, and the frame host's second `ready` went unanswered, so the frame stayed on the empty frame host page. The embedder now sends the HTML to each new window the frame gets, never twice to the same window, so a page the HTML navigated to still never receives it.
  - The app tool bridge works again in such a re-created frame: each new window gets its own bridge and the old one's ports are closed. A page the frame navigated to in the same window still gets none.
  - The frame host page takes either color scheme, so an empty frame shows the app's background instead of an opaque white sheet in dark mode.
  - A visual whose script throws or whose script fails to load (for example a CDN library), and that shows nothing, now shows "Couldn't load this preview." with Retry as its one action instead of a blank frame. It clears if the visual draws something later. A re-created frame whose frame host no longer answers shows Retry too.

- ab466be: A meeting's Summary tab now says where its notes are instead of "No notes yet." while they're on their way. While the transcript is being made it says the notes are written once it's ready. While the notes chat writes them, the tab shows a spinner and "Writing notes from the transcript…" with a link to the chat. A chat that failed or finished without saving notes says so, with Open the chat and Write notes. Every state ends. The notes response has a new optional `summary` field that reports this. "Ask about this meeting" now shows only once there is a transcript to ask about. The side card on detail pages is now a hairline card on the page background instead of a grey fill, so the inputs and buttons in it no longer look like dark holes in dark mode. The Ask field's send button is a quiet arrow until there's a question to send.
- 12bfd00: An organization API key never gets a permission its creator doesn't hold. When an organization admin who isn't the owner, or an agent or personal key acting as such a person, creates an organization key or changes its access, each permission must be one they could give wherever the key reaches. A key for every workspace also reaches workspaces created later, so it gets only what they can give in any workspace: `secrets:read` and `members:manage` need selected workspaces where they hold them, and a chat agent's token, which works in one workspace, can't mint keys for every workspace. Organization powers count only when held in their own organization grant; an agent token's `api_keys:manage` and `usage_allowances:manage` came from a workspace, so they give no key those powers. An agent or personal key acting as such a person stays within its access setting. The 403 names what was withheld and what to do. Renaming or narrowing a key still works, existing keys keep their access, and anything holding the owner's literal `account:admin` (the owner signed in, and agents given the owner's administration) and organization keys are unchanged; the owner's personal key or connected agent without it stays within its own access setting. Starting a chat, changing its tool policy, or creating a schedule with agent permissions that include organization powers (`account:read`, `account:admin`, `workspace:create`, `billing:read`, `billing:manage`) now needs the caller to hold each in their own organization grant (or `account:admin`); a Workspace admin role no longer covers them, since the agent's token carries them to organization routes. A change checked against a stale read of the key's access, or after its service account became an admin, is refused with 409. The Create API key form shows what an admin can't give, and Full member access leaves it out. Recorded as a security exception in docs/design/api-compatibility-policy.md#exception-log.
- 92118df: Personal instructions: each person has their own short instruction text in a workspace, under Knowledge > Instructions > Personal. Only they can open or change it on the tab (row-level security on their own subject; admins can't read it there); people they share a chat with can see it in that chat. It reaches the turns they start, and the agents those chats start, as its own context item after the workspace's rules, which win on conflict (in a shared chat, each turn uses the instructions of the person who sent it). When the agent learns a lasting preference such as "write me shorter", it saves it there with `instruction_policy_save` and target `"personal"`, following the Instructions learning mode: Automatic applies it with an Undo card in chat, Review first leaves an Apply/Dismiss card, Off saves nothing. New SDK methods `getPersonalInstructions`, `savePersonalInstructions`, `listPersonalInstructionHistory`, `getPersonalInstructionChange` and `decidePersonalInstructionChange` back the tab and the card. Existing personal preference Skills are unchanged; a person can ask the agent to move one.

  Instruction edits no longer rewrite a running chat's prompt. A chat now pins the workspace agent identity and earlier-settings workspace instructions its system prompt was built with; an edit reaches it as a short note appended before its next message, and new chats use the new text. Prompt caching of running chats survives instruction changes.

- 4ce4d70: Voice calls no longer crash React Native apps when realtime messages arrive.

  - The realtime data channels (the WebSocket voice transport and the hosted Azure Live channel) built their events with `new Event` and `new MessageEvent`. React Native's Hermes runtime has no `MessageEvent`, so the first realtime message threw `ReferenceError: Property 'MessageEvent' doesn't exist`.
  - Both channels now dispatch through one shared event target that needs no DOM event globals. Listeners still receive an event whose `type` is `"message"` and whose `data` is the JSON text, and `addEventListener`/`removeEventListener` (with `once`, `signal` and listener objects) behave as before in browsers.
  - Abort and timeout errors on the realtime, request and stream paths no longer call `new DOMException`, which React Native also lacks. Where it is missing they are an `Error` with the same name (`AbortError` or `TimeoutError`), so `isAbortError` and name checks are unchanged, and `isAbortError` itself no longer fails there.

- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- Updated dependencies [6e8b232]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [6bd83aa]
- Updated dependencies [d3122ae]
- Updated dependencies [163a701]
- Updated dependencies [03f8484]
- Updated dependencies [1ebd49e]
- Updated dependencies [ab466be]
- Updated dependencies [12bfd00]
- Updated dependencies [641c896]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [11788d3]
- Updated dependencies [e18c080]
- Updated dependencies [9b610ba]
  - @opengeni/contracts@6.46.0
  - @opengeni/connect@6.46.0

## 6.45.1

### Patch Changes

- Updated dependencies [56810e5]
  - @opengeni/contracts@6.45.1
  - @opengeni/connect@6.45.1

## 6.45.0

### Patch Changes

- e2a6007: `allowAgentsOnComputer` from `@opengeni/sdk/this-computer` now throws the exported `ComputerNotListedError` (`code: "computer_not_listed"`, same message) when the workspace doesn't list the computer's connection as the person's own, so hosts can tell this expected answer from a real failure with `isComputerNotListedError` instead of matching text. `@opengeni/agent-host` sets the computer up as new in another workspace only on that error; any other failure to let agents in is reported instead of enrolling the computer a second time. Both packages export the error, its code and the check.
- Updated dependencies [f62bc67]
  - @opengeni/contracts@6.45.0
  - @opengeni/connect@6.45.0

## 6.44.0

### Minor Changes

- eb6c41f: An organization's OpenAI-compatible endpoint now reports `hasKey`, false when it was connected without an API key. Its page offers Add key instead of Replace key for such an endpoint, and Remove key to stop sending a key (an empty `replaceOrganizationCompatibleEndpointKey`).
- b2df3ed: OpenAI-compatible model endpoints can be connected without an API key, for servers such as Ollama, LM Studio, vLLM and llama.cpp that need none: `apiKey` is optional on `createOrganizationCompatibleEndpoint`, a workspace endpoint accepts an empty key, and such an endpoint's setup check, model listing reads and model calls carry no `Authorization` header. A key can be added later, or removed with an empty key, through `replaceOrganizationCompatibleEndpointKey`. Deployments that allow private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`, usually self-hosted) also accept `http` and private, LAN and localhost base URLs, through the same DNS-pinned transport (new `requireHttpsUnlessPrivateNetworkAllowed` option and `allowsPrivateNetworkTargets` in `@opengeni/network`). Hosted deployments stay public-HTTPS-only and now explain that Opengeni's servers call the URL, so `localhost` and private addresses mean Opengeni's network, not the person's. The server decides which addresses it accepts (`compatibleModelBaseUrlRefusal` in `@opengeni/core`); `CompatibleModelBaseUrl` checks only the URL's shape.

### Patch Changes

- da4e39d: Sign in with Microsoft, and Microsoft Entra ID single sign-on for organizations. "Continue with Microsoft" works for work, school and personal Microsoft accounts. In Organization settings > Security & data, an owner or admin connects the organization's Entra tenant (admin consent, no DNS step: domains come from Entra), picks the covered domains and turns single sign-on on; people at those domains then join as members when they sign in with Microsoft. Owners can turn on Require SSO, which ends other sign-ins for those domains and keeps the owner's password and passkey for emergencies. Microsoft re-checks each SSO person about daily; a person disabled in Entra is signed out, their MCP agents disconnected and their API keys paused. `ManagedSignInProvider` gains `"microsoft"`, and managed auth errors gain `sso_required`. See docs/entra-sso.md.
- e0a40f3: A voice call that can't start for a reason other than the microphone now reads in the host's words instead of the server's raw text (for example "API 422: Connected Codex subscription is not compatible with realtime V3 Reference: …"). The API gives these failures a stable `details.reason` (WebSocket-provider failures and session-state conflicts gained one; status, code, message and retryable are unchanged), the SDK exposes it as `failureCode` on the realtime snapshot and through `codexRealtimeFailureCode(error)` for a rejected start (codes: `insufficient_credits`, `allowance_exhausted`, `monthly_model_cost_limit`, `realtime_voice_unavailable`, `region_restricted`, `incompatible`, `entitlement_denied`, `subscription_disabled`, `reconnect_required`, `credential_unavailable`, `model_unavailable`, `voice_unavailable`, `rate_limited`, `timeout`, `cancelled`, `network_error`, `provider_error`, `invalid_provider_response`, `invalid_request`, `realtime_active`, `control_not_active`, `session_cancelled`), and `realtimeErrorText`, `realtimeStartFailureText` and the new `realtimeFailureText` word them from `realtime.startFailure.*` keys, falling back to `realtime.startFailure.generic` for an uncoded failure; the server's text stays in `error` for logs. The web voice control words refusals the same way. `NativeSessionScreen` now draws a built-in "Start a conversation" empty state when the host passes no `emptyState` (pass `null` for none), so a chat with nothing in it, such as one whose only call ended before anyone spoke, is never blank.
- 14e743f: The meeting recorder no longer says Offline when the device is online but the upload is refused. `RecordingUploadStatus` gains an optional `retryingWhileOnline`: true when the last retried failure came with an answer (an HTTP error from the API or storage, or storage unreachable right after the API answered, as with a cross-origin refusal), false when nothing answered. `uploadWait` in `@opengeni/react/recordings` combines it with the browser's online state, and the web recorder, the meeting page and the phone recorder now say "Can't upload right now. The audio is kept on this device and keeps retrying." for a refused upload, keeping "Offline" for a device that is offline. Audio is kept and retried in both cases, as before.
- 93ab3bf: A viewer attach whose caller went away by the time its holder exists (it cold-started the box, or the tab closed during stream setup) now releases that holder and answers 499, so the box can stop instead of staying warm until the viewer timeout.

  A viewer heartbeat now reads the chat's sandbox group, touches its holder and renews the lease in one database transaction, and takes the renewed lease from that write instead of reading it again (before: a full chat read, the heartbeat and a lease reread). A viewer attach that waits for a box another holder is still starting reads the lease every 100 ms for the first 10 seconds, where most starts finish, then once a second, and stops as soon as its request goes away, releasing its holder; requests that join a starting box through file and terminal operations read every 250 ms for the first 10 seconds, then once a second. `attachViewer` in the SDK takes an optional `signal`, and the session capabilities hook passes it, so switching chats or closing the panel frees a viewer still waiting on a starting box. Viewer refusals a wait can lift (a computer limit) are now retryable and name when to retry in `details.retryAfterSeconds` and `Retry-After`, as the sandbox route's compute refusals do; an exhausted monthly warm allowance names no retry time.

- c59e09a: A voice call whose microphone can't start now says why in the host's language.

  - **SDK:** a denied microphone permission on React Native is now `permission_denied`. React Native WebRTC rejects with a plain `MediaStreamError` object (`SecurityError`), which was read as `acquisition_failed`.
  - **SDK:** the controller snapshot keeps the failed capture's code in `microphone` after the call ends, beside its English `error`.
  - **Clients:** `@opengeni/react` and `@opengeni/react-native` word `permission_denied`, `device_not_found`, `device_unavailable`, `track_ended` and `acquisition_failed` from `realtime.microphoneFailure.*` message keys. The native call's start failure and its call screen use the app wording; the web voice control uses the browser wording.
  - **Helpers:** `realtimeErrorText`, `realtimeStartFailureText`, `realtimeMicrophoneFailureText` and `realtimeMicrophoneFailureCode` are exported from `@opengeni/react/session-realtime`.
  - **Fallback:** other failures keep the SDK text.

- Updated dependencies [639ec54]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [da4e39d]
- Updated dependencies [0a255a8]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [e2ede0b]
  - @opengeni/contracts@6.44.0
  - @opengeni/connect@6.44.0

## 6.43.0

### Minor Changes

- bc56bf0: App packages can carry Skills (`skills`, SKILL.md folders) and automations (`automations`, added switched off), and a `packageVersion`. Install adds the Skills as workspace Skills linked to the app; upgrades plan and update them (`plan.skills`, `plan.automations`, `plan.packageVersion`) and warn about changes made here (`plan.localChanges`). `AppPackageUpgradeRequest` takes `previous: true` instead of `package` to go back to the app's state before its last upgrade. `listAppPackageStatus` lists installed apps with their version, Modified, Skills, automations, a previous version and any ready-made update. The artifact catalog takes `excludeKind`. The console gets an Apps page (installed and ready-made apps, Update available, Restore previous version); Artifacts no longer lists apps, and its old Apps tab links open the Apps page.
- 240a57e: Artifact cards show what each artifact looks like. An app's card renders the page with its own scripts at a desktop width, scaled down, in an opaque-origin frame that can run scripts and load public scripts, styles, fonts and images, but can't call for data or reach workspace tools or credentials; a page that draws nothing keeps its type glyph instead of a blank tile, and a frame runs only while its card is near the viewport. Documents, spreadsheets and presentations show a picture of their first page, sheet or slide, from the new `GET /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/preview` (`client.getEditableArtifactPreview`). `@opengeni/sdk/site-preview` builds the app preview document.
- 2d054b6: Decisions can be about pictures. `POST /v1/workspaces/:workspaceId/decisions` and `client.decide` take optional named `assets` (`{ type: "image", format: "jpeg" | "png", dataBase64 }`), referred to by writing the asset's name in `input` or a question. Each image may be up to 4 MiB and a request's images up to 12 MiB in total, decoded. The OpenAI and OpenRouter-shaped decision adapters (including Azure AI Foundry decision models) send them on; a decision model that cannot read images answers 400 `unsupported_parameter` with `param: "assets"` before any provider call. Usage settles exactly as before, with image input counted in input tokens, and HTTP adapters now also read `prompt_tokens`/`completion_tokens` when a host reports usage under those names.
- b9a1fd6: Agents can link a recorded meeting as `[its title](meeting:<recordingId>)`, and a new `meeting_update` tool renames a meeting, shares it with the workspace or makes it Only me, and names its speakers, as the person could on the meeting page. `meetings_search` and `meeting_read` results carry each meeting's `link`. `parseOpenGeniLink` returns a `meeting` target (`parseMeetingReference` reads one href) and `openGeniConsolePath` maps it to the workspace's meeting page; the web console opens it in place, and a host that doesn't resolve it shows just its title.

  Who can open a meeting is decided in one place, `meetingSharingTargets` and `meetingSharingDecision` from `@opengeni/contracts`, which the meeting page's Share menu and `meeting_update` both use, so they send the same request and refuse the same choices.

- 78df5ae: The organization administration overview works for organizations of any size. `GET /v1/organizations/:organizationId/overview` now returns `workspaceCount` and one page of shared workspaces (at most 200, `nextCursor` for the next page, `query` to search by name, `limit: 0` for the summary only), each with `memberCount` and one page of its access roster (`memberLimit`, `membersNextCursor`). The new `GET /v1/organizations/:organizationId/workspaces/:workspaceId` (SDK `getOrganizationWorkspace`) reads one shared workspace and pages its roster. Members list entries add `sharedWorkspaceCount` and preview at most 50 workspaces. Previously an organization with more than 500 shared workspaces got a 500 from the overview and from every route that checks organization administration; a size refusal that remains is a classified 422. The Workspaces and People pages page through workspaces, search them on the server, and open any workspace by id. `deleteOrganizationWorkspaceWithReconciliation` now confirms a deletion by reading the workspace itself, so its client needs `getOrganizationWorkspace`.
- 1450728: Embeddings. `POST /v1/workspaces/:workspaceId/embeddings` and `client.embed` take the OpenAI embeddings request (`model`, `input` as a string or up to 2,048 strings, optional `dimensions` and `encoding_format`, and a reporting-only `tenantLabel`) on an organization OpenAI model or Azure OpenAI embeddings deployment, and answer with the provider's response byte for byte, so vectors are never rounded or re-encoded. Organization custom models take `kind: "embedding"` (OpenAI and Azure OpenAI only), checked with an embeddings request and kept out of chat catalogs. Calls are admitted and settled like chat completions on the same model, with `tenantLabel` recorded on the usage; a chat model answers 400 `model_not_embedding`, provider rate limits answer 429 with the provider's `retry-after-ms` and `retry-after` passed on, provider refusals 400 and other failures 502. `text-embedding-3-large` and `text-embedding-3-small` get reviewed list rates.
- 214dec3: Meetings can be imported from a text transcript: `POST /v1/workspaces/:workspaceId/recordings/import-transcript` (`ImportRecordingTranscriptRequest`, and `importRecordingTranscript` on `OpenGeniRecordingsClient`) makes a ready meeting with no audio, its speakers named as given, and the same built-in notes a recorded meeting gets. Its transcript version has `providerId: "import"` and `model: "text"` (`recordingTranscriptImported`); transcribing it again answers 409 `no_audio`. The web and phone meeting pages show "Imported transcript" where the model's name would be, and no player, audio notice or Transcribe again for it.
- 3b59865: Apps built on the Site UI kit look cleaner by default: one type scale with nothing under 12px (`--og-text-xs` to `--og-text-2xl`), spacing on a 4px grid, a tighter title and card rhythm, equal-height cards in a grid, KPI cards that no longer stretch across the page, 44px touch targets on phones (an app's own buttons and fields get the height, not the width), readable dark-theme red, chart labels no longer crossed by lines, and KPI changes that never split mid-value. The new `@opengeni/sdk/site-ui-qa` module checks a rendered app for these defects (`siteVisualDefects`) and lints styles for off-scale sizes (`lintSiteStyles`); a Chromium gallery test keeps the kit free of them.

  Dashboards lead with numbers instead of prose: `og.kpis` takes a `trend` and draws a sparkline under the value, money KPIs of 10,000 or more read compact so a row never mixes `$69,303` with `$494.5K` (the exact figure shows on hover), line charts label a run of hours under their day once, tables over 25 rows open at 15 behind Show all (a change for existing apps; `limit: false` shows every row as before), and `og-lede` styles a one-line answer. The sites Skill's dashboard guidance asks for three to five KPIs, label headings, one question per chart and no explanatory paragraphs, and `siteDashboardFindings` flags prose in the first screen, sentence headings, crowded line charts and long tables.

  Publishing an app (`artifacts_create`, `artifacts_publish`) now warns, without blocking, when an inline script will fail before it runs and leave the page blank: a syntax error, a top-level `const`/`let`/`class` named like a browser global (`const top = …`), or a name declared again by a later script. The scripts are only compiled, never run.

### Patch Changes

- Updated dependencies [bc56bf0]
- Updated dependencies [240a57e]
- Updated dependencies [2d054b6]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [78df5ae]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [047fd2a]
  - @opengeni/contracts@6.43.0
  - @opengeni/connect@6.43.0

## 6.42.1

### Patch Changes

- @opengeni/connect@6.42.1
- @opengeni/contracts@6.42.1

## 6.42.0

### Minor Changes

- bf87544: Support Sign in with Apple as an optional managed sign-in method, including native browser sign-in and personal Security settings. Sign Apple client secrets automatically and expose a token revocation helper for account deletion flows.
- cd461f0: Add versioned AI provider disclosure and consent for native app requests, with authenticated self-service API and SDK methods to review, grant and withdraw permission.
- 42dc05c: People can put the rail's built-in entries in their own order. "New session", Inbox, Agents, Apps, the Setup group and the pages inside it can be dragged to another place, onto Setup's name to move a page into it, or out of it; Alt+ArrowUp and Alt+ArrowDown move the focused entry one place. The order is saved in the person's own layout as two new options, `navOrder` (the top, with `setup` for the group and `new_session`) and `navSetup` (inside the group). Entries an order doesn't name keep their place, and Reset brings back the default. `sidebar_layout_update` takes the same options.

  `@opengeni/react` exports `RailNewSessionLink`, and a surface that sets the new `primaryNavPlacesNewSession` slot places "New session" among its own entries.

  Insights usage broken down by agent shows each agent's own avatar beside its name, as the Agents page does, and its initials only when it has none.

- 826dcce: Ready-made agents and apps can say what they need: `setup` lists their connections (required or optional, with why), whether they need a repository, one agent they work well with, what they won't do without asking (each line backed by one of its Can use rules: `{ text, permission, connector, tools }`), a first message and a first job. `getAgentTemplateReadiness` (optionally for one suggested `trigger`), `getAgentReadiness` and `listAgentReadiness` (every visible agent in one read) report, for the caller, which connections are already on, which they may connect (the Connect pages' rule, `catalogItemConnectable`) and, for GitHub, how (`connectVia`), and what keeps it off in words. A trigger on GitHub events needs the workspace's GitHub App; one on a schedule also accepts the caller's own GitHub. A ready-made agent's triggers can't be turned on until its required connections are (`agent_setup_incomplete`), on every path that creates or turns one on. No ready-made agent requires another agent any more: hand-offs to PR reviewer or Bug fixer happen only when that agent exists.
- b7064b0: Ask an admin on the Enable page now sends a real request: `client.requestSetupConnection(workspaceId, { provider, name, returnPath })` puts a "Connect X" notice in the inbox of the workspace's admins with a link back to the same Enable step, and returns `{ status: "requested", adminsAsked }`, or `{ status: "already_asked" }` while that request is still open. When the server can't send requests yet it returns `{ status: "unavailable" }` and the page falls back to copying the link.
- ebca2a8: Add the self-service account deletion API, its SDK methods, and the managed membership and erasure lifecycle behind it.

### Patch Changes

- 9d0896d: Email sign-in can now require the same Turnstile challenge as email sign-up, to stop scripted password guessing. Turn it on with `OPENGENI_SIGN_IN_CHALLENGE_ENABLED=true` (default off; needs the signup challenge on). The client config then reports `signInChallengeRequired`, the Sign in form shows the widget and sends its token, and refusals use sign-up's error codes.

  Failed rows in the missing quiescence-receipt wake repair now log their error class and PostgreSQL SQLSTATE (no IDs or messages), so the worker's repair failures can be diagnosed.

- Updated dependencies [9d0896d]
- Updated dependencies [bf87544]
- Updated dependencies [cd461f0]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [3ace70b]
- Updated dependencies [b7064b0]
- Updated dependencies [ebca2a8]
  - @opengeni/contracts@6.42.0
  - @opengeni/connect@6.42.0

## 6.41.0

### Minor Changes

- bbbeecf: Add Heedeo signup scoring, off by default. An operator mode (`heedeoSignupMode`: `off`, `shadow` or `enforce`, through the signup network velocity setter) and the `OPENGENI_HEEDEO_*` keys turn it on. Shadow scores each new account once, just before it is created, and stores the verdict without acting on it; enforce refuses a signup in Heedeo's `block` band. Heedeo failures never block a signup. The client config gains an optional `auth.heedeo` (publishable key and script URL) while scoring is on.

### Patch Changes

- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/contracts@6.41.0
  - @opengeni/connect@6.41.0

## 6.40.0

### Minor Changes

- 8a8579a: Add `setSessionModelSettings` and its HTTP endpoint so integration servers can change future session model defaults without sending a message. An optional comparison protects against overwriting a concurrent change, and retrying with the same key does not apply the update twice.
- 2a4f625: The sidebar layout's options add `appsPlacement`: apps as rows in the Sessions list (`sessions`, the default), in an Apps section of their own below Sessions (`section`), or hidden (`hidden`). `sessionsShowApps` stays and follows it (`false` is `hidden`), so saved layouts and existing callers keep working; a `tab` a preview saved reads as `section`. With `SessionShellSlots.appsPlacement` `section`, the Sessions list draws an Apps section below the list, with the same header style as Sessions, showing the first five apps and Show more for the rest; its view menu offers the choice when the surface passes `onAppsPlacementChange`. The agent page's Can use lists tools by readable name (the tool's own title, a curated GitHub name, or its code name in words); one GitHub action is one row covering Opengeni's built-in name and GitHub MCP's, so a choice there sets both.

### Patch Changes

- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/contracts@6.40.0
  - @opengeni/connect@6.40.0

## 6.39.0

### Minor Changes

- e4598af: Insights usage can group by agent (`groupBy=agent`) and filter by `agentId`; a worker's usage counts toward its root chat's agent, and responses add `facets.agents`. An agent's page shows what it cost in the last 30 days and per run to people who can see Usage.
- e4598af: Agents are easier to set up. **Add agent ▾ → Create with chat** opens a chat that drafts the agent from a plain description and creates it once the person confirms, using the new bundled `agents` Skill (`builtin:agents`); `bot_template_save` also accepts `toolPermissions` and `skills`. New agents in the form start with short Instructions and ask before merging pull requests. The form and the agent's page offer common triggers as switches: when a pull request opens, when mentioned on a PR, and every weekday morning (`commonAgentTriggers()`).

### Patch Changes

- fb71d94: Onboarding asks one question with two answers: **Software engineer** ends on a new Get started page with guided setups (review pull requests, triage Linear issues, weekly PostHog report), and **Not an engineer** turns on the simplified interface, which the account menu can switch back. Adding agents to your own product is a small link. The rail keeps Agents and a new Apps entry up front and groups Get started, Capabilities, Automations, Knowledge, Artifacts and Meetings under **Setup**; saved sidebar layouts still apply, and `apps` and `get_started` join the hideable entries. New ready-made agent: Product analyst.
- b8a49e1: Using a shared secret no longer implies seeing it. In workspace, task and organization vaults, only the person who saved an item and admins can reveal, copy or download its values or see its one-time codes; everyone else who may use it, including on existing items and items from connected password managers, uses it by reference and can still replace it. Only me secrets work as before. A new **Use only** setting makes a secret unrevealable for everyone, its creator and admins included; it can't be undone. Vault items gain `useOnly` and `canReveal`, and item create and update accept `useOnly: true`.
- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/connect@6.39.0

## 6.38.0

### Minor Changes

- b193d0c: Editable artifacts no longer show a Download button on a deployment that cannot export them. The client configuration now reports `artifactExport` (whether the artifact materializer is deployed), and the web console offers Download only when it is not `false`. Before, the button was always shown: each click saved a named version, then failed with "Download failed. Try again."

### Patch Changes

- f1289fa: Shared agents have a **Who can edit** setting: "Creator and admins" or "Everyone in workspace". Agents made in Opengeni's apps start as everyone in the workspace; existing agents, and API creates that leave it out, keep today's rule (creator and admins). Agents gain `editAccess` and `viewer.canManage`, and `createAgent`, `createAgentFromTemplate` and `updateAgent` accept `editAccess`. The ready-made PR reviewer can now be set to review a pull request in one click when someone on the team mentions it there. When a pull request event's automation run is refused before it starts, Opengeni says why in a comment on that pull request.
- 5b2cd0d: A full-page browser screenshot now says when it leaves out content that scrolls inside the page's own areas (an app's main pane or a table), and by how many CSS pixels, with how to capture the rest. It is also exactly as wide as the viewport when the page hides content past its right edge, instead of widening to content no one can scroll to.
- 47f4951: Apps get dashboard building blocks: `/__opengeni/ui.css` adds KPI cards, number cells, good and bad tones, chart colours per theme, details and empty states, and `/__opengeni/charts.js` (`SITE_CHARTS_JS`, inlined by `resolveSiteUiStylesheet`) draws formatted KPIs, bars, line and scatter charts and sortable tables. The `sites` Skill sends dashboards to a short `references/dashboards.md`.
- b902e4e: Steer on the collapsed queue now steers every queued message, including ones still being sent, in one command: the agent gets them in the order sent, with one interruption. The button shows the count when more than one message waits. Steer on a row in the open queue still steers just that message.

  `steerQueueItem` accepts an optional `together` list of other waiting prompts (`{ turnId, expectedTurnVersion }`) to steer in the same command, and `useTurnQueue` adds `steerTurns`.

- Updated dependencies [f1289fa]
- Updated dependencies [f9b646c]
- Updated dependencies [5b2cd0d]
- Updated dependencies [b193d0c]
- Updated dependencies [bfe5398]
- Updated dependencies [b902e4e]
  - @opengeni/contracts@6.38.0
  - @opengeni/connect@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [556abe5]
  - @opengeni/contracts@6.37.3
  - @opengeni/connect@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [c78d62c]
  - @opengeni/contracts@6.37.2
  - @opengeni/connect@6.37.2

## 6.37.1

### Patch Changes

- @opengeni/connect@6.37.1
- @opengeni/contracts@6.37.1

## 6.37.0

### Minor Changes

- c778f4a: Apps can carry server code. A version's JavaScript modules run on Cloudflare Dynamic Workers when the page calls `site.server.fetch(path, init)` in `@opengeni/sdk/site`, as the app rather than the viewer: tool calls (listed in the server bundle's `tools`) use only the workspace's shared connector accounts, outbound fetches may carry listed vault secrets, and app data writes are the app's. Code that uses tools or secrets runs only for signed-in workspace members who may use them; everyone else is refused. Data stored from shared accounts, by server code or by shared app syncs (including existing ones), is likewise shown only to workspace members who may use that connector: invited people and public visitors no longer see it, whatever the collection or sharing settings say. Code versions and rolls back with the app. Managers read runs with `getAppServerStatus` and `listAppServerRuns` in the SDK client and the `app_server_runs` and `app_server_run` agent tools; the app header shows one line while the newest run fails or the code is paused. Off unless `OPENGENI_SITES_SERVER_CODE_ENABLED` is set and the sites gateway has a `LOADER` binding. See docs/app-server-code.md.
- a2ad192: Add the opt-in `fitViewport` prop to `BrowserViewer`. An embed can fit a managed Chromium page to its panel without cropping or overriding an explicitly set viewport. The console still scales its existing frame. Only viewer-fitted sizes carry to new tabs.

### Patch Changes

- ee17f5d: The Agents page lists the ready-made agents not added yet under the workspace's own, each added in one click. The Artifacts page's Apps tab, and its empty state, offer ready-made apps the same way, opening the app once it's added (Capabilities' **Ready-made** tab now opens it too). Three new ready-made apps keep their own data: **Issue tracker**, **Incident log** and **Feedback board** (with votes), next to **Decision log**.

  An agent's GitHub trigger now covers every repository the GitHub connection reaches, or only the repositories you choose, and each run checks out the repository its event is about. Before, the one repository picked in **Add trigger** was only checked out, so the trigger fired for every repository; existing agent triggers now fire only for that repository. An agent's GitHub trigger saved with no repository, which already fired for every repository, now also checks out each event's repository (from the workspace's GitHub allowlist) in its new chat. A trigger that continues a chat keeps the chosen repositories open there. Other automations are unchanged.

  The pasted webhook secret steps are one component shared by Add a source, a source's page and Add trigger, and the Skills section on an agent's page has more room above **Add a Skill**.

  New apps take the Opengeni look by default (`/__opengeni/ui.css`), single-file apps included, unless the person's design, the workspace's design system or the product the app is about comes first; the ready-made apps use it too. `ui.css` now sizes text in `rem`, so the reader's browser text size applies, and uses 16px inputs on touch screens so phones don't zoom when a field is tapped.

- 9f7efdb: Offer only usable save destinations on secure questions, and keep task-scoped answers usable when delegated saved-logins access is off.
- a0b9135: A sub-agent's question now goes first to the agent that started it. While that agent can still answer, you get no inbox item or phone notification for it, and Needs you and the attention counts leave it out. It reaches you as before if the agent's turn ends without an answer, the agent's turn fails, or the same pause also needs you. Questions only you can answer (passwords and other secrets, Skill reviews, approvals) still come straight to you. Sessions gain an optional `questionWithAgent` flag.
- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [9f7efdb]
- Updated dependencies [a0b9135]
  - @opengeni/contracts@6.37.0
  - @opengeni/connect@6.37.0

## 6.36.0

### Minor Changes

- 8ace4d4: Run Claude on Amazon Bedrock with the deployment's AWS identity: set `OPENGENI_BEDROCK_REGION` to use the native Messages transport against Bedrock, with `eu.`/`us.`/`global.` inference profiles, inference-profile ARNs, model discovery, Bedrock pricing and opt-in per-user cost attribution through an assumed role. The deployment model credential source (`ModelCredentialSourceV1` `mechanism`) gains the value `aws_iam`; clients that switch on it should treat unknown values as a deployment credential. While Bedrock is on, `OPENGENI_MODEL_PROVIDERS_JSON` cannot use the provider id `bedrock`.
- 27832fd: Upgrade an existing app from a newer package of it: a dry run returns the plan (new version, tools, collections, migrations, queries and syncs), and applying it publishes the package's version as a new version of the same app and runs only what is new. Nothing is deleted; destructive changes need `allowDestructive: true` and conflicts stop the upgrade. Adds `POST /v1/workspaces/:workspaceId/published-artifacts/:appId/package/upgrade`, `upgradeAppPackage` in the SDK, the `app_upgrade` agent tool and Upgrade from package in the app's menu. Package demo data now carries the app's shared files (`demoData.files`) and SQL blob values (`{ "$base64": "…" }`), and package files `app_export` stores are deleted after 24 hours. Older packages stay readable. See docs/app-packages.md.
- 27832fd: App data syncs can page through a tool's results (`paging`, `maxRecords`), remove records the tool no longer returns (`removeMissing`), fill an app's SQL table (`target`), and run on a chosen account (`account`). Apps ask people to join a personal sync with `site.data.syncs.optIn(id)` / `optOut(id)`: Opengeni shows its own confirmation in the console and on published apps, and lists personal syncs a member hasn't joined next to the connect card. Adds `getAppSyncOptInReview` and an `account` option to `setAppSyncOptIn`.

  Calling `site.data.syncs()` works as before. Code that implements `OpenGeniSiteData` itself (for example a test double) now gives `syncs` as a function with `optIn` and `optOut` methods (`OpenGeniAppSyncs`).

- 27832fd: Apps can receive webhooks. A webhook gives another service an address and a secret (bearer or HMAC signature) that writes JSON deliveries into one shared collection of an app, firing the app's normal change events; manage them with `listAppWebhooks`, `createAppWebhook`, `updateAppWebhook` and `deleteAppWebhook` in the SDK and the `app_webhook_save`, `app_webhook_list` and `app_webhook_delete` agent tools. Deliveries write on the authority of the person who saved the webhook while they still manage the app. `site.notify` in `@opengeni/sdk/site` and `notifyFromApp` in the SDK client are added for inbox notifications from apps but aren't enabled yet: they answer `notify_not_available` until a later release enables delivery. See docs/app-webhooks.md.
- 59235cb: The Branch view in Changes and the branch comparison stored with workspace captures now show only the changes made on the current branch, measured from where it left the default branch, like a pull request. Before, a checkout that had fallen behind the default branch also listed every later change on the default branch, reversed. Git diff requests take a new optional `mergeBase` flag for this.
- b1abd39: Ready-made content names the team it is for: `AgentTemplate` has an optional `team`, and new `AppTemplate` content (an app package with a name, a line and a team) is listed by `GET /v1/workspaces/:workspaceId/app-templates` (SDK `listAppTemplates`); add one with `installAppPackage` and its `package`. `GET /v1/workspaces/:workspaceId/skills/library` (SDK `listLibrarySkills`) lists every reviewed library skill to add, `enabled` once added.

  `ConnectionInstalled` lists what you have in the same rows as the catalog: logo, name and one status line ("Installed · Workspace"), two columns where there is room. `CapabilityCatalogRow` takes an optional `statusLine` that replaces the description and drops the glyph unless the row needs attention. `ConnectionInstalledItem.showStatus` is deprecated: the status line always shows. The `.og-connection-installed-status` and `.capability-search-section` classes are removed. Embedding products that style these rows see a visible change; the row buttons no longer carry an `aria-label`, so their visible text is their name. Catalog rows carry `data-row-status` for styling; `data-status` is on the row only when it shows no indicator.

- e765d11: Enable live browser and computer viewing through a product session proxy with an explicit viewer origin, without changing console CORS. Embedders can also hide advanced browser controls, render the intervention banner separately, and translate the task vault display name.
- 4e1a07f: Big apps stay fast: an app version can be a split build (Bun `--splitting` or Vite with `base: "./"`) instead of one HTML file, so each page loads only its own code. Upload the build's other files as JSON `{files: [{path, base64}]}` to the new `assets.putUrl` of `POST .../published-artifacts/uploads` (`artifacts_prepare_upload`). Published apps load them from their own host (`/_og/a/...`) and the console from the API (`/v1/app-assets/...`), cached for a year. `GET .../content` gains an optional `assetBaseUrl` for multi-file versions. New `@opengeni/contracts/app-assets`. Single-file apps are unchanged.
- 66fc51d: Linked items show live status for Linear issues (state, assignee, title) and Slack threads (first message, replies, last reply), read through the viewer's own connections; links the viewer can't read carry an optional `connect` (`SessionLinkConnect`), and `SessionLinkLiveStatus` gains optional `assignee`, `replies` and `lastReplyAt`. `LinkedList` and `SessionLinkedPanel` accept an optional `connectHref`. The built-in sidebar default is a Pinned apps live list, shown only when the workspace has pinned apps. The agent page's Can use has a GitHub row for Opengeni's own GitHub tools, and `gh` reads are refused when the agent blocks every built-in GitHub read.
- 27832fd: Shared keys from a vault for API-key tools. A workspace admin can connect a tool that authenticates with a header once for the workspace, with a reference to a workspace or organization vault item; Opengeni stores the reference and reads the value only when it calls the tool, for apps, syncs and agents. People keep their own Connect for such tools; when an app's shared syncs need one, the connect card adds a separate item with `sharedKey` (`add` or `ask_admin`), and `siteConnectCardItemActionable` tells whether the viewer can act on one.
- b1abd39: The sidebar is edited in place: drag rows to reorder (or drop an app from the Sessions list), **+** on a group adds an app, and row menus rename, set an icon, set how many apps a list shows, and remove. A project app's menu has **Add to sidebar**. Apps, links and groups take an optional `icon` from a curated set of lucide names (`SIDEBAR_ITEM_ICONS`); outside links without one show the site's icon through `GET /v1/workspaces/:workspaceId/sidebar-layout/link-icon` (`client.getSidebarLinkIcon`). The phone app shows item icons and site icons, and leaves out hidden built-in entries (Automations in the side menu; Artifacts, Meetings or Inbox in the tab bar). Layouts gain `options` (the `options` change): `sessionsShowApps`, `hiddenNavEntries` and `settingsMore`, set as the workspace default or per person; unset keeps today's behaviour. While a deploy rolls out, a write from an older API replica can drop saved `options`; set them again afterwards. Recent apps now count opens and the last 90 days of edits (read through a new index on app versions by author), and no longer come back empty: the read ran without the person's identity, so row-level security hid every open.
- 92fb3ca: The chat's side panel shows only the essentials. Tabs run across the top; in the app the strip shows the PR when one is linked, Changes when there are changes and Artifacts when the chat has some; a "+" menu holds everything else (Files, Terminal, Browser, Desktop, Linked, expand and hide), and a tab opened from it stays on the strip for that chat until closed. Switching tabs keeps each panel's scroll and selection and no longer re-renders every panel. A linked GitHub pull request gets a PR tab: title, one status line, one action (Merge, which asks the agent, or View on GitHub) and a menu for Description, Discussion, Commits and Checks, read from the new `GET .../sessions/:id/links/:linkId/pull-request` route (`client.getSessionPullRequest`). Linked shows only when something else is linked. A chat with nothing to show starts with the panel closed; new content puts a small dot on the panel toggle, and an opened empty panel offers Files, Terminal and Browser (`WorkspaceDock` `landing`/`onStripEmptied`/`headerAccessoryPinned`, `openTabRequest.expand`).

  Changes has one quiet header per file, a folder tree with +/− change bars in the app (`WorkbenchChanges` `navigation="tree"`), and one view menu (comparison and unified/split), and switching files no longer stalls: diff highlighting can run in web workers (`enablePierreDiffs({ worker })` or `enableWorkbench({ diffsWorker })`), and file rows and sections no longer re-render on every scroll or stream update. `WorkspaceTab.optional`, the `essentials` and `tabScope` dock props, `WorkbenchChanges` `comparison`/`hideSummary`/`navigation` and `SandboxWorkspace` `tabVisibility` are new and additive; embedders keep today's tabs by default.

  Opening an app or artifact shows one way back (the window-bar breadcrumb) and restores the list's scroll position on return. The Agents page has one **Add agent** menu at the top with the ready-made agents, a blank agent and import.

### Patch Changes

- f2c07c2: An agent's automation can now keep one chat (`reusable_session`) or post into an existing chat (`existing_session`), not only start a new chat each run. Its own chat is started with the agent; when the automation's agent changes, the chat is cleared so the next run starts a new one with the new agent, the task records the previous chat under `SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY` with the audit event `scheduled_task.agent_chat_changed`, and the automation form says so. An existing chat must be bound to the same agent and usable by the owner; otherwise saving returns 422 "That chat isn't with this agent", and the form marks other chats "Not a chat with this agent". Agent access checks and event limits are unchanged.
- 86bef5d: An automation's agent can now be changed after it's created: pick another agent in the automation form, or pass `agentConfigPatch.agentId` (`agentName` in the automation tool) on update. **Open full form** in Add trigger now keeps the note and the chat choice. The existing-chat pickers list a person's chats with the agent from the server, so older chats show up too; `listAgentChats` takes `direct: true` to keep only open chats that are with the agent itself.

  In `@opengeni/react/app/lib/agent-chats`, `listAgentChats` now reads through the client's `listAgentChats` (the SDK client has it) and returns `AgentChat` rows; the `enough` option is gone. `ComposerAgentChip`'s `onBrowse` is optional: without it the menu lists every agent.

- 55539f1: Show where recordings spend time between Stop and the transcript. The SDK measures storage uploads and finalize, React measures transcript delivery and composer insertion, and the API and worker emit recording stage timings with a shared recording key. Transcript long polling reports its intentional wait separately from active API work.
- db606a9: `listScheduledTasks` takes `agentId` to list only an agent's automations, and the agent page uses it. `ToolActionReview.agentRule` names the agent and Can use rule that made a call ask or blocked it; tool catalog entries carry the `permission` that tool settings give them. Event sources gain the `github_personal` kind ("GitHub (your connection)"), which reads merges and releases with a person's own GitHub connection where the workspace has no GitHub app.
- f2c07c2: The sidebar can link to an agent's page. An agent link shows the agent's name and avatar, opens its page in place and is hidden from people who can't see that agent. Older clients skip the new item type.

  Sidebar groups can be renamed inline on the Sidebar page, for the workspace default and for a person's own groups.

  The Sidebar page is easier to find: settings search finds it, and the sidebar's layout section has a small Customize row.

- 837e58f: Capabilities › Skills has a filter next to the search: All, Yours, Workspace or Organization. The Skills list API and `listWorkspaceSkills` take `scope` (`user`, `workspace` or `organization`) and filter on the server, so paged lists stay correct.
- b7b28cf: Giving a connected account more access is now one clear step. When an action set to Ask first needs access its account doesn't have yet (for example marking Gmail messages as read on a read-only connection), its approval card says so in one line ("Google will ask you to allow Opengeni to organize your Gmail (one time).") and Approve opens Google's consent first, then approves that one call. Later calls still ask according to your approval settings. The action's review carries the missing access as `accessNeeded`.

  When no approval is involved, the access card names the action ("Allow Opengeni to organize your Gmail"), says what it includes and that your approval settings still decide what runs without asking. It shows the service's logo, and its button goes straight to the provider's consent page ("Allow in Google"), shows that it is waiting, and says "Allowed" when done, with no setup dialog in between. Sign-in popups for these cards close themselves when finished instead of loading the app inside the popup. When an agent hits the same missing access more than once, the chat shows one card.

  An email to be sent is still shown in full on that card. If the provider's window is closed, pressing Decline or Approve again stops waiting for it. One consent covers the account's other waiting actions, so they no longer ask the provider again and can be approved together. If the person unticks the added access on Google's page, the sign-in fails and the account is unchanged, instead of showing "Allowed". Slack links an action whose account still needs access to the chat, where it is approved or declined, instead of offering the buttons.

  For hosts: `ApprovalSurface` takes `onAllowAccess(access, approval, signal)`, called in the Approve click for an action with `review.accessNeeded`; the signal aborts when the person presses again. Without it, the card says the access is still missing (`approvalSurface.accessStillMissing`). `MessageTimeline`'s `onReconnect` may now return `{ outcome: "done" }` and receives an abort `signal`; the types are exported as `AuthNeededRecoveryHandler`, `AuthNeededRecoveryOptions`, `AuthNeededRecoveryResult` and `ToolReviewAccessNeeded`. The unused message keys `messageTimeline.accessDraftAndSendEmail`, `accessOrganizeMailbox`, `allowAccess`, `giveProviderMoreAccess` and `itNeedsPermissionTo` were removed; overrides of them no longer apply. `@opengeni/connect/browser-navigation` exports the popup reservation on its own.

  A chat whose agent waits on a connection card (connect, reconnect or more access) now shows as needing you, like an approval: in Needs you, with the orange dot, and on the parent chat's "needs you" bar for a sub-agent. The card stays pinned above the composer meanwhile. It clears when the card is done or the agent works again (for example after your next message); a card it still needs is posted again. Agents can't post or withdraw `connection-card:` notices themselves. Without `onAllowAccess` (for example `SessionConversation` hosts), approving such an action runs it without the access, and the agent then posts the access card as before. Sessions and list entries carry `awaitingConnectionSince`.

- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [4e1a07f]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/connect@6.36.0

## 6.35.0

### Minor Changes

- 5fe41ba: Agents gain a lean setup page: Starts when (automations that start a chat with the agent), Can use (Allow, Ask first or Block per connector and tool, for every connection type), Learns (Memory entries you can edit or remove), Who can use and a short Skills list. Agents carry new `toolPermissions`, `skills` and `templateKey` fields, scheduled tasks accept `agentConfig.agentId`, and the SDK adds `listAgentTemplates` and `createAgentFromTemplate` for the ready-made agents in the "Add an agent" gallery. Agents can start a chat with another agent by name or id through `session_create`'s `agentName` parameter. Existing fields and requests are unchanged.
- 7eda7f0: App data changes start automations and reach workspace webhooks: the `app.record.added`, `app.record.changed`, `app.record.removed` and `app.sql.changed` event types join the "This workspace" trigger source and the workspace webhook types, and `verifyWebhookEvent` accepts them. See docs/site-data.md.
- 7eda7f0: Apps show a platform connect card to members who still have to connect or reconnect a tool the app declares, in the console and on published apps. Apps can read and drive it with `site.connections` (`status`, `connect`, `showCard`, `onChange`) from `@opengeni/sdk/site`.
- 7eda7f0: Add App data sync: `listAppSyncs`, `createAppSync`, `updateAppSync`, `deleteAppSync`, `runAppSync`, `setAppSyncOptIn` and `getAppSyncStatus` on the client, `site.data.syncs()` in Apps, and the `app_sync` scheduled task action. A sync fills an App's data from a connected tool on a schedule or event without a model run.
- 7eda7f0: Export an app as one package file and install it into another workspace as a new app with empty data (or the author's demo data), including its links in the sidebar. Adds the `app_export` and `app_install` agent tools, `exportAppPackage` and `installAppPackage` in the SDK, and Install app and Export app in the console. See docs/app-packages.md.
- fa938cd: `npx opengeni connect` adds the Opengeni MCP server and a short `opengeni` skill to Claude Code, Codex, Cursor and VS Code with Copilot. The organization MCP server lists named tools for connected agents (`delegate`, `wait_for`, session, app, tool, Skill and Knowledge tools). `updateOrganizationMcpConnection` accepts `appDataAccess` and `defaultWorkspaceId`, and `access` is now optional.
- e7eb28c: Sites are now called apps in user-facing text, and the first-party `site_*` tools are `app_*` (for example `app_data_query` and `app_publication_update`). The old `site_*` names keep working everywhere a tool is called or selected, but are no longer listed. `FirstPartyMcpToolName` gains the `app_*` names; SDK methods, routes and field names are unchanged.
- 5c3c4e6: Chats show who they wait on (`Session.waitingOn`) and their Linked items with live status (`listSessionLinks`, `addSessionLink`, `removeSessionLink`, and the `session.waiting_on.changed` and `session.links.changed` events). The workbench Changes tab now draws its own collapsible header per file for every embedder (an additive visual change; no props change), and accepts optional `pullRequest` and `onOpenPullRequest` props for View on GitHub and Open PR; without them the summary bar is unchanged.
- 8bf1ec2: Customizable sidebar: a workspace default of groups, App links (optionally to an App page), https links and live lists (pinned or recent Apps) that admins set, with each person's own changes on top (add, hide, reorder, reset). New `GET`/`PATCH /v1/workspaces/:workspaceId/sidebar-layout`, `client.getSidebarLayout` and `client.updateSidebarLayout`, and the `sidebar_layout_get`/`sidebar_layout_update` agent tools. Apps opened from the sidebar are pages: they fill the main area with their address in the URL, follow Opengeni's light or dark theme, and stay open when you switch away. Apps can opt into Opengeni's look with `<link rel="stylesheet" href="/__opengeni/ui.css">` (`@opengeni/sdk/site-ui`). Older clients ignore item types they don't know.

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
  - @opengeni/contracts@6.35.0
  - @opengeni/connect@6.35.0

## 6.34.0

### Minor Changes

- e292b4a: Add SuperOffice CRM to the catalog: SuperOffice's hosted MCP server, with its six update tools asking for approval by default. When a service refuses a connection's sign-in setup, the connect dialog now says why, for example that the service only accepts apps it has approved, instead of a generic failure; the API passes the provider's OAuth error in the error details, and a provider outage during registration is now a retryable `upstream_unavailable` error. A refused sign-in that returns a standard OAuth code with a plain meaning (`invalid_redirect_uri`, `unauthorized_client`, `unapproved_software_statement`, `invalid_scope`, `server_error`, `temporarily_unavailable`) now keeps that code as the attempt's `error.code` instead of `provider_denied`. Admins can remove a custom MCP server that never connected, through the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId` route and `deleteCustomMcpServer` on the SDK.

### Patch Changes

- Updated dependencies [9a84b63]
- Updated dependencies [e292b4a]
  - @opengeni/contracts@6.34.0
  - @opengeni/connect@6.34.0

## 6.33.0

### Minor Changes

- 03d58fd: People who manage a Claude account can use one of its limit resets. `POST /v1/workspaces/:workspaceId/claude/accounts/:accountId/limit-resets/claim` (and the organization route) takes `{ grantId, requestId }`, claims the grant with Claude and returns Claude's answer with the usage read right after it (`ClaimClaudeLimitResetResponse`). When the answer is `retryable`, retry with the same `requestId`: Claude settles each request id once, so a retry never uses a second reset. The SDK adds `claimClaudeSubscriptionAccountLimitReset` and `claimOrganizationClaudeSubscriptionAccountLimitReset`. The account page shows a "Use reset" button on each grant that can be used now, behind a confirmation. Agents can use the same action, only when the person asked for it.

### Patch Changes

- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [a204fd7]
  - @opengeni/contracts@6.33.0
  - @opengeni/connect@6.33.0

## 6.32.0

### Minor Changes

- afb7be7: Console agents API, for organizations with Console agents turned on (`OPENGENI_ORG_AGENTS_ACCOUNT_IDS`): `/v1/organizations/:id/agents/*` manages organization agents, their versions, publishes and rollbacks, code deploys by key (`PUT /by-key/:key/apply`, idempotent by config hash, with `dryRun`), organization tool servers (shared keys stored encrypted and never returned) and the Console test workspace; `/v1/workspaces/:id/end-users/:externalUserId/tool-credentials/:toolServerKey` stores an end user's tool login write-only; `GET /v1/workspaces/:id/organization-agents` lists the published ones a workspace can use. New API key permissions `agents:read`, `agents:manage` and `tool_credentials:write` are held by full organization keys. Every write is in the Console audit log.
- afb7be7: Console agents follow-ups. `CreateSessionRequest.agent` is widened to an agent configuration object, an organization agent key or id (string), or `{ ref, ... }`: code that reads it must narrow it first (`sessionAgentFieldNamesOrgAgent`). `asUser` `displayName`/`email` need a server with this release; older servers ignore them. `agents:manage` and `tool_credentials:write` are held only by full organization keys or keys that list them, never by `workspace:admin` alone (including the Developer setup preset). Organization compute reaches the Console test workspace only with `allowManagedWorkspaces` (now optional in `OrganizationComputeReach`, read as false). Agent sessions report `costMicros`. Storing a tool login for a workspace the product doesn't manage answers 422. Console audit event actions and workspace sources accept values unknown to the reader. CLI: a missing instructions `.md` file is an error, and `agents deploy --dry-run` prints the diff against the published version.
- afb7be7: Console has Agents and Tool servers pages for organizations with Console agents turned on. Owners and admins create an agent, edit its Instructions, model, built-in tools, tool servers (each tool on or off, "Ask first", and what happens to tools a server adds later), workers and where it is available, save drafts, try a draft in a test chat, compare versions, publish or roll back (optionally moving running chats), and see each chat's version and what it changed. Code-managed agents open read-only with "Managed by code"; an owner can move one to Console. "Export as YAML" downloads the agent file. In the app, the Agents page lists the workspace's organization agents read-only under "Managed in Console". `AgentsPage` takes an optional `after` slot, the SDK knows the `agents:read`, `agents:manage` and `tool_credentials:write` permissions, and the permission picker shows them under Agents.
- afb7be7: Organization agent Runs on is checked where a chat finally lands: a Personal (Only me) machine is refused whether the request names it, a default would pick it or a worker would join its parent's box on it, a person's own default machine is not used for organization agent chats, and a machine the caller can't read is refused as unavailable. A version now keeps the id of the machine or Sandbox Environment its `runsOn` named when it was saved (migration 1512 adds `agent_revisions.runs_on_target`), so renaming one, or adding another with the same name, no longer moves or breaks the agent; the written name stays for display and YAML. The reach dialog's "All product-managed workspaces" option says that every end customer's chats share the machine. Clients that predate `allowManagedWorkspaces` keep it unchanged when they narrow a machine's or environment's workspaces, so turn it off in Console or with a current SDK.
- afb7be7: Console agents can say where their chats run with `runsOn`: no computer (`none`), each chat in its own cloud sandbox, optionally from an organization Sandbox Environment (`sandbox`), or one organization machine shared by every chat (`machine`). Omitted keeps today's placement. Saving or deploying refuses machines and environments that are not the organization's (Personal machines included), chat creation checks that the machine or environment is available in the chat's workspace, and a request's own `sandboxBackend`, `targetSandboxId` or `rigId` still wins within the usual checks and is recorded as the `runsOn` override; a Personal machine is never used for an organization agent chat. Organization machines and Sandbox Environments get an "All product-managed workspaces" reach option (`allowManagedWorkspaces`) that covers every workspace the organization's product manages, including ones created later. Console's agent editor has a "Runs on" setting and the reach picker the new option; `GET /v1/organizations/:organizationId/agents/compute` and the SDK's `listOrganizationAgentCompute` list the choices. The agent file JSON Schema includes `runsOn`.
- afb7be7: Chats can run an organization (Console) agent. When Console agents are on for the organization, session create accepts `agent: "<key or id>"` or `agent: { ref, ... }`: the chat runs the agent's published version (a draft or `version` only in the organization's Console test workspace), its tool servers are attached as session MCP servers, and settings the request changes are recorded as `Session.orgAgent.overrides`; `agentOverrides: "reject"` refuses them with 422 `agent_override_rejected`. Inline `config` saves a version of a code-managed agent by config hash. Worker chats inherit the agent version, and its Instructions only when the version shares them. Turns resolve tool server logins from the credential provider, the end user's stored login (refreshed when it is about to expire) or the chat's own headers, never a shared key for per-user servers; a server without a login is attached as unavailable and the chat records `session.tool_server.unavailable`. A publish that moves running chats re-materializes each chat's tool servers on the new version and delivers its Instructions on the next turn. Chats that name no organization agent are unchanged.

### Patch Changes

- afb7be7: `opengeni agents export <key>` reads the agent by key, so it works against the real API. `opengeni agents deploy` recognises an agent managed in Console (the API's `details.code`), prints the clear message, and its `--json` output reports `code: "agent_managed_in_console"` and the HTTP `status` for each failed agent.

  End-user `displayName` and `email` are lenient: `null` or a non-string value is ignored instead of rejecting the request, and the latest value sent wins on every API replica.

  In the SDK, `CreateSessionRequest.agent` is now `AgentConfigRequest | OrgAgentRef | OrgAgentSessionRequest`. TypeScript that reads inline fields such as `req.agent.capabilities` must narrow first; the new `isOrgAgentRef(agent)` guard does that.

- afb7be7: Console agents as code: `opengeni agents deploy <dir>` deploys `agents/<key>.yaml` files to an organization (`--dry-run`, `--publish`, `--move-running-chats`, `--json`) and `opengeni agents export <key>` writes one back; the package ships the agent file JSON Schema (`schemas/agent.schema.json`). The SDK adds `@opengeni/sdk/organization-agents` (`organizationAgents()`, `defineAgent()`, end-user tool logins), accepts an organization agent in session create (`agent: "<key>"` or `{ ref, ... }`, `agentOverrides`) and reads `Session.orgAgent`. The session proxy drops an organization agent sent by the browser; name it in `createSession`.
- afb7be7: Console shows who your end users are: send `displayName` and `email` with the user (`asUser(id, { displayName, email })`, the session proxy's `resolve`, the chat facade's `userProfile`, or `identity` on `addExternalWorkspaceMember`). They are display details, never the identity; the latest sent wins and an omitted one keeps its value. Console lists name, email and the product's id (on hover, copyable), shows workspace names in full, and searches people and workspace names at every review level.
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
  - @opengeni/connect@6.32.0

## 6.31.1

### Patch Changes

- @opengeni/connect@6.31.1
- @opengeni/contracts@6.31.1

## 6.31.0

### Minor Changes

- 993bd7b: Sites hear about data changes live (behind `OPENGENI_SITES_LIVE_ENABLED`, off by default, plus the gateway's `SITE_LIVE` Durable Object binding). Site Data writes take a per-Site change number in the write transaction and, while a page follows changes, record a small outbox row; pages connect only once their code calls `onChange`, notices are coalesced per Site, and hidden pages let the connection go; the gateway pushes `{collections, seq}` hints (never records) over a WebSocket held by a per-Site Durable Object, and Site code follows them with `site.data.onChange` / `collection.onChange`. The console's Site view uses the same connection for new versions, backs off its fallback checks while nothing changes, and makes none while hidden.

  Site Data inserts accept an `idempotencyKey` (a retry returns the original record), and filters accept `$now` (server time, optionally offset) for lease expiry. Site speed is measured: per-operation API histograms with `Server-Timing`, Site SQL round trips, and sampled page timings (app load, first data, bridge calls) batched through the gateway. The sites Skill asks agents to review who sees what before publishing or sharing.

### Patch Changes

- cafa73f: Your own connector login now has one switch per workspace. Turning it on in "Where it works" for a workspace that hasn't turned that connector on also turns the connector on there, for each person's own account. This happens in the same request, as the connect card's "Use it here" does it. Where only an admin may turn the connector on, nothing changes: the request is refused with `details.code` `own_login_connector_needs_admin`, and the row says an admin has to turn it on. Turning a login off never turns its connector off.

  Each reach row carries an optional `connectorOff` flag. A login that is on where its connector isn't (for example a standing grant) reads as off, with a line saying the switch turns the connector on too. My things doesn't count such a workspace as one where the login works.

  The OAuth connect card now offers your one own login first, as "Use my <service> here", without asking "Who can use this connection?". Connecting a new account for everyone stays a secondary choice.

- 46d677b: When a Claude, ChatGPT or SuperGrok subscription account stops accepting its sign-in, the person who connected it now gets one inbox notice and phone notification, for example "Sign in to Claude again", with the account's email. If that person can no longer manage the account, the organization's owners and admins get it instead. The notice's "Sign in again" opens that account's own sign-in step. For Claude, the step names the email to sign in as, and the person signs in with Claude and pastes the code. The notice goes away once the account works again, and a later lapse gets a new notice.

  Each account's page shows how long ago it was signed in. A Claude account signed in 25 or more days ago shows a warning with "Sign in again" before Claude stops accepting the sign-in, which tends to happen around 28 to 30 days.

  `GET /v1/inbox` returns these notices in a new optional `notices` list (`InboxNotice`: shaped like a notification item, with `sessionId: null` and always a `link`). `items`, `needsYouCount` and `unreadCount` are unchanged. Subscription account listings carry an optional `signedInAt`. A phone notification about something other than a chat carries the address to open in `url`.

- Updated dependencies [c2fe398]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [46d677b]
  - @opengeni/contracts@6.31.0
  - @opengeni/connect@6.31.0

## 6.30.1

### Patch Changes

- @opengeni/connect@6.30.1
- @opengeni/contracts@6.30.1

## 6.30.0

### Minor Changes

- 133db2c: A card verification gate for the Free plan, off until an operator turns it on (`--card-verification-mode enforce`). While it is on, an unpaid organization needs a card its owner verified through Stripe Checkout (a SetupIntent, no charge) before it starts a sandbox box or receives Free monthly credit; chat without a box keeps working. One card and one person get Free credit for one organization, and another organization of the same owner inherits the card for sandboxes only. A refused box start has code `sandbox_card_required`, and the console offers one Add a card action that continues the chat once the card is added. Paid, Enterprise, host-provisioned and credit-buying organizations are unaffected; nothing is deleted and the Free amount is unchanged. New routes: `GET /v1/billing/card-verification`, `POST /v1/billing/card-verification/setup` and `POST /v1/billing/card-verification/confirm`.
- df0c5ac: Each turn reports the Opengeni credits it charged. `turn.completed`, `turn.failed`, `turn.cancelled` and `turn.superseded` carry `usage` (`{ creditsMicros, tokens: { input, output }, breakdown: { model, webSearch, imageGeneration, other } }`, USD micros) in the event payload, in the turn webhooks' `data`, and on each turn from the turns API (`TurnUsage` in `@opengeni/contracts` and `@opengeni/sdk`). It is computed from durable usage and ledger records when the terminal event is written (migrations 1496 and 1497), so it holds after worker recovery or a new attempt; `creditsMicros` is `null` when a charge has no known price, and turns from before this release return `usage: null`. Chat completions add OpenRouter's `usage.cost` (USD) to non-streamed responses and the final usage chunk. Opengeni leaves both out of reads a session proxy relays and of published Sites, and `sessionEventsToSseStream` drops turn `usage` unless `includeCreditUsage: true` is passed, and the Console shows each answer's cost beside the reply.

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/contracts@6.30.0
  - @opengeni/connect@6.30.0

## 6.29.2

### Patch Changes

- @opengeni/connect@6.29.2
- @opengeni/contracts@6.29.2

## 6.29.1

### Patch Changes

- 5b05b73: Connecting an integration from the catalog now finishes on the server. `OAuthStartRequest` takes an optional `capabilityId`; when the provider sign-in (MCP OAuth or Nango connect) completes, the callback turns that capability on with the new account as the person who started it, with the same permission rules as enabling it, and reports `capability=enabled|on` on the return. Closing the browser tab, or a desktop hand-back the browser blocks, no longer leaves the connection saved but unused. The console's return handling only shows the result and never re-enables something already on, so members are no longer refused when the capability was turned on meanwhile.
- 825e714: Chats started for a person from Slack, Teams, a schedule or the API now freeze that person's name like chats started in the app, and the sidebar resolves older unlabeled chats to the person's name instead of showing an id fragment. Session list entries carry `agentId`, so agent chats show the agent's icon in the sidebar and chat switcher. Agents' Slack installs report `postsAsAgent`; when the Slack app lacks `chat:write.customize`, the Slack integration page and the agent's Slack row say replies show as Opengeni, with one Update action.
- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/connect@6.29.1

## 6.29.0

### Patch Changes

- @opengeni/connect@6.29.0
- @opengeni/contracts@6.29.0

## 6.28.0

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
  - @opengeni/contracts@6.28.0
  - @opengeni/connect@6.28.0

## 6.27.1

### Patch Changes

- Updated dependencies [02804ec]
  - @opengeni/contracts@6.27.1
  - @opengeni/connect@6.27.1

## 6.27.0

### Minor Changes

- 5d63995: Site tools now run on a person's own account that was added in another workspace and turned on here ("Use it here"), the same account a chat in this workspace uses. Before, the Site's tool gateway read that credential in the current workspace, found nothing, and the call failed with `tool_unavailable`.

  When the provider can't read what an action would do because the account must allow more access, the confirmation now answers 409 with `details.code` `tool_connection_needs_more_access` (with the connection and scopes) instead of a generic 422; signing in again answers `tool_connection_needs_attention`, and a provider refusal for that account answers 403 `tool_unavailable_for_account`. Site code receives the new typed code `site_tool_grant_required`, or `site_tool_reconnect_required` and `site_tool_permission_denied`.

- 5d63995: Sites can ask what each of their tools needs for the current viewer before a click: `site.tools.$readiness(targets)` (`POST /v1/workspaces/:id/tools/readiness`) answers `ready`, `confirm`, `choose_account`, `connect`, `reconnect`, `blocked`, `open_in_opengeni` or `unavailable`, with the account the tool runs as, and `site.tools.$onReadinessChange` fires after a connect, a reconnect, an "Always allow" or a reset. It reads the same authority as a call and never reaches the provider; calls still enforce everything.

  The Site tool confirmation shows which account the action runs as ("Shared with workspace" for a workspace account, "You" when none is involved). The checkbox now reads "Always allow on this Site from this account". The Site menu has "Reset allowed actions" (`POST /v1/workspaces/:id/tools/site-allowances/reset`).

  Typed failures: a tool set to Block answers 403 with `details.code` `tool_blocked` (Site code: `site_tool_blocked`); a confirmation a published address can't show is `site_tool_open_in_opengeni`. A tool server that couldn't be reached before anything was sent (refused connection, DNS failure, a tunnel that is gone, decided only at the MCP transport's own request) now answers 503 `upstream_unavailable` with `details.code` `tool_server_unreachable`, `retryable: true` and `outcomeUnknown: false` for every gateway caller instead of a 500 (Site code: `site_tool_upstream_unavailable`).

### Patch Changes

- 5d63995: A connected account that needs more access for a tool now shows "Give {provider} more access" with Allow in the chat instead of a connect card, and Allow finds the account even when it is homed in another workspace. Site tool readiness reports `grant` (with the scopes needed) for such tools, and `unavailable` with reason `account` when the account's access is fixed and cannot be extended.
- 5d63995: When a tool needs access that a fixed-access account (for example one managed through Nango) cannot be given, the chat now shows "{provider} can't do this with the connected account" with no step-up. The `tool.auth_needed` notice keeps the legacy-safe reason `unsupported_auth`, so older clients show the tools as unavailable, and adds `accountReason: "account_scope_fixed"` with the scopes the tool needs.
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
  - @opengeni/contracts@6.27.0
  - @opengeni/connect@6.27.0

## 6.26.0

### Minor Changes

- c8efcb0: The Excel add-in on Mac and Windows now signs in through the person's own browser, where their saved sign-ins, passwords and passkeys work, instead of Office's embedded window. The pane shows "Continue in your browser" with a short code; the person types it on the browser page and chooses Allow. The new `/v1/native-app/relays` routes carry the sign-in back to the pane: relays last five minutes, are single-use and rate-limited, release the code only to the pane's PKCE verifier, and are approved only with the pane's code. The SDK adds `createNativeAppRelay`, `approveNativeAppRelay` and `pollNativeAppRelay`. Excel on the web keeps its sign-in window. The Mac install steps on `/excel` now say that the `wef` folder usually has to be created.
- 20e4937: Agents can run code in the Excel add-in again (`excel_run`). The add-in's task pane page now allows `'unsafe-eval'`, which the add-in kit needs to run the agent's Office.js code; the console and the add-in's other pages keep the strict policy. `@opengeni/sdk/office` exports `OFFICE_RUN_SCRIPT_SOURCES`, the script sources a product's own pane page must allow. In the pane, Excel for Mac's add-in info button no longer covers the header's buttons, and the workspace picker groups workspaces under their organization.

### Patch Changes

- 6d7ea1e: A context checkpoint that failed before any provider answer, including one refused because the sandbox moved to another machine just before it was sent, now retries the same turn instead of failing it. When a checkpoint does fail for good, a goal's continuation reports `blocked` with the new reason `compaction_failed`, and the goal pill says a message or Compact continues it, rather than claiming the goal will continue automatically.
- Updated dependencies [6d7ea1e]
- Updated dependencies [8fae328]
  - @opengeni/contracts@6.26.0
  - @opengeni/connect@6.26.0

## 6.25.0

### Minor Changes

- e126cb5: Documents, spreadsheets and presentations can now be deleted from the Artifacts list. Their ⋯ menu has **Delete…**, which asks first. Deleting archives the artifact: it leaves the Artifacts list and the chat's artifact panel and no longer opens. The new `POST /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/archive` route and `client.archiveEditableArtifact` do the same and need `artifacts:publish`.
- 81570f9: Several connections to the same tool server can now be told apart by people and agents. A connection has an optional `label`, a name its owner sets when connecting (`label` on create, an optional Name field in the key form and Connect's credential step) and changes or clears later (`PATCH .../connections/{id}` with `{ "label": … }`, or Rename on the connector page). Labels follow one rule everywhere: the provider's verified identity, else the person's name, else `<domain> account`; when two accounts with the same scope would still read the same, agents and account lists add when each was connected (then the time, then a short ID). A rename is display only: it changes neither the connection's version nor its authority, and reaches agents from the next turn.

### Patch Changes

- bfd2970: Boxes kept warm only by open session pages are now also bounded after admission. A box a turn, process or readiness hold kept warm becomes viewer-only when that holder leaves, and a viewer-only hold had no end. The sandbox reaper now drains a warm box whose every holder is a viewer and whose sessions have no open work after 30 minutes without use (`OPENGENI_SANDBOX_VIEWER_IDLE_DRAIN_MS`, `0` disables): the server measures use from viewer attaches and turns, and the web client extends it by reporting on each attach and heartbeat how long ago the person last used the page (`lastInteractionAgeMs`), so an active person with an open tab keeps their box. Only a person's own signed-in session can report interaction; the API ignores it from API keys (including personal ones) and delegated or service callers, so their viewers are bounded by server-observed activity. For one more idle window after an idle drain, a re-attach without newer interaction or session activity is refused, so an unattended page cannot keep a box warm; the person's next interaction re-attaches and the box resumes from its saved workspace. The reaper also drains the least recently active viewer-only boxes over `OPENGENI_SANDBOX_MAX_VIEWER_ONLY_BOXES_PER_WORKSPACE` or the plan tier's `viewerOnlyBoxesPerOrganization`, taking only boxes nobody used for five minutes. Drains are logged with their reason and counted in `opengeni_sandbox_viewer_only_drains_total{reason}`.

  Organizations a host provisioned (the organization's own external source is set and is not a signup one; a workspace's external source never counts, since members can set it) resolve to a new `embedded` plan tier, unbounded by default and configurable in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON`. `embedded` and `enterprise` organizations are also outside the per-workspace viewer-only limit and the reaper's drains; operators put other organizations that must not be bounded on `enterprise`. The `restricted` tier now applies only while promotion enforcement is on. A new `new` tier covers Free self-serve organizations in their first three days (`organizationsYoungerThanMs` in the tier; 1 viewer-only box per organization and per member, 3 running boxes), and tiers apply whatever credential the caller uses. Joining a box that a live process or Browser/ComputerSession keeps warm no longer counts as one more viewer-only box, and a 429 for a computer limit gets its own message in the web client instead of the viewer-limit one. Viewer attach refusals (429) now carry a machine-readable `details.viewerRefusal` (`viewer_idle`, `computer_limit`, `warm_allowance`), which the web client uses instead of the message.

- Updated dependencies [e126cb5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/connect@6.25.0

## 6.24.1

### Patch Changes

- e5ce845: Deleting a slide no longer makes a presentation unopenable. The editor sent a bare `slide.delete` for slides that still had objects, which the kernel always rejects; the SDK saved that edit to the browser's local pending queue before validating it, so every later open replayed it and failed with `[ARTIFACT_PRESENTATION_BATCH_REJECTED] presentation scene is not empty`. Document and presentation edits are now checked against the current state before they are saved, a retained edit the kernel rejects is discarded on open so affected presentations open again, and slide deletion removes the slide's own objects first. The editor's two unlabelled trash buttons are replaced by one labelled Delete control with a tooltip that targets the selected object, or the current slide when nothing is selected, and asks for confirmation.
- Updated dependencies [5fd2c21]
  - @opengeni/contracts@6.24.1
  - @opengeni/connect@6.24.1

## 6.24.0

### Patch Changes

- Updated dependencies [c0248a5]
  - @opengeni/contracts@6.24.0
  - @opengeni/connect@6.24.0

## 6.23.0

### Minor Changes

- f6a7c28: Connect cards can ask for connect-time inputs. An integration whose connections each need a value first (Microsoft Dynamics: the environment's address) declares those inputs in `@opengeni/contracts/capability-connect-inputs`. `capability_authorization_request` and tool discovery now post its Connect card, which asks the person for the value in one field with one Connect action, instead of answering `input_required` with no card. The agent can prefill a value with the tool's new `inputs` argument; it is used only when it follows the entry's rule. Catalog matches list the inputs as `setup.connectInputs`, the card payload carries them as `capability.inputs`, and capability creation takes `connectFor` with `connectInputs`, so the API applies the same rule to what the person entered and returns the connection already in the workspace for the same endpoint.

  A runtime guard stops repeated identical tool calls. Once one exact call has returned the same result 8 times in a row in a turn, an identical call started within 30 seconds of the last one returns a short notice instead of running, and the run continues. Calls whose results change, and polling slower than 30 seconds, are unaffected.

### Patch Changes

- Updated dependencies [c0089e1]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
  - @opengeni/contracts@6.23.0
  - @opengeni/connect@6.23.0

## 6.22.0

### Minor Changes

- d50092b: `tool_list` browsing now shows an integration's Connect card the way `tool_search` does: a first page that a `namePrefix` or `group` filter left empty, when the filter's words name exactly one integration the person can connect and nobody installed, adds the same `notConnected` notice and `connectCard` field, through the same lookup, card tool, dedupe and policy. Browsing without such a filter is unchanged. A search that opens with a one-word integration name as the label of what follows ("Airtable list records…", "Linear: create an issue") now names it distinctively, so it shows the card too; a sentence-opening capital before an ordinary word ("Linear regression") still does not.

  When tool discovery shows no new card for an integration a request may name, the run records a new `tool.discovery_card` session event (in `@opengeni/contracts` `SessionEventType` and `@opengeni/sdk` `SESSION_EVENT_TYPES`) with its source, outcome (`skipped`, `already_shown`, `not_shown`, `failed`), reason and the integrations concerned.

  A `tool_list` `namePrefix` that is one digest-aliased MCP tool's `mcp_<digest>` now lists every tool of that tool's connection, since each aliased tool has its own digest.

  The Slack tools' `channel` argument now also accepts a channel name (`#general` or `general`), resolved to its conversation ID, with a clear error when the name is not found, ambiguous or cannot be looked up. Conversation IDs work as before.

### Patch Changes

- Updated dependencies [d50092b]
  - @opengeni/contracts@6.22.0
  - @opengeni/connect@6.22.0

## 6.21.0

### Minor Changes

- ef4c334: - My things: each of your own logins has Remove, which removes it from every workspace after you confirm.
  - Connect cards: when turning an integration on waits for an admin to confirm with a passkey, the card offers that as its action. Hosts set it with `onAdminStepUp` on `SessionApp` (or `adminStepUp` on the app host); by default the Opengeni app's page for it opens, then Try again.
  - `site.ai.run` and `site.ai.result` take `waitForApproval: true` to wait through approvals and input requests and resolve with the final result once the person answers in Opengeni; `onWait` reports the wait. Without it a wait still resolves as `pending`.
  - Approval cards show each value of a small argument object (up to four plain values, such as an update's changed fields) on the card instead of a collapsed "1 field"; larger objects still open in Details.

### Patch Changes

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

- Updated dependencies [7d0d52b]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [6ac2cd4]
  - @opengeni/contracts@6.21.0
  - @opengeni/connect@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/connect@6.20.1
- @opengeni/contracts@6.20.1

## 6.20.0

### Minor Changes

- c624443: Azure OpenAI deployments, OpenAI models and OpenAI-compatible endpoint models connected by an organization or by one workspace can now be priced, so their usage shows a cost estimate and counts toward spend limits instead of being recorded without a cost. A new Azure deployment takes the price of the base model Azure reports serving; administrators can choose a base model or enter their own rate per 1M tokens with the price button on each model's row, or with `setOrganizationProviderCustomModelListPrice`, `setOrganizationCompatibleEndpointModelListPrice` and `setWorkspaceModelKeyListPrice` (`listModelPriceBasisModels` lists the base models for a workspace). Each model reports its `listPrice` and whether its usage is priced (`listPriceKnown`); a model without a price is shown as unpriced, never as free.
- e37485b: An organization's Anthropic API connection can hold several API keys, for example one per Anthropic organization whose credits it uses. The connection's own key stays the first, so an organization with one key works exactly as before, and model ids stay `organization-anthropic/…`. Admins add, rename and remove keys under Models on the Anthropic API page; each new key is checked with Anthropic's free model listing first, stored encrypted and never shown again.

  Each chat keeps one key, so its prompt cache stays warm, and moves to another key only when Anthropic refuses its key for lack of credits. A refused key is marked **Out of credits** and left out until an admin chooses **Serve again**; when every key is out of credits, the request fails without being sent. Rate limits keep their usual handling. Claude subscription models never use these keys, and nothing buys credits or enables top-ups.

  New routes under `/v1/organizations/:organizationId/model-providers/anthropic/api-keys`; the SDK calls them with `listOrganizationAnthropicApiKeys`, `addOrganizationAnthropicApiKey`, `updateOrganizationAnthropicApiKey`, `removeOrganizationAnthropicApiKey` and `serveOrganizationAnthropicApiKeyAgain`.

### Patch Changes

- Updated dependencies [ae3972e]
- Updated dependencies [e37485b]
- Updated dependencies [9c17a87]
  - @opengeni/contracts@6.20.0
  - @opengeni/connect@6.20.0

## 6.19.0

### Minor Changes

- a85adef: Opengeni Console (`/console`) lets organization owners and admins review the sessions of workspaces their product's organization key created (managed workspaces), including end users' private sessions, with cost from the credit ledger and an audit log of every transcript opened. Real people's Only me chats are never shown. Review is full transcripts by default and can be set to metadata only or off.

  New `/v1/organizations/{organizationId}/console/*` endpoints back it; the SDK adds `getConsoleSummary`, `listConsoleWorkspaces`, `updateConsoleWorkspace`, `listConsoleSessions`, `getConsoleSession`, `listConsoleSessionEvents`, `getConsoleSettings`, `updateConsoleSettings`, `listConsoleAuditLog` and `getConsoleApiKeyUsage`, with types from `@opengeni/contracts/console`.

### Patch Changes

- Updated dependencies [a85adef]
  - @opengeni/contracts@6.19.0
  - @opengeni/connect@6.19.0

## 6.18.0

### Minor Changes

- f313a0e: An agent's Who can use it has a third choice, `Anyone in <organization>`: a shared agent that full members of its organization may also use from chat integrations, not only its workspace's members. It replaces Slack's per-Slack-workspace option that let linked organization members use an agent, so the agent decides it once and every chat integration follows it. Slack does today, and Teams will read the same setting through the integration-neutral check in `apps/api/src/integrations/organization-agents.ts`.

  - `visibility` on agents (requests and responses) accepts and returns `"organization"` alongside `"private"` and `"workspace"`. Choosing it needs an organization admin (403 otherwise); narrowing it back doesn't. Only me clears it.
  - Slack's safety checks for these agents are unchanged: the person must be a full member of the connected Slack team, in a conversation only that team can see, with a linked Slack account, and an active, full member of the organization, read live on every message. They are told once that the agent's workspace can see the chat, and the chat runs as the agent's read-only service principal.
  - The agent page's Slack section no longer has its own open switch. `AgentSlackAvailability.open` still says whether linked organization members can use the agent there, and `PUT …/slack/:connectionId` with `open` still works: it changes the agent's Who can use it, in every Slack workspace.
  - Migration 1379 adds `agents.organization_access` (default false; rolling). Every write keeps `agent_slack_installs.open` equal to it, and while an agent is in Slack it is open only if every installation is (the column decides only for an agent in no Slack installation), so the previous release behaves the same during the rollout and a change it makes holds, also after a rollback: closing the agent in one Slack workspace closes it everywhere. The one visible effect: if a server on the previous release adds an organization agent to another Slack workspace during the rollout, the agent closes to the organization until an organization admin chooses Anyone in again (the safe direction). A later contract step backfills the column from `open` and stops reading `open`.

  Agents contract (migrations 1380 to 1399): a shared agent is available in every linked Slack workspace at once. The temporary one-Slack-workspace-per-agent limit is gone, with the agent page's Move here; the `agent_slack_single_install` error code is deprecated and never returned, and `putAgentSlackInstall` no longer takes `moveFromOther`. `listAgentsMissingFromSlack` now takes the installation's `connectionId` and lists the shared agents not yet in that installation.

  - The Slack records that pointed at `slack_agents` (channel routes, interactions, user states, proposals, intro posts, suggestions) now reference the agent's installation in `agent_slack_installs`, with the same delete behaviour, and `agent_slack_installs.install_workspace_id` records the installation's own workspace. Before the new keys are validated, migration 1389 cleans up rows that would fail them the way each key's delete rule would (chats and proposals are unlinked and kept; the rest are deleted) and logs the count per table.
  - Nothing writes `bot_templates` or `slack_agents` any more (an agent's leftover `slack_agents` row is deleted when the agent is renamed, made Only me or removed) and the legacy sync triggers are dropped.
  - The legacy Slack agents API shows an agent once per installation with the agent's own `version`. Its item routes take an optional `connectionId` query parameter (SDK: the `SlackAgentInstallationOptions` argument); channels and intros of an agent in several installations need it (`slack_agent_installation_required`) unless exactly one of them belongs to the path workspace. Open use and deleting act on the agent itself, as before.
  - Breaking for direct `@opengeni/db` users: removed the legacy bot template functions (`listBotTemplates`, `getBotTemplate`, `createBotTemplate`, `updateBotTemplate`, `deleteBotTemplate`, `BotTemplateRecord`, `BotTemplateLimitError`) and `lockAgentLegacySlackVersion`; `legacySlackAgentAvatar` is now `agentSlackAvatar`. Use the agents data layer.
  - Upgrade requirement for self-hosted and embedded deployments: upgrade from a release that contains the agents API switch (#7274) and apply this release only when no running binary is older. Rolling back past that release afterwards is not safe.
  - Accepted rollout effects while the previous release still serves (or after a rollback to it), for an agent in a second Slack workspace: a route card's agent pick there answers "That agent no longer exists", the legacy Slack agents item routes answer 404 for it, and the previous release's Move here (if it has one) deletes the other Slack workspace's channel settings, which this release then adds back empty. All fail closed and end when this release serves again.

- 6813960: Organization > Billing lists the organization's payments (plans, credits and automatic top-ups), newest first, with the date, what each was for, the amount and any refund, and a link to its Stripe invoice PDF or receipt. Automatic top-ups have no invoice, so Stripe's billing portal never listed them. The Stripe portal row is now **Payment details** (Open Stripe), for the card and billing details.

  `GET /v1/billing/receipts` (`billing:read`, Stripe billing only) returns one page of `BillingReceipt` with a `nextCursor`; the SDK calls it with `listBillingReceipts({ accountId, cursor, limit })`. It reads the organization's existing Stripe customer and never creates one, so an organization that never paid gets an empty list. Charges are not changed.

- 9188c1d: Claude accounts now show whether paid usage credits ("extra usage") are on. The usage read takes the account's usage-credits setting from the reset programs' `event_props.extra_usage_state` (`enabled`, `disabled`, `not_configured`) and keeps the `extra_usage` object when Claude sends it (whether the credits can pay right now, and the month's cap and spend in cents). Before, the usage-credits state came only from `extra_usage`, which reads that skip spend reporting always answer with `null`, so an account with usage credits switched on showed as having none. `ClaudeExtraUsage` gains `state`, and `claudeUsageCreditsState()` gives `on`, `off` or `unknown`: a missing or unrecognized report is unknown, never off. The pooled usage response gains `usageCredits` (Claude only), each pooled account's state. Account rows carry a "Usage credits on" chip, the account page says whether usage credits are on, off or not reported, and the pooled-limits card and the organization's Claude heading name or count the accounts that have them on. This is read and display only: Opengeni never turns usage credits on, buys credits or changes auto-reload.

### Patch Changes

- 3105a8b: Admin changes that need a passkey now work from the desktop app. The app can't show passkey prompts (Electron has no passkey UI on macOS or Linux, so the prompt never opened and the dialog spun forever), so confirming now opens the person's own browser on the same server. There they use their passkey, with their password manager or device, and the browser then shows a one-time code to type into the app. Only the app session that started the confirmation can use that code, a few wrong codes void it, and it expires after ten minutes, so a forwarded link can't confirm anyone else's session. In the app, Add passkey opens the browser's security page, and passkey sign-in is hidden there. Signing a signed-out account in again from the app's sign-in page now uses that account's own server instead of the app's default one. Passkey prompts and step-up requests that never answer now end with a clear message instead of waiting forever.
- a16189c: Slack replies no longer show Opengeni links as raw Markdown. An image or link to an artifact (`![Preview](artifact:<id>)`, `[deck](artifact:<id>)`), a chat (`session:<id>`) or a console path now becomes a Slack link to that page in Opengeni, and a `sandbox:` path becomes its label. A clickable thumbnail links with its alt text. Markdown tables become an aligned code block, with each link in a cell numbered and listed under it. Operations an earlier release bound to other bytes keep them on retry. The console's file page opens a Site when an `artifact:<uuid>` link names one, since Sites share the UUID format.

  Native app push registration now says why a deployment can't deliver to the app. `PUT /v1/native-app/push-device` answers 409 with `details.code` `native_push_unavailable` (`NATIVE_PUSH_UNAVAILABLE_DETAIL_CODE`, `isNativePushUnavailableError` in the SDK) when the app ID isn't in `OPENGENI_NATIVE_APP_IDS` or the platform has no push credentials, instead of a bare 400, or of accepting a registration that would never get a push. The iPhone app shows "This server isn't set up to send notifications to this app." instead of "Try again", shows a failed calls change under Calls from agents, and reports its APNs environment from its signing profile, also when it re-registers rotated tokens in the background (it re-registers a stored registration for the wrong environment too).

  The iPhone message field grows with its text again, up to six lines (four with large text on a small screen, and never more than half the room above the keyboard) before it scrolls. On the new architecture iOS reports a field's content size only when its layout changes, so the fixed height the composer set from it never grew past one line and earlier lines scrolled out of view.

- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3105a8b]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
  - @opengeni/contracts@6.18.0
  - @opengeni/connect@6.18.0

## 6.17.0

### Minor Changes

- 42ef2a2: An operator-approved Teams installer (`OPENGENI_TEAMS_BOT_SETUP_ADMIN_IDS`) now signs in to Microsoft before setup connects their organization, because setup also links their Teams account. The sign-in uses the same Entra app, redirect URI and delegated `openid profile` as self-serve setup and account linking. Its `tid` and `oid` must equal the setup link's tenant and Teams user, and no administrator role is needed. Before, the setup link alone connected the organization and linked the installer's Teams account to whoever completed it, so a forwarded setup link could link the installer's Teams account to someone else. `POST …/integrations/teams/bot/microsoft-sign-in` now returns an authorization URL for approved installers too, and `PUT …/integrations/teams/bot` without `microsoft` is refused with `microsoft_sign_in_required`. A different Microsoft account is refused with `user_mismatch` and connects nothing.
- 241ce71: Teams workspace routing, behind `OPENGENI_TEAMS_WORKSPACE_ROUTING_ENABLED` (off by default). When it's on, a linked person's 1:1 chat can start work in any workspace of the connecting organization they can start chats in, as in Slack:

  - `switch` shows a card with their workspaces and agents. A message sent before they choose waits on the card.
  - `in <Workspace>: …` sends one message elsewhere.
  - `Name: …` or `+name` asks one of the organization's shared agents.
  - Agent replies carry an "**Agent** · Workspace" header, and the first reply after a choice says where the chat is saved.

  Organization membership, the person's authority in the target workspace and the organization's reach are read live at enqueue, admission and delivery. A choice that no longer works is refused, never served from another workspace.

  With routing on:

  - Linking is open to any active full member of the organization, still bound to the Teams user's Microsoft identity. The link card opens `/teams/connect`.
  - Organization admins limit which workspaces Teams can reach with the same **Available in Opengeni** control as Slack, through `GET`/`PUT /v1/workspaces/:workspaceId/integrations/teams/reach` (`TeamsBot.getReach` and `setReach` in the SDK).
  - `TeamsBotStatus.workspaceRouting` says whether routing is on.

  Group chats and channels are unchanged.

  Database: migration 1373 adds where an organization lets its Teams connection start work (`teams_bot_installations.reach_*`: every workspace by default, or selected ones, plus Personal workspaces), the agent a 1:1 route runs as (`teams_bot_routes.agent_id`), each linked person's chosen workspace and agent (`teams_bot_chat_choices`) and the switch cards they were shown (`teams_bot_route_prompts`, `teams_bot_route_prompt_options`). Every new target column has a same-account CHECK and composite foreign keys, and the new tables use workspace row-level security. Migration 1374 indexes `teams_bot_routes.agent_id` concurrently. `enqueueTeamsMessage` accepts an agent and a caller-supplied live authority check for a 1:1 route's workspace and agent, and refuses a route that names an agent without one. Disconnecting Teams removes waiting switch cards. Both migrations are rolling: the previous release ignores the new columns and tables.

### Patch Changes

- 43aa19d: An agent shared with its workspace now works in every Slack workspace linked to that workspace, with no separate step to make it available there. It doesn't matter where it was made: the app, a chat, a chat started in Slack (`bot_template_save` or `slack_agent_propose`) or the API. People call it by name (`@Opengeni <Name> …`), and who can use it is still decided only by Who can use it and, per Slack workspace, the existing option that lets linked organization members use it. Someone who calls an agent they can't use is told why.

  Existing shared agents and bot templates join their linked Slack workspaces the first time Opengeni reads that Slack workspace's agents, or when any agent of the organization is created, renamed or shared, so a new agent never takes an older agent's name. The oldest agent keeps a name when two share it. Agents in personal workspaces stay in the app. There is no schema migration: availability still uses `agent_slack_installs` and the legacy `slack_agents` rows, which older releases read as switched on.

  - Creating or renaming a shared agent whose name another agent already uses in a linked Slack workspace, or that Slack can't use, is refused with `agent_slack_name_taken` (409) or `agent_slack_name_invalid` (422), from the API, the app's form and `bot_template_save`.
  - `bot_template_save` returns a `slack` field saying how people ask the new agent in each linked Slack workspace, and its description asks the agent to tell the person.
  - Making an agent Only me is no longer refused: it leaves Slack, along with its channel settings and intros. The form says so.
  - `AgentSlackInstall.unavailable` says why an agent isn't available in a linked Slack workspace (for example Only me, a name clash, or the current one-Slack-workspace limit). The agent page shows how to call it, or that reason, per Slack workspace; the on/off switch is gone. The open option and Introduce remain.
  - `DELETE /v1/workspaces/:workspaceId/agents/:agentId/slack/:connectionId` answers 409 `agent_slack_always_available`. Make the agent Only me to take it out of Slack. The Agents API has not been in a production release or a published SDK yet, so no existing integration relied on the old answer.
  - Any member who can start chats can now make an agent people call by name in Slack, in every linked Slack workspace, including Slack apps the organization shares. Before, turning an agent on in Slack needed a workspace admin. Opening it to linked organization members still needs an organization admin.
  - While an agent is in one Slack workspace at a time, it goes to its own workspace's Slack app first, then those its organization shares, each by Slack workspace name. `PUT …/slack/:connectionId` on another linked Slack workspace moves it there in one step, so it is never in neither (the page's Move here, which says what it drops): open use turns off and its channel settings and intros there are cleared.
  - Adding an agent to Slack on its own doesn't change the agent's version, so an open edit form still saves.
  - The older `POST`/`PATCH /bot-templates` API also makes a shared template available in Slack at once. It keeps accepting names Slack can't use or that clash; such an agent stays out of Slack and its page says why.
  - Making an agent Only me and then shared again starts it fresh in Slack: open use and channel settings are not kept.
  - During a rolling deploy, servers on the previous release still refuse Only me for an agent in Slack and still show the old switch, which can turn Slack off. A server on this release adds such an agent back within a minute.
  - `@opengeni/db` adds `listAgentsMissingFromSlack`; `putAgentSlackInstall` accepts a null actor, `automatic` for availability Opengeni adds on its own, and `moveFromOther` to move an agent between Slack installations in one transaction.

  Compatibility exception: https://github.com/Cloudgeni-ai/opengeni/pull/7395#issuecomment-6741026523

- deccb54: Your GitHub's action approvals have a fourth choice, **Settings and deletions** (group `sensitive` in `GET`/`PATCH /v1/workspaces/:workspaceId/github/action-policies` and the `updateGitHubActionPolicy` app action), next to Create and update work, Submit reviews and Merge pull requests. It covers what agents do as the person with `gh` and Git that is hard to undo: repository settings, secrets, variables and environments, deletions, tag and default-branch rewrites, and requests the gateway doesn't recognise. These used to ask every time with no way to change it; they now follow this choice. It defaults to Ask, so nothing changes until the person picks Allow (or Block). A connection-wide Allow for every GitHub tool doesn't cover it, and a connection-wide Block covers it only while it has no choice of its own. Writes whose repositories the gateway can't confirm (account and organization writes, unreadable requests, unresolvable GraphQL nodes, judged per GraphQL mutation so a bundled write on an allowed repository can't vouch for another) still always ask while the person allows only chosen repositories (or removed one from the chat), because the repository allowlist can't apply to them; with All my repositories at write access they follow the policy too. An approved request that is sent again keeps the policy action it was recorded under, so it still runs if the gateway classifies it differently the second time. The workspace app has no such group: a personal actor's `groups` carries `sensitive` (`PersonalGitHubActionPolicyGroup`, also the type of the update request's `group`), and setting it for the app answers 400.

  Deleting or force-updating an agent's own branch now follows Create and update work when `gh` encodes the branch's slashes (`git/refs/heads%2Fmy%2Fbranch`, as `gh pr merge --delete-branch` sends), instead of always asking.

- 389de66: Signing out no longer leaves a person's unsent meeting and dictation recordings on the device. When recordings of theirs are still uploading, the console, the desktop app and the mobile app first ask whether to wait for the upload (they stay signed in) or discard the recordings and sign out; with nothing pending, sign-out is unchanged. Where nobody can be asked, such as a sign-out from another tab, the recordings are discarded. Signing out of one browser account removes only that account's recordings; the last account, or signing out of all, removes every one.

  For apps: stored recordings can carry an `ownerId` (`RecorderOptions`, `UploadRecordingAudioOptions` and `useRecorder`), which `localRecordingsOf` and `discardLocalRecordingsOf` use, and `useRecorder` finishes only its owner's recordings when it mounts. `prepareRecordingsForSignOut` (from `@opengeni/react/recordings` and `@opengeni/react/meetings-recorder`) runs the check before a sign-out, with `setSignOutRecordingsPrompt` for the question. On phones, the `opengeni-recordings` folder is kept off iCloud backups, the recording config plugin keeps it off Android backups and device transfers, and `forgetRecordingStore` deletes an account's folder.

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [b1b69fc]
- Updated dependencies [deccb54]
- Updated dependencies [668c5ed]
- Updated dependencies [e3cb3c1]
  - @opengeni/contracts@6.17.0
  - @opengeni/connect@6.17.0

## 6.16.0

### Minor Changes

- 86e5358: Linking a Teams account now requires a Microsoft sign-in as that Teams user. Before, an account-link URL from the bot worked for whoever opened it while signed in to Opengeni, so a forwarded link could link someone else's Teams account to the person who confirmed it. Confirming **Link your Teams account?** now starts a Microsoft sign-in (authorization code with PKCE, at the Teams tenant's own authority, delegated `openid profile` only) through the bot's Entra app and the existing `/teams/connect` redirect URI. On return, the API verifies the ID token as for self-serve setup, without the administrator role, and links only when its `tid` and `oid` equal the link's tenant and Teams user. A guest signs in to the connected tenant and gets its `tid` and their guest object ID, which is what Teams sends. A different Microsoft account is refused with `details.reason` `link_identity_mismatch` and a message naming the Teams account the link is for (its display name, now carried in new link URLs) and the Microsoft account that signed in. The link's 10-minute expiry and single use are unchanged, and a refused sign-in doesn't use up the link. `POST /v1/workspaces/:workspaceId/integrations/teams/link/microsoft-sign-in` starts the sign-in and `POST …/teams/link` now requires `microsoft: { code, state }`; the SDK adds `teamsApi().startLinkSignIn(token)` and an optional second `microsoft` argument to `linkAccount`. Self-hosted deployments must register `<web base URL>/teams/connect` as a Web redirect URI on the bot's Entra app even without self-serve setup.

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [54dc5da]
  - @opengeni/contracts@6.16.0
  - @opengeni/connect@6.16.0

## 6.15.0

### Minor Changes

- 708848c: New optional `agent.titleInstructions`: host-provided text that tells the automatic title request how to write a chat's titles, for example "If the messages have no clear language, write the title in Norwegian bokmål." The title request appends it after its unchanged fixed rules. It is stored in the chat's agent configuration only when set, children inherit it, a running session can change it, and `null` clears it. Chats without it are unchanged.
- 60d067d: Claude subscription usage now matches what Claude reports today. The usage refresh reads the account's limit reset grants (presenting Claude Code's CLI surface, which Claude requires for them) and, while at a limit, the at-limit reset program. `ClaudeSubscriptionUsage` gains optional `limitResets`, `wallReset`, `limits`, `extraUsage`, `surfaceWindows` and `serviceState`, and the SDK exports their types. The account page lists each grant with what it clears, resets left, expiry and whether it can be used now. `@opengeni/db` adds the adapter-level claim and claim-then-refresh helpers (idempotent request ids); Opengeni never claims a grant on its own.

  The weekly limit model responses call `seven_day_overage_included` is treated as the weekly Fable limit: it limits Fable models only and shows as "Fable week". Responses served in the slow tier or grace zone mark a connection constrained (`SubscriptionQuota.constrainedUntil`): it still serves, but placement prefers accounts with plain capacity, and busy slow-tier slots are a short rate limit rather than the weekly limit.

- f92ff08: The GitHub integration page is compact. Each Opengeni app installation is one row: a healthy one shows its account type and repository count with **Change repositories**. One that is not active shows a status in the attention colour ("Uninstalled on GitHub", "Suspended on GitHub", "No repositories", "Not checked", "Account changed" or "Needs authorization"), one sentence on what is wrong, and the one action that fixes it (Reinstall, Unsuspend on GitHub, Choose repositories, Check again, Remove or Authorize). Remove sits in the row's ⋯ menu. Approvals come before the repositories and are one table: rows are the three kinds of action, columns are the Opengeni app and Your GitHub, and an **All actions** row sets a whole column at once. Per-installation choices sit behind **Advanced**, and one footnote replaces the repeated text. A long repository list folds behind its count with a search field. The page opens with a one-line summary naming the installation that needs attention ("The Opengeni app was uninstalled from benyhh on GitHub."); its row keeps the one fix. Repair opens a dialog that names the installation and the fix, and Connect starts at that installation: `reconnectAccountId: "github-installation:<id>"` on a `github-app` attempt goes straight to installing the app again when it was uninstalled, or to the owner's sign-in otherwise, instead of the account chooser. If GitHub can't be asked, it starts at the account chooser. A reinstall replaces the binding it repaired and carries its approval choices over. `NativeConnectSetup` no longer resumes another account's pending reconnect for a new connection, and a resumed reconnect offers **Start over** instead of "Connect a different account".

  GitHub installation bindings carry an optional `issue` (`GitHubInstallationIssue`: `uninstalled`, `suspended`, `no_repositories`, `owner_unconfirmed`, `github_unreachable` or `account_changed`) that says why an installation is not active, in terms of its fix. It is null while active, and older servers omit it. The integration view model adds `IntegrationSection.rows` and `statusTone`, `IntegrationViewModel.policies` (an `IntegrationPolicyTable`) and `IntegrationAccess.collapsed`. `NativeConnectRequest.title` replaces the "Connect …" heading; with a description, the setup leaves out its generic connection summary. `ConnectSetup` takes `explained` to do the same, and a `DetailSection` action now wraps under its title on narrow screens.

- bf804ef: Chats created with an API key are now labelled by the key's name with an "API key" hint in the sidebar's creator groups and hover cards (for example "Codex operator 2026-09-11 · API key") instead of a raw principal id, and other services show a "Service" hint; a key or service without a name shows just "API key" or "Service", never an id. An API key's chats form one group (people and services keep their exact frozen kind) even when older chats recorded the key as a subject and newer ones as a service, keys that share a name are told apart by a number, and an API key never gets a person's initials chip. On the Schedules page, a schedule owned by an API key shows a bot icon instead of initials, and "API key" instead of the raw key id when the key has no name. How people are shown is unchanged.

  The session list API accepts `createdBySubjectId` without `createdByKind`, matching every session that subject created whichever kind it was recorded as; `createdByKind` alone is still rejected. The SDK's `listSessionPage` `createdBy.kind` is now optional to match, and `@opengeni/db` session list filters accept a creator without a kind. Requests that send both keep their exact behaviour.

- 6a5023d: Videos can be attached from a phone. The Expo photo library offers photos and videos, and the camera records video as well as taking photos (iOS; Android's camera stays a photo camera). Library videos keep their original file, so nothing is re-encoded before sending. The composer shows a video as a tile with its length and the upload's percentage, and a sent video shows in the timeline as a video chip that opens in the system player. The agent receives it in its sandbox like a file uploaded on the web.

  Every picked file now uploads straight from disk through Expo's native upload task, which reports progress and keeps going while the app is in the background, so a long video never has to be read into memory. Files up to 20 MiB are still hashed on the device; larger ones upload without a client digest, as a plain REST upload does. Removing an attachment, or leaving the chat, stops its upload. Hosts with their own adapters can opt in through the new optional `NativeFileAdapter.uploadSource`; without it files are read into memory as before.

  `uploadFile` in the SDK accepts a `FileUploadSource` as `data` (`{ sizeBytes, send(target) }`) for callers that send the bytes themselves, and an optional `signal` that cancels the upload.

- 7a83f9b: The Teams bot card on the Capabilities page is now named after the deployment's Teams app (`OPENGENI_TEAMS_APP_NAME`, default "Opengeni") instead of "Opengeni for Teams", so it matches the app people install in Teams. Its link and setup hints name that app too. `GET /v1/workspaces/:workspaceId/integrations/teams/bot` returns the name as `appName`, and `TeamsBotStatus.appName` is optional for servers that predate it. The refusal for a personal Microsoft account no longer says "Opengeni for Teams".

### Patch Changes

- 060c983: A sub-agent failure that its parent agent has already received no longer shows a red dot or an "unread failures" count on the parent's sidebar row, hover card, project totals or Needs you, and nothing the failed session logs afterwards counts as unread there either. Failures nobody took on still show: a top-level chat that fails, a failure whose notice its parent has not consumed, or a sub-agent that fails again after a retry. Sessions carry a new optional `failureHandled` flag.
- 02ac654: Files attached in a private embedded chat are now the uploader's own (Only me), as in the Opengeni web app, instead of workspace files. The stock conversation hooks (`useSessionConversation`, and `useOpenGeniNativeSession` in React Native) pass the chat's upload scope, and `createSessionProxyHandler` adds `scope: "personal"` to an upload that names no scope unless `chats` is `"shared"`, so older or custom browsers get the same default. An explicit `scope` passes through unchanged, and shared chats keep workspace files. `uploadScopeForSession` is exported for custom layouts that call `useFileAttachments` themselves. `useNativeFileAttachments` takes an optional `scope`. Like any Only me file, these are read as their owner (`asUser`) or by the chat's agent; a server-key-only read no longer lists them. Files uploaded this way before the change stay workspace files.
- b0fce89: `createSessionProxyHandler`'s `afterForward` option now accepts a record-only hook declared on its own (`async function record(route, response) { ... }`, typed `Promise<void>`) without an explicit `return undefined`. Web fetches through TinyFish now accept only a cached copy younger than ten minutes instead of one of any age.
- 9885d37: Keep large browser download exports running across bounded request windows and join the same transfer on retry. The SDK polls the same save operation until the file reaches its workspace destination; existing final-only HTTP callers remain compatible.
- Updated dependencies [708848c]
- Updated dependencies [5525e63]
- Updated dependencies [60d067d]
- Updated dependencies [da60317]
- Updated dependencies [f92ff08]
- Updated dependencies [060c983]
- Updated dependencies [dfeab20]
- Updated dependencies [9885d37]
- Updated dependencies [f22647a]
- Updated dependencies [850b4d5]
  - @opengeni/contracts@6.15.0
  - @opengeni/connect@6.15.0

## 6.14.0

### Minor Changes

- 904eae7: Dictation from anywhere now has one workspace of its own. Settings → Dictation gains a Workspace row (shown when the person can use more than one workspace), and every shortcut dictation goes to that workspace and is billed to it, whichever workspace the window shows. The recorder runs outside the workspace screens, so switching workspace mid-dictation no longer stops it. When the person has left that workspace, voice input is off there, or it doesn't offer a shortcut's model, the setting says so on the row at fault and the popup offers "Open settings"; a dictation never falls back to another workspace. The desktop bridge's dictation settings carry the chosen workspace (`DesktopDictationWorkspace`).
- 7c926f8: A meeting recording keeps a track whose source goes away instead of silently ending it. A microphone that is unplugged or turned off is opened again as soon as one is available and records on in the same track; shared tab or computer audio that ends waits for `recorder.reconnect(trackNumber)` (`reconnectTrack` in `useRecorder`), which asks again from a click. Snapshot tracks report `lost: "reconnecting" | "stopped"`, the recorder panel says what is missing and offers the click that brings it back, and `useMeetingRecorderLostTrack` lets a host show it outside the panel.

### Patch Changes

- c976c87: Agents have one text, their Instructions: First message is gone from the agent editor, the agent page, export, `bot_template_save` and the docs. The editor is icon, name, what it helps with, Instructions, Remember across chats and who can use it. Starting a chat with an agent (`?agent=`, or an older `?botTemplateId=` link) selects it and leaves the composer as it is.

  Nothing is dropped or migrated. Every read joins an existing First message after the Instructions as its own paragraph, led by "When a chat starts:" so one-time setup stays for the start of a chat (`agentInstructionsWithFirstMessage` in `@opengeni/contracts`, `agentInstructionsSql` in `@opengeni/db`), so the editor, the API, Slack and a chat's agent layer all see the same text, and a chat with such an agent now follows it as part of its Instructions. The next change to the agent stores the joined text with an empty First message, unless the two together pass the 20,000-character limit, when both are kept as they were; the editor then saves other changes and asks to shorten the Instructions only when they are edited. The legacy `bot_templates` and `slack_agents` rows copy what is stored, never a cut text, so an older server writing them back during a rollout loses nothing. `Agent.firstMessage` is always empty and `hasFirstMessage` false; the fields stay for older clients. `firstMessage` on create and update, `bot_template_save`'s `firstMessage` and `setupInstructions`, and `/bot-templates` `setupInstructions` are still accepted and become Instructions. `/bot-templates` lists only agents made as templates, with their Instructions as `setupInstructions`. The `first_message` column stays.

  The agent icon picker opens on the emoji choices and colours, also for a new agent with no icon yet. Browsing the tabs or a colour chooses nothing; picking an emoji, icon or letters makes it the icon, in the colour browsed. Before, it showed only the Emoji, Icon and Letters tabs until one was clicked.

  "Remember across chats" is a switch in the agent form, and new agents start with it on: from the app form (including Make this an agent) and from a chat's `bot_template_save`, which now also creates the agent's Memory collection and reports in its result's `memory.status` whether that collection is `ready`, `pending_review`, `learning_off` or `not_saved`, with a note for the person. Saving the agent in the app sets up a missing collection. Agents made from a Slack proposal already started with Memory on. Existing agents keep their setting, and `CreateAgentRequest.memoryEnabled` still defaults to off when the API caller omits it.

- Updated dependencies [c976c87]
- Updated dependencies [6ae0528]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [91320a4]
- Updated dependencies [c472500]
  - @opengeni/contracts@6.14.0
  - @opengeni/connect@6.14.0

## 6.13.0

### Minor Changes

- 1c7aa2a: People on a plan that doesn't include their own subscriptions (Codex, Claude, SuperGrok) now hear it before Send instead of after it. The workspace model catalog returns `ownSubscriptionPlan` (`{ key, label, monthlyPriceMicros }`) and the same `requiredPlan` on each own-subscription model while the organization's plan doesn't include them. The plan is the cheapest self-service plan that does, from the plan catalog (`ownSubscriptionUpgradePlan` in `@opengeni/contracts/billing-origin`). Connect pages and onboarding say "Using your own subscription needs Pro ($20/month).". The web and React Native model pickers label those models "Needs Pro" (`requiredPlanHint`) and keep them selectable. The new-chat page shows a notice with one action when one is chosen, and a one-time dismissible heads-up to people who connected one earlier.

### Patch Changes

- Updated dependencies [1c7aa2a]
  - @opengeni/contracts@6.13.0
  - @opengeni/connect@6.13.0

## 6.12.0

### Minor Changes

- 64fd53f: An agent can now ask to attach a repository the workspace GitHub App offers to its own chat with the new first-party `github_repository_attach` tool. Every call waits for a person's approval through the ordinary tool approval card, in the app and in the Slack thread of a chat started from Slack. The card names the repository, the branch and the access, and says when a person removed the repository from the chat earlier. Where nobody can answer, such as a scheduled or unattended run, the call is refused.

  The API attaches only a call a person approved for exactly that repository and branch, from the same workspace GitHub App catalog and `github:use` permission as the repository picker, and never an archived or empty repository. The repository joins the chat's repositories as best effort (`optional`), ends any earlier removal record, and is one of the chat's repositories from the next turn. Asking for a repository the chat already has reports the branch it has, and a repository the App has since stopped offering no longer blocks attaching another. A new `session.resources.added` event records it.

  `@opengeni/core` adds `attachSessionRepositoryResource`, `@opengeni/db` adds `listPersonApprovedFirstPartyToolCalls`, and the timeline shows the call as "Attaching a code repository".

  An approval card for a first-party call whose review states its target facts now lists those facts, in the app and in Slack, as app action cards do; the call's raw arguments stay in Details. The Slack bot message card shows its channel and message this way too.

- 281af3a: Add `OPENGENI_CLAUDE_CODE_API_KEY_ENABLED` (default off): Connect provider offers a
  "Claude Code (API key)" row that opens the Anthropic API-key connection, introduced by a short
  explanation of the monthly API credits some Claude plans include and how to claim them and create
  the key. Display only; the Claude subscription connection is unchanged.
- 2e749ad: Resolve UUID `artifact:` links with one authenticated workspace kind lookup before handing them to host navigation. Chat, embedded viewers, and mobile links now open Sites as well as retained files; old typed routes and native editable-artifact links keep their existing behavior.
- fcdf7de: Keep operator instructions, skill bodies and the full tool catalog out of default
  chat session responses through the explicit typed `client.withSessionResponse("chat")` opt-in
  and JSON content negotiation on the existing Accept header. SDK defaults and
  required Session fields stay unchanged. Console, mobile and packaged chat clients
  opt into the compact type. Settings and server-side integrations can explicitly read
  the full configuration with `getSessionConfiguration` and session-control authority.
  Server-owned session relays refuse browser configuration and model-context reads.

  Export `OPENGENI_BROWSER_RESPONSE_HEADERS`, share it between API CORS and the
  packaged relay, and warn once when required history response metadata is unreadable.
  Cross-origin hosts should use the export for `Access-Control-Expose-Headers`.

- c0b9f88: Add workspace-scoped stateless typed decisions with SDK `decide`. Reuse the
  deployment's configured decision model, chat-completions authority, usage settlement
  and residency checks. Calls are deployment-funded, independent of customer agent
  allowances, with optional tenant-label attribution and off-path usage receipts.
  Preserve typed refusals and reported, estimated and unknown provider costs.

### Patch Changes

- 2e7c01e: Voice calls on Android now set up the phone's call audio, and a call that is silent on one side says so.

  - Android: `createExpoCallAdapter` no longer returns null. The package's call module now ships an Android side that, while a call runs, takes audio focus for voice communication, switches the phone into communication mode and routes the call to a connected headset or the loudspeaker (every call starts on the loudspeaker, as on iOS), then restores the previous audio state when the call ends. Before, WebRTC recorded and played as if no call were running, and on some phones the microphone handed the call nothing but silence, so the voice never heard the person. There is no system call screen on Android: the adapter reports `showsSystemCall: false`, `systemCall` stays false, and agent calls (`incoming`) remain iOS-only. The package's Android manifest adds `MODIFY_AUDIO_SETTINGS`, a normal permission with no prompt. Native Android builds need a rebuild to include the module.
  - SDK: while a call is live, the realtime controller reads the peer connection's audio statistics once a second. An unmuted microphone that delivers no sound at all for 8 seconds raises the recoverable `no_input_audio` diagnostic, and a finished reply whose audio never played raises `output_silent`; both set `error` with a plain message and clear once audio flows. Platforms whose statistics lack audio energy report nothing.
  - React Native: `useNativeRealtimeCall` returns a `notice` for these, and `OpenGeniNativeCallView` shows it under the call status.
  - React: the voice control shows "No sound from your microphone" or "Reply not played" beside the button, with the detail in its menu.

- e9222e0: A chat whose automatically attached GitHub repository later loses access (the GitHub App is uninstalled, or the repository is taken out of it) no longer refuses every follow-up. Follow-ups used to re-check all of the chat's repositories and answer 422 "The request could not be accepted. Check your input and try again." for good, so Retry could never succeed. Now those optional repositories are left to the worker, which drops them for the turn and reports them as skipped. Repositories a message adds, and ones attached explicitly, are still checked. That refusal now carries `details.code: "github_repository_unavailable"` and the repository names, and the composer says which repository to remove or restore. Any other 400/422 Send refusal that has a server reason shows that reason instead of the generic "check your input". The SDK keeps short string lists in error `details`, for example `repositories` and `allowedLatencyModes`.
- 8cc1ddd: An agent moving its turn onto a personal (Only me) Connected Machine whose approval for the turn was used up, revoked or expired now gets a typed refusal instead of a raw database error. `sandbox_swap`, `sandbox_attach` and `run_on` return the new code `machine_access_required`, whose reason starts with "Machine access needed: this chat isn’t allowed to use “<machine>” right now.", and the chat stays on its current machine. That sentence now comes from one shared helper, `machineAccessNeededMessage` in `@opengeni/contracts`, used by the failed-turn banner, the worker's turn failure and the refusal.
- 98938f0: Prepare native call data and microphone-free WebRTC offers while ringing, reuse the workspace voice selection, and overlap outgoing setup with admission. Keep provider calls and microphone capture behind Answer, release abandoned preparation, and expose server setup phase timings.
- 3929153: Prepare incoming voice connections while ringing only on phones with a native audio device that guarantees silence until Answer. Hold context delivery until the answering phone wins, release unused preparations silently, and retain connect-on-answer behavior on other hosts.
- 2e1e9c6: Send always wins over the saved draft. Starting a new chat or sending in an existing chat now carries exactly what is in the box and is never refused because the draft changed, on web, the Mac app and mobile; retries stay safe through the message's client event ID.

  API change: `expectedNewSessionDraftRevision` on create and `expectedDraftRevision` on composer submit no longer make the server refuse a Send with `NEW_SESSION_DRAFT_CONFLICT` or `DRAFT_CHANGED`. They are now the revision the sender last saw, the basis for clearing the draft: after an accepted Send the server clears the draft only while it is still at that revision or holds exactly what was sent. Otherwise a newer draft typed on another device stays (composer submit returns it as `draft`) and the composer shows it. Composer submit now also accepts `expectedDraftRevision: 0`, meaning the sender saw no saved draft. Draft saves keep their revision checks.

  A person's other devices now follow their latest draft live through a private, content-free hint on the workspace live stream (`workspace.drafts.changed`), and typing over another device's edit saves on top of it instead of asking which draft to keep. Mobile new chats now clear the saved draft they were sent from. Against a server from before this change, a mobile new chat that the server refuses over its draft is retried once without the draft, as such servers always accepted.

- bee1e4c: With `busySend: "steer"`, a message sent while a turn runs now always reaches that turn, even when the client's copy of the session is a few seconds behind. The composer used to pick Steer or Send from its own view of the session, so a Send right after a turn started could be queued and answered only after the turn finished. It now submits the new `delivery: "steer_or_send"` (accepted by `steerMessage` and draft submits), and the server resolves it under the same locks that start and settle turns: it steers a running or just-starting turn, starts a turn when the session is idle, and queues without resuming when it is paused. Only the resolved `steer` or `send` is recorded, so nothing the model sees changes. Exact retries replay the first decision. Plain `send` and explicit Queue are unchanged, and the composer falls back to its own choice against a server without `steer_or_send`.
- 65e1fb9: Open `artifact:<32-hex id>` Markdown links as native documents, spreadsheets, or presentations in the current workspace, using the existing artifact navigation and embedded viewer resolvers. Retained-file UUID links continue to open files.
- Updated dependencies [64fd53f]
- Updated dependencies [281af3a]
- Updated dependencies [e9222e0]
- Updated dependencies [8cc1ddd]
- Updated dependencies [3929153]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [fcdf7de]
- Updated dependencies [bee1e4c]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
  - @opengeni/contracts@6.12.0
  - @opengeni/connect@6.12.0

## 6.11.0

### Minor Changes

- 7e92bda: Agents API: `/v1/workspaces/:workspaceId/agents` lists, reads, creates, changes (with `expectedVersion`) and deletes agents, with revisions, an agent's chats (yours or everyone's; Only me chats and Slack DMs only for their owner) and Slack availability per installation (turn on or off, open, channels, intro). Every Instructions or First message change is a new revision recording who made it. Writes keep the legacy `bot_templates` and `slack_agents` rows in sync for older releases. `CreateSessionRequest.agentId` starts a chat bound to the agent and its current revision (`Session.agentId`; an Only me agent's chat is Only me and cannot be shared later; a shared chat never reads an Only me agent's Instructions); Slack agent chats are bound the same way and no longer copy the agent's Instructions into the chat's instructions. Bot templates (listing agents with a First message), the Slack agent routes and their MCP tools keep working on top of agents; editing a bot template now needs whoever saved it or a workspace admin. New exports: the agent contracts (`Agent`, `AgentSummary`, `AgentRevision`, `AgentChat`, `AgentSlackAvailability`, request and response schemas, `AGENT_ERROR_CODES`, `agentInitialsAvatar`), the SDK client methods `listAgents`, `getAgent`, `createAgent`, `updateAgent`, `deleteAgent`, `listAgentRevisions`, `listAgentChats`, `listAgentSlackInstalls`, `putAgentSlackAvailability`, `deleteAgentSlackAvailability`, `listAgentSlackChannels` and `postAgentSlackIntro`, and the agents data layer in db.
- d8e2bbc: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.
- 840a780: The desktop app now opens a link to any page of the web app, not only workspaces and sessions. Before, a connector sign-in started in the desktop app finished in the browser, and the browser's "Back to Opengeni" page handed the app the page it started on (for example a workspace's plugins page with the connection result in its address), but the app only read workspace and session links, so it just came forward on whatever page it was showing and never showed the result. Now the app opens that page, with its query kept, on the account for that server and workspace; a page on a server without an account here opens in the browser. `parseAppLink` takes a new `anyPage` option for apps that show the whole web app, and `AppWebPaths` gets an optional `workspaceOf` that reads the workspace any page belongs to (`OPENGENI_WEB_PATHS` reads `/workspaces/:id/…`). Without `anyPage` nothing changes, so phone apps still open those pages in the browser.
- 888aaf5: The Excel add-in now moves whole workbooks both ways. `excel_run` takes two new optional parameters. `files` lists up to five chat artifactIds: the pane downloads them as the person and hands them to the code as `files[i]` (`artifactId`, `name`, `contentType`, `base64`), for `Excel.createWorkbook` or `insertWorksheetsFromBase64`. `saveCopyAs` names a copy: after the code runs, the pane reads the whole workbook with `Office.context.document.getFileAsync` (unsaved changes included), uploads it as the person, and the server publishes it to the chat with the chat's audience, so the result's `copy` carries an artifactId the agent can link. `code` is optional when only a copy is wanted. New `@opengeni/sdk/office` exports: `readWorkbookFile`, `workbookCopyFilename`, `XLSX_CONTENT_TYPE`, `OfficeRunFile`, `WorkbookFiles`, `WorkbookRunFile`, `WorkbookRunRequest` and `WorkbookRunResult`; `WorkbookLink` takes a `files` option (`download`, `upload`) and run code receives `files` as a fourth argument.
- d96bc4d: Auto-connect (MCP Enterprise-Managed Authorization) in both directions. Organization owners and admins can trust Claude's per-organization issuer (Claude Team and Enterprise) or their identity provider under Organization settings → Connected agents → Auto-connect, and members' agents are then connected to the organization MCP server the first time they use it, with no sign-in or consent screen: `/oauth/token` redeems ID-JAGs with the JWT bearer grant, members are matched by verified email to active members, the issuer's access setting applies to everyone it connects, and Recent attempts say why one was refused. The authorization server metadata now advertises the grant, the ID-JAG profile and Client ID Metadata Document support, and clients may be named by their metadata document URL. In the other direction, a new organization connector sign-in, "Connect everyone automatically" (`login: "auto_connect"`), gives each member their own account in an outside MCP app that trusts the organization's Opengeni issuer (`/v1/organizations/:id/identity`), signed and redeemed before their turn or when they choose Connect, and renewed without refresh tokens; admins check support before adding and Test as themselves. Opengeni's client metadata document lists the JWT bearer grant. New SDK methods: `listMcpTrustedIssuers`, `checkMcpTrustedIssuer`, `createMcpTrustedIssuer`, `updateMcpTrustedIssuer`, `deleteMcpTrustedIssuer`, `listMcpTrustedIssuerEvents`, `checkOrganizationConnectorAutoConnect`, `testOrganizationConnectorAutoConnect` and `connectWorkspaceOrganizationConnector`.
- 7ab60df: Connecting a model provider is now the same on the organization's Models page and on a workspace's: Connect provider lists the same providers in the same order (Codex, Claude subscription, SuperGrok, Azure OpenAI, OpenAI API, Anthropic API, OpenRouter, Vercel AI Gateway, Opper and Custom endpoint), each opening the same connect step. Only where the connection lives differs: organization owners and admins connect an organization account and choose its Available in; a shared workspace's admins connect Azure OpenAI, OpenAI and custom endpoints as that workspace's own keys from the same steps (they used to get a shorter list and a separate form lower on the page); anyone else sees API-key providers listed but disabled, with who can add them. The separate "OpenAI, Azure OpenAI and compatible endpoints" section is gone; a workspace's own keys are listed with its other accounts and disconnect from their row.

  Azure OpenAI is one step: endpoint, deployment name and key, checked together with a short test message before anything is saved, so it ends with a working model. Pasting any address Azure shows for the resource (Cognitive Services or Foundry endpoint, or a deployment's Target URI) reads as its `https://RESOURCE.openai.azure.com` endpoint, and a Target URI fills in the deployment name. OpenAI asks for its first model the same way.

  API: `PUT /v1/organizations/:id/model-providers/openai|azure_openai` accepts an optional `models` array (up to 16 model IDs or deployment names). Each is checked with the key (or Entra sign-in) in the request before saving, and they are saved with the connection in one transaction; other provider kinds refuse it with 422. Requests without `models` are unchanged.

- e10e748: Add configurable organization credit alerts, durable recipient/email receipts,
  unusual-spend detection and billing-authorized notification APIs. Expose settings
  and notices in the SDK without charging money or leaking organization billing
  events into workspace feeds.
- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.
- ba482ea: Archiving a chat no longer silently stops sub-chats that are still in use, and archived chats can be restored. Archive is refused (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a sub-chat is running, waiting for input, working on a goal or was messaged by a person in the last 14 days; the refusal names each one with how many, and repeating the request with `confirmActiveSubChats` listing them archives them too. In the web app a notice names them and offers "Archive all". `{ "archived": false }` now restores a chat at any time: within the undo window it is the exact undo, and later the chat and the sub-chats archived with it come back, with content already in long-term storage put back from the verified bundle in the background (`retention.archive.restoring` until done). A restored chat whose running work the Archive stopped is put back to idle and resumed, so it takes new messages again; the turn the Archive cut off reads as interrupted. Archived chats show a "Restore chat" button.
- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

- 6d81049: Export `OPENGENI_SDK_VERSION_HEADER` (`x-opengeni-sdk-version`) and `OPENGENI_BROWSER_REQUEST_HEADERS`, the list of every request header the SDK's browser clients may send. Hosts that proxy the Opengeni API or session proxy cross-origin with a CORS allow-list must allow `x-opengeni-sdk-version`, which browser clients now send on every request; without it every preflight fails and the chat stays on "reconnecting". Build `Access-Control-Allow-Headers` from `OPENGENI_BROWSER_REQUEST_HEADERS` so new headers are picked up automatically.

### Patch Changes

- 9bb1b56: Chats bound to an agent revision (`sessions.agent_prompt_revision`) get the agent's Instructions as their own system-prompt layer, with a short preamble saying they grant no extra authority, and with `experimentSystemPromptCacheSplit` on and the deployment persona every chat of one agent shares a cached prompt prefix. An edit made during a chat reaches the model as a developer history item before the next turn instead of rewriting the system prompt, and compaction folds the newest revision back into the prompt. A deleted agent leaves a plain chat. Migration 1276 refuses such chats to workers that do not add the layer; the chat waits for a Resume or a new message rather than failing. Chats that are not bound to an agent are unchanged. New exports: `AGENT_INSTRUCTIONS_PREAMBLE` and `agentInstructionsLayerContent` (runtime), the agent instructions context helpers (contracts), `readSessionAgentPrompt` and `ensureSessionAgentInstructions` (db), and the `agent_instructions` model-context layer id (contracts and sdk).
- 71395d6: Agents in the app: the sidebar's **Agents** page replaces Bot templates and the Slack agents list (All / Yours, New agent, Import, banners for the move and repeated names), with a page per agent (Chat, Export, its chats, Instructions, First message, Memory, who can use it, and Slack availability per installation through a host slot). The new-chat composer has an agent chip and `?agent=<id>` links (`?botTemplateId=` still works) that fill in the agent's First message and start the chat with `agentId`. Send waits while the agent loads and never starts an ordinary chat in its place; an agent that can't be used here shows why on the chip. An untouched First message stays out of the saved draft, so it never reaches another tab or device without its agent. An Only me agent makes the chat Only me while it is chosen. Agent chats show the agent beside the title with a source line, and the chat header's ⋯ menu has **Make this an agent** (prefilled with the chat's name, icon, description and instructions). **Export** saves an agent as an `.agent.json` file with its Instructions, First message, Memory switch and who can use it; Import reads it (an Only me agent stays Only me where Only me chats are available) and older `.bot.json` files. Renames: the chat's Agent tab is Settings, Connected agents is Connected apps, and Automations runs tasks on a schedule.

  For embedding apps: `SessionHeader`'s `onSaveBotTemplate` is now `onMakeAgent`; the create option `bot` (`NewSessionBotProfile`: name, description, avatar) is now `agent` (`NewSessionAgent`: the agent's `id` and the `avatar` the chat shows); `NewSessionBotProfile` is removed. New modules under `app/components/agents/*`, `app/lib/agents`, `app/lib/composer-agent`, `app/lib/agent-avatar` and `app/lib/session-agent`; `app/components/bots/*` and `app/lib/bot-templates` are removed.

  `CreateSessionRequest` in the SDK now types `agentId`. The archive refusal for Keep this chat active points to the chat's Settings tab.

- a505ce8: OpenAI-compatible endpoint models can now reason at the levels they support. When a model is connected, Opengeni reads its levels and default from the endpoint's own `/models` listing (`supported_reasoning_efforts`, with the default in `default_reasoning_effort` or `reasoning_effort`), and an organization administrator can set or re-read them from each model's **Reasoning levels** button. The model picker then offers exactly those levels, and each request sends the chosen one as `reasoning_effort` (a level the model doesn't declare is sent as the nearest declared one below it); a model without levels gets no reasoning parameter, where before compatible requests carried whatever level the turn had, without any way to choose it. The reasoning text and cached input tokens these endpoints return are read back as on other Chat Completions routes. Organization endpoint models carry `reasoning` (`OrganizationCompatibleEndpointModel`); connecting an endpoint or adding a model accepts an optional `reasoning`; a new `PUT …/endpoints/:connectionId/models/:customModelId/reasoning` route and the SDK's `setOrganizationCompatibleEndpointModelReasoning` change them; and a workspace compatible connection's `directModelProvider` accepts an optional `reasoning`.
- 9d52126: Opening a composer no longer throws an unhandled `Cannot read properties of undefined (reading 'map')` when the saved-dictation lookup gets a success answer that is not a recordings list, such as a host proxy or test double answering `GET /recordings` with another route's body. `OpenGeniRecordingsClient.listRecordings` now checks the answer and rejects anything without a `recordings` array of recordings with ids as an `OpenGeniApiError` with code `invalid_response` (a missing or malformed `nextBefore` reads as the end of the list). `useVoiceInput` also tolerates a host's own recordings client that resolves without a list, and its background recovery never rejects: the composer stays as it is and a saved dictation is offered by the next composer. The recordings and transcription docs say what a custom proxy or stub must answer.
- 2a02889: Dictated text arrives sooner after you stop. `GET /recordings/:id/transcripts` takes `waitSeconds` (at most 25) and an optional `waitFor` version, and answers the moment that version (or the newest) is complete or failed instead of at once; `listRecordingTranscriptVersions` passes them, and `useVoiceInput` waits this way instead of checking every second. The worker also downloads a track's uploaded pieces 16 at a time when preparing its audio, instead of one after another. A dictation longer than 25 seconds is cut at the speaker's pauses into pieces of about 15 seconds (never more than 50), found in its decoded 16 kHz audio, and all pieces are heard at once, at most 8 together, so a long dictation is ready about as soon as a short one. Before, it was cut every 50 seconds wherever that fell, and the pieces were heard one after another. A meeting's transcript is ready sooner too: a track's pieces go to the model 4 at a time instead of one after another, and each piece is cut by seeking to it rather than decoding the whole track up to it.
- 1b8dc89: Migration 1272 grants the runtime role EXECUTE on the organization vault list (1218) and the organization machine and rig list (1224), which both withheld it for one release. Readiness and provisioning now require them, and `GET .../organization-vaults`, `GET .../organization-machines` and `GET .../organization-rigs` always list every organization one wherever it works. Their `complete` field is always `true`; servers before 1272 could list only the ones that work in the requested workspace and sent `false`.
- 7d86f8b: An organization can connect its own OpenAI-compatible endpoints (a public HTTPS base URL, an API key and model IDs) as organization model accounts, from the same Connect provider list as its OpenAI, Azure OpenAI, OpenRouter, Opper and Vercel accounts, with the same "Available in" step, and it can connect several. Their models reach workspaces like the other organization accounts, billed by the provider with no Opengeni credits, and every request to them stays DNS-pinned to public addresses without redirects. New routes under `/v1/organizations/:id/model-providers/openai_compatible/endpoints` list, connect, re-key and disconnect endpoints and add or remove their models; the SDK adds `listOrganizationCompatibleEndpoints`, `createOrganizationCompatibleEndpoint`, `replaceOrganizationCompatibleEndpointKey`, `revokeOrganizationCompatibleEndpoint`, `createOrganizationCompatibleEndpointModel` and `deleteOrganizationCompatibleEndpointModel`, and model connection access accepts `openai_compatible`. The first sign-in model step offers it too. Workspace-only compatible connections made before keep working and stay listed on their workspace; new ones are connected for the organization.
- 486e0bf: Keep supported published SDKs working against the current hosted API with a
  deterministic integration matrix and prevent silently removing tested versions.
  SDK requests identify their package version for content-free request diagnostics;
  the optional header never changes authorization or compatibility admission.
- cd349e6: Voice replies play again when voice starts inside an open chat. The voice control hides until the voice-model catalog loads, and the hidden audio element went with it, so a call started there on a fresh page load had nothing to play its replies through: the transcript appeared but nothing was heard, and no prompt said so. The realtime controller now plays replies through its own audio element unless the host passes one (`remoteAudio` stays optional), so playback no longer depends on when a host mounts an element. `useSessionRealtime().audioRef` and `RealtimeVoiceControl`'s `audioRef` prop are kept but deprecated; rendering them has no effect.

  When the browser refuses to play replies, the voice control now shows a plain "Tap to hear replies" prompt beside the voice button; tapping it plays them.

- b1b8f58: A scheduled task created over the API can now choose the Opengeni tools and permissions of the chats it starts, as on session create: `agentConfig.firstPartyMcpTools` and `agentConfig.firstPartyMcpPermissions` (tools within the deployment's allowed set, permissions the creating credential holds). They are stored as the task's creator selection, set once at creation (an update that names them is refused) and never on an existing-chat task. Before, these fields were dropped and every run got the full default tool list. Tasks that don't name them keep following the defaults. The schedule tools agents use are unchanged: an agent's task keeps its own chat's selection. A run of an ownerless task (created by a key or service, not as a person) is no longer offered `notify_user`, `notification_withdraw`, `inbox_tidy` or `call_user`, since nobody could receive them, and its chat keeps that exact tool list. Owned tasks' runs still notify their owner.
- 57748cf: Opening a Slack identity link no longer links the Slack account on its own, for anyone. Preparing a link (`POST …/integrations/slack/user-link-intents`) now always returns the prepared request with `slackAccountLabel`, naming the Slack account, and `canLink`; the link completes only when the person confirms it with `POST …/user-link-intents/:requestId/link` (`linkSlackUserAsOrganizationMember` in the SDK) at the request's `version`. This applies to people who can already use the workspace as well as to organization members without workspace access, and the web app now asks them to confirm which Slack account they are linking. `organizationMemberLink` is deprecated in favour of `canLink` and `slackAccountLabel`. The unused `POST …/integrations/slack/user-links` route, which linked on first use, is removed.
- 3b81d9b: A Microsoft 365 Global Administrator or Teams Administrator can now connect their organization to Opengeni for Teams themselves, without an operator allowlist entry, when `OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED=true` (default off) and the tenant is admitted. People in an organization that hasn't connected Opengeni get a welcome in their 1:1 chat with a Connect your organization link, at most once per ten minutes and a few times a day. Setup needs their Opengeni sign-in, a Microsoft sign-in through the bot's Entra app whose tenant and user match the Teams message and whose roles include one of those administrator roles, and a shared workspace they administer. It never moves or replaces an existing connection. `POST /v1/workspaces/:workspaceId/integrations/teams/bot/microsoft-sign-in` starts the Microsoft sign-in, `PUT .../teams/bot` takes an optional `microsoft: { code, state }`, and `teamsApi` adds `startMicrosoftSignIn` and an optional second argument to `installBot`. Operator-approved installers keep working as before.
- d355388: The Teams setup page (`/teams/connect`) now shows the API's own reason when setup is refused, such as "Only a Microsoft 365 Global Administrator or Teams Administrator can connect your organization…", instead of generic permission or conflict text. Setup and account-link refusals carry `details.code: "teams_connection_refused"` and a `details.reason`. When the installer's Opengeni account is already linked to a different Teams account in the workspace, setup says so and offers **Unlink and connect**: setup runs again with `replaceOwnLink: true`, and the API removes only the installer's own link, and only once the administrator sign-in and binding checks pass. A conflicting account link from the plugins page now returns a 409 with its reason instead of a server error. `@opengeni/react/ui/api-error` adds `serverRefusalText` and `apiErrorDetailCode`, so a page can show the server's own sentence for refusal codes it knows. The SDK's `teamsApi().installBot` takes an optional third `{ replaceOwnLink }` argument.
- d8e2bbc: Preserve organization billing notices through chat inbox updates, isolate cached inbox data across viewer changes, and include unread billing notices in inbox attention without changing chat counts.
- b9523c1: Voice no longer makes up an answer while the agent is still working on a question. On WebSocket voice models (Eleven Realtime, AI Gateway, SuperGrok) the delegation tool call used to stay unanswered until the agent finished; Eleven Realtime stops waiting for a tool result after about 20 seconds and lets the model carry on with nothing to go on, so it stated invented facts, and it dropped the agent's later answer for that call. The call is now answered at once with a "running, you don't have the answer yet, say you're checking" output, and the agent's answer arrives as its own `<execution_result>` item with a response request. The realtime instructions now say that progress is the agent's working notes, not findings, and that while a delegation runs the voice must not answer the question itself from general knowledge, session history or progress.
- cf9358a: A chat's own compute box is now called its workspace machine in its fault copy and turn-setup note, matching the rest of the app. Its machine-protocol faults start with "[workspace machine]" instead of "[cloud computer]" (for example "[workspace machine] this chat's workspace machine stopped answering; it is most likely restarting"), and the turn-setup clock and DNS note starts with "[Opengeni checked this chat's workspace machine before this turn]". `isConnectedMachineOutcomeUnknownOutput` recognizes the new prefix and still recognizes "[cloud computer]" receipts stored in earlier chats. Connected Machine wording is unchanged.
- Updated dependencies [9bb1b56]
- Updated dependencies [7e92bda]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [56801f4]
- Updated dependencies [a505ce8]
- Updated dependencies [06606ef]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [11550b6]
- Updated dependencies [d96bc4d]
- Updated dependencies [650e54a]
- Updated dependencies [7ab60df]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [b1b8f58]
- Updated dependencies [57748cf]
- Updated dependencies [04d36ce]
  - @opengeni/contracts@6.11.0
  - @opengeni/connect@6.11.0

## 6.10.0

### Minor Changes

- c9e5547: Add opt-in owner-authorized automatic credit top-up settings, card setup and SDK methods, with durable Stripe PaymentIntent recovery and tax-inclusive UTC monthly caps. Deployment activation is off by default.
- fb37d99: A configured agent now pays only for what it can use on every model call. Under `capabilities: "none"` it gets a neutral introduction unless it shares a workspace, and no tool search when nothing is deferred. A configured session that cannot install the tool router (lazy tool search off for the deployment) no longer gets the Tool discovery guidance. It gets `wait_for_input` and its waiting guidance only when something can resume it (compute, children, goals, schedules, a browser, media, or a person who can answer). It gets no Skill index when it has no Skills. `request_human_input` offers the secret question only with `secrets`, Skill reviews only with Skill management, and parent-agent guidance only in child sessions. Prompt sections about web search, learning, monitoring, design choices with workspace tools and goal audits appear only with their capability. Two new capabilities, `notifications` (notify, withdraw, inbox tidy and call) and `privacyFacts` (`privacy_facts` and its prompt rule), are on under `"all"` and off under `"none"` for a session create request. Sessions stored before keep the tools they had, and saved workspace defaults and schedules that start from `"none"` keep both. The built-in meeting-summary and Site chats turn `privacyFacts` on and, with nothing that could wake them, no longer get `wait_for_input`. Sessions that have a feature get the same prompt as before; outside child sessions `request_human_input` no longer carries its parent-agent guidance. The model-context snapshot for the native Anthropic route now fills its instructions, layers and tools.
- e551a50: Open Slack agents take only linked members of the organization: `SLACK_AGENT_OPEN_LABEL` and `slackAgentOpenDisclosure` describe the narrowed access, and the new `SLACK_AGENT_OPEN_NARROWED_NOTICE` is shown next to an open agent's switch. An active organization member can link their Slack account without workspace access after confirming it: `SlackUserLinkAccessRequest.organizationMemberLink` offers it, and `linkSlackUserAsOrganizationMember` (`POST …/user-link-intents/:requestId/link`) completes it. `@opengeni/db` adds `namedSubjectIsActiveOrganizationMember` and `slackUserLinkOrganizationMemberMayLink`.

### Patch Changes

- 1fd358c: A command that fails because the chat's own cloud computer stopped answering no longer says "[connected machine] the machine is unreachable … the enrolled machine did not respond; it appears offline". It now reads "[cloud computer] the cloud computer this chat runs on stopped answering; it is most likely restarting". A command that never reached the box says nothing ran and to retry; one that was in flight says to check whether it took effect, fully or partly, before re-running it. A box that does not come back after a wake says so, that nothing ran, and to tell the person if a retry fails. Other machine-protocol faults from a cloud computer carry the "[cloud computer]" prefix. Connected Machines keep their existing wording. `isConnectedMachineOutcomeUnknownOutput` also recognizes the cloud computer receipt, so the timeline shows "outcome unknown" for it.
- f619179: MCP SDK 1.32.2, which fixes OAuth credentials being sent to an authorization server the resource did not advertise, unbounded request bodies, tasks not bound to their session, and a single-request denial of service. The API's MCP routes keep the API's own request-body limit rather than the SDK's new lower 4 MiB default. When a tool call's arguments fail validation, the error now lists every problem with its path instead of only the first.
- 15763a2: Stop recording on the desktop meeting card now stops the recording in the account where it started, even while the window shows another account. Before, the stop could go to the account on screen, which ignored it, and the meeting kept recording. If a recording hasn't stopped a few seconds after Stop, the app shows its account, asks it again and logs this. Meeting detection, system audio and dictation now forget a page only when it really leaves its document (a committed navigation, an error page or a lost renderer), not when a navigation starts and is cancelled, such as a link opened in the browser. With several accounts, the stop card names the account that records and the account menu marks it.

  API: `MeetingDetection` and `createMeetingDetection` take optional `revealPage`, `describePage`, `recordingChanged` and `stopConfirmMs`. `MeetingDetection` adds `isRecording()`. The stop prompt has an optional `where`, `MeetingWords` an optional `callEndedIn` and `DesktopAccount` an optional `recording`. Code that declares a `Required<MeetingWords>` object must now include `callEndedIn`.

- f45ab2f: Subscription accounts (Claude, ChatGPT and SuperGrok) now read the same everywhere they are listed. The "Use for next turn" account menu is wider and shows each account's full name and email, the plan once when every account shares it (or on each row when they differ), which account runs the next turn, and every usage window the provider reports with its short label ("5h", "Week", "Fable week", "Credits", "Extra usage"), the share left and when it resets. Nothing is assumed: a Claude Ultra or ChatGPT Pro account without a 5-hour limit shows none. Plans use the provider's current names ("Claude Max", "Claude Ultra", "ChatGPT Plus", "SuperGrok Heavy"), and a Claude Max account whose tier isn't known yet reads "Max or Ultra".

  Claude usage also follows the October 2026 plan changes: the usage endpoint's explicit `null` for a limit the plan doesn't have (a verified Ultra plan has no five-hour limit) no longer stops an early weekly reset from ending a refusal, while an omitted or `null` window still never clears a limit that refused; the separate weekly Fable limit (`seven_day_fable`) is read and cools only Fable models; and a renewed sign-in reads the plan and Max tier from the Claude profile.

- 9cf9b58: Refuse connected subscriptions for API-origin work, including scheduled and
  goal continuations, transcription and realtime voice, and skip them when choosing API defaults. Keep app
  subscription use fee-free and own-key billing configuration-driven. Clarify
  paid-plan and API pricing in the billing page, docs and bundled help.
- d717b72: `PUT /sessions/:id/tool-policy` accepts an optional `firstPartyMcpPermissions`, so an existing session can gain a newly granted tool and the first-party permissions it needs in one versioned update. The caller must hold every permission it grants, a child stays within its parent, an agent attempt may only narrow, and a session with an open goal keeps `goals:manage`.
- Updated dependencies [c9e5547]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [b089060]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [d717b72]
  - @opengeni/contracts@6.10.0
  - @opengeni/connect@6.10.0

## 6.9.0

### Minor Changes

- 8572155: The desktop app can remind you about a minute before a calendar meeting with a Google Meet, Zoom, Teams or Webex link: a card in the corner says "<title> · Starts in 1 min" with Join and start recording, which opens the meeting and records it, named after the calendar event. While another meeting is being recorded it offers Join and record this one. Only the active account reminds, each meeting once, and Settings → Computer use → Voice has a switch for it, with a link to connect a calendar when none is.

  New `GET /v1/workspaces/:workspaceId/upcoming-meetings` lists the caller's own meetings about to start with their join links (`listUpcomingMeetings` in the SDK). Creating a recording accepts `calendarEvent` (`{ provider, id }`), which names it after that event and is kept in `metadata.calendarEvent`. `createMeetingDetection` takes a `calendar` option and has `accountChanged()`, `refreshCalendar()` and `shutdown()`.

### Patch Changes

- f1c6437: Document that Opengeni server updates keep existing integrations working: the public API only grows, so a pinned SDK keeps working. The bundled Opengeni client Skill gains versions and upgrade guidance.
- 54bf495: A paused chat no longer says it is working. Its turn row reads "Paused" with the clock stopped where the pause began, and switches back to working on Resume; paused time is not counted as work. This covers a chat's own Pause, a parent's and the workspace's. Sidebar rows mark paused work with a pause icon instead of the spinner, including a parent whose workers are paused, through the new `treeStats.pausedWorkDescendants` count. A sub-chat's descendant counts now also respect its ancestors' pauses. `MessageTimeline` in both `@opengeni/react` and `@opengeni/react-native` takes the live pause through its new `pause` prop (`timelineLivePause(session.effectiveControl)`); custom timelines can use `useTimelinePauses`.
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/contracts@6.9.0
  - @opengeni/connect@6.9.0

## 6.8.0

### Patch Changes

- feaecf8: Send never does nothing without saying why. The new chat and open chat composers share one Send guard; whenever it blocks Send and no other notice already explains it, one short line under the composer says why, with at most one action. A model choice whose reasoning level or speed the account can't run (for example a saved Ultrafast speed after connecting a ChatGPT Free account, which offers GPT-6 Luna only) shows "This model can't run with the selected reasoning level or speed." with "Use supported settings". When an unavailable model is replaced automatically, the speed now follows the replacement. A Codex refusal of a model the ChatGPT account can't use ("not supported when using Codex with a ChatGPT account") is now treated as a plan refusal: that account skips the model for a while and the chat shows the plan error. Connecting a Codex account now lists the Opengeni models it offers, and warns when it offers none (`CodexConnectPoll.models`). A new chat the server refuses to start now keeps the reason under the composer until the message, model, reasoning level or speed changes, instead of only a passing toast, and the reason is specific (the model policy, an unavailable model, or a speed the model can't run) rather than "Check your input and try again". Session create refusals keep a typed `details.code` for an unavailable model and are logged with their reason and a message fingerprint instead of "unclassified". A device-code sign-in that has waited a minute now shows "Still waiting?" on every Codex and SuperGrok connect surface, not only onboarding; for ChatGPT it names the "Enable device code sign-in for Codex" setting under Settings → Security and login, which ChatGPT checks on its own page without telling Opengeni. A refused new chat words the refusals a person can hit instead of showing developer text: a model that isn't available to them (including "model is not selectable", now typed `details.code: "model_unavailable"`), and the workspace model policy (new `details.code: "model_policy"` with `reason` "credits", "provider" or "model", from the new `ModelPolicyRefusedError` in `@opengeni/contracts`). A refusal that arrives after the composer changed (more typing, or a voice link that set the model) falls back to the toast, so it is never silent, and a model policy refusal no longer offers a retry that would be refused again: every API route now types it as a nonretryable 422 with `details.code: "model_policy"`, including Send in an open chat.
- Updated dependencies [58b04d1]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/connect@6.8.0

## 6.7.0

### Minor Changes

- cb37e4d: A meeting being recorded shows in the desktop app's menu bar (the tray on Windows and Linux). While one records, the icon becomes a recording badge (a dictation under way still shows its own icon first), and the menu starts with the meeting: whether it records or is paused, for how long, its name (or when it started), and the account it records in when the window shows another. "Open Live Transcript" brings that account up and opens the meeting; "Stop Recording" stops it. Nothing about meetings shows while none records. `DesktopMeetingDetection.setRecording()` takes an optional `DesktopRecordingMeeting` (title, recorded time, paused), and `DesktopMeetingRequest` adds `{ kind: "open" }`, sent only to a page that described its recording. The meeting recorder in `@opengeni/react` describes its recording and opens it on `open`. `MeetingDetection` adds `recording()`, `onRecording()`, `openRecording()` and `stopRecording()`.

### Patch Changes

- c08233e: Background commands that finish while the agent is working now report themselves. Their exit status and the start and end of their output follow the agent's next plain-text tool result (including `apply_patch` edits), and are recorded as read exactly like a terminal `command_read`, so the same result is never delivered again. The agent no longer spends a `command_read` only to learn that a command finished. The `background_command_result` input that wakes a waiting session, or reaches its next turn, now carries the same bounded output, so that turn needs no extra read either. Earlier history never changes, JSON and image tool results are left as they were, and results not delivered during a turn still arrive as ordinary input. The timeline keeps showing each tool's own output. Results only use the room a tool's own output leaves in the model's tool-output budget, and are masked for known secret values. `OPENGENI_EXPERIMENT_CUT_POLLING=false` turns the in-turn delivery off, along with the prompt sentence that tells the agent not to poll.
- 0d04cf4: Error toasts and messages no longer show "API 409:" or a request reference when a request is refused for a reason you can act on (a 4xx); they say only what to do. Unexpected failures (5xx, network, unknown) keep a short message. In the session UI's toasts, inline error text, notices and field errors their reference sits behind a quiet "Copy details" (or Technical details); toasts that call sonner directly still show it inline, as before. Toasts no longer show an error's raw text. Archiving a chat with "Keep this chat active" on now offers one action, "Turn off and archive", which turns the setting off and archives; Undo, or a failed archive, turns it back on.
- cf35731: Only the owner of a personal (Only me) login can approve an action that runs on it. An approval runs on the accounts its message froze, so before this any member, workspace API key or Slack click by someone else could make an action happen as another person. The owner's personal API key and `asUser` tokens count as the owner. Approving such an action as anyone else now answers 403 with `details.code: "APPROVAL_REQUIRES_ACCOUNT_OWNER"` and a message naming who can approve (the SDK adds `isApprovalRequiresAccountOwnerError` and `APPROVAL_REQUIRES_ACCOUNT_OWNER_CODE`); declining stays open to anyone who can control the chat, and actions on workspace logins keep their ordinary rules. A tool review adds the optional `approvedBy` ("you" or "account_owner") and `accountOwnerLabel` fields, and the review card says who can approve, or tells the owner in a shared chat that the decision is theirs. Slack cards for anyone else offer only Decline, and the desktop and mobile apps show or route a refused approval instead of failing.
- Updated dependencies [c08233e]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [4a7da4c]
  - @opengeni/contracts@6.7.0
  - @opengeni/connect@6.7.0

## 6.6.0

### Minor Changes

- 2c76a2a: Each desktop dictation shortcut can pick its own speech-to-text model, such as one for English and another for Norwegian. The client config lists the models a dictation can use (`voiceInput.models`), a dictation recording may name its `providerId` and `model`, and it is then heard by exactly that model with no fallback to another provider. Escape no longer cancels a dictation, on the desktop or in the composer: only the Cancel button and the cancel shortcut do, so a stray Escape never loses speech or is taken from the app being typed in. The dictation window no longer draws a drop shadow around its pill.
- 09bc485: An agent can now finish a goal and answer in one step: `goal_complete` takes an optional `reply`, and once the completion succeeds that reply ends the turn as its final answer, shown exactly as written. A session created through the API with `unattended: true` and a first message now gets a goal to complete that message unless the request names a goal. Like any goal, it makes the run continue when the agent stops without completing or pausing it, within the deployment's continuation and budget limits, so such runs can take more turns than before; pass `goal: null` to create one without a goal, as before. A keyed retry of such an unattended create now returns the original session instead of a conflict. A task that seems infeasible, missing data or a result the agent cannot verify is no longer by itself a reason to pause a goal: the agent tries the plausible alternatives first and, if it still pauses, names them in the rationale. The goal tools' and `wait_for_input`'s descriptions are shorter.

### Patch Changes

- fb49abf: Connecting a built-in integration such as SharePoint, Outlook or OneDrive now finishes as soon as the person signs in: the provider's callback saves the account and adds every reviewed tool in one step, so nobody waits on "Finishing setup…" and closing the dialog, reloading or quitting the desktop app during the hand-back can no longer leave the account connected without tools. The Connect dialog closes itself and the Capabilities page says "SharePoint connected". The callback reads the reviewed tools before its short commit and finishes only what the person who started the setup could have installed themselves, with the same permission and member policy checks.

  If the callback cannot read the reviewed tools in time, the server keeps trying in the background. A setup still left with a saved account and no tools finishes the next time the person opens Capabilities or an in-chat setup card for it is shown, through the new `POST /v1/workspaces/:workspaceId/connect/attempts/finish` (`connectTransport().finishUnfinished`, `finishUnfinishedConnectSetups`); in chat, its tools then join that chat and the agent continues. This covers setups from before this release too, for 7 days after they started and even once their attempt has expired (it then moves from `expired` to `complete`; the transition report carries the previous state). Finishing applies the same rollout, permission and member policy checks as installing by hand, finishes one setup per account at a time, and never finishes a setup that a later setup of the same account replaced, so tools the person removed stay removed. Neither Capabilities nor the chat card waits for it. Closing the Connect dialog after signing in also lets the remaining setup carry on in the background (`continueConnectSetup`); `NativeConnectSetup`'s `onComplete` can therefore fire after `onClose`.

- 3cb05f9: Slack agents are now shown one way everywhere: `@Opengeni Data team`, with the name as the admin wrote it (`+name` still works). In a thread, a bare name switches agents only when it is the whole message or is followed by "," or ":", and a bare name stays in the request. New names need two letters and can't be sentence starters such as "Hi" or "Test"; one-word names get a warning. Chats hand off only when the person asks for the agent by name, and otherwise answer and may show "<Agent> handles questions like this." with an Ask button. Admins can pick an announcement channel for new agents, the intro page shows a live Slack preview, sorts and searches channels, and reports channels where Slack limits posting. Chats started from a Slack mention show the request without the mention of Opengeni, with other people shown by name.
- Updated dependencies [fb49abf]
- Updated dependencies [2c76a2a]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [3cb05f9]
  - @opengeni/connect@6.6.0
  - @opengeni/contracts@6.6.0

## 6.5.1

### Minor Changes

- 7a9c492: Organization Knowledge works in the workspaces its organization picks (every shared workspace or listed ones, plus a switch for members' Personal workspaces), and new personal Knowledge works where it was added, in its owner's Personal workspace and where the owner turns it on. Existing entries keep working everywhere. Adds `getKnowledgeEntryReach` and `updateKnowledgeEntryReach`.
- e4484f1: A member of a shared workspace (`connections:write`) now removes only the plugins, API integration accounts and integration sources they added themselves. Anything an admin, another person or no recorded installer added (every row from before members could add integrations included) is removed only by integration admins (`capabilities:manage`), who still remove anything; a member's other removal is refused with the usual `capabilities:manage` 403, decided inside the removal transaction. The installer is the existing `capability_plugin_installations.installed_by_subject_id` (an update hands it to whoever updated) and `integration_facet_bindings.created_by_subject_id` (adding a removed account or source back hands it to whoever adds it), so there is no migration. `GET …/plugins`, `GET …/integrations` and `GET …/integrations/:capabilityId/instances/:instanceKey/facets` now return `canRemove` for the caller on each plugin, account and configured source (always `false` on an API integration the organization serves here, which its settings manage), and the web app offers Remove from it, including on the plugin page for a member's own plugin when the organization keeps adding plugins for admins. New exports: `canRemoveIntegration` (core) and the `memberRemoval` option on `uninstallPluginPackage`, `uninstallApiIntegration` and `removeIntegrationFacet` (db).
- 7f3d037: A member of a shared workspace (`connections:write`) now removes the custom MCP servers they added themselves, with the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId/installation` (SDK `removeCapabilityInstallation`). It removes the server's installation from the workspace; its catalog entry, connected accounts and any admin tool rules stay, and whoever adds it back becomes its installer. A server an admin or another person turned on, one with no recorded installer (every server from before this change) and one an admin turned off are removed only by integration admins (`capabilities:manage`), who remove any custom server; a member's other removal is refused with the usual `capabilities:manage` 403, decided on the locked row inside the removal transaction. The installer is recorded in the new `capability_installations.installed_by_subject_id` column (migration 1228, nullable, existing rows left empty). `GET …/capabilities` now returns `canRemove` for the caller on each catalog item, and the web app's connector page offers members "Remove from this workspace" from it; admins keep "Turn off for this workspace". Servers a plugin brings are removed with their plugin, a server the organization serves here is turned off here instead (`canRemove: false`, even once turned off), and servers configured in settings are not removable.
- f4f82c0: **My things** lists every one of a person's own logins, model subscriptions and machines in the organization in one place, grouped by kind, each with where it works. Opening one shows the same **Where it works** switches its own page has. It opens from the account menu and from Settings under Your account. Before, a person had to visit each connector, plan and machine to see which workspaces it worked in.

  `GET /v1/workspaces/:workspaceId/own-resources` returns the caller's own logins, then plans, then machines, each with its account or name, provider, reported plan and the same workspace list the reach endpoint returns. Only the caller's own things appear, and only kinds they may list. The SDK adds `listOwnResources`, and `@opengeni/react` adds `MyThings`; `useOwnResourceReach` accepts `initialWorkspaces` so a list can seed each row without reading it again.

- 317fb4d: A chat has one kind of archive. Archive now archives the chat for everyone, the same long-term storage the idle-session archive uses, instead of hiding it from one person's list. It needs session control. The chat leaves every list at once and the notice offers Undo for ten seconds; after that the chat's goals pause, its running work stops, its one-time automations are removed, and it is stored read-only for good. An archived chat stays readable, searchable and linkable, is listed on the Archived page (formerly Read-only chats, whose old path redirects), and offers "Continue in a new chat". Archive is refused with a plain reason while keep-live, a repeating automation or a site sign-in keeps the chat live.

  "Hide for me", Restore and the pause confirmation are gone. `PUT …/sessions/:id/archive` accepts `{ archived: true }`, and `{ archived: false }` only within the Undo window (409 `session_archive_final` after it); `mode`, `confirmPause`, `expectedVersion` and `clientEventId` are accepted and ignored. Refusals are 409 `session_archive_blocked` with `blockers`. `SessionList`'s Archive button (`archive` prop) does the same and shows its own Undo line. Chats people had hidden with the old personal archive are archived for real by the migration, unless something keeps them live; those come back to the list.

- b18bd6c: Organizations can add an API integration once and choose where it works, the same way as an organization connector. An organization owner or admin checks an OpenAPI or GraphQL address, picks how turns sign in to it (each person with their own key or token, one organization key, or none) and which workspaces it reaches. The reviewed definition is stored with it, so every workspace it reaches runs exactly what the admin checked, and a change at the source needs a new check. In those workspaces it works like the workspace's own API integration and is listed under Custom APIs as **From your organization**. A workspace's own setup of the same API wins. A workspace manager turns it off there and back on, and a member adds their own key or token where it asks for one. New: `POST /v1/organizations/:organizationId/connectors/api-integrations/preview` (the SDK's `previewOrganizationApiIntegration`), `apiIntegration` and `apiKey` on `POST /v1/organizations/:organizationId/connectors`, `apiKey` on its `PATCH`, `kind` and `apiIntegration` on each organization connector, and `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/organization` (the SDK's `setOrganizationApiIntegrationHere`) to turn one off or on in a workspace. `ApiIntegrationInstallationSummary.organizationConnector` says when an installation comes from the organization. Migrations `1199_organization_api_integrations.sql` and `1200_validate_organization_connector_kind.sql` add `organization_connectors.kind` and validate its check.
- 83ccc2b: Organization machines and sandbox environments work in the workspaces the organization's owner or an admin picks: every shared workspace or chosen ones, plus a switch for members' Personal workspaces, with the same "Available in" picker as the organization's model keys and connectors. The workspace a machine was connected from, or a sandbox environment was made in, always has it, and existing ones keep working everywhere they did. New `PUT .../machines/:enrollmentId/reach` and `PUT .../rigs/:rigId/reach` routes, `updateMachineReach` and `updateRigReach` in the SDK, and `reach` on organization machines and sandbox environments.

  Fixes organization sandbox environments failing in chats outside the workspace they were made in ("query returned no rows" when a turn started).

  A sandbox environment's page offers changes to an organization sandbox environment only to the organization's owner or an admin, as the API requires. Before, members who manage sandbox environments saw actions there that were then refused.

- da9b7e5: Members of an organization can now see who else is in it, by name. `GET /v1/organizations/:organizationId/member-names` (SDK `listOrganizationMemberNames`) returns `{ available, members }`, where each member has only a membership `id`, a display `name` (or `null`) and `you`. Any active owner, admin or member acting as themselves can call it; outsiders, suspended and offboarded people get `403`. Product users (`external_user:`), services and keys are never listed, and emails, roles, status, invitations, workspace access and usage stay with the owner and admin directory (`/members`), which is unchanged. In the console, a member's People settings page now lists everyone by name with a search. Migration 1211 creates the `list_organization_member_names_v1` database function without granting it to the runtime yet, as the two-release rule requires; until a later migration grants it, the route answers `available: false` and the People page says only owners and admins can see who is in the organization.
- 0f7f559: A person's own (Only me) logins work for their messages where they turned them on. In their Personal workspace every own login works; in a shared workspace a login works once its owner turns it on there. A login starts on in the workspace it was added from, and connecting or reconnecting the same account from another shared workspace turns it on there too. Logins that existed before start on in every shared workspace their owner belongs to, so nothing that worked stops working.

  When a chat asks for a connector whose login the person added in another workspace, the Connect card offers it with one click ("Use it here") instead of a new sign-in. Each own login on a connector's Capabilities page has a "Use for my messages here" switch. In a chat shared with the workspace, the owner sees a one-line note that their logins work for their messages there and that people in the workspace see what the agent does with them, with "Stop using it here"; it never blocks a turn.

  Being turned on is a standing personal-resource grant: user-resource kind `connection` with action `connection.use`, issued with mode `always` and context `workspace_shared` and revoked like any other grant; other modes are refused for logins. `ConnectionMetadata` gains `turnedOnHere` and `turnedOnHereGrantId` on a person's own accounts. Logins that are off in a workspace are not attached to turns there. Personal GitHub keeps its own per-chat repository choice.

- 0f7f559: A turn uses its person's own Codex, Claude or SuperGrok subscription first, where they turned it on. In their Personal workspace it is always on; in any other workspace each person turns their own account on for the messages they send there, in shared and Only me chats alike, and it then pays before the organization's accounts. Other people's turns never use it, and turns without a signed-in person (scheduled and service turns) don't either. An account added from a shared workspace starts turned on there, and each account's page has a "Use for my messages in …" switch per workspace.

  Being turned on is a standing personal-resource grant: user-resource kind `subscription_connection` with action `subscription_connection.use`, issued with mode `always` and context `workspace_shared` in that workspace and revoked like any other grant. Acceptance freezes the account into the turn as consent restricted to that session and connection, and in shared chats the database refuses an automatic binding to a personal account without it. `issueUserResourceGrant` moves to the base and browser clients, beside `listUserResourceAuthorities` and `revokeUserResourceGrant`.

  The per-person personal-fallback opt-in and the organization's "personal fallback allowed" setting are retired: both are still stored and returned, but no longer change which account pays, and the settings page no longer shows them. Existing opt-ins are not converted, because that would widen where an account is used.

- dd7759c: A person's own logins, model subscriptions and machines each show **Where it works**: every workspace the person belongs to in the organization, with a switch for each. It replaces the single "Use for my messages here" switch, so a person can see and change every workspace from one place instead of visiting each. Logins and subscriptions always work in the Personal workspace; a machine can be turned off there too. The machine page shows the list under "Who can use it?".

  `GET /v1/workspaces/:workspaceId/own-resources/reach?resourceKind=&resourceId=` lists the workspaces, Personal first, each with `on`, `alwaysOn` and `canChange`; `PUT` on the same path with `{ resourceKind, resourceId, on }` turns it on or off in that workspace through the existing standing personal-resource grants. `resourceKind` is `connection`, `subscription_connection` or `connected_machine`. Anything that isn't the caller's own answers 404; turning a login or subscription off in the Personal workspace answers 422. The SDK adds `getOwnResourceReach` and `setOwnResourceReach`, and `@opengeni/react` adds `OwnWhereItWorksSection`, `OwnWhereItWorksCard` and `useOwnResourceReach`, plus a `whereItWorks` slot on `MachineDetail`.

- 4682263: Organization settings › Shared says where each organization machine, sandbox environment, Skill and Knowledge works, instead of saying they work in every workspace. Since an organization picks where each works, organization owners and admins now see every organization machine and sandbox environment wherever it works, including ones that don't work in the workspace the page is opened from, each with where it works and a workspace to open it in. The Skills row says how many of the organization's Skills don't work here. Organization owners and admins manage them, and the page now says admins too. Available here and Shared call rigs "Sandbox environment", as the rest of the app does.

  New: `GET /v1/workspaces/:workspaceId/organization-machines` (`enrollments:read`) and `GET /v1/workspaces/:workspaceId/organization-rigs` (`rigs:use`) list every organization machine or sandbox environment wherever it works, for an organization owner or admin, with its reach, and `complete: false` while the server can list only the ones that work in the requested workspace; the SDK's `listOrganizationMachines` and `listOrganizationRigs`. Migration 1224 creates their routine with the runtime grant withheld for one release.

- 52c8c3b: Slack agents: occasional update messages. Opengeni can DM linked people about agents they can use, only when something is new: a welcome after linking, one message about new agents, or one reminder after 60 days without using any. At most once per 30 days, on a weekday at 10:00 in their Slack time zone, with "See all agents" and "Mute updates" buttons. Off by default; an organization admin turns it on or limits announcements to channel posts (`/integrations/slack/agent-updates`) and can send themselves a preview. Adds the contracts and SDK methods `getOpenGeniSlackAgentUpdateSettings`, `setOpenGeniSlackAgentUpdateSettings` and `previewOpenGeniSlackAgentUpdate`.
- abb4af1: Slack agents: named teammates people call through the Opengeni Slack app with `@Opengeni +name`, each with an icon, a description, a fixed workspace, instructions and a shared Memory. Adds the Slack agent contracts and admin API (`/integrations/slack/agents`), SDK client methods, `slackAgentId` on Slack channel routes, the `slack_agent_handoff` and `slack_agent_chats` tools for Slack-started chats, and the "Slack agent" chip. Installations without agents behave exactly as before.
- 0f7f559: A workspace's own Codex, SuperGrok or Claude subscription can now serve other shared workspaces and stays that workspace's. Its workspace's admins can add workspaces they also administer and remove any, from the account's "Where it can be used" page; an admin of a workspace it serves sees it as "Shared by" its workspace and can remove it there (new `DELETE /v1/workspaces/:scopeId/model-connections/:kind/:connectionId/access`). Organization admins can choose any shared workspaces for it and it keeps its owner; choosing every shared workspace, Personal workspaces or people now needs an explicit `moveToOrganization: true`, which the organization page confirms as "Move and save". Account summaries gain `ownerWorkspaceId`.

### Patch Changes

- 033cd63: Organization admins, like the owner, now manage the organization's webhooks and credential provider, and see and revoke everyone's personal API keys and connected agents in their organization, except the owner's: only an owner revokes an owner's keys or disconnects an owner's agents. Listed personal keys carry `canRevoke` and listed connected agents `canDisconnect`, and the Developer and Connected agents pages offer Revoke and Disconnect exactly where they apply. The rule is the organization's owner or an admin signed in as themselves (or a verified agent acting as them with `account:admin` in its access); being an admin of one organization grants nothing in another. Organization settings show the Developer page and its integrations to admins exactly when the server allows them.

  Organization admins also manage the organization's API keys and service accounts at member level: they see all of them, and create, change or revoke only keys that can't manage people, keys or billing and aren't held by an admin service account, and change or delete only member service accounts. Only the owner makes a service account an admin or manages owner-level keys. The Create API key page offers admins Read only and Custom (without administration permissions) and only member service accounts, and hides Revoke and editing where the server would refuse. `@opengeni/db` exports `effectiveKeyPermissions`.

  The Shared overview, the Available here lists and the vault forms now say that organization owners and admins manage what the organization shares.

- de8fc61: Own subscriptions (Claude, Codex/ChatGPT, SuperGrok and any other connected subscription) no longer pay the 5% platform fee; own API keys (provider, gateway or custom endpoint keys) still pay it from paid credit as before. With Stripe billing and subscription plans enabled, using an own subscription needs a paid plan of at least $20 a month (Pro, Max or a custom plan, active or trialing), which then allows unlimited subscription use alongside the plan's normal credits. On the Free plan, without a plan, or on a past-due or canceled plan, an own-subscription call is refused before it runs with `402 subscription_plan_required`, "Upgrade to Pro to use your own subscription." and one Upgrade to Pro action; existing connections stay connected, are not picked as the default model for new chats or scheduled tasks while the plan does not allow them, and work again after upgrading. During a rolling deploy, workers still on the previous release may charge the fee on a subscription turn until they are replaced. Scheduled runs skip the occurrence and goals pause on credits. Internal accounts on legacy billing terms stay exempt. New exports: `ownModelFunding`, `ownSubscriptionPlanAllows`, `planAllowsOwnSubscriptions`, `ownSubscriptionPlanRequired` and `checkOwnSubscriptionPlan` in core, `getOrganizationPlanStanding` in db, and `SUBSCRIPTION_PLAN_REQUIRED_CODE`, `SUBSCRIPTION_PLAN_REQUIRED_MESSAGE`, `OWN_SUBSCRIPTION_MIN_PLAN_PRICE_MICROS` and `planIncludesOwnSubscriptions` in contracts. The web app shows the refusal with one Upgrade to Pro action (React gains the `subscription_upgrade_required` refusal kind and `isUpgradeRefusal`), Pro and higher plan cards say "Your own AI subscriptions, no fee", and the billing page's fee line reads "Platform fee on your own API keys". See `docs/billing-origin.md`.
- 86e35f1: Plan checkout now takes a promo code. The Subscribe dialog has a Promo code field, and `createSubscriptionCheckout` accepts an optional `promotionCode`. A code works only when its Stripe coupon is restricted to that plan's product, so create plan coupons that way; an unrestricted credit coupon is refused instead of buying a plan worth more than it costs. A discount changes the price, not the plan's monthly credit.
- Updated dependencies [f1998df]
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
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/contracts@6.5.0
  - @opengeni/connect@6.5.0

## 6.4.0

### Minor Changes

- 92f419c: The billing page shows plan credit and credits as separate balances and the month's "Platform fee on your own keys" as its own line. A refused own-key call on the Free plan says "Upgrade to Pro to use your own key" with one Upgrade to Pro action; otherwise it says "Add credits to use your own key", and a refused API-origin call says "API usage uses credits, not your plan credit. Add credits to continue.", each with one Add credits action and no model-switch suggestion; a member without billing access is told to ask an organization owner. The credits dialog opened for or beside an own-key refusal offers no coupon, since coupon credit can't pay the own-key fee; a member's refused send says to ask an organization owner too (`useComposer` takes an optional `canBuyCredits`, default true, and returns it so the `Composer` notice uses the same wording). Upgrade to Pro controls report the new `upgrade_plan` analytics action. Remaining "Buy credits" labels now read "Add credits". A chat stopped between model calls names the same fix; the new `creditRefusalFromEvents` reads it from the last turn end. The Plans section states the subscription and API pricing lines. `BillingBalance` in the SDK gains `creditsMicros`, `apiDebtMicros`, `paidPlanCreditMicros`, `paidCreditsMicros`, `byokPlatformFeeMonthMicros` and `byokFeeDebtMicros`.
- bc5c6d5: More connections now know which account they belong to, so you can connect several accounts of the same service and connecting the same one again reuses it.

  - **New identity checks.** Linear (its `get_user` "me" tool), Notion (the token's workspace and user, or `notion-get-self`), Asana (`get_me`) and Stripe (`get_stripe_account_info`) identify the signed-in account, and are labelled with its email, name or workspace. Any other service whose authorization server advertises OpenID Connect (for example PostHog, Zapier, Vercel, Mobbin, PagerDuty and Dropbox) is asked for `openid` and `email` with a nonce, and identified by a verified `id_token` or its userinfo endpoint. These scopes are never added where the server doesn't advertise them. Every check is bounded and never fails the connection.
  - **One account per person for services that can't say.** When a service doesn't tell us which account you signed in with, each person sees at most one connection to it: a second one, a personal one beside a shared one, or a shared one beside your own is refused with "This service doesn't tell us which account you signed in with, so you can connect one account. Disconnect it to use a different one." (`account_limit_one`). Other people's personal connections never block yours. A connection made before its service could be identified must be reconnected once before another is added (`account_reconnect_required`).
  - **Yours and Shared.** Connected accounts are labelled "Yours" or "Shared" (was "Only me" and "This workspace") in account lists, pickers and the composer's Connectors menu, and agents see `<connector> — <account> · Yours` or `· Shared`, so a personal and a shared connection never look the same.
  - **API.** OAuth MCP connections in connection lists include `accountIdentity`: `verified`, `reconnect` or `single`. In `@opengeni/react`, `addAccountLimit` and `ADD_ACCOUNT_LIMIT_COPY` mirror the rule, and the connector page hides Add account with that sentence where the rule applies.

- b4e780e: Meetings from audio recorded elsewhere, such as a phone call recorded with the phone's own record button or a voice memo. Share it to the app, or pick it with the phone Meetings list's new Import a recording button, and it becomes a meeting with a transcript and notes. It is saved on the phone first and uploaded in the background.

  - `useRecorder().importAudio(...)` (React) makes a meeting from a file.
  - `@opengeni/react-native/meetings` adds `useSharedAudioImport`, `sharedAudioRedirect` for expo-router's `+native-intent`, `importAudioFile`, and the config plugin option `audioImport: true`. With that option, iOS accepts audio documents and Android shows the app under "Open with" for audio.
  - `uploadRecordingAudio` reads an M4A file's length and recording date from its header when they aren't given (`audioFileDurationMilliseconds`, `audioFileCreatedAt`), and its recording now ends after the audio's length rather than when the upload started.

- ace882b: Members of a shared workspace (`connections:write`) can now add integrations: install and remove plugins and API integrations, add custom MCP servers, turn on any catalog integration that is not on yet, configure integration sources, finish an agent-prepared MCP key setup, and connect a workspace-owned OAuth MCP account from the chat card. Integration admins (`capabilities:manage`) still own tool approval rules (Allow/Ask/Block), auto-approval (`autoApprovedTools`, an explicit `requireApproval` other than `true`), changing an integration that is already on, and turning one off for everyone. A member's add is create-only, checked inside the install transaction: it never updates a plugin, an API integration instance or its revision, never rebinds or reconnects a shared account, and never rewrites or turns back on a server an admin set up or turned off (a plugin that would is refused with 403; retrying or resuming one's own install still works). Members can remove what an admin added. The organization integration allowlist still applies, and an organization that sets `personalIntegrationSetup: "admins"` keeps turning integrations on for admins; the workspace catalog now returns that setting as `memberIntegrationSetup`, and the web app, chat cards and the agent's setup check offer members only what the API accepts. New exports: `INTEGRATION_SETUP_PERMISSION` and `canAddIntegrations` (contracts), `requireIntegrationSetupAuthorization`, `hasIntegrationSetupPermission` and `hasIntegrationAdminPermission` (core), `MemberIntegrationSetup` (contracts), `canAddWorkspaceIntegrations`, `canManageWorkspaceIntegrations`, `canChangeWorkspaceIntegrations` and `canConnectWorkspaceMcpFromChat` (react), and `CreateCapabilityCatalogItemInput.createOnly`, `InstallApiIntegrationInput.memberCreate` and `IntegrationChangeRequiresAdminError` (db).
- dcb2352: An organization's owners and admins can now choose whether members connect machines of their own. Organization settings → Security & data has a "Members connect their own machines" switch, on by default. Through the API it is `membersConnectOwnMachines` on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, changed by the same owners, admins and administration-capable organization keys as the other privacy choices.

  Off, only the organization's owners and admins connect a new Only me machine, or any machine in a Personal workspace. Workspace permissions don't lift it. Minting a connect command and approving a pairing code answer `403` with a plain sentence; declining a code still works. Shared-workspace and organization machines keep their existing rules, and machines already connected keep working and stay their owners' to change or remove.

  `GET /v1/workspaces/:workspaceId/machines` now reports `canConnectOwnMachine` for a person (omitted for an agent listing its own chat and by older servers), and `useWorkspaceMachines` exposes it. `ConnectMachineDialog` takes a `canConnectOwnMachine` prop: false disables Only me (and This workspace in a Personal workspace), skips the this-computer path, and explains who can connect when nothing is left.

- f3e6835: Documents, spreadsheets and presentations can be Only me, like chats, Sites and files. One made by an agent in an Only me chat, or imported from an Only me file, starts Only me; everything else, including every existing one, stays shared with the workspace. An Only me one opens only for its owner and for agent turns acting for them or running in their own Only me chat; colleagues, workspace administrators, keys and services cannot read, edit, export or open it live, and the artifact library does not list it for them. A file an agent exports from it is Only me for its owner, even from a shared chat. Only the owner changes the audience, from the app: `PUT /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/visibility`, the SDK's `updateEditableArtifactVisibility`, or the document's Artifacts menu. Create and import accept an optional `visibility`; editable artifact responses and catalog items carry `visibility` and `ownedByViewer`. A Site made in an Only me chat by a run without a person, such as a meeting summary, now stays Only me under the chat's owner. Rolling migration `1160_editable_artifact_audience.sql`.
- 0b19c29: A person's Only me meetings and files work where they turn them on: in the workspace that stores them and their Personal workspace, plus the other workspaces they pick (`reachWorkspaceIds`, or `null` for all of them). New ones start in those two; meetings and files from before keep working everywhere they did. Meetings change it with `updateRecording`, files with the new `client.updateFileReach` (`PUT /v1/workspaces/:workspaceId/files/:fileId/reach`). The meeting page offers it as **Available in…** when the host passes `reachWorkspaces`, and a file's page offers it in its audience menu while the file is Only me.
- b098518: Projects can be Only me, like chats. `Channel.visibility` is `workspace` (seen by everyone in the workspace, as every project was before) or `private`: seen only by its owner and agent turns acting for them, holding only that owner's own Only me chats and Sites, with a name that is unique only among their Only me projects. `CreateChannelRequest.visibility` chooses it; omitted, a person's project is shared and an agent's `project_create` follows its chat, Only me when made in an Only me chat. Its owner shares it with `UpdateChannelRequest.visibility: "workspace"`, from a signed-in person only; nothing makes a shared project Only me. Filing another kind of chat or Site in an Only me project is refused with 422, and a chat or Site that later becomes shared leaves it. In the app, New project offers "Who can see it" where Only me chats are allowed, the sidebar marks Only me projects with a lock and offers "Share with workspace…", and choosing an Only me project for a new chat makes that chat Only me. Rolling migration 1161.
- a99a7d6: Organizations can add a connector once and choose where it works. An organization owner or admin adds a catalog connector or a custom remote MCP server with how turns sign in to it (each person with their own account, an organization key, or none) and which workspaces it reaches: every shared workspace or chosen ones, with a separate switch for members' Personal workspaces. In those workspaces it works like an enabled connector of the workspace's own, listed once as **From your organization** (`lifecycle.managedBy: "organization"`, `metadata.organizationConnector`), with the same server ID a workspace setup would give. The workspace's own setup of the same connector, on or off, wins: a workspace manager turns it off there with the ordinary disable action and back on with an empty enable, while a member's personal setup never replaces it. New: `GET`/`POST /v1/organizations/:organizationId/connectors` and `PATCH`/`DELETE .../connectors/:connectorId`, the SDK's `listOrganizationConnectors`, `createOrganizationConnector`, `updateOrganizationConnector` and `deleteOrganizationConnector`, and migration `1175_organization_connectors.sql`. Only signed-in organization owners and admins (and agents acting for one) manage them; organization API keys are refused.
- c2f978b: An organization's credential provider and webhooks can work in chosen shared workspaces only (`allowedWorkspaceIds`), on top of the workspace filter. Existing ones keep working in every shared workspace; a provider PUT or webhook PATCH that leaves the list out keeps it.
- c59d7f8: An organization Skill works in the workspaces its organization picks: every shared workspace or chosen ones, plus a switch for members' Personal workspaces. Existing Skills keep working everywhere. Agents in a workspace it doesn't work in stop seeing it from their next turn; people who can change it still find it there, marked "Not used here". New `PUT /v1/workspaces/:workspaceId/skills/content/:skillId/reach` and SDK `updateSkillReach`; Skill records carry `reach` and `availableHere`.
- 237329e: A person's own connected machine now runs that person's own turns in every workspace where they have it on, in private and shared chats alike, without asking again each chat. A machine is on in the owner's Personal workspace, in the workspace it was connected from (until the owner turns it off there), and in any workspace where the owner allowed it with standing permission. The first use where it is on by default records that standing permission, so the owner can turn it off later. Another person's turns still never run on someone else's personal machine; they keep waiting for the owner, unchanged.

  Allowing your own machine from a chat's machine card, or moving a chat to it, now turns it on in that workspace from then on, and the card says so; in a shared chat it also notes that people in the workspace see what the agent does there. `disallowAgentsOnComputer` in the SDK now turns the computer off in a workspace even where it was on by default. The refusal reason and setup blocker for a personal machine say that its owner has not turned it on in this workspace.

- 0d409a7: Desktop meeting detection can record calls without asking. With the new "Record without asking" switch on (off by default), a call in a call app starts recording by itself, a card in the corner says so with a Stop recording button, and the recording stops when the call ends. A meeting in a browser still asks first. `DesktopMeetingDetectionStatus` gains `autoRecord`, `update` accepts it, and `MeetingWords` gains the optional `recordingStarted`, `callRecording` and `ok`, which fall back to English.
- 1efa378: Organization settings has a Shared page for owners and admins: everything the organization shares with its workspaces and where each works. Models and their payers link to Models; the organization's machines, rigs, Skills and Knowledge are listed as working in every workspace, Personal workspaces included; each organization vault says where it works and opens in a workspace the viewer can reach. New: `GET /v1/workspaces/:workspaceId/organization-vaults` (`account:admin` and `secrets:list`) lists every organization vault wherever it works, with `complete: false` while the server can list only the ones that work in the requested workspace, and the SDK's `listOrganizationVaults`. Migration 1218 creates its routine with the runtime grant withheld for one release. `OrganizationAdminSection` gains `"shared"`.
- af8a173: Webhooks can carry `turn.superseded`, sent when a new message (a Steer) takes over a turn before it finishes. Until now that turn settled without any terminal webhook, so a host listening for `turn.completed`, `turn.failed` and `turn.cancelled` only learned about it by polling. Workspace and organization endpoints can subscribe to it; it carries `initiatingHuman` like the other turn types, and existing registrations are unchanged until they add it. Subscribe to all four turn types to get exactly one terminal webhook for every turn.

### Patch Changes

- a853c7a: Organization admins now manage the organization's Knowledge, documents and their backfills, organization Skills and the preference registry, the company profile and its agent policy, and can list the organization's sessions, as the owner does. Admins can also choose organization documents as the destination for connector syncs (Atlassian, Google Drive, Slack). The rule is "owner or admin of this organization", proven by the signed-in human session; admins don't get `account:admin`, so billing, roles, ownership and deleting the organization stay owner-only, and admin rights in one organization never apply to another. Agent turns started by an admin can propose and confirm company-profile changes (migration 1096). The web app shows these controls to admins exactly when the server allows them. New `@opengeni/core` helpers: `holdsOrganizationAdministration`, `authorizationHoldsOrganizationAdministration` and `requireOrganizationAdministrationStamp`.
- bf3cf84: Live transcripts on a model the deployment pays for now cost credits while credit billing is active: the payer is admitted before the live secret is minted (402 without credits, 403 `policy_blocked` when credits are turned off or the payer can't be identified), and each save charges the track's audio from its charged mark (`recording_tracks.live_charged_milliseconds`, migration 1131) to its streamed total at the model's voice price. The charge's usage receipt is recorded and the mark moved in the save's own transaction, so overlapping saves and retries charge each range once and a failed receipt fails the save for the recorder to retry; the debit follows the commit, and a failed one is applied from its receipt when the meeting is finalized or by the next voice admission. The duration is the recorder's report, recorded with basis `client_reported_duration`. The SDK reports a track's streamed total about every minute while streaming (silence too), on pause and resume, and before asking for another session; a track charged in credits gets no more live sessions once the time between those reports (counted for the track only up to a report of more audio, at most that audio plus a minute and 3 minutes each, so pauses never count) runs more than 10 minutes plus a quarter ahead of what it reported, once 4 sessions went unreported, or after 20 sessions plus one per 5 minutes reported (at most 100), or when the new session's hour would take the person's time no reported audio accounts for (pauses, unreported sessions, and time beyond the audio reported, without the track's minute of slack, so a trickle of audio doesn't cover it) in the last 24 hours in that workspace past 4 hours plus six times the live audio charged in credits (`LIVE_UNBACKED_PER_CHARGED`, so meetings of about 9 minutes or longer never use the day up and free provider time stays at most 4 hours plus six times what was paid), counted only within an hour of each session's start since a provider session runs at most an hour, with each session's whole hour counted up front and swapped at each report for what it actually left unaccounted plus what it could still run (so an abandoned session costs its hour, and one the provider never started gives it back), and stored per person and hour for tracks charged in credits only (`recording_live_unbacked_hours`, migration 1131; every API key of a workspace shares one bound, as keys record no person, while personal keys and delegated sessions count as their person; session requests of one bound, and saves on a session a previous release started, are serialized by an advisory lock, so a burst can't run over it; a session's time stays in the hour it began in, and hour rows are locked oldest first so concurrent requests can't deadlock) (409 `live_grant_limit` / `live_streamed_behind`); an honest recorder isn't refused for silence, long pauses, or quick pause and resume cycles (only a day with more pauses shorter than a session than the bound allows, or many live meetings under about 9 minutes, loses the live preview), the SDK asks for no new live session while paused, and the React Native recorder now reports its pauses, resumes and interruptions to the live transcript. `live.costUsd` stays the list price of everything streamed, and usage allowances that price unbilled use count only audio not charged in credits (`live_charged_cost_usd_micros`, and a same-signature `count_unbilled_model_allowance_debit()`), so charged audio never counts twice, also after a switch to an uncharged model (audio saved through a previous-release pod during the rollout is the exception, documented). Live-transcript refusals have their own wording. A live model with no credit price isn't served then (503 `model_unavailable`, `retryable: false`). The deployment's Azure Speech account without a voice input MAI price (OPENGENI_VOICE_INPUT_MAI_PRICING_JSON) doesn't transcribe meetings while credits are billed: the default and automatic choice move to a model that can run (a priced deployment model, a subscription or the workspace's key), `GET …/recording-models` lists it `available: false` with `unavailableReason: "unpriced"`, and a meeting that names it fails with `model_unavailable`, which the app explains and offers another model for. Credit admission's own policy refusal (credits off, unidentified payer) is now a 403 `policy_blocked` on meeting transcripts too, not a 500. The SDK's live transcriber treats 402, 429 and any `retryable: false` refusal as final instead of reconnecting all meeting, and retries its last save when recording stops. Legacy billing accounts (OPENGENI_BILLING_LEGACY_ACCOUNT_IDS, CloudGeni) keep today's behaviour: no admission, no charge, no price shown on live-only models, and unpriced models still served.
- d55f740: The stopping status clears once the work has stopped. Before, it could stay up until some later queue change, because the refresh for the event that ended it could reuse an older read still in flight. `getQueue` accepts `{ fresh: true }` to start a read no earlier than the call, and `useTurnQueue` uses it for every read that follows an observed change: events, reconnects, workspace control changes, stream opens, retries and failed mutations. In the session chrome the status stays on one line just before Activity, and on a crowded rail its words give way before the other chips do.
- cf9415d: The SDK's scheduled-task types now include the creator lock (`creatorLocked` on tasks and create requests) and the settings of the chats a task starts (`mcpServers`, `memoryScope`, `agentAccess`, `skills`, and `bundledSkillIds` on the agent config input), matching what the API already accepts and returns. `ScheduledTaskSkill` and `ScheduledTaskMcpServer` are exported.
- 4bd54f1: A seat-limit refusal names its one fix. The API's `402 seat_limit_reached` message is "Upgrade to Pro to add more people." or "Upgrade to Max to add more people." (whichever plan has room), or "Talk to us about Enterprise to add more people.", and its details add `seatLimit`, `seatsUsed`, `upgradePlan` and `upgradePlanLabel`. `formatErrorMessage` uses the named plan. The invite page shows it as soon as the plan is full, with one Upgrade button for people who manage billing, and tells everyone else to ask an organization owner. New: `seatUpgradePlan` in `@opengeni/contracts/seat-upgrade`, and `planSeatsFull`, `seatUpgradeFor` and `seatUpgradeFromError` in the React subscription-plan helpers.
- 3b9a997: Add `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` and SDK `removeSessionResources` to remove repositories from a running session and its child sessions, recorded as `session.resources.removed` events. Access through Opengeni-brokered paths and new credential mints ends on the next call: the personal Git broker, the GitHub tools and Git token minting refuse a removed repository, including for running turns, children and goal continuations. Tokens already in a sandbox stay valid until they expire, except that a dedicated token Opengeni's own GitHub App minted is best-effort revoked. The next managed-sandbox turn removes the repository folder and credential binding.

  `Session` gains an optional `removedRepositories` list (migration 1140). A removal lasts until a person attaches the repository again: an agent cannot re-attach it (with a message or a child session, which now returns 403), turns queued earlier leave it out, and child sessions inherit it. Only a person or an API caller can remove repositories. `SessionAuthorizationOperation` gains `"session.resources.write"`; hosts with an exhaustive switch over it must handle the new value.

  In the chat composer, a mounted repository can now be switched off in the repository picker. A confirmation names the repository and warns when its folder has uncommitted or unpushed changes. The SDK `Session` type gains the optional `removedRepositories` field and the `SessionRemovedRepository` type.

- 237329e: A schedule runs as its owner, so its owner's own (personal) Connected Machine can now run it whoever can see it: Workspace schedules included, not only Only me ones. Picking the machine on the schedule is the consent; following a workspace default that is a personal machine is still refused. Each run's chat gets the schedule's audience and a grant for that chat alone, and other people's messages in a shared run chat wait for the owner, as in any chat on a personal machine. Nobody else's schedule can use the machine.

  Create and update no longer refuse a Workspace schedule on the owner's machine, and widening such a schedule to Workspace is allowed. The schedule form offers your own machines whatever the schedule's audience. When a machine becomes someone's Only me machine, that person's schedules on it keep running unchanged; before, their Workspace schedules there became Only me or paused. Everyone else's still pause. The audience preview no longer produces the `make_only_me` action, and `summary.schedulesMadeOnlyMe` is always 0.

- Updated dependencies [1f918a4]
- Updated dependencies [000c023]
- Updated dependencies [bc5c6d5]
- Updated dependencies [06adef4]
- Updated dependencies [ace882b]
- Updated dependencies [dcb2352]
- Updated dependencies [894121c]
- Updated dependencies [f3e6835]
- Updated dependencies [0b19c29]
- Updated dependencies [b098518]
- Updated dependencies [a99a7d6]
- Updated dependencies [c2f978b]
- Updated dependencies [c59d7f8]
- Updated dependencies [237329e]
- Updated dependencies [bf3cf84]
- Updated dependencies [cdb9d27]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [af8a173]
  - @opengeni/contracts@6.4.0
  - @opengeni/connect@6.4.0

## 6.3.1

### Minor Changes

- d5db2de: Products embedding Opengeni can let agents call their users: the backend, acting as the person, states how many of their phones it rings (`setAgentCallHostPhones`, `PUT /v1/workspaces/:ws/agent-call-phones`), and agents count those phones alongside the Opengeni app's. The product rings its own app from the `session.agentCall.ringing` webhook.
- d91058a: Agents can call a person. The new `call_user` tool rings the person's phones with the system's incoming-call screen (CallKit on iOS, through a PushKit VoIP push) when something cannot wait, waits up to 40 seconds while it rings, and returns `answered`, `declined`, `missed` or `cancelled`. Answering opens the chat's voice call, which starts by saying why the agent called. Nothing rings until the person turns on "Let agents call this iPhone" on that phone (native push rule `call`); "Teammates' agents too" (`call_members`) lets agents of other workspace members call them. One call rings a person at a time, a chat calls at most three times an hour, and after a decline it cannot call again for 15 minutes. A missed call leaves a "Missed call" notification. New: `session.agentCall.ringing` and `session.agentCall.settled` events (also subscribable by workspace webhooks, so a product can ring its own app with its own push credentials), `GET /v1/workspaces/:workspaceId/agent-calls/:callId` with `/answer` and `/decline`, the SDK's `getAgentCall`, `answerAgentCall` and `declineAgentCall`, the native push device's `voipToken`, and in `@opengeni/react-native` `useIncomingAgentCalls` and `useNativeVoipToken`.
- d872b12: Feedback reports carry what is needed to debug them, not just a screenshot. A report's `context` can now name the chat in view (`sessionId`) and carry the app's latest API requests (`recentRequests`: method, path without its query, status, duration and the server's correlation id, which finds the request's logs), errors nobody caught and files that failed to load (`recentExceptions`, with stacks), and the steps before it (`breadcrumbs`: screens opened, the app hidden or shown, the network lost or back). The web and desktop console and the phone app record these in memory and send them only with a report; the forms say what is sent. The server also stores, with each report and never shown to clients, its own version and deployment revision and, when the author can read the chat in view, that chat's status, last event sequence and latest turn (status, model, reasoning effort and times) in the new `feedback_submissions.diagnostics` column. `OPENGENI_CORRELATION_HEADER` is exported from `@opengeni/sdk/browser`. The phone app resends a report without the new fields when a server older than the app refuses them.
- d010825: In the macOS app, the sidebar toggle and a chat's header now sit on the same line as the traffic lights, also with desktop apps from before the new top bar (0.1.33 and older), whose traffic lights sit lower, and when the page is zoomed. At a large zoom, where they don't fit above and below that line, they start at the top of the window instead of being cut off. The desktop bridge adds `windowBarHeight` and `zoomFactor()`.
- c35704f: Meetings name themselves. Nobody has to type a name: a meeting started without one is named after the event on its owner's connected Google or Outlook calendar at the time it started, or else, once its notes are written, from what was said (the built-in summary passes a short name to `meeting_notes_save` as the new `title`). A name someone types, at start or by renaming, always wins and is never replaced. Recordings carry `titleSource` (`person`, `calendar`, `conversation`, `app` or `default`; migration 1132 adds it, and existing recordings are `person`), and create requests may pass `titleSource: "app"` for a title the app only guessed, such as the desktop app's "Zoom meeting". The web and phone recorders no longer send a made-up date name, the recorder shows the calendar name once the server has it (`serverTitle` in the upload status), and the meeting page shows the new name when the notes arrive. Private, declined, cancelled and all-day events are never used, and the calendar lookup never holds up capture.
- f4ad926: New organizations start with "Switch models when subscriptions run out" on: when a chat's subscriptions run out, it continues on a subscription model of the same tier from another provider instead of waiting, and never falls back to Opengeni credits. Existing organizations keep their stored value. Rolling migration 1144 changes only the value the new-organization seed writes. Switching still takes effect only where the deployment turns it on (`OPENGENI_SUBSCRIPTION_CROSS_PROVIDER_FAILOVER_ENABLED`, off by default). Organization and workspace model-account settings now report `crossProviderFailoverAvailable`, and the settings pages hide the switch and its fallback order while the deployment doesn't switch models, instead of showing a setting that does nothing.
- a550481: An organization can now limit what each person spends from its credits in their own Personal workspace each month. Organization settings → Billing has a "Personal workspaces" section with a monthly limit per person, off by default. Through the API it is `personalWorkspaceMonthlyCredits` (USD micros, `null` for no limit) on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, next to the existing Personal workspaces switch, and the same owners, admins and administration-capable organization keys change it. Agents can't, even with full access, as with workspace budgets. Setting a limit needs `OPENGENI_USAGE_ALLOWANCES_ENABLED`; removing one doesn't.

  The limit acts as the monthly budget of every Personal workspace that has no budget of its own: usage reads report it with `resetsAt` at the next calendar month (UTC), and work stops with the usual `allowance_exhausted` refusal once it is spent. It counts the month's spending so far, including before it was set. Work paid by the person's own model plans or keys spends no credits and never counts. The person sees the limit on their Usage page.

- 1afdda0: An organization's Allowed models list is now a ceiling for every workspace in it. A workspace's own list only narrows it: a model runs only when both lists allow its provider and both allow the model, so a workspace that allows every model allows exactly what its organization allows, and listing a model the organization doesn't allow never lets it run. Before, a workspace's own list replaced the organization's. The combined policy applies at the API edges, the omitted-model default, goal admission, subscription placement and failover, and the worker's model gate. The workspace model catalog adds `organizationAllowed` (false when the organization's list rules a model out, omitted when it allows every model), and the Allowed models form shows those models locked. `GET /v1/workspaces/:workspaceId/model-policy` still returns the workspace's own lists as saved, next to the `organization` lists.

### Patch Changes

- 32bc3e9: App use is paid from monthly plan credit; API use (organization and personal API keys, products on the SDK, outside agents over MCP) is paid from credits only. Each turn freezes its funding origin, sub-agents and tools inherit their chat's, and API work with no credits is refused with `402 api_credits_required` and an Add credits action (`1128_billing_usage_origin`, rolling; it adds `billing_origin` to the scheduled-task execution exclusion lists in place, keeping 1115's `creator_locked`). See `docs/billing-origin.md`. A schedule an API caller edits or runs by hand, or an automation an API caller's test event or replay fires, is API use from then on, and so is an automation fired by a webhook whose signing secret or custom format an API caller set or received (`event_sources.secret_billing_origin`), and so is an automation fired by a workspace MCP source an API caller pointed at a server's URL. The agent tools that create and change webhook sources mark them the same way for an outside agent or an agent in an API chat. A custom webhook format can no longer read its event type or ids from the header its signature is in, so a shared token is never stored in events or the delivery log; one stored before reads that header as absent. Intake also drops any header that contains the source's secret and replaces copies of it in the kept body with `[secret]`, so a `url_token` secret echoed by the app or a proxy is never kept. The web app shows an API turn refused for lack of credits as a credit stop. Paid tools in the app are paid from plan credit too, the Free plan's included. Internal accounts (CloudGeni's host account and our own team's organizations) keep today's billing through `OPENGENI_BILLING_LEGACY_ACCOUNT_IDS` (listed by default). The SDK keeps the `add_credits` and `upgrade_plan` refusal actions and names the fix in its messages.
- c0b945b: A signed-in teammate without `enrollments:manage` who mints a Connected Machine connect command without a `scope` now gets an Only me (`user`) command instead of a refusal. Machine managers, keys and services keep the original workspace default.
- d0295f8: People who can start chats in a shared workspace (`sessions:create`) can now read its budget configuration: `GET /v1/workspaces/:workspaceId/allowance` and `/allowance/state` (`getWorkspaceAllowance`, `getWorkspaceAllowanceState`), alongside the remaining amount `/usage/me` already showed them. They still can't read other members' usage or change budgets or member limits, and agents, services, session-bound tokens and anyone using Opengeni through another product (a product's user in an embedded chat or Site, or asUser through an organization key) stay refused. The app action catalog lists these reads under `sessions:create`.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [923c161]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [c35704f]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [a550481]
- Updated dependencies [af8fb16]
- Updated dependencies [139a2be]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/connect@6.3.0

## 6.2.1

### Minor Changes

- cbfd911: Insights can show the last hour, the last 3 hours and the last 24 hours, and a custom range now takes a start and end time to the minute. Usage requests accept `range` values `1h`, `3h` and `24h`, and custom `from`/`to` as UTC instants (`YYYY-MM-DDTHH:MMZ`, end exclusive) as well as UTC days (end inclusive). Buckets follow the window length: 5 minutes up to 3 hours, hourly up to 2 days, then daily, so `bucket` can now be `five_minutes`. The prior window is always the same length immediately before. Usage responses list `availableRanges`, the ranges that server serves.
- 7c94b6e: Find in a chat (Cmd/Ctrl+F) now covers the whole chat and starts at the newest match. It counts matches in the background, so the bar reads "3 / 120" instead of "1 / 50+"; in a chat with thousands of matches it shows how many it has found so far. Previous from the first match goes to the newest, Next from the newest goes straight to the first, and Enter, Shift+Enter, the arrows and Cmd/Ctrl+G all step through matches. Closing and reopening the bar starts again at the newest match. Session message search accepts `order: "newest"` to walk messages newest first; the default stays `oldest`, and `groupBy: "session"` only supports `oldest`.

### Patch Changes

- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/connect@6.2.0

## 6.1.1

### Minor Changes

- 0422c7b: Connecting Gmail now asks Google only to read mail. When an agent later needs to draft, send or organize mail, the chat shows "Give Gmail more access" with an Allow button, which reconnects the same account and asks only for the missing permission; everything already allowed stays. Once the account holds that access, the agent carries on by itself, the same way it does after a first connection. Every Gmail tool stays in the agent's tool list; a tool the account cannot use yet stops before anything runs and before any approval card. Accounts connected earlier keep their access.

  Connect begin requests accept an optional `requestedScopes` list for a reconnect (`reconnectAccountId` is required with it), and OAuth provider profiles can declare `incrementalScopes` that are asked for only when requested or already granted. The connection token resolver now returns `grantedScopes` for every OAuth credential. The capability continuation request also accepts `{ connectionId }`: after a reconnect from an account's own card, the chat continues once that account is active and holds the scopes the card asked for.

- 6573dc7: The system instructions and tool list follow how a chat started and never change mid-chat, so earlier requests stay cacheable. A chat that a scheduled task or event trigger starts unattended is told so from its first turn, like a session created with `unattended: true`. When the switch, or a person writing in an automation's chat, makes a turn's attendance differ from how the chat started, that turn's input carries a short note saying so (the unattended guidance, or that a person is now present and can answer). In a chat switched to unattended after it started, a question or hand-off to a person returns at once with a result saying no one will answer.

  Unattended sessions no longer wait on a person anywhere. A call that needs someone's approval under the workspace's tool permissions is refused at once with an error result saying nobody can approve it in an unattended session, in model tool calls and in Codemode, so the agent works around it and lists it as a step left for a person. Nothing is approved and no approval request is opened; permissions stay exactly as configured. Chats that scheduled tasks and event triggers start are unattended by default; a task chooses with `agentConfig.unattended`, and a task that sets `approvalTimeoutSeconds` without it stays attended. A new **Work without me** switch in a chat's Agent tab turns unattended mode on or off from the next turn, through `PUT /v1/workspaces/:workspaceId/sessions/:id/unattended` (SDK `updateSessionUnattended`); session reads include `unattended`. Explicit choices (the switch, the create option, a task's `agentConfig.unattended`) stay; only the automatic default of a scheduled or event-triggered chat ends when a person writes in it from the web app, Slack or a voice call. Interactive sessions are unchanged.

- 9cf4bc0: Sessions can be created unattended. `unattended: true` on session create says no person will see or answer questions until the task ends, as in an API automation or another headless run. Until now the agent could not tell, so it ended such runs with a question nobody would read. An unattended session's instructions say a question ends the work unanswered: settle open choices with the most conventional option, finish the reversible work inside the workspace, never take or stand in for a step only a person can take, leave that and anything destructive, external or unauthorised undone, and end with the result, the assumptions made and the steps left for a person. Tools that wait for a person (`request_human_input`, `interaction_request_human`) are not offered. The setting is frozen at create under a reserved metadata key that caller metadata never sets, is not inherited by child sessions, a fork reads as attended, and a keyed retry that changes it conflicts. Interactive sessions are unchanged byte for byte.

### Patch Changes

- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/connect@6.1.0

## 6.0.2

### Major Changes

- accee33: Removed the deprecated surfaces that nothing uses any more:

  - The first automation API (`/v1/workspaces/:workspaceId/automations/*`, `POST /v1/webhooks/automations/:endpointId`, `@opengeni/sdk/automations` and the `automationRunWorkflow`) and PR Review built on it (`/v1/workspaces/:workspaceId/pr-review/*`, the Opengeni Lens GitHub App connect flow, `@opengeni/sdk/pr-review` and the `OPENGENI_PR_REVIEW_GITHUB_*` settings). Automations are scheduled tasks with event triggers; pull-request review is one of their templates.
  - Resumable transcription recordings (`/v1/workspaces/:workspaceId/transcription-recordings/*` and their SDK methods). Recordings and the live transcription stream replace them.
  - The retired Knowledge search routes that only answered `410 gone`, and the "retired action" entries of the app action catalog.
  - The deprecation-notice machinery: the API no longer sends `Deprecation`/`Sunset` headers and the SDK no longer has the `onDeprecation` option or `parseDeprecationNotice`.
  - The response-header compatibility for SDKs up to 7.x: responses always carry `x-opengeni-api-contract`.

- 399757b: Removed the retired Variable Set and environment fields. Vaults replaced Variable Sets in SDK 2.0.0, and nothing has used these fields since:

  - Sessions, session create and fork requests, new-session drafts and scheduled tasks no longer carry `variableSetId`, `variableSetIds` or `environmentId`.
  - Rig versions and rig create or edit requests no longer carry `defaultVariableSetIds`.
  - Incident telemetry data routes name their vault and secrets directly (`{ kind: "vault", vaultName, secretNames }`), and the preflight reports `requiredVaultNames` and `requiredSecretNames`.
  - The retired `variable-sets:*` and `environments:*` permissions in workspace roles, memberships, API keys and Slack access requests are rewritten to the matching `secrets:*` permissions.

### Minor Changes

- 44ba53b: Bots, finished. Bot templates now have a visibility: `workspace` (everyone who can open the workspace) or `private` (only the person who saved it). The template dialog has a "Who can use it" choice and private templates show an "Only me" chip. When an agent in an Only me chat saves itself with `bot_template_save`, the template is private; a run with no person behind it cannot save from an Only me chat. A `sourceSessionId` sent to `POST /bot-templates` must be a chat in the same workspace that the caller can open.

  Marketplace plugins are listed in the integration catalogue (`kind: "plugin"`), so an agent can find one with `capability_catalog_search` and offer it through the same in-chat card it uses for connectors. The card shows the agent's reason, who made the plugin and what it adds, and the person reviews and installs it from there. Someone without permission to manage the workspace's plugins sees that a workspace admin has to install it, and the agent is told the same. `PluginDetails` takes `showIdentity={false}` for hosts that already show the plugin's name and logo.

  In Slack, a bot chat with an avatar can post its replies under its own name and avatar. This uses the optional `chat:write.customize` scope, so a Slack admin must reinstall the app to grant it; without it, posts stay under the app's name. The avatar image comes from a new signed public route, `GET /v1/public/session-avatars/{token}.png`. The API image now includes an emoji font so emoji avatars render in that image.

- f385091: A person can share a chat with a read-only link. The link opens a snapshot of the conversation exactly as the chat shows it (each person's messages under the name the chat shows for them, never an email, and the replies; queued messages that were deleted, edited or cancelled before they ran, images and links to the chat's own files left out) without signing in, and only while the person who shared it can still read the chat. The share page loads no third-party analytics that record its address and is never indexed. The person who started the chat creates, refreshes or stops it from the chat's Share… menu item or by asking the agent, which runs `createSessionShareLink` after one confirmation; `listSessionShareLinks` lists their links. `OPENGENI_PRIVACY_CHAT_SHARE_LINKS_ALLOWED=false` turns links off and stops existing ones opening. Member changes on a personal workspace now say that personal workspaces are private to their owner and point to a share link when that person can create one, instead of "missing permission: members:manage".
- aa6b340: When the agent changes a chat's model (for example with `session_set_model`), the composer now shows the new model and the person's next message runs on it, instead of silently switching the chat back to the model the composer had loaded. A composer draft either holds the person's own pick or follows the chat's settings: `ComposerDraft.policyFollowsSession` says which, and while it is true the draft's `model`, `reasoningEffort` and `latencyMode` are the chat's current ones. `saveComposerDraft` and `submitComposerDraft` take those three fields together or not at all; without them the draft follows the chat and the message runs on its current settings. Picking a model, effort or speed in the composer still makes it the chat's setting when the message is sent, after which the composer follows the chat again. Composers on web, phone and embeds (`useComposer`) refresh on `session.model_settings.updated`, and `useComposer` exposes `sendPolicy`: the person's pick, or null while following. Clients that always send a model keep today's behaviour.
- f2e1953: Turning on computer use in the desktop app no longer spins forever. When it is on but still not usable after a minute, the switch stops saying "Turning on…" and says why in one line: the server isn't accepting the computer's sign-in, the server can't see it yet, the agent isn't starting, another copy of the agent is in the way, or moving the agent into the app is taking too long, with the agent's own words below when it gave some, and **Try again**. Try again restarts an agent that is already running (its service, or the app's helper), so it signs in and connects right away instead of after its backoff. An agent that has stopped retrying because the server needs it connected again is a problem at once, and turning it on reconnects it. The app's own agent is no longer shown as on, and the menu bar no longer calls the computer available, while the server refuses its sign-in; a connection the agent stopped retrying is enrolled afresh on turning on, even while the server still lists it. `parseConnections` reads each connection's `authentication` state from `opengeni-agent connections`; `ThisComputerStatus` gains `waitingOn` and `waitingDetail`, and `ThisComputerErrorCode` gains `reconnect_required`; `useThisComputer` gains `stalled` and a `turnOnLimitMs` option; `@opengeni/react/this-computer` exports `computerUseStalledText`; `ComputerUseProblem` gains `stalled`.
- 12b773f: Add credential profiles: an opt-in mapping from environment variable names to
  secret references that Opengeni resolves for every command an agent runs and
  adds to that command's environment, on Connected Machines and managed sandboxes
  alike. Profiles are set for the workspace or for a chat (inherited by the chats
  it starts) through `/v1/workspaces/:workspaceId/credential-profile`,
  `/v1/workspaces/:workspaceId/sessions/:sessionId/credential-profile` and the
  `secret_profile_get` / `secret_profile_set` agent tools. An optional git helper
  lets git use `GH_TOKEN` for github.com over HTTPS without files or global config.
- 1271da5: Cancel throws a dictation away. Cancel, Escape and the phone's cancel now delete the dictation under way, while it records or while it is being transcribed, so no composer offers it again. Before, speech longer than a few seconds was kept and the composer offered it later. A dictation an earlier page left only stops being retried when cancelled, and dictations that fail are still kept and offered as before.

  The desktop app keeps a cancelled dictation's speech in Recent dictations, marked "Cancelled, not transcribed", to play or transcribe again there; the retry shortcut transcribes it and types it. `useVoiceInput` gives `onAudio` the cancelled copy with `cancelled: true`, the `cancelled` desktop dictation report carries its `audio`, and history entries have `cancelled: true` until they are transcribed again.

  `useVoiceInput` has a new `setAside()` for interruptions other than the person's Cancel, such as live voice taking over or another chat opening: capture stops and the speech stays saved to insert later, as `cancel()` did before. The composer's cancel button reads "Discard dictation".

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
- dfc7190: Show EU-only inference in the app. Organization settings > Security & data has
  an EU-only inference switch: members see it, owners and admins turn it on, and
  turning it off is offered only when the API answers `canTurnOff`, after a
  confirmation; without a recent sign-in it offers "Sign in again" first. In an
  EU-only workspace, models and features the server switched
  off (reason `region_restricted`) show "Not supported in EU" and can't be chosen
  or turned on. The app reads this for the open workspace and again after a workspace switch
  or a change to the setting. New SDK methods `getOrganizationInferenceResidency` and
  `updateOrganizationInferenceResidency`, `ClientConfig.inferenceFeatures` and
  `ClientModel.availability` types, and `@opengeni/react` helpers
  `isRegionRestricted`, `regionRestrictedText` and `inferenceFeatureRestriction`.
  The curated Opper model is labelled "Claude Opus 5.5": EU status comes from
  residency records, never a name.
- 09972b5: One mechanism reads every app's webhooks. Linear and Sentry are now presets of the custom webhook, like Tailscale, and their own adapters are gone: `WEBHOOK_FORMAT_PRESETS` has `linear`, `sentry` and `tailscale`, and sources stored with the `linear` or `sentry` adapter read as `custom` with that preset (`currentWebhookAdapter`, `webhookPresetOf`). Creating one with the older adapter still works and stores it as `custom`. A format can now say more:

  - `signedContent` on `hmac_sha256` for apps that sign more than the body, such as `v0:{header:X-Request-Timestamp}:{body}`.
  - An `ed25519` scheme, whose secret is the app's public key.
  - A `url_token` scheme for apps that can't sign: the secret is part of the address, at least 24 URL-safe characters.
  - `freshness`, which refuses deliveries whose send time is too old.
  - A `type` joined from `parts`, lists of fallback paths for the text fields, and `actorKind` to tell people from bots.

  Agents with `scheduled_tasks:manage` can add webhook sources themselves. `event_sources_create_webhook` takes a preset or a format and a signing secret, which can be a secret reference, and returns the address to give the app. `event_sources_update` and `event_sources_delete` change and remove sources. For a webhook source, `event_sources_list` with its `sourceId` now shows its format and last five deliveries. The event-triggers Skill explains how to write a format from an app's webhook docs.

  A secret reference in those tools' `signingSecret` resolves to its value, and only there: the source keeps the secret encrypted, and a name or format next to it stays reference text. A reference that could not resolve is refused rather than stored.

- cebc433: Question cards offer "Let the agent decide". On every ordinary question (never a secret, a Skill review or a secret approval; tool approvals stay human-only) one secondary action replaces Skip and settles the request as `{ outcome: "skipped", agentDecides: true }`, accepted even when the request does not allow an ordinary skip. The agent's tool result carries a note to make its own best choice and say in one sentence what it chose, and the settled card reads "You let the agent decide". On a sub-session's question shown in a parent chat, the action instead sends the parent's own agent a message naming the exact request; the card says "Your agent is deciding" and stays answerable, and the message shows what the agent decided once the sub-session's request settles. `HumanInputForm` takes `onLetAgentDecide` and `agentDeciding`, `HumanInputSurface` forwards them, and `humanInputAgentMayDecide` tells which requests qualify.

  A sub-session's blocking question now also wakes a parent whose goal is completed (the goal is not reopened), so the parent agent can answer it before the person has to. Before, such a parent kept the notice unread and the person was the only one asked. Agents are told to answer a child's question from their task context before the person has to, and to do the agent work it asks for (such as starting a reviewer) and then answer. The `request_human_input` description tells a sub-session to message its parent agent, rather than ask the person, when what it needs is agent work.

- 449bcae: An MCP server can now ask the person a question in the middle of a tool call (MCP form elicitation, revision 2026-07-28, multi round-trip): a confirmation or a form to fill in. Model calls to third-party MCP servers declare that they can answer forms (form mode only; URL mode is not offered, and a server that asks for a page anyway ends the call with an error result). When the server answers `input_required`, the call pauses as an approval of the same call, the person answers in the approval card (possibly hours later, including in unattended runs), and the call is retried with the answer and the server's byte-exact `requestState`. Declining is sent to the server too (`action: "decline"`), so it can release what it was holding and finish the call its own way; the model then sees the server's result followed by a short note that the person declined. The model never sees the question or the answers. `session.requiresAction` approvals carry a new `elicitation` field (`{ server, round, requests }`); `user.approvalDecision` takes `content` and `elicitationRound`. Approving an approval with `elicitation` requires `elicitationRound` to be the current question's round, and the API checks `content` against the server's form (422 with the reason otherwise), so a stale card or a surface that never showed the question cannot answer a newer one. The question shows on every approval surface: the session card (web and native), the inbox (the question as the title; Allow for a short confirmation, Answer for a form), phone push ("<server> asks: …", opening the app, with no lock-screen actions) and private Slack cards (Allow for a confirmation, a link to answer a form in Opengeni). Connector action records gain `input_round`, so a tool with an Ask policy or saved rule can be asked more than once and answered in a later worker attempt. New exports: the `McpElicitation*` schemas, `MCP_ELICITATION_MAX_ROUNDS` and helpers in `@opengeni/contracts` (also at `@opengeni/contracts/mcp-elicitation`), and their types including `McpElicitationAnswer` in `@opengeni/sdk`; `InboxItem.serverQuestion` (`{ server, kind, round }`); `sendApprovalDecision` accepts `content` and `elicitationRound`; React `ApprovalSurface` renders the question and passes `{ content, elicitationRound }` to `onApprove` as its second argument, and `McpElicitationRequest` is exported from `@opengeni/react/session-ui`; React Native `ApprovalStrip`'s `onDecide` receives the same answer as its third argument; `@opengeni/testing/mcp-elicitation-server` is a fake server for client tests. See `docs/mcp-elicitation.md`.
- c6ba725: Meetings no longer stay stuck. Finishing a recording that can't be paid for ends capture and fails its transcript with the reason, or, when nobody picked a model, transcribes it with one that needs no credits; a transcript that runs past its time budget (half an hour plus three times the audio, at most twelve hours) fails as `timed_out`. The meeting page names the fix for a refused transcript (transcribe with a model that needs no credits, add credits, or connect a model) and offers Transcribe again; says when this device is still uploading a meeting's audio, with Try again after a failure (`RecordingUploader.retry`, `useRecorder().retryUpload`); and no longer promises "a minute or two" for long meetings. A signed-in person's own Only me meetings now appear in the normal Meetings list of every workspace of their organization they belong to, their Personal workspace included, labelled with the workspace that stores them (`Recording.sourceWorkspace`), and open in place there for them and their agents when the request has the same access in the storing workspace; shared meetings, other people's and an app's own users' meetings stay in their workspace, and nothing crosses organizations.
- a02dca4: Record where each agent-session model call that writes a model-call fact
  (turns, compaction and session titles) was processed. Each fact and its durable
  `agent.model.usage` event carry the serving route's residency claim
  (geography, deployment type and regions, never evidence), facts rebuilt from
  usage events keep it, and Insights calls expose each call's
  `processingGeography` (undefined from servers older than this release). Calls
  recorded before this change read as null; a new call whose route is not known
  is recorded as unknown, and a stored eu claim that breaks the eu rules reads as
  unknown.
- 6c5a6b5: Projects get a profile like a chat's: a description and an avatar (an emoji, icon or letters on a colour, or a workspace image). The avatar replaces the folder icon in the sidebar, the new-chat project picker and the Move to project lists, and pointing at a project shows its description. **Edit project…** in the project's menu replaces **Rename project** and opens the same dialog as a chat's **Edit profile…**. `Channel` gains `avatar`, `POST`/`PATCH /v1/workspaces/:workspaceId/channels` accept it, and agents set it with `project_create` and `project_update`. Changing it needs the same permission as a rename, and an image avatar must be shared with the workspace.
- ce001ee: Agents can mark one option of a question as recommended, ask a yes/no question whose two buttons use their own words (`confirm: true` with two options, the action first), and attach a short preview to each option, such as the exact text a choice would send. The web and phone question cards show a "Recommended" badge, the two decision buttons and the previews.
- 71bcf11: A saved message that was sent for one of the person's machines no longer leaves the chat at a dead end after the chat moves to another of their machines. The chat now names the machine the message was sent for, offers "Run it on …" (move back, then one recheck), and explains how to send it again on the current machine instead of offering a recheck that can't pass. `SessionMachineAccess` gains `queuedTurnNotApprovedHere` and `queuedTurnApprovedMachines` (machine names only for the message's sender), and `@opengeni/react/session` exports the shared model. The generic "not approved for this chat" wording no longer tells the owner to ask the owner.
- a744c56: Bots. Any chat can now have a one-line description and an avatar (an emoji, an icon, letters, or an image from the workspace) next to its title, which is its name. People set them from the chat header and the sidebar menu; the agent sets them with `set_session_title` and `set_other_session_title`. They are display-only and never sent to the model. `PATCH /sessions/{id}` accepts `description` and `avatar`, and `createSession` accepts `profile`.

  Bot templates (`/bot-templates`) hold a name, description, avatar and setup instructions. Starting a bot from one opens a kept-live chat with the instructions as its first message, and the agent sets itself up from there. The agent can save itself as a template with the new `bot_template_save` tool, and templates export and import as `opengeni.bot-template` files. See `docs/bots.md`.

- a895f0b: The session list can select known sessions by id: pass `sessionIds` (up to 200) to `listSessionPage` or `listSessionSummaryPage`. It narrows what the caller can already see and never widens it; search and the other filters still apply. Summary rows now also include `activeTurnId` and `latestTurn` (id, status, start and finish time), so a host can show a chat's state without reading its events.
- ad1dc82: The session proxy's `resolve` can return `membership: { permissions }`. Every forwarded request then runs as `asUser(user, { source, membership })`, so the user's grant in the workspace matches the stated permissions, as with a server-side `asUser` client. Without it, the stored grant applies as before.
- 670913f: Sites can have several pages and use links with query parameters. `site.location` gives a Site its own address (`path`, `search`, `hash`, `href` and parsed `params`), `site.navigate(to, { replace })` moves between the Site's own pages without reloading, and `site.onLocationChange` hears Back, Forward and links. On a published Site this is the real address, kept through sign-in including its `#hash`; in the console it is kept in the Site page's `?page=` parameter. Ordinary links to the Site's own pages now move the Site instead of failing inside its frame (`createOpenGeniSiteClient({ links: false })` opts out). Older hosts report no location.

  Site SQL binds two more verified viewer values: `:viewer_access` (`member`, `invited`, `user` or `guest`) and `:viewer_email` (the verified email in lowercase, or NULL). `:viewer_kind` is unchanged.

- 3aaf6ed: Site rows in sidebar projects move like chat rows. Their menu has the same "Move to project" list (Default takes the Site out of every project), and a Site row can be dragged onto a project. The move is shared, like a chat's project: the Site and its conversations in that project go to the new one, and the Site stays published and in Artifacts. New `PUT /v1/workspaces/:workspaceId/published-artifacts/:artifactId/channel` (`updateSiteProject` in the SDK) needs `sessions:control` and control of every conversation that moves.
- 77f483f: Sites can now run tools that need approval. When a Site you view in Opengeni calls one, for example Gmail "Send message", Opengeni asks you around the Site: what will happen, from which of your accounts and to whom, with Send and Cancel, plus "Always allow for this Site". The call always uses your own account. `createSiteToolBridge` accepts `confirmToolCall` and `connectForToolCall` for hosts that show this confirmation.
- a1e75dc: An organization key acting as an external user can now state that user's workspace membership on each request: `asUser(id, { source, membership: { permissions } })`, or `membership` in the `x-opengeni-external-actor` value. Opengeni makes the stored grant in the request's shared workspace exactly those permissions before authorizing the request. It creates a missing member, writes only when the grant differs, and applies the external-members ceiling and last-administrator rules with their errors. Removing the member wins over requests already in flight. Without `membership`, the stored grant applies as before.

### Patch Changes

- 7a5395e: Workspace instructions can now be cleared. Saving empty text in Knowledge > Instructions (or creating and activating an instruction policy draft with empty content through the API or SDK) clears the policy: agents get no workspace instructions, the earlier versions stay in History, and any of them can be restored. Clearing also removes an instruction override saved in earlier workspace settings, so nothing applies again by surprise.
- 0ba40f0: On macOS, typing into a browser's address bar in the background and pressing Enter now loads the page. The text used to be written through accessibility, which the address bar shows but never takes, so Enter loaded nothing while the batch reported success; it is now typed with keystrokes the browser does take. A `computer_act` batch whose raw input (a key press, or a press the driver could only send) went unconfirmed and that changed no element now says it may not have taken effect, as a single action does. Computer sessions report `targetFocus`, whether a focus action can bring a window forward, and `computer_open` lists "window focus" under what is not available where it cannot (CUA on Windows and Linux).

  Pins CUA 944b1b7f (cu-browser-field-keys merged with cu-popup-options).

- 37538aa: Meetings get their notes written automatically. When a meeting's transcript is ready, Opengeni starts one chat for the meeting's owner (Only me for an Only me meeting, a workspace chat for a shared one) that writes the notes: an overview, topics, decisions and action items, with speakers and people linked as `speaker:` and `person:` mentions. The chat can only read that one meeting and save its notes, and nobody can widen it later. It runs on the workspace's shared Codex or Claude subscription accounts like other background work, and doesn't start when no subscription account can serve it, so it never spends credits or an API key. It never writes over saved notes and steps aside when the owner has their own automation for ready transcripts. Admins can turn it off with "Write notes after each meeting" in the meeting settings (`settings.recordings.autoSummary: false`). `meeting_read` now gives each speaker's label, and the "Meeting notes" template asks for the same format.
- 5a3ed41: Each person can now choose their own default machine in a shared workspace ("Your default machine" in workspace settings). The chats they start begin there, ahead of the workspace default, and any active machine they can use qualifies, including their own Only me machine. Nobody else sees the choice. Automations and agent-created chats keep following the workspace default, and when the chosen machine is removed or no longer available, the person's new chats fall back to the workspace default until they choose again. `GET`/`PUT /v1/workspaces/:workspaceId/my-default-execution-target` reads and saves it (`null` clears it), the new-session draft returns it as `memberDefaultExecutionTarget`, and the SDK adds `getMyDefaultExecutionTarget` and `setMyDefaultExecutionTarget`.
- 60c6c56: `modelContextTools` (a session's opening tools) can now name an application's own MCP tools by the names its server publishes, not only Opengeni's first-party tools. A host whose chat opens on one of its records, such as an estimate, can have the first turn load the tools for that record before its first model request, as a tool search by name would, so the agent can use them without searching first. The session's tools, tool policy and first request's tool block are unchanged, and a name loads only if a server the session selects authorizes a tool by that name.
- 3c0113c: Models a deployment lists under the same name now say what differs, so a person
  never sees two choices they can't tell apart. When two routes of a model share a
  name in the same picker group, a route whose residency record names its
  processing geography gets it in brackets ("GPT-6.1 Sol" and "GPT-6.1 Sol (EU)");
  twins in the same place get their connection's name instead ("Sonnet 4.6 (Your
  OpenRouter)"). Models with a unique name, and organization and workspace copies
  of one model, keep their plain name. The picker search, the trigger and the
  Models settings view use the same names, and `list_models` shows the agent the
  same name for such twins. The SDK's `ClientModel` type now includes the
  `residency` record the server already sends; `@opengeni/sdk/model-picker-order`
  exports `modelLabelDistinctions` and `@opengeni/react/model-policy` exports
  `withDistinctLabels` for hosts that build their own picker rows. EU
  status still comes only from residency records, never a name.
- Updated dependencies [e1ebd25]
- Updated dependencies [44ba53b]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [aa6b340]
- Updated dependencies [12b773f]
- Updated dependencies [7f627c9]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [09972b5]
- Updated dependencies [cebc433]
- Updated dependencies [0ba40f0]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [a02dca4]
- Updated dependencies [a1a060b]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [d166d88]
- Updated dependencies [66d1e08]
- Updated dependencies [6c5a6b5]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [a1e75dc]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [149a15c]
  - @opengeni/contracts@6.0.0
  - @opengeni/connect@6.0.0

## 5.5.1

### Minor Changes

- f23588a: A browser tab resized with the `viewport` action can now be returned to its window's own size and scale with the new `viewport_reset` action. It ends the tab's device-metrics and touch emulation, so later observations and screenshots show the window's real size and device scale factor again, and tabs that open afterwards are no longer given the size set before. Tabs that already took that size keep it until they are reset themselves. Setting a tab's observed size back with `viewport` is not the same on a display whose own scale is fractional: the window is then a fractional CSS size, observed rounded, and Chromium lays an emulated size out in whole display pixels at an emulated scale of 1, so it can come out a pixel off; `viewport_reset` restores it exactly. In a person's own Chrome, which never admitted viewport emulation, both actions are refused plainly as unsupported without sending anything to the tab.

  `viewport` and `viewport_reset` also take, and stay, while someone watches the tab live. The live view samples the tab with clipped screenshots, and Chromium changes the page's emulation for each capture and then puts back what it saw when the capture began, so a change that landed during a capture was undone a moment later, and a reset could leave the tab stuck at the old emulated size even after the view closed. Both actions now hold that tab's frame sampling off while they apply, waiting for a capture already running, and then check what the page reports: the set screen size after `viewport`, and the tab's own size and scale after `viewport_reset`. A change that still did not take is sent once more and otherwise reported as an unknown outcome that asks the agent to observe the tab, never as a success.

  The same holds for a capture that is still running after the live view has closed, and for background tabs, which is where agents open their tabs. A background tab reports no window size of its own, which used to make the check skip itself and report success, and it did not lay out again after a reset until it was shown, so it stayed at the emulated layout size. The check now reads the window size from the browser, and a reset has the background tab draw itself once at its own size without showing it or taking focus. The page's size is read where page scripts cannot change it, and a page that cannot be read does not count as confirmation.

- 22b129b: On macOS, the controls of a web page in Chrome or another Chromium app can be invoked again: Chrome lists no press action on page elements in the accessibility mode Opengeni enables, so buttons, links, checkboxes and similar page controls showed no actions and invoking them was refused. Selects still take set_value. A pointer click on Chrome's own window controls, such as a background tab, is now sent as a pixel click instead of being reported as done while nothing happened. A keyboard shortcut whose menu item macOS keeps disabled while the app is in the background (Terminal's Close Window) reports that it most likely did nothing, instead of completing.

  Computer action receipts gain an optional `unconfirmedInput` field: the action's click or key press was delivered without any confirmation that the app acted on it. Controllers return it only to callers that ask with the `receiptUnconfirmedInput` query parameter. When it is set and no element changed, the agent's result says the input may not have taken effect.

- 9180cf8: Dictation from anywhere in the desktop app: press a shortcut in any app, speak, press it again (or hold it while speaking), and the text is typed where the cursor is. Each shortcut can have its own language; on macOS a shortcut can be modifier keys alone (Control and Fn by default).

  - `@opengeni/desktop/dictation`: the main-process controller (`createDesktopDictation`, `Dictation`), which watches the shortcuts, shows a small progress window at the bottom of the screen, and types the text by pasting it and putting the clipboard back (macOS with Accessibility, Windows through PowerShell, Linux through xdotool, wtype or ydotool), or only copies it. It keeps the last 50 texts on the computer. `words` puts its small window in the app's language (`ENGLISH_DICTATION_WORDS` by default), and `language` sets what the first shortcut hears until the person picks another (it detects the language by default); the status names problems by code (`shortcutErrors[].problem`, `paste.blocker`) for the page to translate. `handleDictationIpc` answers the page; `@opengeni/desktop/preload/dictation` exports `exposeDictation()`, which defines `window.opengeniDictation` for apps that aren't the Opengeni desktop shell.
  - `@opengeni/react/desktop-dictation`: `DesktopDictationHost` records and transcribes for the shortcut on a signed-in page with the workspace's voice input, so each dictation is an ordinary dictation recording (a failed one offers Retry, a dismissed one stays saved for the composer). `DesktopDictationSettings` is the stock settings UI and `useDesktopDictation` the hook under it; `desktopShortcutLabel` and `acceleratorFromKey` name and record shortcuts.
  - `useVoiceInput` takes `recover: false` for a host that dictates somewhere else, and returns `release()`, which lets go of the current dictation without deleting it.
  - `@opengeni/sdk/desktop-bridge`: the `dictation` capability, the `DesktopDictation*` types, `getDesktopDictation()` and `DESKTOP_DICTATION_GLOBAL`.

- 1908715: Dictation listens for a vocabulary, and dictation from anywhere keeps each dictation's speech to play and transcribe again.

  - A dictation recording's `transcription` takes `keyterms` as well as `language`. The worker passes them to the voice input model when it takes keyterms: ElevenLabs Scribe and Azure Speech as keyterms, OpenAI and Azure OpenAI as the prompt (their text models now report `keyterms: true`, so meetings on them listen for keyterms too).
  - `useVoiceInput` takes `keyterms` and `onAudio`, which hands over each dictation's microphone audio with its text, and returns `transcribe(blob)` to transcribe audio kept earlier as a new dictation.
  - `@opengeni/sdk/recordings`: `uploadRecordingAudio()` uploads finished audio as a one-track recording.
  - `@opengeni/desktop/dictation`: settings gain `vocabulary`, `retryShortcut` (transcribes the last dictation again and types it) and `cancelShortcut`; the status reports `actionShortcutErrors`. The history keeps each dictation's speech on the computer (private to the person, deleted with the history), and `historyAudio(id)` and `transcribeAgain(id)` play and re-transcribe it. While dictation is on, the app opens at login.
  - `DesktopDictationSettings` offers the vocabulary, the retry and cancel shortcuts, and Play and Transcribe again on each recent dictation.

- cc59c02: The desktop app asks whether to record a call on a card of its own in the top right corner of the screen, instead of in a system notification. Focus and Do Not Disturb hid the notification, so a person in a call often never saw the question. The card shows above full-screen apps on every desktop and space, never takes the keyboard from the call, and has two buttons: Record and Not now (or Stop recording and Keep recording when the recorded call ends). A question to record goes away after 45 seconds unless the pointer is on it; a question to stop stays until answered. Closing or ignoring a question no longer holds back the next call's. Each question and its outcome is written, with the call app's id and the time only, to `meeting-detection.log` in the app's logs folder.

  Any Electron app that shows Opengeni's meetings can now offer this too. `@opengeni/desktop/meeting-detection` exports `createMeetingDetection` and `handleMeetingDetectionIpc` (with the card's words, so an app can show them in its own language), and `@opengeni/desktop/preload/meeting-detection` exports `exposeMeetingDetection()`, which defines `window.opengeniMeetingDetection`. The meeting recorder uses it when the Opengeni desktop bridge is absent (`getDesktopMeetingDetection` in `@opengeni/sdk/desktop-bridge`). A choice now waits up to a minute for the page to listen, so choosing Record while the window is closed still starts recording once it opens, and Stop recording goes to the page that records.

- 8382bdb: Buying credits from a chat now takes one answer. When an agent opens a payment page through the app actions (`createBillingCheckout`, `createSubscriptionCheckout` and the two billing portals), the chat shows it as a card with one button that opens the exact page in a new tab, so nobody copies a long link by hand. For credits the card confirms the payment in place, with the new balance, once the person pays, in the web app and in `OpenGeniChat` alike; it checks only after the button was used, backs off from every 2 s to every 15 s and stops after 30 minutes. Links nobody opened show as expired once they lapse. The card is primary output like a presented image: conversation-first history keeps these calls (one classification shared by the client and the database filter), so it stays visible after a reload. Opening a checkout charges nothing, so the two checkouts no longer ask for a confirmation and also run in read-only chats; the billing portals, whose links can change the payment method or plan, keep a plain confirmation ("Open your billing page? It can change your payment method or plan.") and stay unavailable in read-only chats. The agent's result says what is true for each kind of page, including that test-mode pages are expected on deployments that take test payments. Action search now finds buying credits and the balance in everyday words. A checkout created without return URLs now returns to `/checkout-complete.html`, a small page that sends the person back and needs no sign-in, and the web app's `/billing` return opens organization billing instead of the general settings. The SDK session proxy now forwards `GET billing/checkout/:id` as the person, pinned to the workspace's organization and gated on `billing:read`. New contract exports: `PAYMENT_PAGE_ACTIONS`, `appActionPaymentPage`, `appActionNeedsConfirmation`, `appActionCallNeedsConfirmation`, `SESSION_EVENT_PRESENTED_APP_ACTIONS`, `SESSION_EVENT_PRESENTED_APP_ACTION_NAMES`, `SESSION_EVENT_APP_ACTION_ID_SPACE`, `presentedAppActionId`, `PresentedAppActionId`, `PresentedAppActionPage` and `isPresentedSessionToolCall` (also from the SDK); new React exports: `PaymentPageActivityProvider` and `PaymentPageActivity`.

### Patch Changes

- fa7516a: A full-page browser screenshot no longer changes the page's layout. Chromium hides classic scrollbars for a capture beyond the viewport, so content used to widen by the scrollbar's width while it was captured, right-aligned elements moved, and the change stayed after the capture; the image was also narrower than the tab's viewport. The capture now keeps each scrollbar's space with a temporary inspector stylesheet that page scripts cannot see, re-evaluates scrollbars afterwards, and is as wide as the tab's viewport. Screenshot scale now comes from the emulated device scale factor instead of the image width, which excluded the scrollbar. When some scrollbars cannot be kept (horizontal ones, ones inside shadow trees), the browser_screenshot result and Code Mode screenshot metadata carry a short `note` saying so, and the SDK frame has `inexactScrollbars: true`.
- e555018: On macOS, a window named by its id (`cua:window:<pid>:<window>`) is a computer-use target while its app lists it on any window level, so a dialog an app raises above its working windows can be observed as well as read, and a target missing from the last listing is looked up again before it is reported gone. An element invoke the driver cannot confirm, with nothing changed after it, now gets the same "may not have taken effect" line as an unconfirmed click: some toolbar buttons that open a flyout ignore an accessibility press while their app is in the background.

  A failed read of a window still on screen (a tree read or capture CUA answers with text only) is tried once more, and a second failure is refused as unavailable with what to do next, instead of an internal error; a window that closed meanwhile is reported gone. On macOS, computer listings and observations say when someone other than Opengeni used the keyboard, mouse or trackpad within the last minute (`personInputSecondsAgo`), from timers that input agents send to apps in the background does not reset; input Opengeni sent in the foreground through this computer is told apart and not reported. An accessibility action macOS answers with "cannot complete" (-25204) is checked against the windows afterwards, as -25205 already was.

  Pins CUA 24a0726f: an accessibility press the app answers with "cannot complete" counts as done when its window closes within a second.

- 4a86d4d: Meetings name the person recording in apps whose users Opengeni has no name for, leave the call's echo out of the live text, and show a stopped meeting's tabs right away.

  - `POST /v1/workspaces/{workspaceId}/recordings` takes an optional `ownerName`. With computer or tab audio beside the microphone, the microphone is the person recording; when Opengeni has no name for them (an app's own users usually have none), this name adds them to the speaker directory, so the transcript's microphone reads their name instead of "Microphone". A name Opengeni already has, and a person already in the directory, stay as they are. `createBrowserRecorder` and `useRecorder` take `ownerName` and send it only for such recordings; the React recorder panel sends its `viewerName`.
  - The live transcript no longer repeats the others in a call under the person recording's name when they have no headphones. A microphone line is left out when at least two of its words, and 70% of them, were heard in computer audio within two seconds. `withoutLiveMicrophoneEchoes` is exported from `@opengeni/react/recordings`, and `LiveTranscript` takes the recording's `tracks` to apply it.
  - After Stop, the meeting page switches to Summary, Transcript and Notepad (with Ask) at once. It stayed in the recording layout until a reload while the recorder still held its live text.

- b56bf3f: Internal cleanup with no behaviour change. `@opengeni/contracts/values` holds the shared `isRecord`, `errorMessage` and `sha256Hex` helpers that packages had each copied, the database package walks nested driver errors with one shared generator, and the SDK's three workspace streams share one reconnecting stream loop.
- 031e173: The person's current answer to "How do you want to use Opengeni?" is kept on the server per organization (migration 1007). `GET /v1/organization-memberships` returns it as an optional `signupUseCase`, and the new `PUT /v1/auth/organization-onboarding/use-case` changes it for an organization the person belongs to. In the web app, going Back and choosing again updates it, and the new-chat suggestions follow the account to any browser; the first answer is still recorded as before.
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [a4b57e6]
- Updated dependencies [729329e]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [9c8a5d5]
  - @opengeni/contracts@5.5.0
  - @opengeni/connect@5.5.0

## 5.4.2

### Minor Changes

- 5aa883b: Automations have a new overlap choice, `overlapPolicy: "steer"`, and it is the default for new automations. When an automation that continues a chat gets its next run while its own earlier run is still working there, the run reaches that turn at its next model step, the way a person's Steer does: the step's tool calls finish, and the agent then reads the new run together with the work so far instead of waiting for the whole turn. A turn anyone else started (a person, a goal continuation, another automation) still finishes first, and the run follows it; a run waiting on a person's approval keeps waiting. Runs that each start a new chat never overlap, so the choice changes nothing for them.

  Creating an automation without `overlapPolicy` now gives `steer` (previously `allow_concurrent`, or `buffer_one` for a message scheduled into a chat). Existing automations keep their stored choice. Pass `buffer_one` to keep waiting for the whole turn. The automation form offers Steer, Queue and Skip, starting on Steer; the reusable automation panel creates chat automations with the default; and the agent tools now explain every overlap choice, including that `allow_concurrent` and `buffer_one` both wait in a chat.

  A turn whose steer watch had noticed a waiting Steer that was then withdrawn (or whose automation was paused) no longer has every later model request cut short; it listens again and keeps working.

- d30a243: The live transcript preview can stream to gpt-4o-transcribe and gpt-4o-mini-transcribe on OpenAI or Azure OpenAI, so a deployment that keeps audio in one region (for example Azure in the EU) can offer it. `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` (`provider/model`) names the deployment's live model; with `OPENGENI_SPEECH_TO_TEXT_PINNED`, the preview goes only to the pinned provider or this model, while meetings and dictation stay on the pin. Live sessions use the new `openai.realtime` protocol: the grant carries a short-lived client secret (`token`) and a `webrtcUrl`. A browser recorder sends a copy of each track over WebRTC, muted while paused and after Stop; React Native streams PCM over a WebSocket signed in with a header. `createLiveTranscriber` takes `mediaTrack`, `RTCPeerConnection`, `fetch`, `now` and `webSocketHeaders`, and the transcriber has `setPaused`. Audio held while connecting is resampled when the session's rate differs. The Azure OpenAI voice input provider can sign in with the deployment's own Microsoft Entra identity when its endpoint or deployment is named for voice input and it has no key.
- de7087a: Agents can write a meeting's notes. The new `meeting_notes_save` tool replaces a meeting's written-up notes (Markdown) as the person the session works for, so it reaches exactly the meetings they can see. It needs `sessions:create` and the revision `meeting_read` gave, so edits made in the meantime are not overwritten. `meeting_read` now also returns the meeting's notepad and its notes with their revision. In the timeline the tool shows as "Saving meeting notes", and it is part of the Meetings capability group.
- a2ae2ce: When the desktop app can't record computer audio, the recorder now says why in the viewer's language instead of showing the desktop app's English sentence under a translated title. The recorder's `error` carries a new optional `reason` (`permission_denied`, `sound_server_unavailable`, `unavailable` or `capture_failed`, the desktop bridge's codes), and `RecorderCaptureError` has the same `reason`. The meetings recorder maps each one to its own message: macOS points to Screen & System Audio Recording in System Settings, Linux says no sound server is running, and the others suggest recording without computer audio. New message keys: `meetings.recorderPanel.computerAudioIsnTAllowed`, `allowThisAppToRecordComputerAudio`, `noSoundServerIsRunning`, `thisComputerCanTRecordItsOwnAudio` and `computerAudioDidnTStart`. The recorder's track labels now size to the longest label, so a longer translation of "Computer audio" is no longer cut off, and the level bars line up.
- 96502c5: A message someone else sends to a chat that runs on another member's personal machine no longer blocks the chat. It waits for the machine's owner instead: it never starts or interrupts the owner's turns, the owner's next message brings it to the agent as context, and it runs on its own once the chat moves to a machine the sender may use. Steering a waiting message, and an agent steering such a chat on behalf of somebody else, are refused with a clear reason. Send results report `waitsForMachineOwner`, and the chat's machine explanation lists whose messages wait (`waitingMessages`). This takes effect once a later release grants the runtime the new machine-owner lookup; until then chats behave as before.
- 1320698: Agents can link another chat as `[title](session:<sessionId>)`. `parseOpenGeniLink` returns a `session` target and `openGeniConsolePath` maps it to the chat's console route. A link resolver may now return `{ href, open }`: a plain click runs `open` in place while modified clicks keep the browser's handling of `href`. The console opens chat references in place, and a reference no host resolves shows just its title.
- 936d9e0: Add optional Turnstile signup verification, reversible promotional-credit holds, and signature-backed repeated free-credit claim detection. Keep purchased credit and incurred usage settlement intact, with tenant-safe balance projections and owner-only audited review controls. All enforcement defaults off and requires explicit deployment configuration after every funding reader is upgraded.

### Patch Changes

- d649005: An open chat's artifact list no longer reads the catalog once per sub-session. `GET /v1/workspaces/:workspaceId/artifact-catalog` takes `includeSubSessions=true` with `sourceSessionId`. The server then lists that chat and the sub-sessions its lineage lists (depth 5, 200 at most) in one keyset-paged query. It authorizes those sessions in one batch and skips any the caller may not read, and each item keeps its own `sourceSessionId`. The session dock now makes two paged reads per refresh (active, then archived) however many sub-agents the chat started, with no lineage read or per-sub-session cache. It keeps at most one refresh in flight and runs one more afterwards if new tool output arrived meanwhile. Before, a chat with about 50 running sub-agents re-read up to about 100 catalog pages on every turn end and overlapped those reads on a busy chat. Rolling migration 0991 lets the published-file listing routine accept a bounded `sourceSessionIds` list. The previous release's single `sourceSessionId` keeps its meaning.
- 4488c59: Browser actions no longer report an ordinary page error as a lost controller (`controller_lost`). A dispatch error the driver did not classify is `controller_lost` only when the browser or the connection to it is actually gone; when the browser still answers, or does not answer a short check in time, it is `driver_failed` with an unknown outcome and a message that says which. Inside a browser action, such an error is a definite `driver_failed` failure when no input was sent, and an unknown outcome that names the error once input was sent. When every action ran but the page could not be read afterwards (for example a page whose frames keep changing), the receipt is `completed` without an outline and carries a new `observation_unavailable` note saying so. Clicking an option of a native single-choice dropdown now chooses it, as a person would: the page sees input and change, and an open list then closes without a blur or focus event. A disabled or hidden option is refused. A selection change whose change handler opens a JavaScript dialog, from a click or the `select` action, is no longer reported as an action that did not run. Clicking any other element the page does not render is a definite `invalid_action` refusal, and one removed from the page is a stale-element `locator_not_found`. Receipt notes are now versioned: a caller asks with `receiptNotes=2` (`BROWSER_ACTION_RECEIPT_NOTES_VERSION`) to receive the new note kind, and older callers keep receiving only the kinds they parse.
- 3ee89da: Browser navigation now completes only once the new page has committed, and a page that never stops making requests no longer counts as network idle. Before, `navigate` could return while the tab still showed the previous page, so the next action could find and press its element in the page being left, and `waitUntil: 'network_idle'` reported success after waiting out its full timeout on pages that poll continuously. Now navigate and history steps wait for their own commit (and stop a navigation that never commits), and the outline, URL and screenshot of a result always describe the same document. A network-idle wait on a page that loaded but never went quiet still ends at its timeout and lets the batch carry on, and the action receipt now says so in a new per-action `notes` entry (`kind: "network_busy"`) instead of implying an idle network; a page that never loaded still fails the wait. When the page moves to a new document after an action found its element and just before its first input event, the action looks for its element (named by role, text or another non-ref locator) once more on the new page within its own deadline, and is refused without input only if the element is not there or the page changes again; actions in a fenceEachAction batch, and actions still waiting for their element, keep acting only on their own document as before. A navigation the browser turns into a download ends at once.

  A server that answers with an HTTP error status and no body is now treated like one that sends an error page: the tab shows the browser's page naming the status, and navigate, tab open and browser open complete on it. A browser whose first page fails to load still opens and shows the browser's error page instead of failing the whole open, with a plain line naming the load error, and a navigation that fails to load reports its failure with the error page the tab actually committed.

- f6298be: Role, text and ref locators now reach a visible custom menu that a web component puts on screen through a shadow-root slot, and on pages of up to about 1,000 accessibility nodes browser outlines show it too. Chromium updates its accessibility tree incrementally and leaves out content assigned to a slot after the slot was laid out, so such a context menu was on screen but missing from the outline and `locator_not_found` for every semantic locator. browserd now rebuilds the tree before a locator reports `locator_not_found` or a wait times out, on larger pages also once when a locator or wait first misses, and on small pages also for outlines, the first read of each action and about once a second while polling. Text that CSS generates keeps its ref across these rebuilds. Text and label locators also take `exact` (whole accessible name, ignoring case and spacing), as role locators do: the browser action schema already showed the field, but the server rejected it on those kinds. Code Mode `getByText` and `getByLabel` take it as their second argument.
- 415c32b: Any Electron app that shows Opengeni's meetings can now record the computer's audio, which includes the other people in a call, as its own track, the way the Opengeni desktop app does. `@opengeni/desktop/system-audio` exports `handleSystemAudioIpc` and `systemAudioHelperName` next to `SystemAudioCaptures`, and its `channels` option is now optional. `@opengeni/desktop/preload/system-audio` exports `exposeSystemAudio()`, which defines `window.opengeniSystemAudio`. The meeting recorder uses that global when the Opengeni desktop bridge is absent (`getDesktopSystemAudio` in `@opengeni/sdk/desktop-bridge`). Each desktop release attaches the helper binaries (`opengeni-audio-capture-<os>-<arch>`), and `SHA256SUMS` covers them. Inside an Electron app that can't record computer audio, the recorder no longer offers a browser tab's audio, because Electron has no share picker of its own and choosing it only failed.
- 53e1fe5: Agents now find and open any of the person's computers in one call.

  - interaction_discover lists the person's Connected Machines this chat can use (`machines`: name, OS, online state, whether it has a screen, the placement to open it with, and which one the chat is on). The model's view leaves out browser and computer sessions on machines listed as offline, and says how many it left out; Code Mode still receives every record.
  - computer_open and browser_open with a Connected Machine placement the chat is not on move the chat there first, exactly as sandbox_swap would, instead of failing and asking for a separate swap, and the result says the chat moved. A personal machine whose owner has not allowed the chat yet shows the card to allow that machine in the same call. An open that names a Connected Machine placement runs in model order with the other calls of a response, like sandbox_swap; other opens still run in parallel.
  - tool_search loads a tool by its exact name without the server prefix (`sandboxes_list` loads `opengeni__sandboxes_list`). When several servers share that name, Opengeni's own tool (else the first) loads and the others are listed as suggestions.
  - An agent's swap and machine list through the API act for the person who started its turn when it moves or lists its own chat, as sandbox_swap and sandboxes_list do, so that person's Only me machines are in reach. Repointing another chat it may control works as before. An agent attempt may list its own chat's machines with the session read permission sandboxes_list needs.
  - Moving a chat to a machine that has not reported its workspace root (or with an invalid working directory) is a typed refusal from the swap API, not a 500.
  - A computer or browser request while the chat's current machine is offline or no longer usable is a 409 that says so, not a 500. Asking for another machine in that state gets the wrong-placement answer.

- 4651b0d: A Site's sidebar row now moves only when the Site gets a new published version (creation is the first). Messages and turns in its conversations, including a side chat used to edit it, and activity in the chat that created or published it no longer lift it; a publish from any of them still does. Opening a Site, archiving, restoring and the version chip's Undo (a rollback, which adds no version) don't move it either. Opened Sites and Sites with conversations keep their rows in their own project, and session rows are unchanged. `SiteConversationGroup.updatedAt` is now the Site's newest publish. When there are more than 200 Site rows, the limit keeps pinned rows first and then Sites with recent publishes or conversation activity, so a Site whose conversation needs you stays in the sidebar.
- Updated dependencies [931325b]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [01188c9]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [5f332c1]
- Updated dependencies [24b71c6]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/connect@5.4.0

## 5.3.1

### Minor Changes

- 1988e97: A person can now have the agent do in the chat what they would otherwise do in settings: switch this chat's model, invite someone or share the chat, check their plan, credits and usage, or change a workspace preference. In a chat a person started, `admin_actions_search`, `admin_action_describe` and `admin_action_call` are listed by default and run as the person who sent the message, never with more than that message itself could do: what it may do is frozen with its turn when it is accepted, capped to the chat's workspace. Reads run at once; every change first shows that person a plain confirmation card in the chat ("Invite anna@example.com to your organization as an admin?", one line of the key values, Allow and Cancel, the raw call behind Details), and the API refuses a change that person did not confirm. Only someone signed in to the app itself can confirm changes; with any delegated sign-in (an embed's host-issued token, an external user, another integration's person token) the route only reads unless the deployment sets `OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES=true`, which applies to all of them. An Allow given through an API key, a Slack button or a delegated sign-in that isn't turned on never confirms: approvals now record who decided (`decision_by_kind`) and whether they were signed in to the app (`decision_by_signed_in_person`), both fixed with the decision. Calls that create, show, copy or rotate keys, passwords, tokens or other secrets, or carry one in their body, are left to the app unless the session has full access. Contract schemas mark secret fields with the new `secretValue(...)` helper (registry `secretValues`); the catalog generator records them, plus secret-sounding field names, as `secretFields` on catalog entries. Codex and SuperGrok device sign-in starts now have a response schema (`SubscriptionDeviceSignInStart`). A session with full access behaves as before. Scheduled, goal and other unattended turns, API-key and service turns, child sessions and service sessions gain nothing.

  This is on by default for every organization, including existing ones: migration `0971` adds `chatActionsAllowed` (default true) to the agent admin-access setting. Owners and admins turn it off under Security & data > Agents, or with `PATCH /v1/organizations/:organizationId/agent-admin-access` (which now accepts either field). Embedding hosts that draw approvals with `ApprovalSurface` get the same card, with `approvalSurface.allow` and `approvalSurface.cancel` messages to translate; a host can leave the route off by not selecting these tools. The app-action catalog moved to `@opengeni/contracts/app-actions`. `SESSION_ADMIN_ACCESS_TOOL_NAMES` and `SESSION_ADMIN_ACCESS_TOOL_NAME_SET` are deprecated aliases of `SESSION_APP_ACTION_TOOL_NAMES` and `SESSION_APP_ACTION_TOOL_NAME_SET`. `toolReviewFields` takes an optional tool name.

- c5974ea: Agents can set up event triggers: `FirstPartyMcpToolName` adds `event_sources_list` and `events_get`, and `BundledSkillId` adds `builtin:event-triggers`. The timeline shows both tools as "Checked events".
- 15b4701: Add event sources and event triggers for automations: `listEventSources`, `createEventSource`, `getEventSource`, `updateEventSource`, `deleteEventSource`, `rotateEventSourceSecret`, `sendTestEvent`, `listEventDeliveries`, `replayEventDelivery`, `listInboundEvents` and `listEventSourceTypes`, plus an `events` field on scheduled tasks and runs. Servers advertise support through `clientConfig.eventTriggers`.
- e3782bb: Automation templates and a "This workspace" event source.

  - **Templates.** A template is where a new automation starts: its message, a schedule without a time zone, and event triggers that name a kind of source. Using one opens the ordinary form filled in; nothing is created until the person saves. `@opengeni/react/automations` ships built-in templates (`builtinAutomationTemplates(t)`, including "Meeting notes"), and `AutomationsPanel` takes `templates` (the host's own), `workspaceTemplates` (offer and save the workspace's saved templates, on by default) and `workspaceEvents` (offer this workspace's own events as a source, off by default). The new-automation view offers "Start from scratch", the host's templates and the saved ones; an automation's menu has "Save as template". `useEventSourceStandIns`, `AutomationTemplateList`, `AutomationTemplateTile` and `AutomationTemplateDialog` are exported for hosts that build their own.
  - **Saved templates.** Workspaces keep the templates their people save: `GET`/`POST /v1/workspaces/:workspaceId/automation-templates` and `PATCH`/`DELETE …/:templateId`, with `listAutomationTemplates`, `createAutomationTemplate`, `updateAutomationTemplate` and `deleteAutomationTemplate` in the SDK. Reading needs `scheduled_tasks:run`, saving needs `scheduled_tasks:manage`; whoever saved a template and workspace admins can rename or delete it (`viewerAccess`). A workspace keeps up to 200; saving more returns 409.
  - **"This workspace" source.** `createEventSource({ kind: "workspace" })` creates the caller's own source for the workspace's recording events (`recording.started`, `recording.finished`, `recording.transcript.ready` and the rest). It reads under the owner's row security, so a trigger only sees the meetings its owner may open.

- eb30cb4: Schedules become Automations. An automation runs on a schedule, when matching events arrive, or both. In the web app, the Automations page (formerly Schedules, with the old links redirecting) adds event triggers with only-when conditions, run-once automations, the event runs per hour limit, and Event sources pages to connect GitHub, Slack, Gmail, Linear, Sentry, MCP servers and signed webhooks, with each source's delivery log, replay and test event. Chats that wait for an event show it in the rail and the chat header.

  `@opengeni/react/automations` exports the reusable parts: the event trigger editor and summary, the event source tile, delivery and event rows, and the pure models behind them, for hosts that build their own automation pages.

  Linear and Sentry event sources can be created before their signing secret is pasted: the source shows `awaitingSigningSecret` and refuses deliveries until the secret is set with `updateEventSource`. REST reads of a source include `viewerAccess` (`manage` or `use`), so a UI can show only the actions the caller may take. Sessions carry `waitingForEvents` when an active automation would continue them on an event.

- 4c6bf32: An organization's Azure OpenAI connection can now sign in with Microsoft Entra ID instead of an API key, so Azure resources that turn key authentication off can run agent turns. Admins choose the sign-in method when connecting: an API key (unchanged), the organization's own Entra app registration with a client secret, or, when the operator sets `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true` and configures the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET` variables, the deployment's own workload identity. Tokens for the `https://cognitiveservices.azure.com/.default` scope are cached per credential and renewed before they expire. The upsert request accepts `authentication` in place of `apiKey`, connection responses report `authMethod`, and the client config reports `azureOpenAIDeploymentIdentity`. `@opengeni/network/azure-entra` exports the shared token source.
- f3d19a2: Bitwarden and Vaultwarden connect directly, like the other password managers. A new package, `@opengeni/vaults-bitwarden`, talks to the server's client API with the account's personal API key and decrypts items itself, so connecting needs only the server address, the API key and the master password, entered once. No bridge program or Bitwarden CLI runs anywhere, and nothing has to be unlocked by hand. Opengeni stores the API key, the server's addresses and the account's user key; the master password is used during setup and never stored. Works with Bitwarden Cloud (US and EU), self-hosted Bitwarden and Vaultwarden.

  The account sees My vault and every organization collection it belongs to, each as its own vault, read-only where the collection is. A hide-passwords collection allows plain fields but refuses passwords, one-time passwords and files. Values are read live on every use and never cached. Writes create logins and notes, patch fields and move items to Bitwarden's trash, and a write that raced another client is a conflict instead of an overwrite.

  Breaking for Bitwarden connections only: the Bitwarden credential is now `{ provider: "bitwarden", serverUrl, clientId, clientSecret, masterPassword }`, Bitwarden is no longer a remote provider on the signed `opengeni.vault.v1` protocol (`VaultProviderWireProvider` is `"external"` only), and a connection saved with the old bridge settings reports that it must be removed and connected again. The bridge package is gone. The shared provider operation helpers Keeper and Proton Pass used now live in `@opengeni/vaults`.

- 3b9f0e5: The desktop app notices calls. When Zoom, Teams, Slack, Webex, FaceTime, Discord or a meeting in a browser starts using the microphone, a notification offers to record it; when the recorded call ends, another offers to stop. The bundled audio helper reports which processes use a microphone (`--watch-microphone`) on macOS 14 and later, Windows and Linux with PipeWire or PulseAudio, without asking for any permission. Pages get the new `meetingDetection` capability: `status()`, `update({ enabled })`, `setRecording()`, `onRequest()` and `onChange()`. The switch is on by default and stored per computer.
- dcbe25d: In the desktop app, the computer you're on is now **Computer use**: one on/off switch in Settings > Machines (and at the top of **Connect a machine**) instead of Turn on, Pause, Turn off and the old "Connecting …" card. It shows one state at a time: off (the same whether never set up, turned off, or removed from Machines), turning on, on, a calm "allow Opengeni in System Settings" line with **Open System Settings** while a macOS permission is still missing (not an error: files and commands work meanwhile), or a real problem in red with exactly one fix (**Sign in**, or **Try again** with the server's own message). Before, a computer removed from Machines kept saying "Connecting …" forever with "Couldn't reach the server" although the server had answered; now removal is detected and shows as off, and turning it on registers the computer again. Only a server that really can't be reached says so (new `ThisComputerErrorCode` values `removed` and `signed_out`; failed reads are classified by kind, and `ThisComputerDeps.readMachine` resolves null only when the server answered without the enrollment).

  Off is pause, so it survives restarts and keeps the registration. Turning on is the whole step: it resumes, re-registers or starts the agent as needed, then asks macOS for each missing permission in turn (the system prompt, or the exact System Settings list with the floating guide) and finishes by itself once they are granted; if the person comes back without allowing one, it stops asking until they choose **Open System Settings**. An agent already registered to the workspace from the web app's install command is adopted and shows as on with nothing to do; on macOS the app then runs that same agent as its own helper (same registration, its service turned off) when the app already holds the service's screen permissions or when a missing one is asked for, so one set of permissions, Opengeni's, covers app-shots and computer use. The service runs it again if the helper doesn't stay up, when the app quits, or at the next launch if the helper's program is gone, so the computer never has two agents or none. The sidebar shows a small notice only while computer use turns on, needs a permission, or has a problem. Inside the app, **Connect a machine** no longer offers downloads or **Open app and connect** for this computer; in a browser it is unchanged. `useThisComputer` gains `turnOn`, `turnOff`, `pending`, `asking` and `allowPermissions`; `ThisComputerStatus` gains `requestedPermissions`; `ThisComputerDeps` gains `hostServiceAgent` and `ThisComputer.summary()` gains `handsBackOnQuit`; `@opengeni/react/this-computer` exports `computerUseState`, `computerUsePermissionText` and `useComputerUse`, and the desktop app exports `DesktopComputerUseRow` and `useDesktopComputerUse`.

- 31bca3c: Composer dictation is now a recording with `purpose: "dictation"`, recorded, uploaded and kept by the same local-first pipeline as meetings, so a closed tab, a killed phone app, a dropped connection or a failed transcription never loses what was said. A dictation has one microphone track, is always private, is transcribed and billed as voice input, sends no webhook events, never appears with meetings, and is deleted a day after it is heard. `GET …/recordings?purpose=dictation` (and `listRecordings({ purpose })`) lists the caller's own kept dictations, so the next composer offers text an earlier page left behind.

  `useVoiceInput` records through the recordings API when the client can and the deployment advertises `voiceInput.resumable`, inserts the text once (taking it deletes the dictation first, so two tabs never insert it twice), keeps anything longer than three seconds on Cancel or Escape, and hears a failed dictation again on Retry. It is also exported from `@opengeni/react/recordings`, and `useNativeDictation` in `@opengeni/react-native/recordings` brings the same dictation to phones on the native recorder. A client with only `transcribeAudio` records in memory and sends one request, as before. `ComposerTranscriptionControl` accepts `recordings` and `platform`; `createRecordingStore` and `createOwnerId` are deprecated and ignored.

  The `transcription-recordings` routes and their SDK methods are deprecated, answer with `Deprecation` and `Sunset` headers, and are kept until January 26, 2027. See https://docs.opengeni.ai/integrate/meetings#moving-from-transcription-recordings.

- 1d5bc4e: Event deliveries name what they became: `EventDelivery` adds `eventTypes`, the types of its events each once, and `@opengeni/react/automations` adds `deliveryTitle`, so a delivery log row reads "pull_request.opened" instead of "1 event". Automation pages, notices and menus say "automation" where they meant the whole automation.
- 6acfbd3: Event sources and triggers now say why they are blocked or off as a code clients can word in their own language. `EventSource` and `EventTrigger` gain `statusReasonCode` and `statusReasonDetail`, and `EventTypeDescriptor` gains `unavailableReasonCode` and `unavailableReasonDetail`, next to the existing English sentence (codes are listed in `EVENT_STATUS_REASON_CODES`). `@opengeni/react/automations` adds `eventStatusReasonText`, which words a known code from the host's message catalog (`automations.statusReason.*`) and shows the server's sentence for a code it doesn't know; source and trigger badges, the event source picker and the event type picker use it.
- 21e7ecf: Feedback can now carry where it came from and what the person saw. `createFeedback` accepts an optional `context` (source, how it was opened, app version and build, OS, device model, the screen in view, locale, time zone and up to ten recent errors) and up to three JPEG or PNG `screenshots` of at most 3 MiB each. Screenshots are stored in object storage under create-only, content-addressed keys, so an identical retry stores nothing new, and returned feedback lists each one's index, type, size and SHA-256. The author can read an image with `GET /v1/workspaces/:workspaceId/feedback/:feedbackId/screenshots/:index`. In the phone app, shaking the phone opens Send feedback with a screenshot of the current screen (removable before sending); reports wait on the phone and retry until the server accepts them, and Settings has a Send feedback row and a Shake to send feedback toggle.
- bd57ea7: Agents can now find the deployment's reviewed Microsoft integrations (Outlook Mail, Calendar and Contacts, OneDrive and Teams) by the names people use, including Hotmail, Live and MSN, and post a Connect card for them in chat. `SessionIntegrationCapabilityCard` connects the viewer's own personal account in one click (never a workspace account, and reconnecting an expired one, the most recently used one when there are several), installs the reviewed tools for that account, selects them for the chat, lets the agent continue the request, and shows Microsoft's administrator approval link when an organization requires it. It renders in the console and in `SessionConversation` / `OpenGeniChat`, including session-proxy embeds, for people who may connect their own accounts (`sessions:control` plus `connections:personal`, which per-user embed identities get by default). `attachSessionCapability` also accepts an installed integration's runtime server. `ApiIntegrationInstallationSummary` gains `connectionLastUsedAt`, and its `connected` is now true only while the bound connection is active.
- c307566: Sites are edited live in the console's Site view. Every way into a Site opens it there, with its chat beside it; Edit with Opengeni starts a new conversation in that panel. The conversation knows its Site, a publish or restore reloads the preview in place, versions published elsewhere show within seconds, and a version chip offers the history and one-click Undo.

  New public API: `SessionConversation` `onEvent` (each event that arrives after its history loaded); `SiteView` `versionId`, `watch` and `versionControl`; `ArtifactSandbox` `liveState` (Updating or Reconnecting, shown beside the Live indicator or its `liveStatus` replacement) with the `SiteLiveState` type and the `liveUpdating` and `liveReconnecting` labels; `ArtifactSandbox` `frameKey`; `siteConversationContext` in `@opengeni/contracts/site-session-http`; `GET /v1/workspaces/:workspaceId/published-artifacts/:artifactId/current` with `getWorkspaceArtifactCurrent` and `WorkspaceArtifactCurrentResponse` in the SDK, which the Site view uses to check for new versions without reading their history.

- 2c34440: Add meeting recordings: workspace webhooks gain the `recording.started`, `recording.finished`, `recording.transcript.ready`, `recording.transcript.failed`, `recording.transcript.current_changed`, `recording.speakers.updated` and `recording.deleted` event types, and workspace settings gain `recordings` (default visibility and transcription model). Recordings are captured locally, uploaded in chunks straight to storage and transcribed in the background into versioned transcripts.
- c992791: Record other apps' audio in desktop meeting recordings. The desktop app ships a small native helper that captures what the computer plays, apart from the app's own sounds: a Core Audio process tap on macOS 14.2 and later, WASAPI process loopback on Windows 10 2004 and later, and the PulseAudio or PipeWire default monitor on Linux. `@opengeni/desktop` runs it per page and streams its samples over the new `systemAudio` bridge capability, and stops it when the page navigates away, closes or the app quits.

  `@opengeni/sdk` adds `desktopSystemAudioSource`, which turns those samples into a `MediaStreamTrack` the recorder records as its own track, `displaySystemAudioSource` for the browser's shared tab or screen audio, and `defaultSystemAudioSource`, which picks the desktop helper when the app offers it. `RecorderOptions.systemAudioSource` overrides the choice, `RecorderPlatform.systemAudioKind` says which one a recorder uses, and capture failures are reported as the exported `RecorderCaptureError`. `useRecorder` from `@opengeni/react/recordings` exposes `systemAudioKind`.

- 87d1b8a: Embed meeting recording. `@opengeni/sdk/recordings` adds `OpenGeniRecordingsClient` for the recordings API, a local-first `RecordingUploader` that stores chunks on the device before uploading them straight to storage and finishes recordings left behind by an earlier page, IndexedDB and in-memory chunk stores, and `createBrowserRecorder` for microphone plus shared tab or system audio as separate tracks. `@opengeni/react/recordings` adds `useRecorder`, `useRecordings`, `useRecording`, `useTranscript`, `useRecordingPeople` and `useRecordingModels`. Recording response shapes are now published contract schemas.
- 1cac78f: Record meetings on phones. `@opengeni/react-native` adds native microphone capture for iOS and Android that keeps recording in the background and writes AAC chunks to the device before they are uploaded, an on-device chunk store, and an Expo config plugin for the microphone permission and background audio. `useRecorder` from `@opengeni/react/recordings` takes a `platform`, so the same hook drives the browser and the phone recorder; the meeting list and transcript view models are shared from `@opengeni/react/recordings`.

  The SDK's `RecordingUploader` no longer leaves a recording that captured no audio stuck uploading: it removes it, on the server and on the device, and reports `discarded`. Stopping a recording while a chunk is still being uploaded can no longer be lost. The worker accepts AAC tracks and remuxes them before transcription.

  Speakers nobody named now read the same on the server and in every client: `defaultRecordingSpeakerName` from `@opengeni/contracts` gives "Speaker 2" for a diarized `speaker_1` and "Microphone" or "Shared audio" for a whole-track label, and the API's speaker `name` uses it. A speaker counts as named only when it has an assignment (`source` is set). Transcript versions report BCP 47 language tags, so ElevenLabs' `eng` is now `en`.

  An upload refused with 401, 408, 425 or 429 is retried with backoff instead of failing, since a sign-in that loads late or is refreshed, a timeout or rate limiting doesn't make the recording bad. `useRecorder` sends its uploads through the latest client it was given, so a recorder created before the app's sign-in token loaded no longer uploads without it, and only the current recording updates what the hook shows.

  `RecordingUploadStatus.created` says when the server has a new recording, so a list can refresh then and show it while it is still being recorded. `languageName` names ISO 639-2 codes such as `eng` on engines that don't canonicalize them, like Hermes.

- 4695d41: Meetings and dictation share one set of speech-to-text providers. Each model says what it can do and who pays for it (`funding`: a workspace key, a workspace subscription or the deployment). Dictation can use any of them, including Azure Speech and ElevenLabs Scribe. Meetings need a model with word timings; models that return only text (the subscriptions, OpenAI and Azure OpenAI) serve dictation only. `OPENGENI_SPEECH_TO_TEXT_PINNED` makes one model the only one for every use, so a deployment can guarantee where audio goes. Deployment-funded meeting transcripts are charged in credits at the model's price. `GET …/recording-models` adds each model's funding, `dictationDefault` and `pinned`. The voice input provider `azure-mai` is now `azure-speech`; the old name is still accepted.
- f9f0607: Event sources that need no setting up are ready to use. An MCP server the person is signed in to that offers events, a Gmail account they connected and "This workspace" are listed by `GET /v1/workspaces/:workspaceId/event-sources/ready` (`client.listReadyEventSources`) with a key such as `mcp-server:<serverId>`, `gmail:<connectionId>` or `workspace`. A trigger's `sourceId` can be that key: saving adds the person's own source behind it, or reuses the one they have. Agents see them under `readyToAdd` in `event_sources_list` and can set up an automation on one without anyone adding a source first. `AutomationsPanel` and the web app's form offer them in the source picker; `useEventSourceStandIns` takes `readySources`, and stand-in ids are now the ready keys.
- cc319f3: Meetings get notes. Each recording now has a `notepad` (what people jot down while it is recorded) and `notes` (the written-up summary, decisions and action items, by a person or an agent afterwards), both Markdown. `GET /v1/workspaces/:workspaceId/recordings/:recordingId/notes` reads them and `PUT …/notes/:kind` replaces one, with an optional `expectedRevision` that turns a lost update into a 409 `notes_changed`. Anyone who can see the meeting can read and save them, and they are deleted with it. Saving the notes sends the new `recording.notes.updated` webhook event, which carries the revision and the chat whose agent saved them but never the text. The SDK adds `listRecordingNotes` and `saveRecordingNote`.
- 7d419e2: Add the live transcript preview for recordings. `createRecordingLiveSession`, `appendRecordingLiveSegments` and `listRecordingLiveSegments` on the recordings client; `createLiveTranscriber`, plus `liveTranscript` on `createBrowserRecorder` and `useRecorder`, which stream each track to a live speech model while recording and expose the text in `snapshot.live`; `useLiveTranscript` to follow a recording from another device; and `liveModels` from `useRecordingModels`. Tracks carry a `live` summary, and workspaces can turn it on by default with `settings.recordings.liveTranscript`.
- a9809ee: A blocked "ask before each use" secret use now reaches the person through Opengeni itself instead of depending on the agent to relay a card. The resolver posts Opengeni's own approval card as a human-input request with the new `origin: "secret_use_approval"`, so it appears in the chat, the inbox, a phone notification (without an inline answer) and the Slack thread; an identical blocked use while the request is pending reuses it and never notifies again. The card outlives the turn that hit it. When the signed-in person answers, the grant or denial is recorded and the agent receives the new immediate `secret_use_approval_decided` update telling it to retry the call, or not to, which wakes an idle chat. `SessionHumanInputRequest` gains optional `origin`, `SessionSystemUpdateKind` gains `secret_use_approval_decided`, and `SecretReferenceError` carries `approval: { approvalId, asked }` instead of `approvalCard`; the `approval_required` tool output no longer includes a card and its hint says the person was asked. `request_human_input` refuses `secret-approval:` questions, and agent-relayed approval questions no longer carry authority. Migration 0961 (rolling) adds the request `origin` column and the new update kind, and keeps pending approval cards open in the inbox when a turn ends.
- f3d19a2: Vault items, or single fields of them, can be marked "ask me each time". Agents still see and reference a marked item, but a use that no approval covers stops before any value is read and fails with the new `approval_required` code, and Opengeni asks the person with its own card describing the blocked use (item and field, surface, tool and destination). Only the person the run acts for can answer it, and the answer becomes a grant: allow once, allow in this chat, allow for an hour across the person's chats in the workspace, or deny. The check runs in the shared resolver, so hosted and connected vaults and every surface behave the same. New routes `GET`/`PUT /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval` and `POST …/approval/grants/:grantId/revoke` (people only for changes), SDK methods `getItemApproval`, `setItemApproval` and `revokeItemGrant`, an "Ask before each use" section on the item page, and migration 0952 (rolling) adding the `secret_approval_rules` and `secret_use_approvals` tables. `SecretUseContext` gains optional `destination` and `lookupDestination`, and secret-use audit rows list the approvals a use relied on.
- e509f04: Show Pin and Archive on every sidebar row, including spawned chats and Site rows, on hover or keyboard focus with tooltips, and in the right-click and touch menus. Site rows can be pinned and archived as personal sidebar state (`updateSiteSidebarState`); archiving a Site only hides it from your own sidebar and never unpublishes it. Archive on a spawned chat archives its workstream.

  Session lists for a signed-in person that include or group Site conversations (`siteConversations: "include"` or `"group"`) now leave out conversations of Sites that person archived; a Site's own conversation list is unchanged.

- 4e44f04: The Site view header links to the published Site. "Live ↗" opens the Site's primary public address (in the desktop app, in the default browser) and a copy button copies it, for anyone who can open the Site; an unpublished Site says "Not published", with Publish for people who can publish. `GET /v1/workspaces/{workspaceId}/published-artifacts/{siteId}/publication/link` (SDK `getSitePublicationLink`, contract `SitePublicationLink`) returns a Site's published URL, hostname and status to anyone who can read the Site; the publication's settings stay behind `getSitePublication`. `ArtifactSandbox` and `SiteView` accept a `liveStatus` slot that replaces or hides the header's "Live" indicator.
- 119f33d: Add independently gated Microsoft Teams agent tools and linked Teams conversations, with durable admission and delivery, private-message authority checks, and workspace setup APIs. Both integrations remain disabled by default.
- c194abb: The desktop app has a Settings → Computer use page that shows, in one place, what Opengeni may do on the computer. The Computer use switch comes first; under it are control the screen (with Screen Recording, Accessibility and Input Monitoring), Google Chrome through the Opengeni Browser extension, the Desktop, Documents and Downloads folders and the Excel add-in, then App-shots and the microphone. Each row has one switch or one action. Turning a switch on asks the system for its permissions in the same step, one after another as each is allowed, or opens the exact System Settings pane when macOS needs the person to change it there, and the row shows Allowed when they come back. A permission the person hasn't allowed is a calm line naming what's missing, not an error, with one Open System Settings action for the page (on the Computer use row, or the row's own for the microphone); red is only for real failures. Turning one off is enforced: with screen control off the app restarts its agent with `OPENGENI_AGENT_SCREEN_CONTROL=off`, and the agent then offers no desktop, reports no screen consent or macOS permission states, starts its browser controllers without a computer backend, asks for no grants, captures nothing and injects no input whatever the connection's consent says; with Chrome off the agent releases its Chrome native-messaging host and starts no attached-browser bridge; with the microphone off the app refuses every microphone request. The switches are on by default and persist in the app's data folder; a settings file that can't be read counts as everything off until a save replaces it (a damaged one is also copied to `.corrupt`). A save or restart that fails shows on its row. The desktop bridge gains `computerCapabilities`, and this-computer status gains `folders`. App-shots settings move from Settings → Machines to this page, which Machines now points to. The agent's `permissions` answer says it honours the screen-control switch; with an older agent the switch shows as unavailable. The `computer-use` page joins the client page list.
- 0383280: User messages can now carry the sender's IANA time zone (`timeZone`) on `user.message` events, steer requests, composer submits and the initial message of a new session. The server validates the name, freezes it with the accepted turn, and the agent sees the sender's local time first, for example `[Message sent Sunday 2026-10-25 09:08 Europe/Oslo (08:08 UTC) by Ada]`. Messages without a zone render exactly as before. The zone is not part of a message's idempotency identity, so a retry that names another zone (or none) replays the original message. Published Sites forward their viewer's zone the same way.

  The SDK client fills the zone automatically on a person's device (browser, desktop app, React Native) from `Intl.DateTimeFormat().resolvedOptions().timeZone` when the caller did not pass one. Server-side callers never attach their own zone. Pass `messageTimeZone: false` in the client options to opt out. When an older server rejects the field, the client retries the message once without it.

  Schedules an agent creates or edits without a `timeZone` now use the zone of the message that asked for them instead of UTC (or, in a turn no person's message started, the chat's latest message that had a zone); an edited schedule keeps its current zone, and UTC applies only when there is neither. The create and update receipts report the zone that was used (`facts.scheduleTimeZone`). Requests from people and schedules that name a zone are unchanged.

- 1534f12: Send feedback on web and in the desktop app attaches screenshots and context, like the phone app. The form offers **Take screenshot** (the desktop app takes a still of its own page without asking, and attaches one as the form opens; browsers use tab capture), **Add image** and paste, up to three images, each removable. `FeedbackDialog` takes `screenshots` and `reportContext`; `webFeedbackContext` (in `@opengeni/react/app/lib/feedback-capture`) reports web or desktop, versions, the page, browser, language, time zone, connection and the last error toasts, which `recordErrorToasts` (in `@opengeni/react/app/lib/recent-errors`) remembers. The desktop bridge gains the `captureWindow` capability and `appVersion`.

### Patch Changes

- f6f112a: Saving a browser recording now works when the browser runs on a machine with a slow link to storage. Previously a save waited for the whole recording to upload inside one request; anything that took longer than a minute failed, and every retry started the upload from scratch.

  The browser host now uploads the recording in the background. A save waits up to 45 seconds and then answers `202` with `retryAfterMs`. Repeating the save with the same `operationId` joins the upload that is already running. The SDK's `saveBrowserRecording` repeats the request until the save completes, or until its signal aborts.

  Staged recording objects are scheduled for deletion on a durable deadline, so a save that is never repeated leaves nothing behind. Controllers that predate background uploads are still waited on in a single request.

- 2dc5e41: An agent's browser recording is now a recording, so it is stored, owned, shared and deleted like any other. Saving one makes a recording whose purpose is `browser`, with one video track from the browser tab whose chunk is the frame bundle the browser host uploads. The worker encodes the MP4 and its action log in the background instead of the API encoding it inside the save request, then the save copies both into the chat's files and publishes the video as before. While the video is being made, the save answers 202 with `state: "encoding"`, and the SDK keeps repeating it as it does while uploading. The recording follows the chat: a private chat's recording is its owner's and private; a shared chat's belongs to the person the agent acts for. Meeting lists show meetings only, and browser recordings have no transcripts. A recording's tracks now say their `kind` (`audio` or `video`) and, for a video, its size and frame count; a recording says its `purpose` and, if its video failed, an `errorCode`. Migration 0945 adds the columns.
- 6f6c356: A chat that an automation will post into now says what it is waiting for. Sessions and session list entries carry `automationWait` (`nextRunAt`, the `event` with its `source` and `eventTypes`, and how many `automations` wait), and the lineage read carries `sessionAutomationWait`, for readers who may see schedules. Only automations the reader can see count, and a source that is private to someone else stays unnamed. `sessionAutomationWaitWords(t, session, { now })` from `@opengeni/react/automations` turns it into a sentence ("Waiting for deploy.finished from Deploys. Next run: Tomorrow, 09:00") and a chip label ("Waiting on Deploys"), and falls back to the plain "Waiting for an event" or "On a schedule" for servers without the details. The sidebar mark, hover card, command menu and chat header use it.
- cccd692: Computer tools that omit targetId now keep working in the window the computer was last observed or acted on in, also in a later turn. The remembered window lived for one turn attempt, so the first such call of a follow-up turn ("do the rest") failed with computer_target_required and the agent had to resend both identifiers. A computer's target list now marks that window with `current: true`, and a call that omits targetId before its attempt used a window of the computer uses it. A window this attempt used still wins, and when the computer has no current window the call still asks for targetId.
- d6c7c4a: The agent now continues on its own after a person finishes setting up a capability from the agent's connect or add-credentials card, instead of waiting for them to say they are done. After setup is verified, the shared chat cards (and the OAuth return handlers) call the new `POST /v1/workspaces/:workspaceId/sessions/:sessionId/capability-continuations` endpoint (`client.continueAfterCapabilitySetup`). The API records one immediate `capability_setup_completed` internal update per card, and only when the capability is now usable in that chat, nobody has written since the card, and the caller is the person whose request it was. The agent sees one short internal update saying the setup is finished and its tools are available. Failed or cancelled setup sends nothing.

  `SessionConversation` and `OpenGeniChat` now render the shared connect card for the agent's OAuth capability requests with no host code, when the person's grant allows every setup step; otherwise the card says the integration can't be connected from here instead of showing a dead end. The session proxy reports a new `chatConnections` client-config field (`false` when its `createSession` hook owns chat tools), and `timelineProps.renderAuthNeeded` still takes precedence.

- dca33ef: On macOS a computer-use batch step that names a button or link by name, when the control has the other of those two roles, now presses or checks the one element of that name once the window's complete reading has settled, and says which element it used, instead of waiting out its timeout and failing. Toggles never stand in, several such elements fail as ambiguous, and a window that never settles fails as before. A computer action receipt lists such actions in its optional `roleStandIns`.
- fb90446: `createEventSource({ kind: "github" })` now adds the workspace's GitHub event source: automations can trigger on pull requests, reviews, comments, issues, pushes, releases and CI results from the repositories the workspace is connected to. GitHub App manifests for public deployments now include the webhook and these events.
- 0826dfd: `createEventSource({ kind: "gmail" })` now adds a Gmail event source for the caller's connected mailbox: automations can trigger on new inbox messages (`message.received`) with sender, recipients, subject, labels and a snippet. Opengeni reads the mailbox history about once a minute while an automation listens, so no Pub/Sub setup is needed. The source is private to its owner.
- a97c71b: The live transcript no longer reconnects over and over when the audio clock and the wall clock drift apart. The browser recorder now places live audio in the recording by its sample count, the same clock the recording uses, so continuous audio is no longer mistaken for a pause, which closed the provider session and opened a new one several times a second until the provider refused more. The live transcriber's backoff now resets only once a session has returned text or stayed up for 30 seconds, because a provider can start a session and refuse it straight away.
- 8bd2c99: macOS asks about fewer privacy permissions. The desktop window grants the microphone (dictation, voice chats and meeting recordings) but no longer the camera, refuses USB, serial, HID and Bluetooth devices, and turns off Web Bluetooth; the app's own local pages get no permissions. On a Connected Mac whose agent works from the home folder, code search skips Library, Music, Pictures, Movies and the Trash unless a path names them, and each of Desktop, Documents and Downloads until the owner has allowed the app to open it. Repository discovery does the same as a safeguard. The Connected Machine instructions tell the agent not to scan those folders unasked.
- 406d1b9: `createEventSource({ kind: "mcp", serverId })` now creates a working MCP event source: automations can trigger on events from MCP servers that offer the MCP Events extension, delivered by webhook or polling. `listEventSourceTypes` lists the server's event types with their argument schemas, and triggers on MCP sources take `arguments`.
- 826b002: Agents can find and read recorded meetings with two new first-party tools. `meetings_search` finds the meetings the person can see by words said or in the title, a named speaker, a start-time range or a product's reference, newest first, with each meeting's speakers and the transcript lines that matched. `meeting_read` reads one meeting's details and its transcript as speaker-named, timestamped lines with names and corrections applied, in parts or for a stretch such as 12:00 to 15:00, and reads the live preview while a meeting is still being recorded. Both are searchable (deferred) tools in the knowledge group and need `sessions:read`. The recordings list in the API and SDK also gains `person`, `startedFrom` and `startedTo` filters.
- 4998a79: Meetings can have a language. A workspace sets the language new meetings are in (`recordings.language`), the recorder picks one per meeting, and both the live transcript and the final transcript use it. The live transcript hears only a few seconds at a time, so detecting the language can drift there, which a named language prevents. In a request, `transcription.language: null` detects the language even when the workspace names one (`RecordingTranscriptionRequest`). ElevenLabs gets Norwegian Bokmål and Nynorsk as Norwegian, the one Norwegian it knows. `useRecorder().start()` also accepts `transcription` for one recording. On a meeting page, a speaker can be named "It's me", which links the name to your account so your own voice can be remembered, and naming yourself offers to remember it. When the workspace doesn't recognize voices, naming someone says once that names won't carry over to later meetings.
- d6c7c4a: New `connections:personal` permission: connect your own accounts and use them in your own chats without administering the workspace. It allows creating, listing and removing only the caller's own (personal) connections, signing in to one's own account through Connect, and turning a reviewed catalog OAuth integration on for personal accounts when it is not on yet (create-only, subject-scoped, no credentials or config, within the organization integration policy). It never covers custom MCP servers, shared or workspace connections, other people's connections, or disabling or reconfiguring integrations. `connections:write` includes it, so existing roles, keys and organization key policies keep their meaning, and workspace Members can now turn such an integration on for their own accounts. Once on, the integration is visible to the workspace's other members as optional; each must connect their own account.

  Organizations can reserve this for admins with the new `personalIntegrationSetup` integration policy setting (`members` by default, `admins`), also in Organization settings → Integrations (migration 0974).

  Embeds: per-user workspaces now get `connections:personal` by default, and the new `identities` option (`"per_user"` or `"shared"`) on the `Opengeni` facade and `createWorkspaceIdResolver` decides it for tenant workspaces: `per_user` adds signed-in tenant users with it, `shared` keeps it off everywhere. `memberPermissions` still overrides both. The shared connect card and the stock conversation's in-chat connect decision use the new `personalIntegrationSetupAccess` helper from `@opengeni/contracts/personal-integration-setup`, offering only a personal connection when that is all the person may do.

- 68b195d: Pull-request review is an automation now, and the first automation API is deprecated. `@opengeni/sdk/automations` (`OpenGeniAutomationsClient`) and `@opengeni/sdk/pr-review` (`OpenGeniPrReviewClient`) are marked `@deprecated`. Their routes, `/v1/workspaces/:workspaceId/automations/*`, `POST /v1/webhooks/automations/:endpointId` and the `/pr-review` registration, repository and GitHub setup routes, answer with `Deprecation` and `Sunset` headers and keep working until January 25, 2027; they are removed in the next major. Use event sources (`createEventSource`) and scheduled tasks with `events` instead; see the migration notes at https://docs.opengeni.ai/integrate/background-agents#moving-from-the-first-automation-api.

  In the web app, the "Review new pull requests" automation template skips draft pull requests until they are ready for review and carries fuller review instructions, the automation form says when a GitHub trigger has no repository to open, and Plugins points to the template instead of offering a new Opengeni Lens setup where event triggers are on.

- 75348a5: A discarded recording stays discarded. Before, if the background upload was saving the recording's progress at the moment of discard, the saved copy could come back on the device. If the server copy was being created at that moment, it stayed on the server. Discard now waits for that save to finish. A server copy created just after the discard is deleted.
- 314522c: A meeting can be renamed while it records. `Recorder.rename(title)` (and `rename` from `useRecorder`) stores the title with the recording on the device: before the server has the recording it goes out with its creation, after that with the next upload pass, so a dropped connection only delays it; once the recording is finalized it goes straight to the server. The recorder snapshot now has the `title`. `RecordingTransport` may include `updateRecording`, which renaming needs once the server has the recording. The web recorder shows the meeting's name while recording, with Rename.
- 3b1d8c1: A workspace can now say how long it keeps meetings. `settings.recordings.retention` takes `transcriptDays`, after which a meeting is deleted with its audio and transcript, and `audioDays`, after which only its audio is deleted (0 deletes it as soon as the transcript is ready). Both count from when the meeting was recorded and apply to meetings recorded earlier too; audio can't be kept longer than the meeting. The worker applies them every few minutes. A meeting whose audio was deleted says when in `audioDeletedAt`, keeps its transcript and speakers, and can't be played or transcribed again (409 `audio_deleted`). The web settings have Keep meetings and Keep audio, with a confirmation before a change deletes anything sooner. Migration 0946 adds the column and the sweep's inventory, whose runtime EXECUTE grant follows in a later release.
- ee4df07: A phone recording no longer loses a chunk at the end. The native recorder writes each chunk file before the recorder counts it, so the background upload could send a chunk and remove it before the recorder read it. That recording was then finalized one chunk short. While a recording is capturing, the upload now sends only chunks the recorder has counted.
- 83682c3: Meetings can recognize people by voice. It is off by default. When a workspace turns on `settings.recordings.voiceprints`, each diarized speaker's voice vector is kept with the transcript. People who agreed to be remembered get a voiceprint learned from the speakers named as them, and new transcripts suggest them by name with a confidence. The new routes are `PUT` and `DELETE /v1/workspaces/:workspaceId/recording-people/:personId/voice`. A member agrees with `self` consent, and someone from outside the workspace with `attested` consent. Turning the setting off forgets every voice. `PATCH …/speakers` takes `rejectSuggestions` to turn a suggestion down. The SDK adds `rememberRecordingPersonVoice` and `forgetRecordingPersonVoice`, `useRecordingPeople` adds `rememberVoice` and `forgetVoice`, and `useTranscript` adds `rejectSuggestion`.
- acac580: The session-only React entry no longer reaches `@opengeni/contracts`. Telling a secret approval card from an ordinary question now comes from the new zod-free `@opengeni/sdk/secret-use-approval` subpath (`secretUseApprovalIdFromQuestionId`, `secretUseApprovalQuestionId`, `SECRET_USE_APPROVAL_QUESTION_PREFIX`), backed by `@opengeni/contracts/secret-use-approval-question`; the contracts root still exports the same helpers.
- 34f54fe: Opening a Site no longer moves its sidebar row, just as opening a chat doesn't. A Site row's time is the latest of its conversations, its newest published version, and the chats that published it (the one that created it and any used to edit it), as far as you can see them. Opening a Site still lists it in your sidebar.
- b7a14bd: `createEventSource({ kind: "slack" })` now adds the workspace's Slack event source: automations can trigger on messages, thread replies, edits, deletions, reactions and channel joins in the channels the Opengeni Slack app is in. Direct messages with the app are never recorded.
- Updated dependencies [c8ddf55]
- Updated dependencies [1988e97]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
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
- Updated dependencies [392db50]
- Updated dependencies [31bca3c]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [627b2f1]
- Updated dependencies [c307566]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [4695d41]
- Updated dependencies [d6c7c4a]
- Updated dependencies [f9f0607]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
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
- Updated dependencies [c194abb]
- Updated dependencies [0383280]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/connect@5.3.0

## 5.2.1

### Minor Changes

- 2d6484c: The relay's `beforeForwardMessage` now sees the context the browser attached to a message or voice entry, as `browserContext`, and can return `browserContext` to replace it (a string) or drop it (`null`), or refuse the action. Live voice calls the hook once per finalized transcript or spoken request, with the entry's `operationId` as `clientEventId` and its `realtimeKind`, instead of once per batch.

### Patch Changes

- Updated dependencies [fb72b9d]
  - @opengeni/contracts@5.2.0
  - @opengeni/connect@5.2.0

## 5.1.2

### Minor Changes

- 5d377a7: `createSessionProxyHandler` gives products the hooks they need to keep their own rules beside the relay instead of a forwarder of their own:

  - `beforeForwardMessage` now runs for every browser action that starts model work: besides messages and voice, `resume` (`POST sessions/{id}/control` with `action: "resume"`), `retry` (`POST sessions/{id}/retry`) and `queue-steer` (`POST sessions/{id}/queue/{turnId}/steer`). Their MCP credential rotations are applied to the chat before forwarding. Its input carries the browser's action key as `clientEventId` (`idempotencyKey` on create), so a product's billing or context can be keyed the way Opengeni deduplicates.
  - Changed: approval decisions and human-input answers reach `beforeForwardMessage` as `delivery: "approval"` and `"answer"` instead of `"send"`. A hook that returns MCP credentials only for `"send"` must now also return them for these.
  - New `afterForward(route, response, context)` sees Opengeni's answer to every forwarded request in the workspace before the browser does, to record what the product keeps beside Opengeni (an upload's owner, a new chat's id, activity), and may return a different `Response`.
  - Every hook finds the route it acts on in `context.route` (`{ method, segments, sessionId }`), so `authorizeSession` can tell reads from changes.
  - When the hop to Opengeni fails or answers 408 or 5xx for an action the relay read that carries a key, the relay sends it once more; Opengeni answers a repeated key with the first outcome. Streamed bodies and unkeyed actions are never resent.
  - With `modelSelection: false`, a retried turn's `model`, `reasoningEffort` and `latencyMode` are removed, as on messages.

### Patch Changes

- @opengeni/connect@5.1.0
- @opengeni/contracts@5.1.0

## 5.0.2

### Major Changes

- 3083c1e: `createSessionProxyHandler` is now a relay: it forwards every Opengeni route and method inside the resolved workspace as the resolved user, so a product with its own sign-in gives its users the same Opengeni they would get natively (chats and their history, queue, goals, approvals and human input, files, artifacts and Sites, voice, schedules, Knowledge), decided by Opengeni's permissions instead of a list in the relay. Outside the workspace it answers only the bootstrap reads (`GET /v1/workspaces`, `GET /v1/access/me` and `GET /v1/config/client`, each scoped to the resolved workspace); a path naming another workspace is a 403. Path segments are forwarded re-encoded, so keys and subject ids in paths work as in the SDK client. Archived history import (`session-imports`) and browser MCP credential rotation stay refused: only the product's server may write either. Request bodies stream through, Opengeni's statuses, error envelopes and content headers are kept, and SSE streams get heartbeats between events.

  Narrow what users can do with the organization key's permissions, the member's permissions (`addExternalWorkspaceMember`, `updateExternalWorkspaceMember`), and the new `refuse(route, context)` hook for routes Opengeni would allow but the product keeps closed (`route` is `{ method, segments, sessionId }`; return `true` for a 404 or a `Response`). Choose what users see with UI props and `SessionApp` presets. `authorizeSession` now also runs for every request that names a chat in `x-opengeni-session-id`.

  Breaking:

  - Removed options and their replacements: `sessionApp` and `office` (the full app and the Excel add-in work without them), `sessionList` (the list is Opengeni's; pass `listProps={{ mineOnly: true }}` to `OpenGeniChat` or `mineOnly` to `SessionList` for the user's own chats), `archive` (`listProps={{ archive: false }}`), `voiceInput` and `realtimeVoice` (the `voiceInput` and `realtimeVoice` component props), `files`, `sandboxFiles`, `artifacts` and `sites` (permissions, or `refuse` for the routes; `editableLiveUrl` is now a top-level option).
  - Newly reachable for a resolved user, within their permissions: every workspace route, including sandbox file reads (`files:read`, without the old workspace-only rewrite), artifact and Site writes (`artifacts:publish`), schedules, Knowledge, chat cancel, workspace pause and resume, and archive with Pause (`sessions:control`). Without a `createSession` hook the browser now creates chats with Opengeni's own create request (MCP credential updates refused), with `chats` defaults filling what it leaves out.
  - Artifact and Site reads are no longer checked against the session that produced them; `authorizeSession` and Opengeni's `artifacts:read` decide (a product that wants the old check calls `getSessionProxyArtifactAssociation` from `refuse`). `downloadSessionProxySiteHtml`, `SESSION_PROXY_SITE_HTML_MAX_BYTES` and `SessionProxySiteHtmlTooLargeError` are removed; Site HTML keeps Opengeni's sandboxing and download headers.
  - Without `authorizeMutation`, mutations with a `text/plain` or `application/x-www-form-urlencoded` body are now refused as well as cross-site ones.
  - The client config no longer reports `sessionCreation`, `archive`, `realtimeVoice` or `sandboxFiles`; `artifacts` is reported whenever the editor's live socket and the user's grant are available. Stock components treat the missing flags as available and keep honoring them from older relays.
  - Create and other responses keep Opengeni's status (for example `202` for a created chat).

  `@opengeni/react`: `SessionList` gains `mineOnly`, and `OpenGeniChat` forwards it through `listProps`.

### Minor Changes

- 487bd43: External users have an inbox. A product's own users (external actors resolved through its organization key) now receive their sessions' questions, approvals, paused goals and agent notifications in an Opengeni inbox, as members do, and `notify_user` delivers to them instead of reporting `no_human_recipient`. `createSessionProxyHandler` relays the user's own inbox: `GET /v1/inbox` and `PATCH /v1/inbox/items/{id}` limited to the resolved workspace, and `GET`/`PUT /v1/inbox/settings`, so the stock app shows it behind a product's sign-in. `PATCH /v1/inbox/items/{id}` accepts `workspaceId` to act only on an item in that workspace. Phone pushes still need an Opengeni native-app sign-in.
- 171cdb7: Organization owners and admins can turn Personal workspaces off under Security & data. Off hides them from the workspace switcher and landing, refuses new chats and schedules there, and routes Slack direct messages to a shared workspace; each person's machines, browsers and vaults keep working from shared workspaces, and existing chats stay reachable.
- 4afe92f: `memberPermissions` now also applies to tenant workspaces. When it is set, the
  `Opengeni` facade and the session proxy add each signed-in user they resolve in
  a tenant workspace with exactly those permissions before the user's first
  request, using a stable onboarding key. Without it, Opengeni's first-use
  defaults still apply. Anonymous visitors keep the defaults, and existing grants
  are never changed.
- 217ed52: Shared chats on a member's personal machine now show one clear notice when another member's messages or worker results are waiting, naming whose work waits and why. The machine owner can continue with that work in one click; other members see that it waits for the owner before they send.

### Patch Changes

- ca3f931: Workspace control events now reach a reader only for chats that reader can see; a cursor-only frame keeps hidden events from stalling the reader. Session start notices accept machinesEnabled so viewers without machine access never request the machine list.
- a9d20b3: Pause chat work atomically before personal archiving, require confirmation for active shared work, and retain explicit hide-only behavior for read-only and embedded proxy clients. Restore does not resume work. Keep sidebar survivors stable across archive completion and overlap independent session response reads without changing transaction or authorization boundaries.
- 6d29c01: Voice calls on WebSocket voice models (Eleven Realtime, SuperGrok and AI Gateway) now start knowing the chat's earlier conversation: it is part of the voice session's instructions, as for hosted GPT Live, instead of messages sent once the socket opens, which Eleven Realtime kept unread. Progress from the agent is sent to the voice model as one update when the person starts speaking or before a requested reply, instead of one message per streamed fragment, so Eleven Realtime no longer rejects it. The connect response's `initialItems` is now always empty and deprecated.
- f975174: The session relay answers `GET /v1/workspaces` with one read of the resolved workspace as the user (an empty list when they cannot read it), instead of listing all of their workspaces and filtering.
- Updated dependencies [487bd43]
- Updated dependencies [a9d20b3]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/contracts@5.0.0
  - @opengeni/connect@5.0.0

## 4.8.0

### Minor Changes

- 3089aaf: Stay calm while Opengeni is updating. The SDK now decodes the parked maintenance answer (`{"error":"maintenance"}`) into an `OpenGeniApiError` with `code: "maintenance"`, `retryable: true` and `outcomeUnknown: false`, without a support reference. `isMaintenanceError` and `OPENGENI_MAINTENANCE_ERROR_CODE` are exported, and `isTransientRequestError` treats the marker as transient.

  In the console and embedded chat, an update or brief outage no longer shows red errors, References, a "Queue needs attention" chip or error toasts. The composer shows one line, "Opengeni is updating. We'll reconnect automatically.", keeps a message sent meanwhile in place with the same idempotency key and delivers it once the API answers, and clears on its own. Reads keep retrying for as long as the maintenance marker lasts. Other transient failures stay calm for two minutes; after that, and for any definitive error, the existing error copy appears. At startup, the web, desktop and embedded apps show "Updating" or "Reconnecting" and continue by themselves when the API is back, with Try again as a secondary action.

### Patch Changes

- e2a641c: Muting replies on a run of a schedule that starts a new chat each time now mutes the whole schedule, so later runs stay quiet. The session menu says "Mute this schedule's replies" there, and `SessionInboxMute` carries an optional `scope`.
- Updated dependencies [85fb89e]
  - @opengeni/contracts@4.8.0
  - @opengeni/connect@4.8.0

## 4.7.2

### Patch Changes

- c6499fc: An agent asked to use the person's own Chrome without naming a profile now opens a connected profile on the computer the agent's session runs on, when there is one, instead of the most recently active profile on any computer. The opened profile and the other connected profiles now say which computer each is on, and mark the one the session runs on, so an agent can tell when it landed on another machine and pick a different profile. Discovering attached Chrome profiles shows the same. The attached-browser list gives each bridge's `sandboxId` and `machineName`.
- a6a1dac: Once an agent uses the native `cua_*` computer tools in a session, `computer_act` and `computer_observe` stop reading elements themselves so the native element tokens stay valid. Their results used to say "The accessibility tree has no readable elements; use the screenshot", which sent agents to pixel clicks on windows full of controls. They now say the session reads elements with `interaction__cua_get_window_state` and to call it, and two such readings are no longer reported as "no element changed". Semantic snapshots carry this as `readByNativeTools: true`.
- Updated dependencies [c6499fc]
- Updated dependencies [a6a1dac]
- Updated dependencies [8301382]
  - @opengeni/contracts@4.7.2
  - @opengeni/connect@4.7.2

## 4.7.1

### Patch Changes

- @opengeni/connect@4.7.1
- @opengeni/contracts@4.7.1

## 4.7.0

### Patch Changes

- Updated dependencies [31095f1]
  - @opengeni/contracts@4.7.0
  - @opengeni/connect@4.7.0

## 4.6.1

### Patch Changes

- e7ca55f: With `sessionApp: true`, creating a chat no longer fails with a new-session draft conflict when the `createSession` hook changes the request. The proxy now clears the new-chat draft the session app sent once the chat exists (text-free, repositories kept, one revision on), and leaves it alone if it changed meanwhile.
  - @opengeni/connect@4.6.0
  - @opengeni/contracts@4.6.0

## 4.5.0

### Minor Changes

- f838cb7: A deployment that ships its own branded build of the browser extension can now name and link it. Set `OPENGENI_BROWSER_EXTENSION_NAME` and `OPENGENI_BROWSER_EXTENSION_INSTALL_URL`. Agent tool descriptions, setup notes and errors, `/v1/config/client` (`browserExtension`), the machine card's Chrome step and the browser panel's install hint then use that name and install link. Without them, everything still says Opengeni Browser and links its Chrome Web Store page, unchanged.
- 3e4426e: Ride out API rolling deploys and short network blips quietly. The SDK client now retries safe JSON reads (`GET`/`HEAD`) that fail with a transport error or a `502`, `503` or `504`: up to 4 attempts within 5 seconds with jittered backoff, honoring `Retry-After`. Tune it with the new `readRetry` client option or turn it off with `readRetry: false`; mutations are never retried. `isTransientRequestError` is exported for callers with their own retry loop.

  In the console, session, session list and workspace reads, the session event stream and the session lookup page keep showing the loading state or the last loaded view through a transient failure and retry on their own, with no error toast. Only a failure that lasts more than 20 seconds shows an error, once, with a Try again action, and the page keeps retrying in the background and recovers by itself.

- 4e8a749: Every Site is a sidebar row, not only Sites with conversations. A Site sits in the project of the chat that created it, and new Site conversations are filed there too. Opening a Site counts as activity for its row, so Sites in use rise and untouched ones sort down. Adds `recordSiteOpened` to the SDK (`POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/opened`), returning `SiteOpenedResponse`.

  `siteGroups[].conversations` can now be 0. An older `@opengeni/react` rail shows such a row with a "0" count until it is updated.

- d0bc2d6: Sites with conversations are rows in the sidebar. Each Site row shows how many conversations it has and their status, sorts by latest activity with other rows and stays in its project. Its conversations are nested under it, collapsed by default, and no longer appear or disappear depending on which session is open. Session lists take a `siteConversations` option: `group` returns complete `siteGroups` for a root page, and `include` lists Site conversations as ordinary rows. Workspace list hints report the viewer's changed Site conversations separately in `siteSessionIds`.

### Patch Changes

- debd64e: When something you can fix blocks the agent, the setup card now appears in the same reply, so you no longer have to ask the agent how. The first case is your own Chrome: if the agent needs it and it isn't connected, a Chrome card shows one step at a time: connect a computer, add the Opengeni Browser extension, then continue. The existing card for allowing a chat to use your personal machine now goes through the same path.
- 68c3907: Refresh the generated Site browser runtime to match the current SDK source.
- e38f20d: The packaged session app opens its workspace for external users behind a session proxy. Their access inventory is empty, so the proxy's `access/me` now carries the workspace's effective grant instead of filtering the inventory, which had left the app showing "This workspace isn't available".
- e22eeca: The session proxy creates chats from the packaged session app. With `sessionApp: true`, a new chat no longer fails with "visibility cannot be set from the browser": the proxy takes the app's first-message id and new-chat draft revision, drops the `visibility` and empty `connectionAccounts` it sends (the server chooses both), and still refuses any other configuration. A browser `modelContext` on create (such as an Excel selection) is now appended after the server's context, as on follow-up messages.
- Updated dependencies [f838cb7]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
  - @opengeni/contracts@4.5.0
  - @opengeni/connect@4.5.0

## 4.4.1

### Minor Changes

- b58a428: The desktop kit now fits a product whose web app has its own routes and its own server.

  - `webPaths` in the desktop kit's config says where the product's web app shows a workspace, a session, the inbox and settings. The app reads links, reopens the last page and opens notifications and menu commands with it. `parseAppLink`, `parseComputerConnectLink` and `computerConnectUrl` take the same `AppWebPaths`; `OPENGENI_WEB_PATHS` is Opengeni's own web app and stays the default.
  - The "Open in app" handoff uses the app's own scheme: `parseAppLink(url, { scheme })`, `appHandoffUrl(url, scheme)` and `openInAppUrl(url, scheme)`.
  - `allowOtherServers: false` hides "Use another server" on the first-run page, and the app then signs in to its own server only. Its messages name the configured server instead of Opengeni's.
  - `agentPath`, `agentConfigDir` and `adoptStandaloneAgent` pass through to `ThisComputer`, so an app can keep its own agent apart from a separately installed one.

- 25d1500: Infrastructure-only session events, such as the idle sandbox reaper terminating a shared box, no longer move a session's `updatedAt`, so stopped sessions keep their real last-activity time in the sidebar and session lists (migration 0904). Sessions and session list entries now carry `hasUpcomingSchedules`, and the sidebar schedule icon only appears for schedules that can still fire. A session whose schedules are all paused or expired keeps a distinct "No upcoming runs" schedule button in its header. Editing only a schedule's timing now refreshes open session lists (migration 0905).
- d295544: Products that embed Opengeni can ship their own branded Excel add-in. The new `@opengeni/sdk/office` entry point has the add-in kit Opengeni's own add-in is built from: the manifest, the workbook link that lets agents run Office.js in the open workbook, Excel theme and selection watchers, per-message workbook and selection context, and a sign-in dialog helper. `createOfficeWorkbookTicket` and `listOfficeWorkbooks` connect and list workbooks per workspace.

  A connected workbook now belongs to one person in one workspace, so agents reach it only from that workspace, and products whose users share one credential stay isolated. The ticket and list routes moved under `/v1/workspaces/{workspaceId}/office/`. `OPENGENI_OFFICE_ADDIN_NAME` and `OPENGENI_OFFICE_ADDIN_INSTALL_URL` set the add-in name and install link agents give when no workbook is connected.

- 614c744: The session proxy can serve a product's Excel add-in: with `office: true`, `createSessionProxyHandler` mints workbook tickets and lists open workbooks as the signed-in user in the resolved workspace.
- 81a516c: Organizations and workspaces can choose the default voice model. Organization → Models → Voice and a workspace's Voice settings gain a "Default voice model" choice: the model a new voice conversation starts with. A workspace follows its organization's choice unless it picks its own, and "Automatic" keeps the previous behaviour (GPT Realtime when available, otherwise the first available model). People can still pick another model when they talk, and a model someone already picked on their device stays their choice while it remains available.

  API: `OrganizationModelDefaults.realtimeDefaultModel` and `UpdateWorkspaceSettingsRequest.realtimeDefaultModel` (a voice model id, or null for automatic or to follow the organization), and the realtime model catalog marks `workspaceDefault` and `organizationDefault`. The packaged voice control starts with the person's own usable pick, then the workspace default, then the organization default. Rolling migration 0903 adds one nullable column.

- 9c0c6d1: Keep the public sandbox recovery response compatible now that every managed backend recovers a lost sandbox. `SandboxRecoverySelection.artifactId` is a required native checkpoint id again, as it was before, so existing SDK readers never receive null there. A portable checkpoint that an automatic Retry restores is named by the new optional `SandboxRecoveryProjection.automaticCheckpoint` (`SandboxCheckpointSelection`, whose `artifactId` is null for a portable archive); `checkpoint` is set as well only when that checkpoint is native. The packaged recovery actions read `automaticCheckpoint` first. Older clients still recover these sessions when the next message is sent; they only lack the Retry shortcut for a portable checkpoint.
- 84c8b32: `createSessionProxyHandler` accepts `sessionApp: true`, so the packaged `SessionApp` runs behind a product's session proxy with no Opengeni credential in the browser (`<SessionApp apiBaseUrl="/api/opengeni" …/>`). The app sees only the resolved workspace and the resolved user's access to it. Its other reads in that workspace, and in chats `authorizeSession` admits, pass through as that user, so Opengeni's permissions decide what they see. A short list of the app's own writes passes too: pinning a chat, moving it to a project, managing projects, the new-chat draft and a chat's tool approval settings. Every other write is refused. Rosters, keys, budgets and administration stay closed even for reads. All existing proxy routes keep their rules, including the host's `createSession` and message hooks.

  Startup error screens no longer name Opengeni, so a product that embeds the app shows neutral text ("Couldn't start", "Under maintenance").

- 84b1a18: Every subscription account now has exactly one owner: the organization, one workspace, or one person, and it is used wherever it reaches and nowhere else. The per-workspace split between a workspace's own copy of an account and the organization's copy, the preference that chose between them, and "Set aside" are gone; each account has one on/off switch. A migration keeps everyone's access exactly as it was.

  The organization's account lists now include `reach` (who each account reaches), and the organization's Models page lists every account once, grouped by provider, with its owner and a summary of how many are on and how many need reconnecting. Accounts that are turned off fold away when a provider has several, and the page no longer reads every workspace's accounts or each account's access one by one.

### Patch Changes

- 524ddde: The desktop app shows an Update button at the bottom of the sidebar as soon as it finds a new version. One click installs it: a downloaded update restarts the app at once, otherwise the download finishes and the app restarts by itself. The app now checks for updates every hour, and the desktop bridge gains an `updates` capability (state, install and change events).
- dbc847f: When an agent is refused a personal (Only me) machine, the Connected Machine card now names the machine it asked for and leads with Allow; other machines and setup fold under "Use a different machine". The card event carries the requested machine as `requestedSandboxId`. If the agent asks again in a later turn, only the newest card stays a full card and earlier ones become one short line, so a chat no longer piles up copies of the same card.
- 60e031c: Voice conversations now pass on what the person said instead of writing their own task for the agent. The voice model is told to relay requests in the person's own words and language, without adding tools, methods or details they didn't say, and to answer directly when the answer is already in the conversation. Each voice request the agent receives now notes that it was relayed and that the person's own words in the transcript take precedence over the relay.

  A voice call that reconnects no longer loses track of things. What was said since the last request carries over to the next request after a reconnect or a same-browser reload. The agent's progress and results for a request made before the reconnect reach the voice model as session context, labelled as work requested earlier in the call, instead of being sent to a conversation item the new connection doesn't have and being dropped. The voice model is also told to pass instructions on to the agent rather than answer them with a promise, and never to state a result, status, name, number or time the agent hasn't reported.

- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [25d1500]
- Updated dependencies [dbc847f]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [a75f55e]
- Updated dependencies [84b1a18]
  - @opengeni/contracts@4.4.0
  - @opengeni/connect@4.4.0

## 4.3.1

### Minor Changes

- 49f2177: Agents can record a browser flow as a video. The new `browser_record` tool starts a recording of a managed or attached browser tab and stops it into an MP4 in the chat's workspace, with a log of when each action happened beside it, and publishes the MP4 so it plays in the chat. Frames are captured only when the page changes, so recording costs almost nothing while a page is still, and the video is encoded on the server, so browser hosts need no video encoder. The SDK adds `startBrowserRecording`, `getBrowserRecording` and `saveBrowserRecording`.
- bb438b0: An open chat now jumps to its newest messages after the connection drops, for example when a laptop wakes from sleep, the network comes back or the stream times out, instead of streaming every event it missed. A gap of 16 events or fewer still replays over the live stream; a longer one catches up the conversation and re-reads the working turn's newest steps, or loads the newest window, and the live stream continues from there. The chat also notices a sleep or a returned network right away instead of waiting for the stream's heartbeat timeout. `streamSessionEvents` and `client.streamEvents` accept an optional `beforeReconnect(cursor)` that may move a reconnect's cursor forward; callers that don't pass it keep exactly-once replay.
- 0e135b2: Add a command menu and keyboard shortcuts. ⌘K (Ctrl+K on Windows and Linux) opens one list of chats and actions: recent chats, actions for the open chat (copy link, pin, rename, mark unread, archive) and general actions, with "Search messages" handing the query to full-history search. ⌘/ opens a cheat sheet of every shortcut. One action registry feeds the menu, the chat row and header menus, tooltips and the desktop menu bar, so a key or label is defined once. `@opengeni/react/ui/context-menu` exports `ContextMenuShortcut`, and the prebuilt `@opengeni/react/compiled.css` includes the new menu's styles.

  The SDK's desktop bridge adds the `menuActions` capability with `DesktopMenuAction` and `DesktopMenuSection`, so the desktop app builds its menu bar from the actions the page reports; older desktop builds keep their static menu. Chat title search matches every word of the query in any order, in the title or first message, instead of one literal substring.

- 03947ed: Keep idle session sidebars quiet using authorized commit-level invalidations on
  the existing workspace live stream. Web and desktop refresh dirty loaded scopes
  within the existing 15-second cadence and reconcile on reconnect/focus. Private
  session IDs are filtered with the same RLS and membership fence as list reads.

  Database hosts using a transaction pooler may configure a separate direct/session
  notification URL. Older servers, external host ACLs, injected database handles
  without a listener, and finite HTTP/1 streams keep their polling fallback. The new
  SDK workspace event is transient and does not advance either durable stream cursor.

- 2963eca: App-shots in the desktop app. When turned on in Settings → Machines, a shortcut (both Command keys on macOS by default) attaches the window you are looking at in another app to the chat you are using: a screenshot plus the window's app, title and the text it shows, including text scrolled out of view. Nothing is sent until you send it, and the attachment can be removed first. The agent receives the window's text as untrusted data inside that message only, so earlier turns stay unchanged. When your computer is connected to the workspace, the agent also learns which machine and window it was, so it can keep working in that window with computer tools; for a browser window it also gets the page address and the browser profile connected through the Opengeni extension, so it can continue in that tab with browser tools. Uploads accept an optional `appShot` description for image files (`uploadFile` in the SDK), and `useFileAttachments` gains `addAppShot`. macOS only for now; Windows and Linux plug into the same capture boundary.
- 579239a: Sites can be duplicated: `POST /v1/workspaces/:workspaceId/published-artifacts/:artifactId/duplicate` (SDK `duplicateWorkspaceArtifact`) copies a Site's current version (HTML, source and requested tools) into a new Site owned by the caller, with the original's visibility. The copy is titled "… (copy)" unless a title is given; its publication, Site Data and history stay with the original. The copy references the original's immutable stored content instead of copying bytes, and a retry with the same key replays only a copy of the same Site.
- ffe09c2: An embedding product can give its agent a few of its own tools from the first request: `toolServer.eager` (and `eager` on a session's `mcpServers` entry or tool reference) now takes a list of tool names. Listed tools are visible from the start and stay visible; the server's other tools remain behind tool search.
- 1b57d74: Eleven Realtime now listens and replies in the person's language instead of guessing. The voice conversation follows the app language (or the browser's) by default, and the voice model menu has a Language page to pick another one. Realtime controllers accept `getLanguage`, the WebSocket connect request takes an optional BCP 47 `language`, catalog entries for models that need a fixed conversation language list their `languages`, and `@opengeni/react` exports `useRealtimeLanguagePreference`, `realtimeConversationLanguage` and `realtimeAppLanguage`.
- 277c99c: Add Eleven Realtime voice models (v1 max and v1 mini) on the shared WebSocket voice path. Workspaces connect their own ElevenLabs API key under Settings > Models > Voice, and the voice model hands work to the Opengeni session through the same delegation tool as the other voices. The SDK exports `SESSION_REALTIME_MODELS` and `isSessionRealtimeModel`, and the WebSocket answer may set `transcriptAudioTags` so clients strip expressive audio tags from transcripts.
- 16781e5: Agents in embedding products no longer see or repeat another product's name.

  - Bundled Skills have neutral names and ids: `builtin:documents`, `builtin:spreadsheets`, `builtin:presentations`, `builtin:sites`, `builtin:visualize`, `builtin:secrets`, `builtin:schedules`, `builtin:projects`, `builtin:skill-management` and `builtin:video-generation`. The former `builtin:opengeni-*` ids stay accepted in requests and stored selections and resolve to the new ids; the SDK keeps them as the deprecated `LegacyBundledSkillId`. `builtin:opengeni-help` and `builtin:opengeni-client` keep their names because they document the platform itself.
  - Agent instructions, Skill descriptions, tool descriptions and the errors and notices agents and people read describe the workspace rather than naming the platform, for example "Insufficient workspace credits." instead of "Insufficient Opengeni credits.".

- 6f150d1: Organizations can set up realtime voice once for every workspace. An organization ElevenLabs key (`elevenlabs` organization provider connection) is used by every workspace without its own key, and organization model defaults gain `realtimeVoice`: per-model voice, language and turn-taking defaults that a workspace uses for a model until it saves its own. The realtime model catalog reports the inherited settings as `organizationVoiceSettings`. Organization custom models stay limited to the model-catalog provider kinds (`OrganizationModelCatalogProviderKind`).
- 9976132: Add pooled weekly subscription utilization, estimated plan-size weighting and reset-aware forecasts with one total remaining bar. Retain observed limit history; organization pools cover organization accounts and workspace pools cover all visible accounts available to that workspace, using each account's total usage. Show five-hour limits only when blocking an account; keep individual account details in the account list.
- 724b529: Session list totals now report an optional `waiting` count of idle sessions parked until they are woken by input or a timer. These sessions remain included in `active` for compatibility. The web console uses the count to show a still clock instead of the working spinner for sessions that are only waiting.
- 4fadd37: Realtime voice settings are configurable. Each voice model offers what its provider supports: Eleven Realtime takes its built-in voices or any voice in the ElevenLabs account's My Voices by voice ID, a conversation language and turn eagerness; AI Gateway and SuperGrok models take their built-in voices. A workspace saves settings per model in the new `realtimeVoice` workspace setting (Settings > Models > Voice, or `updateWorkspaceSettings`), and an embedding app can set them per session with `voiceSettings` on the stock voice control, `useSessionRealtime` and `prestartSessionRealtime`, or `getVoiceSettings` on SDK realtime controllers. The realtime model catalog lists each model's `voices`, `customVoice`, `turnEagerness` and `voiceDefaults` and the workspace's saved `workspaceVoiceSettings`, the WebSocket connect request takes `voiceSettings`, and the SDK exports `RealtimeVoiceSettings` and `RealtimeTurnEagerness`. Nothing changes until a setting is chosen.
- 9508318: Live voice models reached over a WebSocket (AI Gateway voices and SuperGrok) now share one path. `POST …/realtime/websocket` and `client.negotiateRealtimeWebsocket` return the provider socket URL, its subprotocols, the wire dialect and the complete provider session configuration, and `createRealtimeWebsocketTransportStarter` opens any of them; the browser no longer carries per-provider configuration. `sessionRealtimeTransportKind` now returns `websocket` for every such model; `gateway` and `xai-subscription` stay in `SessionRealtimeTransportKind` as deprecated names that are no longer returned. `negotiateGatewayRealtime`, `negotiateXaiSubscriptionRealtime` and the two older transport starters keep working and are deprecated.
- b95784c: Support multiple personal Slack identities with exact-account reconnect, selected-workspace bot availability, and the same bot posting capabilities in scheduled and interactive work. Preserve existing schedule destinations as defaults without adding excluded tools.

  Keep role provisioning compatible with database schemas that predate selected-workspace bot access.

  Add workspace default machines for new chats and schedules that follow the workspace. Preserve accepted execution placement across retries and report unavailable machines without silently choosing another computer.

- 83a467d: Opening a turn's steps now reads large tool outputs as bounded previews instead of whole payloads, so a long turn's steps load in a fraction of the bytes. A row reads its full output once, when it is expanded or when its renderer needs the exact result (screenshots, images, receipts, search results, and custom renderers). Until then its body says the full output is loading, and if that read fails it says the body is a preview and offers Retry. Presented results such as images, published files and Skill or Knowledge writes are still read in full. `listEventPage` and `listEvents` accept `toolOutputs: "preview"`; servers that predate it return exact outputs. `ToolCallItem.outputPreview` and the `ToolOutputPreview` type are new and additive.

  `useSessionEvents().events` now carries those previews for opened turns until a row's exact output is read. A previewed `agent.toolCall.output` payload is marked with `outputPreview` (`truncated: true`, `shape`, `originalBytes`, `previewBytes`); with `shape: "text"` its `output` is the head and tail of the output's text rather than the original value. Code that reads tool outputs from `events` should treat a payload with `outputPreview` as partial, and read the exact event with `listEventPage` when it needs it.

- 67262de: Adds the Ultrafast speed for GPT-6 Astra and GPT-6.1 Sol. When a model offers it, the model picker replaces the Fast toggle with a Speed choice (Standard, Fast, Ultrafast) and shows what the faster speeds cost: 8× usage on a ChatGPT/Codex plan, or the rate multiple on metered routes. A Codex account offers Ultrafast only when its own model list advertises the tier, so the picker shows it only when some account serving the workspace can run it, and an Ultrafast turn is placed only on such an account. Ultrafast requests use `service_tier: "ultrafast"`, and a response served at a lower tier is not counted as Ultrafast. Turns accepted before a model declared Ultrafast keep running unchanged.

### Patch Changes

- bf39d5e: Show ambiguous Connected Machine command outcomes as uncertain instead of successful, including when command details are hidden. Preserve the existing warning to inspect effects before retrying; command execution and retry behavior are unchanged.
- fda625e: Upgrade the Bun runtime, bundler, test runner and package-manager pins to 1.4.3,
  and use exact-pinned tsrs for CLI typechecks while retaining stable TypeScript
  for declaration emission and editor/tooling compatibility. Preserve strict
  protobuf partial-constructor checks under TypeScript 7.1 without changing the
  wire codec, and make existing source annotations compatible with the new checker.
  Regenerate the checked-in Site browser runtime with the pinned Bun bundler.
- b20c9b2: Retain bounded agent-update blocker categories/counts and show their report age
  and elapsed holds in Machines and fleet, without disclosing private session IDs. Distinguish controller work
  from native request admission without changing update safety, killing work or
  adding command deadlines. Older agents that cannot identify a blocker remain
  explicitly unspecified. These diagnostics do not establish the cause of an earlier
  hold whose admission snapshot was not retained.
- 70f0522: A chat whose sandbox workspace cannot be restored is no longer stranded: the current archive can be retried on a new attempt, a cold workspace follows the session's selected sandbox backend, and a person can explicitly continue with an empty workspace. The agent then sees a filesystem-discontinuity notice on every later turn, appended at the end of its history.
- c236847: Live voice connects and answers faster. The microphone is requested alongside the begin request, WebSocket voices prepare capture while the provider session is minted, and microphone audio leaves the browser in 20 ms AudioWorklet frames instead of ~170 ms blocks. `prestartSessionRealtime` lets a host start voice for a session it has just created while it navigates; the session view's `useSessionRealtime` adopts that call. A delegated turn's spoken result is fetched as soon as the session reports the turn's outcome rather than on the next one-second sync.
- 23fed2a: Chat history no longer depends on the server and `@opengeni/react` being released in a particular order. The events API now says when it applies the conversation filter (`X-OpenGeni-Conversation-Filter: 2`, read as `SessionEventPage.conversationFilter`). When a server does not say so, the React history reads keep tool calls in and drop the ones that are not presented in the browser, so an older server that ignores `presentedToolCalls` no longer makes images, published files or Skill cards vanish from history.

  A long turn's model bookkeeping also stops filling the history window: each model call's `agent.model.request` and `agent.model.usage` rows load with the turn's steps. The server keeps the request rows up to a turn's first model response, which draw its startup phase, and every bookkeeping row of a turn that has no other steps, so what the conversation shows is unchanged. `createEmbeddedSessionClient` now keeps `listEventPage` when the base client has it.

- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- 427f2a5: Leave existing standalone agents untouched when the desktop app opens. Explicit
  signed-in setup reuses their service and signed installation, preserving macOS
  privacy grants. Service-backed pause/resume persists across logins; quitting the
  desktop does not stop the service. Permission guidance uses the running agent's
  reported grants rather than probing the desktop app. Existing agents require
  the matching native release with structured service inspection before management.
- 2058cd3: Record the one-off release-policy decision for PR5165. Bendik (bendik@cloudgeni.ai) approved shipping the existing declaration unchanged—SDK/contracts minor and React patch—at **06:21 UTC on October 21, 2026** (PR5165 comment6309551766). This documentation-only patch entry does not replace or change that declaration. The decision is recorded in the append-only exception log in `docs/design/api-compatibility-policy.md` and resolves the previously pending version-policy decision described in the realtime response compatibility note.

  `sessionRealtimeTransportKind` now returns `websocket` rather than the deprecated `gateway` and `xai-subscription` names. Update comparisons and switch branches that depended on those return values. The legacy negotiation helpers and transport starters remain available and deprecated; their continued presence does not preserve the old helper return values or old strict response shape.

  The rationale is that the bounded audit found **no known incompatible production consumer**, not proof of zero usage. Historical Gateway counters exist, callers remain unidentified, and deployed client bundles were not proven. This is an explicit one-off exception to the usual major-version/retained-behaviour sequence, not a security exception or permission to weaken future compatibility review.

  The existing response compatibility disclosure remains applicable: validators must allow `protocol`, `protocols`, and nullable `sessionUpdate`; new clients require compatible server responses and do not gain an old-server 404 downgrade. Published Site embedded chat remains HTTP/SSE, with Site voice pre-existing unsupported and outside this release's scope. This note does not qualify bidirectional rollout/rollback or grant release clearance; independent review and normal release gates remain required.

- 3915617: Document the realtime WebSocket response compatibility boundary. Negotiation responses, including the legacy Gateway and SuperGrok route aliases, now include `protocol` (the wire dialect), `protocols` (WebSocket subprotocols), and `sessionUpdate` (the initial client event, or `null` when the mint already configured the session). Consumers must handle nullable `sessionUpdate` rather than always sending an event.

  Older exported strict response validators reject the added fields. Update custom validators to the current response contract, including these fields and their allowed values; retaining a legacy route or method name does not make its response satisfy the old strict schema. Controlled tests of the old official SDK handshake accepted the added metadata because those methods do not apply that strict response parser. This is not a guarantee for every cached or third-party client, live audio, or deployed authentication path.

  New clients require a compatible server. The new SDK requests `/realtime/websocket` without a 404 downgrade, and the new transport still requires the new response metadata when using an older negotiation method. Serve new client assets only with compatible server responses; rolling back the server while new clients remain loaded is not a qualified compatibility path.

  The bounded consumer audit found no known incompatible production consumer, not zero usage: historical Gateway counters exist, callers remain unidentified, and deployed client bundles were not proven. Validate your own consumers before upgrading.

  Published Site embedded chat remains HTTP/SSE. Site voice was already unsupported and is outside this release's scope; this change does not add Site voice or a Site WebSocket proxy.

  This is a documentation-only clarification. It does not change the transport-kind behavior or settle the separate release-version decision for that change.

- 908c0d3: Dispose warmed audio capture and stop all captured media tracks when realtime WebSocket startup fails, including synchronous socket construction, negotiation and asynchronous opening failures. Successful connection and normal stop ownership are unchanged.
- b603f10: Tool review details now list a Gmail selection by subject and sender instead of bare message IDs. `ToolReviewDetailsPage` items gain an optional `detail` line, which `ToolActionReviewDetails` renders under each row.
- Updated dependencies [f1fd83b]
- Updated dependencies [659c01a]
- Updated dependencies [d81c315]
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
- Updated dependencies [23fed2a]
- Updated dependencies [e4915c1]
- Updated dependencies [16781e5]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9976132]
- Updated dependencies [724b529]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [b95784c]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
  - @opengeni/contracts@4.3.0
  - @opengeni/connect@4.3.0

## 4.2.0

### Minor Changes

- 641e179: Add an opt-in `compute` sandbox backend for Opengeni compute. Each compute sandbox runs the Opengeni machine agent with no credential; its host carries the agent's traffic over one link to a new agent gateway in the API, so the sandbox gets the same session as a Connected Machine and a message to a sleeping sandbox wakes it. Opengeni creates the sandbox's enrollment itself (kind `sandbox`, bound to its sandbox group, never listed or attachable as a Connected Machine), treats the sandbox as a managed sandbox, and deletes it and revokes the enrollment when its group ends. Configure it with `OPENGENI_COMPUTE_API_URL`, `OPENGENI_COMPUTE_API_KEY`, `OPENGENI_COMPUTE_LINK_URL` and `OPENGENI_COMPUTE_IMAGE`; the default backend is unchanged.
- 8c38fe4: An embedded conversation marks itself read while the person watches it.

  - `@opengeni/react`: `SessionConversation` and `SessionConversationView` acknowledge each delivered reply, question or failure for the signed-in person while the timeline is on screen, the page is visible and the window focused (once per reply, never per streamed token, with `acknowledgedThroughSequence` so a late request never hides a newer reply). Unread state, and notifications a server derives from it, then skip replies the person already saw. A hidden timeline, background tab or unfocused window acknowledges nothing; `readAcknowledgement={false}` turns it off. `useSessionReadAcknowledgement` (from `@opengeni/react/session`) does the same for custom layouts. `createEmbeddedSessionClient` passes an optional `updateSessionAttention` through.
  - `@opengeni/react-native`: the native session uses the same acknowledgement implementation, which now retries a transient failure once after a short delay and stops after a permanent rejection.
  - `@opengeni/sdk`: `createSessionProxyHandler` forwards `PUT …/sessions/{sid}/attention` with only `{ unread: false, acknowledgedThroughSequence? }`.

- e018445: Files can be shared like Sites. A file is Only me or visible to the whole workspace; a new file follows its chat, and its owner can share it or limit it again.

  - `client.updateFileVisibility(workspaceId, fileId, { visibility })` changes who can open one file; only its owner can.
  - `FileAsset.ownerSubjectId`, `FileAsset.access`, `CreateFileUploadResponse.access` and `SandboxFileArtifactReceipt.access` say who can open a file (`access.whoCanOpen` is one plain sentence). `ArtifactCatalogItem.ownedByViewer` marks files the viewer can share.
  - `PublishSandboxFileArtifactRequest.visibility` chooses a published file's audience.
  - Opening someone else's Only me file returns `403` with the retained-output reason `"private"`; a missing file is still `404`.

### Patch Changes

- 47eeb80: Site and console chat turns now use the same native authority, tools and execution settings. Remove automatic Site-agent restrictions and forced member profiles; retain normal access checks, approvals and outside-workspace visitor identities. Existing saved member settings and accepted turns are not rewritten. Site authors can explicitly choose narrower ordinary chat settings.
- Updated dependencies [641e179]
- Updated dependencies [e018445]
- Updated dependencies [5715a3e]
- Updated dependencies [47eeb80]
  - @opengeni/contracts@4.2.0
  - @opengeni/connect@4.2.0

## 4.1.3

### Patch Changes

- 404e017: Refresh the injected Site browser runtime so documented `siteAccessId: "current"`
  conversation lists and workspace-scoped composer configuration use the current
  SDK and Site route contract. Check committed runtime freshness before CI builds
  and exercise its actual generated bytes over the host bridge and preview transport.
  - @opengeni/connect@4.1.2
  - @opengeni/contracts@4.1.2

## 4.1.1

### Minor Changes

- 04019de: Make computer offers client-aware: connect directly inside a desktop app, preserve the account and workspace in an app handoff from the browser, and let embedded products supply their own downloads and connection flow without a terminal-command fallback.

### Patch Changes

- afff3f9: Managed browsers on Linux machines no longer fail requests with ERR_NETWORK_CHANGED when containers, bridges or VPN interfaces come and go on the machine. Each managed Chromium now runs in its own network namespace bridged to the host by pasta, keeping the person's UID, host localhost servers, DNS and the DevTools endpoint working. Machines without pasta or user namespaces launch as before, and browser_open then adds one plain line saying page loads can fail when the machine's network changes.
- 57e3a3e: Expose actionable Connected Machine credential-expiration diagnostics without overriding live runner authority. The matching native agent pauses refused transport credentials, renews recoverable grants, and persists reconnect-required state only after an explicit permanent renewal denial. Deploy the API and release the updated agent for the complete recovery behavior.
- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- Updated dependencies [afff3f9]
- Updated dependencies [57e3a3e]
- Updated dependencies [9be9a82]
  - @opengeni/contracts@4.1.0
  - @opengeni/connect@4.1.0

## 4.0.4

### Minor Changes

- f010292: When an agent's Skill, workspace instruction or Knowledge save is refused, the chat now tells the person. A "Not saved to Skills" (or workspace instructions, or Knowledge) row appears beside the agent's reply and stays visible when the turn folds. It appears only for genuine refusals: Agent learning is off where the change would be saved, the chat isn't allowed to make the change, or the agent was started from a Site page. It says why in plain words and links to Agent learning settings or the item. Mistakes the agent can correct and retry itself, such as citing evidence the destination's readers can't see, show no row. Previously a refusal was visible only inside the folded tool call, so a request to remember something could be lost silently.

  The refusal travels as a content-free `_meta["opengeni/learningRefusal"]` fact on the tool result (destination, reason and the targeted Skill ID only), which the model never sees. New exports: `learningRefusalFromToolOutput` and the `LearningRefusal` type from `@opengeni/sdk/learning-refusal`; the full fact from `@opengeni/contracts/learning-refusal`; and `LearningRefusalActionsProvider` and `LearningRefusalPlace` from `@opengeni/react`, which let a host open the right page. `NoticeItem` gains an optional `learningRefusal`.

- e2e75c0: "Use this computer" is now a reusable kit, so any product's desktop app can let its agents work on the person's own computer the way the Opengeni desktop app does.

  - `@opengeni/agent-host` runs the connected-machine agent from a desktop app: it downloads and signature-checks the agent (or uses one bundled in a store package with `bundledAgent`), connects it with a personal enroll token, pauses and resumes it, and on macOS walks the person through Screen Recording, Accessibility and Input Monitoring with a guide window beside System Settings that names the app and ticks off each switch as it is turned on.
  - `@opengeni/sdk/this-computer` holds the shared shapes (status, permissions, error codes, the host interface) and `allowAgentsOnComputer`, which grants the person's agents standing use of their computer, so no chat has to ask again.
  - `@opengeni/react/this-computer` has the screens: the setup dialog (intro, download progress, one permission at a time, done), the sidebar offer, the settings panel with pause, resume and turn off, and the conversation card that turns this computer on from a chat inside the desktop app and, elsewhere, says whether the person's computer is ready or where to get the app. Every word is in the message catalog under `thisComputer.*`, so a product translates them, and names its own agent, with the rest of its text; the look follows the og design tokens, with the kit's own stylesheet in `@opengeni/react/this-computer.css`. What macOS itself calls things (its permission lists and buttons) is quoted in the Mac's own language: English is built in, and a host adds others with a `MacSystemNameCatalog`.
  - The Opengeni web app now uses these screens in the desktop app: the rail offer, a "This computer" panel on the Machines page, and "Use this computer" as the connected-machine card's action when the chat runs inside the desktop app.
  - Conversation steps that find machines, move onto one and back, and use its screen now read plainly ("Looked at the screen", "Typed “hello”") from catalog keys, and a deferred tool run through `tool_invoke` is shown as the tool it ran.

### Patch Changes

- 2f6b8bd: A desktop observation now says when the accessibility tree is partial. When CUA stops reading a window early (a slow or very large app runs out its time budget, or the element limit is reached), the semantic snapshot carries `incomplete` with the reason and how many found elements were not read, and the model's text view ends with a line saying the tree is partial and to use the screenshot for anything not listed. Before, a partial tree looked complete, so a model could conclude a visible control did not exist.
- 9fb9db3: A refused move to another machine now says why. Moving a running chat onto a personal (Only me) machine is refused with the new `chat_busy` code, a machine the person may not use with `personal_machine_not_permitted`, and a machine that is gone with `stale_pointer`; only a real simultaneous move is reported as `concurrent_swap`. Previously every refusal was reported as a concurrent swap. `useMachines` now shows plain copy chosen by the code and never the server's `reason` text, which is written for agents and logs.
- 79ec9fd: Let a machine owner move a running chat to their personal Connected Machine. Record the click as consent for the current logical turn, retain it across replacement attempts, and recheck ownership and access before each operation without exposing other personal machines or resources. Remove the obsolete busy-chat refusal.
- 6ab7b55: sandbox_file_publish now publishes files of any size object storage accepts in one upload (up to 5 GB), not only files under 25 MiB. Files up to 25 MiB are still read through the API. A larger file is hashed where it lives and uploaded by the sandbox or Connected Machine straight to a signed storage URL, so its bytes never pass through the API. The signed URL stays in a private file outside the workspace, and the file is checked against its digest before and after the upload, so a file that changes mid-upload is reported, not published. The resulting workspace File ID works for browser uploads like any other, so an agent can upload, for example, a 190 MB app bundle through a web form.
- a22ed79: Preserve the seat_limit_reached error and bounded upgrade action through the public API error envelope and SDK.

  Allow optional legacyStripePriceIds in subscription catalogs so existing subscriptions keep synchronizing after current Stripe prices change. New purchases still use only the current price.

- 5b10fc9: Opening a conversation reads each resource once, and reopening a recently viewed one draws at once.

  - Session, queue, lineage, goal and human-input reads now report the session sequence they reflect (`X-OpenGeni-Session-Sequence`), so the shared event feed's opening burst no longer re-reads what the first read already covers. Opening one conversation drops from 11 requests (16 inside `OpenGeniProvider`) to 7 (8 with the provider's contract check). Older servers that do not send the header keep the previous refresh behaviour.
  - `OpenGeniProvider` no longer runs its reconnect repair on the first open of a conversation; reconnects still repair every view.
  - When the host retains reads (`OpenGeniProvider retainReadsAcrossMounts` or the new `useRetainedReads(client)`), reopening a conversation draws its last timeline, details, queue, goal, lineage and open questions from memory on the first render and refreshes behind it, with no spinner. Retained conversations are kept in memory only, per client object, within the event-browser byte budget; the composer draft is always read fresh.
  - Workspace-scoped client config reads join one request per client and workspace (`readClientConfig`).

- 24b346d: Using this computer in a second workspace no longer fails. A person's own computer already serves every workspace they belong to on the same server, so connecting it in another workspace now reuses the existing connection and only lets the person's agents there use it, instead of setting it up again (which the server refuses). Turning it off in one workspace takes back only that workspace's standing permission (new `disallowAgentsOnComputer`) and keeps it on elsewhere; it is disconnected when the last workspace stops using it.
- Updated dependencies [e7113e3]
- Updated dependencies [2f6b8bd]
- Updated dependencies [9482fe0]
- Updated dependencies [2a81601]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [79ec9fd]
- Updated dependencies [5927aae]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [a22ed79]
  - @opengeni/contracts@4.0.0
  - @opengeni/connect@4.0.0

## 3.4.0

### Minor Changes

- ceaf911: Browsers: a browser whose working directory was copied or restored (for example after a machine's disk was replaced) can now be continued from that copy instead of staying unavailable. `inspectBrowserSessionWorkingCopy` reports why the copy is refused and, when it can be adopted, the exact digest of its bytes; `adoptBrowserSessionWorkingCopy` adopts exactly those bytes under the browser's existing control authority, and `getBrowserSessionWorkingCopyAdoption` reports an adoption's recorded outcome, without changing it, when a reply was lost; retrying the same adoption settles one that stopped part way and never repeats a step. How recent the copy is stays explicitly unknown. Only controller-owned derived entries are left out of the copy, and inspection lists them. An adopted copy is never replaced by an older checkpoint afterwards, the directory it replaced is kept, and every step is journaled so a crash at any point is finished or reported, never guessed. Supported on Linux machines only for now. When a preserved browser is refused, its error now says why and what to do next.
- c594c1d: The session list can show only your workstreams. `mineOnly=true` (with `view=page`; SDK `listSessionPage`/`listSessionSummaryPage` `mineOnly`, React `useWorkspaceSessions` `mineOnly`) keeps a workstream when any session in its tree was created by you or received a message you sent directly; agent-relayed messages and service turns do not count. Matching roots list their children in full, totals follow the filter, and the response echoes `mineOnly: true`. The web sidebar's view menu adds an "Only mine" option. A new online index (`session_turns_human_prompt_subject_idx`, built concurrently in rolling migration 0799) keeps the probe to one index lookup per tree session.
- 7998676: Add an inert subscription-plan catalog, organization plan state, non-rollover period credit accounting, and database-enforced human seat caps. Expose optional plan funding and seat information in billing balances without enrolling existing organizations.
- 7998676: Add default-off organization subscription checkout, paid-invoice plan synchronization, immediate paid upgrades, period-end changes/cancellation, and hosted portal endpoints with typed SDK methods. Serialize Stripe customer creation across billing entry points and recover duplicate subscriptions without treating their payments as prepaid credit purchases.

### Patch Changes

- 28844d8: Opening a new browser makes two fewer API round trips. A create that launches the browser now returns `initialView` with the tab inventory and the opened tab's observation exactly as the controller produced them, so an agent's browser_open no longer lists targets and observes again. Replayed, failed and older-controller creates omit it, and callers fall back to reading as before. The tool result the model sees is unchanged.
- 60191f6: No API changes. Republishes the 3.3.0 packages on a main whose CI is green again: Site test fixtures and the generated MCP action catalog are aligned, the desktop artifact browser test is mapped in the change-impact plan, and changesets that name only ignored packages no longer block Version PRs.
- Updated dependencies [28844d8]
- Updated dependencies [ceaf911]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
  - @opengeni/contracts@3.4.0
  - @opengeni/connect@3.4.0

## 3.3.0

### Minor Changes

- 38ac98e: Run Site AI privately per viewer through native sessions, with optional headless
  inline results and app-defined prompts. Keep app work out of ordinary workspace
  discovery, preserve native permissions and accounting, and expose private-safe
  per-Site AI costs and separate platform metrics in Insights. Usage retains limits.

### Patch Changes

- Updated dependencies [38ac98e]
  - @opengeni/contracts@3.3.0
  - @opengeni/connect@3.3.0

## 3.2.2

### Minor Changes

- a0c35a1: Add the signed remote vault protocol `opengeni.vault.v1`. `@opengeni/contracts/vault-provider-wire` defines its bounded request and response schemas; item metadata has no value fields. `@opengeni/vaults` adds `createRemoteVaultProvider`, which signs each request with the connection secret, verifies signed responses, pages inventory without silent truncation, and reports an uncertain write as `provider_outcome_unknown` instead of retrying it. Server-side embedders can serve their own password manager with `createExternalVaultReceiver` from `@opengeni/sdk/external-vault-receiver`. It checks the signature, request age and replay, maps Opengeni's account, workspace and user to the host's tenant and user on every request, and records writes in a caller-owned durable store keyed by idempotency key.

### Patch Changes

- Updated dependencies [a0c35a1]
  - @opengeni/contracts@3.2.0
  - @opengeni/connect@3.2.0

## 3.1.2

### Patch Changes

- 17d61c6: Schedules no longer stay stuck without anyone knowing. When no later run can start until a person acts (its chat is paused or gone, a pinned account or machine is unavailable, or the run is refused for good), the schedule pauses itself and its owner gets one inbox notice saying why and what would unblock it. When runs keep failing or being skipped for a reason that may clear by itself, the owner is told once after three in a row. The notice goes away when a run succeeds or the schedule is resumed, paused or deleted, and the schedule page and API show the current blocker.
- 74a259d: People signed in to the web app can again start a Codex sign-in from a workspace's Models page, disconnect a connected agent, and revoke a personal API key. These requests carried no JSON body, so the browser guard on their routes refused them with "You don't have permission". A contract test now fails when any client call to a browser-guarded route omits the JSON body.
- Updated dependencies [17d61c6]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
  - @opengeni/contracts@3.1.0
  - @opengeni/connect@3.1.0

## 3.0.0

### Major Changes

- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

### Minor Changes

- 9a15dda: `actInBrowser` no longer requires the three causal fences. Omit `expectedTargetGeneration`, `expectedDocumentGeneration` and `expectedFrameId` to act on the tab's current document; the API reads them from the live browser in the same request instead of needing a separate target-state call first.
- db3efc5: Sites can now be published to the web. A Site's owner or a workspace admin can give it its own address under the deployment's Sites domain (for example `team-crm-4k9x.opengeni.site`) and choose who can open it: workspace members, invited people who sign in with their email, or anyone, with anonymous visitors as guests. Published Sites keep their Site Data and embedded agent, but their direct tool calls return 403 (tools need a person's session in the console), and only a workspace admin can give the embedded agent workspace tools (guests get them only with `agent.guestTools`). Site code reads the viewer with `site.viewer` and starts sign-in with `site.auth.signIn()`, and no Opengeni credential reaches the Site. Collections gain a guest rule (`none`, `read`, `append`, `own`). Embedded agent use is paid by the organization under a limit profile (free, credits, unlimited or custom) per workspace and per Site. Visitors can report a Site, and managers can take it down and restore it. Breaking: Site HTTP is limited to an explicit operation allowlist (`SITE_OPERATIONS`) in every host, so a console Site that called other API routes through the bridge is now refused; an agent started from a Site page may send workspace API writes only to its tools, its conversations, files and content, and other writes return 403. The SDK adds `getSitePublication`, `updateSitePublication`, `unpublishSite`, `checkSiteHostname`, `takeDownSite`, `restoreSite`, `listSiteAbuseReports`, `updateSiteAbuseReport`, `getSiteLimitProfile`, `updateSiteLimitProfile` and `authorizeSiteViewer`; `ArtifactSandbox` and `SiteView` accept a `viewer`; agents get `site_publication_get`, `site_publication_update` and `site_hostname_check`. Publishing is off until `OPENGENI_SITES_DOMAIN` is set.
- 957f6ee: Sites can have their own SQL database. Where a deployment turns on Cloudflare storage (`OPENGENI_SITES_CLOUDFLARE_STORAGE_ENABLED`, `OPENGENI_SITES_GATEWAY_INTERNAL_ORIGIN` and the gateway secret), a Site's owner can enable a per-Site SQLite database, one Durable Object per Site in the Sites gateway, next to Site Data. Agents define schema migrations and named queries with the new `site_sql_*` tools (`site_sql_inspect`, `site_sql_enable`, `site_sql_migrate`, `site_sql_define_query`, `site_sql_query`, `site_sql_run`, `site_sql_execute`, `site_sql_export`, `site_sql_import`, `site_sql_reset`), and Site code runs those queries with `site.sql.run(name, params)` from `@opengeni/sdk/site`. Sites never send SQL; each query has an audience (`everyone`, `signed_in` or `managers`), and `:viewer` is bound from the verified viewer. Statements are checked against an allowlist (one statement per named query; no ATTACH, VACUUM, extensions or PRAGMA writes; no recursion in named queries; no reserved `_cf_`/`_og_` names, even as string literals; schema changes only through migrations), results are bounded, unique and primary-key violations return `conflict`, and rows read, rows written and storage are metered in `usage_only` mode under the Site's limit profile (`OPENGENI_SITES_SQL_*` settings). Data can always be exported as SQL, CSV or JSON, in pieces with a cursor for large databases (`exportSiteSql` takes `cursor` and `maxBytes` and returns `nextCursor`); export, inspect and dropping a database keep working after the flag is turned off while the gateway stays configured. `signed_in` queries need a viewer signed in as a person, guests' write queries count against the Site's guest write limit, and only Site page calls count toward the monthly caps. An agent started from a Site page gets the page's reach: it cannot manage Site SQL and `site_sql_run` runs only the named queries the page itself could run. Postgres keeps the settings, migrations and queries in new FORCE-RLS `site_sql_*` tables so a database can be rebuilt. The SDK client adds `getSiteSql`, `updateSiteSqlSettings`, `migrateSiteSql`, `defineSiteSqlQuery`, `deleteSiteSqlQuery`, `runSiteSqlQuery`, `querySiteSql`, `executeSiteSql`, `inspectSiteSql`, `exportSiteSql`, `importSiteSql` and `resetSiteSql`. Without the settings nothing changes.

### Patch Changes

- 664368a: Browser and computer session list requests accept optional `associatedSessionId` and `includeTerminal` filters, applied in the database. Agent `browser_open`, `computer_open` and `interaction_discover` request only live sessions tied to their own chat instead of the whole workspace history, so opening a browser no longer slows down as a workspace accumulates sessions.
- 2077293: When an agent switches to or runs on someone's personal (Only me) machine that the chat is not allowed to use, the swap now returns a typed refusal (`personal_machine_permission_required` or `personal_machine_not_permitted`) with a plain reason saying how the owner can allow it, and leaves the chat's route unchanged. Previously the tool failed with a raw database error. One-off `run_on` calls give the same reason.
- 37169cd: The published `@opengeni/sdk/site-bridge-host` entry now ships its built file, and client page reports accept the console's Site sign-in page (`site-auth`).
- Updated dependencies [501bb83]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [d367818]
  - @opengeni/contracts@3.0.0
  - @opengeni/connect@3.0.0

## 2.0.1

### Patch Changes

- e8d18da: Cut the 2.0 lockstep line again for the production release, with the subscription account e2e tests matching the "Enable account" switch.
- Updated dependencies [2ea5f7b]
  - @opengeni/contracts@2.0.1
  - @opengeni/connect@2.0.1

## 2.0.0

### Major Changes

- 945c247: Remove protected-fill site authentication. Agents now log in by typing `{{secret:…}}` references with ordinary browser `fill` or `type` actions, so `POST …/auth-runs/:authRunId/protected-fill`, `protectedBrowserAuthFill`, `AuthRunResource.protectedFill`, `ProtectedAuthFillRequest`/`ProtectedAuthFillResponse`, `SiteAuthFieldPurpose`, the `connection_fields` and `human` site-auth authorities, the `awaiting_secret` auth-run state and `pendingFields` are gone. Site-auth connections keep `external_provider` authorities. This removal ships in SDK 2.0.0 without the usual 90-day deprecation window, as an explicit exception to the API compatibility policy.
- 6861501: Schedules use the owner's current connector accounts on every run instead of a saved snapshot. Saving a schedule no longer stores which accounts were connected at that moment, so a reconnected, renamed or newly added account is picked up by the next run, and an account that was removed is simply no longer used.

  A person can still pin accounts on a schedule that starts its own session, with `pinnedAccounts` on create and update (`[]` unpins everything). A pin narrows only its own connector; every other connector keeps following the owner's current accounts. Agents, API keys and services cannot pin accounts (403). A schedule that posts into an existing chat has no pins: that chat supplies its connectors and the owner's current accounts.

  When a pinned account can no longer be used, the run goes ahead without that connector and never substitutes another account; the run records it in `degradedAccounts`. Set `pinnedAccountsRequired: true` to skip the run instead.

  Migration: `connectionAccounts` and `connectionAccountsFrozen` are removed from schedule requests and `ScheduledTask.agentConfig`, and `attachableAccounts` is removed from `ScheduledTaskPolicyDrift`. Requests that still send `connectionAccounts` for a schedule are rejected; send `pinnedAccounts` only for an account a person chose, or nothing to follow the owner's current accounts. A database migration turns every saved account snapshot into the default behaviour. Session and message `connectionAccounts` are unchanged.

- 945c247: Variable Sets are replaced by vaults. Secrets live as items with fields in vaults owned by a task, a person ("Only me"), a workspace or the organization, and agents use them through `{{secret:Vault/Item/field}}` references that resolve when a tool, command or browser action runs. Existing Variable Sets were migrated to vaults with the same ids and values.

  Removed: the `/variable-sets` and `/environments` routes (now 410 `variable_sets_removed`), `PUT /sessions/:sessionId/variable-sets`, the `variableSetIds`/`variableSetId`/`environmentId` request fields on sessions, forks, drafts and schedules and `defaultVariableSetIds` on rigs (now 422 when they carry a value), `OpenGeniClient` `listVariableSets`, `resolveVariableSetAttachments`, `createVariableSet`, `getVariableSet`, `getVariableSetVariable`, `updateVariableSet`, `deleteVariableSet`, `setVariableSetVariable`, `deleteVariableSetVariable`, `updateSessionVariableSets` and the deprecated `*Environment*` aliases, their types, and React `useVariableSets`/`useEnvironments`.

  Added: `client.vaults(workspaceId)` (vault, item, field-history, reveal, session vault policy and 1Password routes), the vault wire types, `vaultErrorCode`/`vaultErrorDetail`, `vaultPolicy` on session create and schedules, and React `useVaults`, `useVault`, `useVaultItems`, `useVaultItem`, `useVaultFieldVersions`, `useSessionSecrets` and `useVaultsApi`. Read fields that carried the old selection (`variableSetIds`, `variableSetId`, `environmentId`, `defaultVariableSetIds`) remain on responses as inert, deprecated legacy data.

  This removal ships in SDK 2.0.0 without the usual 90-day deprecation window, as an explicit exception to the API compatibility policy.

### Minor Changes

- e03f1ff: Usage allowances can count usage that spends no Opengeni credits. Set `unbilledUsage: "list_price"` on a workspace allowance to count model calls on connected subscriptions, workspace or organization keys, and deployments without credit billing at their configured list price, and to admit those turns against the workspace and member ceilings. The default, `"ignore"`, keeps allowances credit-only.
- 40e2542: Expose optional cached usage snapshots on already-authorized model-account choices. Preserve partial and unknown readings, snapshot timestamps and historical reset times without polling providers or changing account eligibility or visibility.
- 4532435: Codex Apps keeps working when a workspace routes models through its organization's Codex accounts. The workspace's designated Apps account now loads, and its token refreshes persist, through the Apps designation itself instead of the model-routing pool; that authority still reaches only the designated account, owned by this workspace and its current owner. Turning Apps off (`DELETE /v1/workspaces/:workspaceId/codex/apps`) now works in every routing mode, so `apps.canDisable` is accurate.

  Apps no longer posts an authorization card every time it sets up a turn. A card appears only when an Apps tool call needs one, at most once per turn, and an unusable designated account is reported with the new `tool.auth_needed` reason `designated_credential_unavailable` instead of `refresh_failed`. Clients should treat unknown reasons generically, as before.

- 496ce55: Manage each connected account on a connector page. OAuth start accepts `newAccount: true` to sign in a further account instead of re-authorizing the first one. The web connector page now offers a per-account Reconnect (only for accounts that need it), a confirmed Remove that deletes exactly that account, and an Add account action beside the list. Accounts whose sign-in never finished are labelled as such. The header action that only disables the connector now reads "Turn off for this workspace".
- c08dfcd: Connector tool rows read short. A connector tool call now shows the connector's logo (when the host passes `resolveProviderLogo`, otherwise the usual icon) and a short label such as "List issues · Done". The account is named only when the connector has more than one account in the turn ("Get issue · kari@example.com"); approval cards say "Linear" or "Linear · kari@example.com" instead of the full route label. Tool display metadata gains optional `connector` and `providerDomain` fields, and older events with the long route label show just the tool name. The model still gets the full account description.
- 3822e5f: Turning Opengeni credits off in a workspace (`allowCreditModels: false`) now stops every credit meter, not only credit-billed models. Paid web search and web fetch are no longer offered to the agent (a call already offered is refused with a message that names the switch), knowledge search falls back to keyword results (`fallbackReason: "credits_disabled"`; `mode: "vector"` returns 403), and paid knowledge indexing waits without calling the embedding provider and resumes when credits are turned back on. The model catalog reports a credit model blocked only by the switch with the new availability reason `credits_disabled`, which the React picker labels "Opengeni credits off". Both enum values are additive; clients that do not know them keep their existing fallback.
- 3962da3: Sessions keep one subscription account choice per provider on the shared subscription core, as they did before it. Work on one provider's model never reads, replaces or clears another provider's pinned account, so switching back to the pinned provider's model uses the pinned account again, and a session can hold a pin for each provider. Choosing "automatic" for Codex changes only the Codex choice. A pinned account that was deleted now waits for a new choice instead of silently pinning a different account. Migration 0733 rekeys the bindings table in a rolling-compatible way; a session still holds one binding until the next drained provider cutover.

  The neutral model-account API lists all provider choices in `bindings`. Choosing an account changes only that provider's choice. Returning to automatic accepts an optional `provider` to clear only that choice; omitting it resets all explicit choices, preserving the original whole-session action.

- c4dd318: Support for native desktop clients. `@opengeni/sdk/app-links` parses server addresses and `opengeni://` app links the same way in mobile and desktop apps. `ClientConfig` gains the optional `connectedMachines` flag, which tells a client whether the deployment accepts connected machines, so it only offers to connect the computer it runs on when that can work.
- 8017d94: Embedded chats no longer carry Opengeni's own defaults into your product. In `SessionConversation` and `OpenGeniChat`, live voice is now opt-in (`realtimeVoice={true}`, or `createSessionProxyHandler({ realtimeVoice: true })`, which now reports `realtimeVoice: true` in the client config), so a call never spends credits or asks for the microphone unless you turn it on. The working indicator says "Thinking…" instead of the console's playful phrases; the new `genieLoading` prop sets your own copy or visual. The session proxy accepts `visitor: true` from `resolve` for anonymous visitors: they get no attach button and their uploads are refused unless the handler sets `visitorUploads: true`. A proxy with `files: false` now also reports uploads off, so the stock composer hides the attach button it could not serve. Explicit `realtimeVoice`, `attachments`, and `files` settings keep working; the Opengeni web app is unchanged.
- 5b4a738: Products that attach their own MCP server to sessions can now let workspace admins choose Allow, Ask first, or Block for each of its tools, or for all of them at once. `getSessionMcpToolPermissions` and `updateSessionMcpToolPermissions` read and save those choices by the server's id and exact URL. Saved choices replace the session's `requireApproval` recommendation from the next run, and Opengeni enforces them like any connector permission, so a run that reaches an Ask tool waits for a person to approve it. Changing these permissions needs `capabilities:manage`, so an agent cannot change its own.
- 334c470: Add an optional idle-session archive. When a deployment enables it (`OPENGENI_SESSION_ARCHIVE_ENABLED`, Helm `sessionArchive.enabled`), sessions with no activity for `OPENGENI_SESSION_ARCHIVE_IDLE_DAYS` (30 by default) move their bulky content to object storage as a verified bundle plus a readable transcript, keep their readable timeline, and become read-only. Sessions expose `retention`, and `keepLive` (on create or via `updateSessionRetention`) exempts a session permanently.
- 96d7167: People can give agents full access to their inbox. A third choice under "What agents can do here" on the Inbox page (and in the app's Settings) lets any agent working for the person see every open item (questions, approvals, paused goals, replies and notifications, needs-you first, with their session) and snooze, unsnooze or dismiss any of them through `inbox_tidy`, so they can ask an agent to catch them up and clear what's done. Agents still never answer a question or decide an approval for the person; dismissing one only clears it from the inbox. The other two choices keep their behavior. SDK: `InboxTidyPolicy` gains `"full_access"`.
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
- 945490f: A connected machine can switch between This workspace and Only me in place, keeping its enrollment, sandbox id, credentials and live connection, so chats, schedules and the installed agent are not registered again. The Machines page gains **Who can use it?**, a dialog that summarizes what one confirmation does, backed by `POST .../machines/:enrollmentId/audience/preview` and `PUT .../machines/:enrollmentId/audience` (`previewMachineAudience` and `changeMachineAudience` in the SDK). Narrowing applies everything in one transaction: the owner's chats stay (shared ones stay shared, usable only by the owner) and their running attempts are re-authorized; other people's chats move off; turns that may no longer use the machine end as cancelled through the terminal `authority_change` interruption; the owner's Workspace schedules on it become Only me (or pause) and other schedules pause; and each affected person gets one inbox notice. Only a second live connection of the same computer blocks the switch. The worker reads the machine's current audience on every operation, so running sessions follow the change without a rebuild and the agent needs no restart or upgrade.
- 8e878ac: Turn screen control on for an already-connected machine, in place, with no reconnect, token or human click. `POST /v1/workspaces/:ws/machines/:enrollmentId/screen-control` (SDK `enableMachineScreenControl`; agent tool `connected_machine_enable_screen_control`) records the consent on the enrollment without a new credential generation. It then sends the live agent the new `credential_renew` control op, and the agent renews its credentials with its install-key proof. The response is `active`, or `pending` with `offline`, `agent_update_required`, `renewal_failed` or `reconnect_required`. Pending consent applies automatically on the machine's next Hello. Each change records a `connected_machine.screen_control.allowed` audit event with the actor.

  Agents advertise `Capabilities.credential_renew`. Mac agents report Screen Recording, Accessibility and Input Monitoring (`MacDesktopPermissions`) on Hello and desktop heartbeats, which surface as `runtime.macPermissions`. `runtime.capabilities.screenControl` says whether the live agent holds the consent. `POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings` (SDK `openMachinePrivacySettings`) opens one of those System Settings panes on the Mac. The Connected Machine card shows **Turn on**, then walks the missing Mac permissions from what the machine reports.

- 9701372: Agents can notify another member of their workspace. `notify_user` takes an optional `recipient` (email or member name); it reaches that member only while they allow other members' agents to notify them in that workspace, a per-person setting that is off by default (`GET`/`PUT /v1/workspaces/:workspaceId/inbox/member-notifications`, `getMemberNotifications` and `updateMemberNotifications` in the SDK). Otherwise the agent gets a clear refusal, as it does for non-members and for sessions that work for no person. Inbox items now carry `sender` (who the notification came from) and `sessionAvailable`: another member's private session is never linked, titled or opened from the inbox or the phone notification. Inbox items are kept per recipient, so one key can reach the owner and a teammate separately, and `notification_withdraw` can withdraw one member's copy.
- da01634: Add a provider-neutral explicit model-account choice for sessions and a person's own personal-fallback opt-in. `GET`/`PUT /v1/workspaces/{workspaceId}/sessions/{sessionId}/model-account` lists the workspace's shared accounts and the caller's own personal accounts with whether each can be chosen, and sets or clears an explicit choice; the database still decides, so a personal account is accepted only for its owner's private session or Personal workspace while personal accounts are allowed. An ownerless session lists every account as not choosable (`session_has_no_owner`). `GET`/`PATCH /v1/organizations/{organizationId}/me/model-account-preferences` reads and changes only the caller's own opt-in; turning it on wakes waiting turns so they can fall back at once. The SDK gains `getSessionModelAccount`, `setSessionModelAccount`, `getModelAccountPreferences` and `updateModelAccountPreferences`. Rolling migration 0729 adds the owner's own access to their preferences row and nothing else. `isCodexAccountEvent` in `@opengeni/react` also matches `model_account.selection.changed`.
- ab3306a: Organizations can set model-account settings once and lock them for every workspace: rotation, cross-provider failover and its fallback order, whether personal accounts are allowed, and personal fallback. A shared workspace's administrators can override any setting the organization has not locked, and a locked setting cannot be overridden by anyone (enforced in the database; locking clears existing workspace overrides). New routes `GET/PATCH /v1/organizations/:organizationId/model-account-settings`, `GET /v1/organizations/:organizationId/model-account-settings/overview` and `GET/PATCH /v1/workspaces/:workspaceId/model-account-settings` (SDK `getOrganizationModelAccountSettings`, `updateOrganizationModelAccountSettings`, `getModelAccountSettingsOverview`, `getWorkspaceModelAccountSettings`, `updateWorkspaceModelAccountSettings`) report each effective value with its source: the organization, the workspace, or locked by the organization. Migration 0724 is rolling and changes no existing effective setting.

  Models settings now edit exact model fallback order, per-provider rotation and their organization locks, support workspace inheritance resets, and paginate the effective-settings overview with per-entry sources. A separate personal preference requires the person's opt-in; organization permission never opts them in, and they can withdraw a prior opt-in even while use is disallowed.

- eb68b58: Notification webhooks now carry the notification itself. `session.notification.posted` deliveries include its bounded `key`, `title`, `subtitle`, `body`, `facts`, `link`, `urgency`, `replaced`, and member `recipientSubjectId`/`sender`, and `session.notification.withdrawn` includes its `key`, on both workspace and organization lanes. Other event fields are never copied. When Opengeni notified nobody because the session works for no person (an API key or service started it), the event and its webhook carry `undeliveredReason: "no_human_recipient"`, so an integration can deliver it itself.

  Deployment policy no longer narrows an explicit request silently. A resolved agent configuration now reports `unavailableReasons` next to `unavailable`, naming why each capability is off. Updating a session's tool policy with first-party tools the deployment disables now fails with 422, naming every such tool and the allowed set; tools echoed from the session's stored selection or defaults are still filtered as before, so a later policy change never blocks an unrelated edit.

- e125c0c: Organizations can set model defaults once for every workspace: the default model for new work, Allowed models and context compaction limits by model. Each workspace follows them until its admins change a value for that workspace, and every row says which it uses: "Following Acme" or "Changed for this workspace", with a way back. The organization's Models page opens with these defaults, and workspaces that change any of them are marked in its workspace list. Allowed models and Context & compaction opened from the organization's page now edit the organization's defaults instead of one workspace.

  SDK: `getOrganizationModelDefaults`, `updateOrganizationModelDefaults` and `deleteWorkspaceModelAccessPolicy`; the workspace model policy reports its `source` and the `organization` policy, compaction policies report `organizationTokens`, and the default model can come from the `organization`. Workspace settings accept `sessionDefaults: null` to follow the organization again. Rolling migration 0690 adds the organization table and removes workspace policy rows that allowed every model, which already read the same as no row.

- 3426850: Personal API keys: an organization member can create a key (`ogp_…`) that acts as them. A script or outside agent using it does what that person can do in the organization right now, capped by the key's access setting, and shows up as them, including on the organization MCP server. A changed role applies on the next request, suspension pauses the key, and leaving the organization revokes it. Keys are created in Organization settings > Developer with a choice of access and an expiry of 30, 90 (the default) or 365 days, or never; the key is shown once. People see and revoke their own keys; owners and admins see and revoke everyone's. Only the person, or an agent or key with their full access, can create one, so a limited key never mints a broader one. New routes `GET|POST /v1/organizations/:id/personal-api-keys` and `DELETE …/:apiKeyId`, with SDK methods `listPersonalApiKeys`, `createPersonalApiKey` and `revokePersonalApiKey`. Migration `0722` is rolling: older API instances read a personal key as having no access.
- 412671a: Connect a machine just for yourself. `mintEnrollToken(workspaceId, { scope: "user" })` mints a one-machine command whose machine only the signed-in person can use, in every workspace they can open; `scope: "workspace"` (the default) shares it with the workspace as before. Only a verified person can mint a personal command: someone signed in, or a credential acting as them (a personal API key, or an organization key acting `asUser`). A key, service or agent acting as itself gets `422`. The owner is always the caller, the command is single-use, and the machine is created only if that person is still a member when the command runs. A personal machine reconnects only from the workspace it was first connected from; elsewhere the command answers `409` and changes nothing. The response now says which `scope` and `allowScreenControl` it granted; an older server omits `scope` and mints a workspace command, so check it before showing a personal command. Machine cards label access as "Only me", "Workspace" or "Organization" (`machineScopeLabel`). In the web app, the Machines page and the chat's machine card share one Connect a machine dialog: choose who can use it (Only me by default), screen control (off by default) and Mac, Linux or Windows, copy one command, and the same dialog confirms the connected machine, with Use in this chat from a conversation.
- 63bf721: Prepare a complete personal or workspace MCP connection once, with non-secret headers and protected secret-field mappings. People enter only the missing key in the conversation card; authorized agents that already have credentials use the same native Connect verification and storage lifecycle without another confirmation card.

  Connection, installation and receipt writes are atomic. Exact retries do not repeat verification or create duplicate accounts. The agent path intersects frozen attempt permissions with live ownership, selection, policy and execution fences, and never makes new tools available inside an already accepted attempt. Existing OAuth and explicit account selections remain separate and unchanged.

  Deploy matching API and worker packages before using direct agent setup. Historical attempt catalogs without the frozen permission snapshot do not gain new setup authority.

- 3a4a435: Organization privacy settings: owners and admins choose whether new chats and schedules start as Workspace or Only me, and whether admins see Only me schedule summaries. Deployment settings can turn Only me off, require the Workspace default, or require admin summaries, and organizations cannot widen past them.
- 14343e4: Leftover records no longer block making a chat Only me. The private visibility change now settles them in the same transaction: turns stuck `queued`, `recovering` or `waiting_capacity` on an idle chat are cancelled, RunState rows, questions and capacity waiters on finished turns are ignored, a finished background-command result carrying someone else's authority is cancelled, and schedules that can no longer run stop counting (rolling migration 0768). Work the person can see (a running or parked response, queued messages, an active goal) answers a typed `active_work` conflict unless `UpdateSessionVisibilityRequest.stopActiveWork` is sent; with it the change cancels that work, pauses the goal, interrupts a response a worker is executing and then completes, answering a retryable `stopping_active_work` with the same idempotency key if the worker is slow. New owner-only `GET /v1/workspaces/:workspaceId/sessions/:sessionId/visibility/preview?visibility=private` (SDK `previewSessionVisibilityChange`) reports that work and any block stopping it would not clear; the console shows one summary and one "Stop work and limit to me" confirmation. Blocks that protect another person's authority are unchanged.
- 2b8ee21: Nothing in a chat refuses making it Only me any more (rolling migration 0769). Another member's authority is dropped by the change: their pending updates are cancelled, a subscription account choice pointing at their personal connection is removed, and a pending update that later arrives with someone else's authority on a private chat is stored cancelled. A live voice session ends. Schedules, sandbox processes, file operations and viewers no longer count. `SessionVisibilityWork` gains `liveVoice`, `otherPeoplePendingUpdateCount` and `otherPeopleAccountChoiceCount`; any of them, like running work, needs `stopActiveWork` ("make private anyway"). The visibility preview's `blocker` is deprecated and always `null`. The console skips the dialog when nothing is in the way and otherwise shows one short list with a single button.
- 6861501: Scheduled task reads now include `accountPlan` for a viewer who can act on the task: for each connector, whether it follows the owner's current accounts (`default`) or uses accounts a person pinned (`pinned`), which accounts a run would use if it started now, and any pinned account that can no longer be used. It is resolved at read time from the owner's live connections and never stored.

  The schedule page shows this as an Accounts section, and a pin that can no longer be used can go back to the owner's current accounts in one step.

- a81a567: Schedules can now be Only me, like chats. An Only me schedule is visible only to its owner through the API, the agent's schedule tools and Slack, and each run creates an Only me chat owned by that person after rechecking that they may still create one. A schedule that posts into an Only me chat or saves to personal knowledge is always Only me; existing ones become Only me. Workspace admins see other people's Only me schedules only as a summary (owner, cadence, status, last run and 30-day cost) and can pause them, but never see their name, message or runs. `ScheduledTask.visibility` reports the audience, create and update requests accept `visibility`, and `GET .../scheduled-tasks/private-summaries` and `POST .../scheduled-tasks/private-summaries/:taskId/pause` serve the admin summary. The schedule form asks who can see it, and the Schedules list marks Only me schedules.
- 6861501: Schedules that start their own session now follow the workspace's default connectors at each run, the way a new chat does. A schedule created without choosing tools stores `agentConfig.toolPolicy` (`{ mode: "workspace_default", excludedMcpServerIds }`) instead of a copy of the defaults, so a connector the workspace adds later reaches its next run. Its `tools` list only connectors added on top, and an edit that does not name a policy keeps the existing one. Creating a schedule with an explicit `tools` list and no policy still gives it exactly that list.

  The schedule editor shows what the next run gets and saves defaults a person turns off as exclusions. Agent schedule tools cannot set `toolPolicy`; their reads report where a run's connectors come from (`configuration.connectors`).

  Migration 0754 moves agent- and service-created schedules that start their own session to follow the defaults, keeping their saved tools as additions. A list a person created directly is kept exactly.

- 945c247: Add the shared contracts for vaults and secret references: vault, item, field and version schemas, vault policies and limits, the `{{secret:…}}` reference grammar and tokenizer, secret resolver types, the `secrets` agent capability, the `secrets:use` permission with aliases for the older variable-set names, and `kind: "secret"` human-input questions with write-only `secretAnswers`. Add the shared password generator and TOTP helpers. The new `@opengeni/vaults` package holds the vault provider interface, a provider registry, shell splice signatures, and test doubles under `@opengeni/vaults/testing`.
- cb9e426: Secrets: every vault row opens again, and 1Password connections are manageable.

  - Fixed vault, item and connection rows that only opened when their title or timestamp was clicked. A page-wide hit-area rule on the Secrets pages covered each row's full-width click target.
  - Connect 1Password is a visible button on Secrets. The flow asks who can use the connection first (Only me, This workspace or the organization), links to 1Password's guide for creating a service account, and names plans in plain words.
  - Settings › Secrets lists 1Password connections with their owner, linked vaults and any token or sync problem. A connection's page links more vaults, replaces the token in place (linked vaults keep working) and disconnects it (unlinks its vaults; nothing is deleted in 1Password). A vault's Replace token action now updates its connection instead of creating a second one.
  - Vaults are grouped by who can use them; a vault linked from 1Password shows which account it comes from and links to it.
  - New API routes `GET /connections/1password/service-accounts`, `PUT /connections/:connectionId/1password/token` and `DELETE /connections/:connectionId/1password`, with SDK methods `listOnePasswordConnections`, `replaceOnePasswordToken` and `disconnectOnePassword`.

- e8c3557: Admin access for a session now has a time limit. It lasts one hour by default; the person giving it can choose 8 hours, a day or no limit, and can change the limit while it is on. Access ends by itself when the time is up. `PUT .../admin-access` accepts `{ durationHours }` (1 to 720, or null for no limit), and `SessionAdminAccess` reports `expiresAt`.
- 5cdfbaa: Owners and admins can give one of their own sessions admin access. When the organization allows it (Organization settings > Security & data > Agents, off by default), "Give admin access…" in a session's header menu lets its agent find and run every organization action the person can, across all workspaces, through `admin_actions_search`, `admin_action_describe` and `admin_action_call`. A small shield beside the session title shows it is on and turns it off. Access is checked on every call and ends when either switch is turned off or the person stops being an owner or admin. SDK: `getOrganizationAgentAdminAccess`, `updateOrganizationAgentAdminAccess`, `getSessionAdminAccess`, `grantSessionAdminAccess`, `revokeSessionAdminAccess`.
- 8cf9e0a: Compact session list entries (`listSessionSummaryPage`) now include optional `model` and `reasoningEffort`, so navigation surfaces can name the model a session runs on without loading its detail. The value is the latest started turn's model and effort, or the session's stored default when an explicit model change is newer or no turn has started yet; it costs two fixed index probes and one primary-key lookup per row. They are display-only: `getSession` remains authoritative for the composer default. When the SDK projects an older server's full pages, the fields carry each session's effective model.
- 7852cda: `createSessionProxyHandler` accepts `sites: true` to read the workspace's Sites without naming a session, so a host can show a page that belongs to the workspace rather than to one chat with `SiteList` or `SiteDetail`. Reads use Opengeni's own authorization for the signed-in user; rollback and status changes stay closed.
- 11779ba: Add optional per-task usage limits. A root session can carry a limit in USD micros of API-equivalent model usage (the pre-margin provider list-price estimate) shared by all of its child agents. New model requests are refused once recorded usage reaches it; requests already running finish, so usage can go above it. Set it with `usageLimitMicros` on create or `setSessionUsageLimit`, read it with `getSessionUsageLimit`; both verify the server's echo. A reached limit is a typed `session_usage_limit_reached` refusal and a `segmentLimit: "session_usage_limit"` stop, never a credits error. New producers are gated by `OPENGENI_SESSION_USAGE_LIMITS_ENABLED` (default off); persisted limits are always enforced.
- 66b3026: Sites now have an audience, like chats and schedules: **Only me** or **Workspace**. An Only me Site is visible only to its owner, everywhere it can be reached: the Site page, versions, content and downloads, the artifact library, Site tools and Site conversations; admins cannot see it, as with an Only me chat. New Sites start shared unless `visibility` is set when creating one over HTTP; Sites agents publish start shared and are owned by the person the agent acts for. The Site page shows who can see it and gives its owner a "Share with workspace" action (and "Limit to me" while Only me is allowed), each confirmed first. Only the owner changes the audience, through `PUT /v1/workspaces/{workspaceId}/published-artifacts/{artifactId}/visibility` or the SDK's `updateWorkspaceArtifactVisibility`; agents cannot. Sites expose `visibility` and `ownerSubjectId`, and artifact catalog items for Sites include `visibility`. Existing Sites stay shared with the workspace; migration 0737 records their owner.
- 844c089: Sites can now save data. Every published Site gets persistent collections of JSON records and files that survive new versions: Site code uses `site.data` (list, get, insert, put, patch with conflict detection, delete, increment, count, batch) and `site.files` (upload, list, url, delete) from `createOpenGeniSiteClient()`, with no credentials in the Site. Each collection's access mode decides what viewers may do (shared, shared read, per viewer, append only), enforced by the server; the Site page itself always acts as a viewer, and an Only me Site's data stays its owner's. Agents and scheduled tasks manage data with new `site_data_*` and `site_files_*` tools, and the Site page has a Data tab for the people who manage the Site. Quotas, write limits, per-Site and per-workspace limits on schema-checking time, and usage metering (usage only, no charge yet) apply. Hosts opt in by giving `createSiteToolBridge` a pinned Site and `fetchResponse`; older hosts report `site_data_unsupported`.
- 7f3f19f: Expose the stock new-conversation controller and view used by `OpenGeniChat`.
  Keep uncertain retries tied to their original creation, preserve newer text,
  files and model choices through native draft handoff, and support opt-in
  voice-first creation without a synthetic prompt. The session proxy preserves
  browser creation idempotency keys unless its server hook supplies its own.
  Simple embeds continue to use the same one-component API.
- 35fb6fd: Connect portable subscription serving, candidate-aware durable recovery, and exact shared-session personal consent to the shared core. Preserve accepted models, authority and canonical history while executing an administrator-configured fallback. Add lease-backed, idempotent subscription selection and switch events. Runtime activation remains deployment-gated; remote-compaction conversion is not enabled.
- 7bf1a02: Add per-workspace, exact-model compaction preferences with atomic independent
  reset, shared effective-limit projection and a discoverable Models settings page.
  Add the verified native Haiku 5.5 profile with a 95k compaction default and tiered
  comparison pricing. Keep request-byte safety independent of token preferences.
- a13bf1a: A person can have the phone alerts for their agents' questions and approvals arrive time-sensitive, so they break through Focus on iPhone while the agent waits on them. `InboxSettings` gains `timeSensitiveNeedsYou` (off by default; `GET`/`PUT /v1/inbox/settings`, `getInboxSettings` and `updateInboxSettings` in the SDK). The web Inbox settings and the mobile app's Notifications settings offer it. Replies and failures stay ordinary alerts, and an agent's own notifications keep the urgency the agent gives them.
- a91718c: Workspaces can turn off Opengeni-credit models in one step. The workspace setting `allowCreditModels: false` (`PATCH /v1/workspaces/:id/settings`, SDK `updateWorkspaceSettings`) blocks every model billed in Opengeni credits, including credit models added to the catalog later. The allowlist stays as it is, whether the workspace has its own or follows its organization's. Session creation, messages, schedules, goals, child agents and the omitted-model default all honor it, and so do credit-funded live voice and voice input (where credits are billed; voice input falls back to a connected subscription) and managed video generation. Paid web search and knowledge embeddings are not affected. The model-policy responses report it as `allowCreditModels`; saving or removing an allowlist never changes it. The React live-voice control labels a model refused for this reason "Credits off".

### Patch Changes

- 04ebc42: A session whose next turn the runtime refused to start (an admission block, such as a rejected database claim) no longer reads as "Waiting on you" with nothing to answer. It now reads as "Stuck" in the session header, lists, hover details, sub-agent rows and the timeline divider, on the web and in the native app. The web session notice is titled "Stuck" and, for a rejected claim, says nothing is needed from the person. The native session screen shows a matching card with a Try again action (Resume), and its composer offers Send instead of Stop while the session is stuck. Session list entries now carry `admissionBlock`, and the SDK's `Session` type gains the optional `admissionBlock`. New helpers `sessionDisplayStatus` and `sessionAdmissionBlocked` return the display status `blocked`, and the native timeline messages gain `stuckTitle`, `stuckBody`, `stuckAccessBody`, `stuckRetry` and `stuckRetryFailed` for hosts that swap copy.
- 055015d: Browser action receipts now say which element each locator resolved to: its role, name, reference, and the nearest dialog, landmark, menu or toolbar around it. A "Close" that hit the page header instead of a dialog is now visible in the receipt. Controllers add the field only when the caller asks for it, and never store it in their operation journal, so older and newer API and controller versions keep working together.
- 1ee99c1: Report a crashed browser tab as a definite, non-retryable `tab_crashed` diagnosis with open-a-new-tab guidance through browserd and the API. Previously the API turned it into a generic "temporarily unavailable, retry" outage, so agents kept retrying a dead tab.
- 1756cfe: Preserve a typed tab_not_responding diagnosis and recovery guidance when page-scoped CDP commands time out. Reads and pre-input failures are definite; actions whose input was already sent retain uncertain effects and must not be replayed automatically. Healthy tabs remain usable.
- 851cbdc: Protect Codex extra credits by default, add revocable per-account spending consent with included-allowance-first rotation, and allow organization accounts to pause without disconnecting. Preserve unknown balances as null in usage responses.
- 121f6ed: A new chat without a goal no longer logs failed `GET .../goal` 404s in the browser console. `GET /v1/workspaces/:workspaceId/sessions/:sessionId/goal?absent=null` answers 200 `null` for a goal-less session (without the opt-in the 404 is unchanged, and a missing session is always 404). The SDK adds `findGoal`, which sends the opt-in and resolves `null`; the session proxy forwards it. `useGoal` reads through `findGoal` when the client has it (falling back to `getGoal` and its absorbed 404 otherwise), and no longer re-reads a goal-less session when the stream's opening events race the first read, so an embedded Opengeni chat makes one successful goal read per new chat. A goal set later still arrives through its `goal.*` event.
- 0c6f5c4: Require verified human identity for personal Inbox access and include session mute methods in the browser SDK.
- 8e7cb8d: Allow release bundlers to remove unused contract validators, including their nested schema construction. Used schemas remain eager, retain their exact validation and JSON-schema behavior, and add no first-request initialization work.
- 4d8eb5e: Removing a Connected Machine no longer refuses because a conversation that points at it has a queued, paused or recovering turn. Those conversations are detached like idle ones and their next attempt uses no machine; only a live machine lease or pending lease recovery still blocks removal.
- 38b1ba1: Use Opengeni in product copy and Slack manifest defaults, add a clearly labeled staging icon, and accept both current and historical Slack installation names without rewriting saved credentials or receipts. Expose the Opengeni chat facade while preserving the existing `OpenGeni` export and public identifiers.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- 5441ac9: Include the existing session message-status and target tools in the SDK's first-party tool-name type so it matches the API contract.
- 726bdc1: Add `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/skills` and SDK `updateSessionSkills` to replace the Skills a session carries itself. It uses the session's tool-policy version, applies from the next turn and records a `session.skills.updated` event; an agent can only remove Skills.
- a51c96e: Workspace tools and the host Site tool bridge now share one in-flight catalog request across concurrent callers. A caller's abort cancels only its own wait, failed loads are not cached, and calls rejected on the same stale digest share one post-rejection refresh. Site calls checked against an unchanged catalog entry may now succeed from an older catalog digest; the API echoes that digest.
- 35fb6fd: Let a personal subscription account's owner, when also an organization administrator,
  explicitly share that account through the existing access editor. The form explains
  consumer-plan limits and requires a chosen workspace reach before sharing. Other
  administrators cannot discover or convert someone else's personal account.

  Migration 0752 adds the owner- and version-fenced transition. The connection identity,
  encrypted credentials, quota, pins and accepted history stay intact. Old personal
  resource authority is revoked, never reinterpreted as shared authority. Conversion
  and the requested reach commit together; stale versions, conflicting upstream
  identities and invalid reach leave the personal account unchanged.

- c676ae8: Recognize the `secret_search_cursor_invalid` vault error code in the SDK's vault error types and `vaultErrorCode`, matching the API contract.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [e03f1ff]
- Updated dependencies [c2f4153]
- Updated dependencies [de2d721]
- Updated dependencies [055015d]
- Updated dependencies [1ee99c1]
- Updated dependencies [1756cfe]
- Updated dependencies [40e2542]
- Updated dependencies [6861501]
- Updated dependencies [bfed4f1]
- Updated dependencies [4532435]
- Updated dependencies [f96605f]
- Updated dependencies [496ce55]
- Updated dependencies [3822e5f]
- Updated dependencies [3962da3]
- Updated dependencies [c4dd318]
- Updated dependencies [ce7b403]
- Updated dependencies [445baf4]
- Updated dependencies [5b4a738]
- Updated dependencies [334c470]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [c13d080]
- Updated dependencies [061ae01]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [945490f]
- Updated dependencies [8e878ac]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [4cb80a9]
- Updated dependencies [eb68b58]
- Updated dependencies [38b1ba1]
- Updated dependencies [6960770]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [63bf721]
- Updated dependencies [3a4a435]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [71c42bf]
- Updated dependencies [a390b9e]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [7ce535f]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [a91718c]
  - @opengeni/contracts@2.0.0
  - @opengeni/connect@2.0.0

## 1.4.4

### Patch Changes

- 6384dbd: Negotiate native desktop click continuation so viewers send the first click immediately and submit the real second click while its HTTP receipt is pending. Require the exact completed first operation plus one-use native delivery proof, preserve painted-frame coordinates and geometry, and reject failed, unknown, expired or unrelated continuations without replay. Later viewer input waits for both outcomes; Linux physical input serializes without queuing independent background AT-SPI actions. Background native mutation admission fences click proof through completion, cancellation and panic so overlapping work cannot restore authority.

  Keep bounded original Window keyboard/clipboard identities across read-only refreshes, with live object, process, geometry and focus revalidation. Preflight whole key batches before input, and reject Window pointer points covered by another X11 client. Preserve uncertain outcomes after any possible input delivery.

- Updated dependencies [6384dbd]
  - @opengeni/contracts@1.4.4
  - @opengeni/connect@1.4.4

## 1.4.3

### Patch Changes

- c0c0f74: `new OpenGeni({ apiKey: process.env.OPENGENI_API_KEY! })` at module scope no longer breaks `next build` (or any import) where the key exists only at runtime: a missing key now fails each request with "Opengeni requires an apiKey. Set OPENGENI_API_KEY in the server environment." instead of throwing during construction. The session proxy also logs the cause of any unexpected `proxy_error` 500 on the server (the browser still gets the generic message), so host configuration mistakes are no longer silent.
  - @opengeni/connect@1.4.3
  - @opengeni/contracts@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/connect@1.4.2
- @opengeni/contracts@1.4.2

## 1.4.1

### Patch Changes

- 9145bad: Connector catalogs no longer offer connectors that cannot connect on the current deployment. Some providers refuse OAuth self-registration (Asana, HubSpot, Front, Box, Dropbox, Canva, Vercel, and others). When the deployment has no operator-registered OAuth client for such a provider, the catalog reports `runtime.operatorOAuthClient.configured: false` and connector discovery hides the row. Rows that are already connected stay visible.
- be95071: Live voice for embedded chats. `createSessionProxyHandler` now forwards the realtime model catalog and the live voice call routes (begin, connect, heartbeat, end, activate, transcript sync) as the resolved end user, with Opengeni's usual `sessions:control` and call-ownership checks; `beforeForwardMessage` sees voice start and transcript saves as `delivery: "realtime"`, and `realtimeVoice: false` turns it off. The stock `OpenGeniChat` composer shows the live voice button when the workspace offers an available voice model.
- 1f112d5: An expired or revoked server API key no longer shows end users a raw `OpenGeni API 401: authentication required` message. `OpenGeniChat` and `SessionConversation` in `baseUrl` mode now say "Chat is unavailable right now. Ask an administrator for help." (other load failures use the same brand-neutral copy as the rest of the UI), and the session proxy logs one server-side warning telling the developer to create a new key and update `OPENGENI_API_KEY`.
- 784e862: The session proxy's SSE heartbeat now defaults to 5 seconds instead of 15. Bun.serve (and Hono on Bun) closes a connection that sends nothing for 10 seconds by default, so quiet chat and workspace event streams dropped and reconnected every 10 seconds, and showed up as repeated 500s behind the Vite dev proxy.
- f290348: Signup credits now pay for dictation and live voice like general credits. Admission counts their remainder, each voice charge is allocated to them first, and balances report `coversVoice` on those grants. Other model-scoped promotional credits still do not cover voice.
- e852eb7: Voice input never deletes a real dictation on Cancel, Escape, or when live voice takes the microphone: anything longer than a few seconds stops and stays saved on the device to transcribe or discard explicitly, and an Escape already handled by a dialog or menu is ignored. A dictation left behind by a closed or crashed tab is offered again as soon as the app reopens instead of after the owner timeout. A transcript that was never inserted is offered plainly ("Insert it into your draft?") rather than as possibly duplicated. Dictation shows elapsed time and warns before the automatic stop. Saved/error explanations wrap instead of truncating, and on phones (including container-responsive embeds) they take the controls row while Pause, Stop, and Send stay. Fixed dictation failing after a remount (React StrictMode) because the recording store was reused after close. Live voice: a definitive failure before the first connection, including a blocked or missing microphone, ends the call and keeps an actionable reason visible next to the voice button until the user dismisses it or tries again (no "OpenGeni API 409" prefix or reference id); autostart makes one attempt instead of looping; the model menu says "Opengeni"; and a disabled start control names its blocker. `useVoiceInput` exposes `recordingStartedAt` and `maxRecordingSeconds`. A slow microphone prompt no longer fails live voice in a session that had an earlier call ("Realtime lease version changed"). The dictation start error is dismissible, live voice taking the microphone clears a stale one, and starting dictation retires a stale live-voice start failure, so the two never show side by side. Voice credit copy no longer says "out of credits" to an account holding only free chat credits.
- Updated dependencies [9145bad]
- Updated dependencies [f290348]
  - @opengeni/contracts@1.4.1
  - @opengeni/connect@1.4.1

## 1.4.0

### Minor Changes

- 5a0c6f3: Add configurable Azure GPT Live hosted voice through the existing realtime controller, preserving connected subscriptions and workspace providers. Persist timed transcript fragments across connection rotation and graceful stop.
- e0ccba8: Goal controls and sub-agent chats in the stock embedded chat.

  - `createSessionProxyHandler` serves the session goal: `GET goal`, `PATCH goal` forwarding only `{ status: "paused" | "active" }` (a browser rationale is dropped; other fields are refused), and `DELETE goal`, the proxy's only `DELETE` route.
  - `SessionConversation` shows the goal in its chrome with Pause, Resume, and Clear when the client can reach goals. An older proxy's 404 reads as "no goal".
  - `SessionConversation` takes `onOpenSession`, forwarded to the timeline's sub-agent cards and the chrome's child updates. `OpenGeniChat` defaults it to opening the child chat in place.

- 8e11301: Make the stock `OpenGeniChat` work end to end behind `createSessionProxyHandler`.

  - Generated images and video, published files, and browser or computer screenshots now display in an embedded chat. Under `files` the proxy forwards a session's screenshot reads and the workspace artifact content (with `Range`) and video playback-source routes, and only for an artifact the API proves that session produced. `SessionConversation` supplies the loaders by default; `createWorkspaceRetainedArtifactLoader`, `createSessionRetainedScreenshotLoader`, and `createWorkspaceRetainedVideoLoader` are exported for custom timelines.
  - The proxy's client config reports `artifacts: false` (unless `artifacts: true`), `sessionCreation`, and `archive`. Site previews show as unavailable without a request, and "New chat" and "Archive" are hidden when the proxy cannot serve them. A refused create from an older proxy shows the "New chats are not enabled" label.
  - The composer microphone appears in `SessionConversation` and the new-chat composer when the deployment reports voice input available; `voiceInput={false}` opts out.
  - The API's CORS policy allows the `X-OpenGeni-Session-Id` scope header, so a cross-origin browser client's conversation media and Site reads are not refused at preflight.

- ef0f1c8: Metered voice input: add the `azure-mai` voice-input provider id and the `insufficient_credits`, `allowance_exhausted`, and `monthly_model_cost_limit` transcription error codes, which resumable recordings now also report as their `errorCode`. The composer transcription control adds `errorInsufficientCredits`, `errorAllowanceExhausted`, and `errorPolicyBlocked` messages; a caller whose payer cannot be verified now sees a policy refusal instead of a microphone-permission error.
- e01662a: Deployment-funded live voice is credit-gated and billed per started minute. Heartbeats can return a `stop` instruction, the realtime controller ends the call gracefully and exposes `refusal` (`insufficient_credits`, `allowance_exhausted`, `monthly_model_cost_limit`, `realtime_voice_unavailable`), and catalog items carry `unavailableCode`. The voice control shows an out-of-credits state instead of a generic error.

### Patch Changes

- Updated dependencies [bd9521c]
- Updated dependencies [08ce841]
- Updated dependencies [673bb53]
  - @opengeni/contracts@1.4.0
  - @opengeni/connect@1.4.0

## 1.3.0

### Minor Changes

- 178b5ae: Unify connector Allow, Ask first and Block decisions across tool transports and settings. Add durable programmatic approval handles, exact stored-operation continuation, and shared review facts with portable React presentation and paginated protected details.

  Add lightweight Gmail message selection and bounded pagination/chunk helpers. Preserve exact access checks, uncertain outcomes and existing client compatibility. Deploy matching API, worker and native runtime artifacts through the documented maintenance migration.

- 414d416: Support explicit organization sharing of installed Slack bots and durable bot posting from ordinary chats. Add bot inventory and organization-access SDK methods, preserve person-chosen scheduled destinations, and keep personal Slack identities separate.

### Patch Changes

- 2aed1a1: Embedded chat fixes for proxied embeds:

  - `OpenGeniChat`'s new-chat composer is now the follow-up composer: file attachments, the model picker when offered, and `conversationProps.composerProps` (custom controls, voice input, copy). The first message's files and explicit model choice reach `createSession`, whose hook input now carries `resources` and, unless `modelSelection: false`, `model`, `reasoningEffort`, and `latencyMode`; the proxy adds those files and applies those choices to the request the hook returns.
  - The session proxy forwards voice input (`POST .../transcriptions`) as the resolved user, and reports only one-shot recordings in the client config. `voiceInput: false` reports voice unavailable and refuses the route. Previously the config advertised voice while the route returned 404.
  - `OpenGeniChat` and `SessionConversation` in `baseUrl` mode accept `headers` (static or per request) and `fetch` for bearer-token apps, and use a `client` passed alongside `baseUrl` instead of silently dropping it.

- Updated dependencies [178b5ae]
- Updated dependencies [414d416]
  - @opengeni/contracts@1.3.0
  - @opengeni/connect@1.3.0

## 1.2.0

### Minor Changes

- 11c4d3c: Add typed workspace/organization Insights usage and calls client methods plus the small insights-usage subpath. Support repeated filters across the expanded dimensions, custom UTC day selections, strict false serialization, opaque cursors and cancellation without loading contract validation at runtime.
- d870f32: Support model-scoped signup and coupon credits with a shared operator default and
  per-offer overrides. Update coverage at runtime, spend eligible promotions before
  general credits, and preserve allocation and retry accounting. Keep scoped coupon
  redemption separate from paid top-ups. Show credit funding in model selection and
  current coverage on demand in billing. Legacy unrestricted grants stay unrestricted.

### Patch Changes

- 21c8904: Support optional HTTPS model catalog logos with safe image fallbacks, and declare the item type of the SDK filesystem function tool's command tuple.
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/contracts@1.2.0
  - @opengeni/connect@1.2.0

## 1.1.0

### Minor Changes

- 208dec1: Add `updateArtifactPin(workspaceId, kind, artifactId, pinned)` and optional catalog
  `pinned` metadata for workspace-shared artifact pins. Catalog pages order matching
  pins globally before the selected sort without changing content-access authority.

### Patch Changes

- 411b3b5: A scheduled task whose model was retired or removed from the catalog now records each
  occurrence as a visible failed run with reason `scheduled_model_unavailable` instead of
  failing the scheduler activity and leaving no run.
- 4d5053f: `new OpenGeni({ baseUrl })` treats a blank value (a copied `.env.example` line like
  `OPENGENI_API_BASE_URL=`) as unset and uses the hosted API, and a blank
  `organizationId` as unset. `@opengeni/sdk/package.json` is now an exported subpath.
- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
  - @opengeni/contracts@1.1.0
  - @opengeni/connect@1.1.0

## 1.0.2

### Patch Changes

- 43da85e: Write the product name as "Opengeni" in user-visible messages. Code identifiers, the `OpenGeni API <status>:` error prefix, and protocol values are unchanged.
- 4476ca7: Share connected-account identity labels across the web UI and agent MCP bindings. Save Slack username and workspace name from the existing verified authentication response without requesting additional scopes.

  Allow settings to include inactive accounts in the owning user's organization-wide account inventory, while keeping execution account lists active-only by default.

- cbe4357: Simple embedding path. An organization API key acting as a user (`asUser`) on a
  shared workspace of its own organization now adds that user's missing membership
  once, with conversation permissions, when the key holds `members:manage` plus
  those permissions; existing memberships are never changed. The `@opengeni/sdk/chat`
  `OpenGeni` facade derives `organizationId` from the key, maps `{ user, tenant }`,
  `{ user }` (one workspace per user), or `{ user, workspaceId }` to a workspace
  created on first use, and `og.workspaceId({ tenant } | { user } | { workspaceId })`
  translates your ids. The session proxy reports its resolved workspace in client
  config, so `<OpenGeniChat baseUrl="/api/opengeni" />` and
  `<SessionConversation baseUrl="/api/opengeni" sessionId={id} />` need no provider
  or workspace id. Explicit membership APIs and provider-based usage are unchanged.
- Updated dependencies [4476ca7]
- Updated dependencies [e16aa17]
  - @opengeni/contracts@1.0.1
  - @opengeni/connect@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 7.8.1

### Patch Changes

- 627ff68: Preserve exact account choices and newer edits when updating schedules. Reusable schedules inherit their chat's current Variable Sets, and changing to fresh chats permits new creation settings. Keep scheduler synchronization ordered against edits and deletion, and expose frozen account state in the SDK.

## 7.8.0

### Minor Changes

- 692a1f5: Show models by their clean display name and maker logo outside model settings. Add `modelDisplayName`/`modelVendor` (`@opengeni/sdk/model-display`) and `ModelName`/`ModelMark` (`@opengeni/react`). Picker rows, triggers, queue rows and fleet tiles no longer show routing ids, and organization- and workspace-connected copies of one model share one "API keys" group and render identically.
- 395becb: Make the embedded chat look native inside host products. `OpenGeniChat` and `SessionConversation` now follow the host page's light/dark theme (an enclosing `data-og-theme`, `class="dark"`/`data-theme` on `<html>`/`<body>`, the host `color-scheme`, then the page background) instead of defaulting to dark, and derive their backgrounds and cards from the host background (`surface="host"`; `surface="theme"` and customized `--og-color-*` tokens are kept). Their composer shows a Stop control only while a response runs instead of the workstream Pause control, and the next message continues a stopped conversation (`composerProps.runControl` opts back into `"pause"`); `ChatComposer` gains `runControl`/`running` and the composer subpath exports `StopButton`. The model picker is hidden in these embeds unless `modelPicker` is set or the proxy reports `createSessionProxyHandler({ modelSelection: true })`. In these embeds a yes/no question renders as two buttons without "Other" (`HumanInputForm`/`HumanInputSurface` `decisionButtons`), the live "waiting on you" divider no longer repeats the turn's waiting header, the "Back to your message" pill stays inside the timeline and hides in short viewports, a failed load offers Try again (`labels` localizes it), the new-chat state has a heading, and with `compiled.css` host global list/paragraph/heading styles no longer leak into SDK markup. `MessageTimeline` gains `questionNavMinViewportHeight`.
- 746464c: Add a launch-load safety switch that pauses new managed account sign-ups without affecting existing users. Rolling migration 0585 adds an append-only, operator-only runtime switch (`set_managed_auth_new_signups_enabled`, read by the API on every sign-up decision, so a flip applies to the next request with no restart), and `OPENGENI_MANAGED_AUTH_NEW_SIGNUPS_ENABLED=false` remains the deployment ceiling. While paused, email sign-up returns `403` with code `NEW_SIGNUPS_PAUSED` and Google/GitHub refuse unknown provider accounts with `error=signup_disabled`; sign-in, sessions, password reset, email verification, and invitation-bound account setup keep working. The managed-session client config gains an additive `newSignupsEnabled` field (absent means `true`), `@opengeni/contracts` exports `MANAGED_AUTH_NEW_SIGNUPS_PAUSED_CODE`, `@opengeni/db` exports `readManagedAuthNewSignupsSwitch`, and the control worker publishes `opengeni_managed_auth_new_signups_runtime_enabled`.
- 0fba21e: Schedule messages in existing chats without duplicating execution settings. Default conversational scheduling to the calling chat, add lossless message edits and guarded retargeting, and preserve captured account authority. Improve destination controls, exact prompt retrieval and filtered history paging; remove obsolete deployment guidance.
- b4d1c5b: Add `toolServer` to `createSessionProxyHandler` and the new `@opengeni/sdk/tool-auth` entry point. The proxy attaches your product's MCP endpoint to every session it creates with a short-lived per-user HS256 token (derived from `OPENGENI_API_KEY`, audience-bound to the tool URL), applies `approvals.ask` as the session's MCP approval policy, and rotates the token on every send, steer, submit, approval, and human-input answer. Your MCP endpoint calls `verifyToolRequest(request)` to get `{ user, tenant, workspaceId }` or a 401 `ToolRequestError`. `OPENGENI_TOOL_SERVER_URL` configures the URL for both sides; `deriveToolTokenKey()` gives non-Node verifiers the signing key.
- 14e95e9: Redeem a Stripe promotion code at checkout: `createBillingCheckout` accepts `promotionCode`, and a fixed-amount USD code sets the credits by itself, so a $100 code buys exactly $100 of credits. Add `getBillingCheckout` to read whether a checkout's credits reached the balance; it also settles a completed checkout whose webhook is late, under the same ledger idempotency key. Organization setup can store the signup answer to "How do you want to use Opengeni?" once per person and organization.

### Patch Changes

- af57cf9: Use canonical ComputerSession frames and actions for screen and window viewers. Preserve the painted frame fence, reflect authorized human input availability, and enforce human sandbox input policy on each action while retaining separate agent tool authority. Older controllers keep frame viewing behind an encrypted proxy without receiving RFB input grants.

  App-only viewers require an explicit current input posture before enabling mutations. Refresh rechecks permission without starting a stream or native action, and physical machine screen-control consent remains separate from viewing.

- 8ce490f: Support multiple Claude subscription accounts with shared workspace, organization and owning-user account controls, verified browser sign-in profiles, usage windows, exact credential leases and quota-aware rotation. Preserve accepted work during capacity waits and recovery. Upgrade existing encrypted subscription credentials through the documented maintenance migration before starting matching runtime binaries.
- 3395acc: Automatically reuse the existing send credential hook for approval/human-input responses, with atomic write-only MCP header updates and no integration changes.
- 00000d7: Add organization API-key detail and update methods, and explicit access-policy wire types with all or selected shared-workspace scope. Preserve legacy creation defaults and token-once responses.
- 272c016: Expose command readiness separately from edit permission. Pause presentation mutations while earlier changes await settlement, preserving drafts, slide navigation, and zoom.
- 6cdc0aa: Agent configuration is always on. The `OPENGENI_AGENT_CONFIG_ADMISSION_ENABLED` and `OPENGENI_AGENT_CONFIG_DEFAULT_FOR_NEW_SESSIONS` settings are removed: `agent` is admitted on every surface, and a top-level session that omits it resolves to the workspace default or `{ capabilities: "all" }`. The client config still reports `agentConfig.enabled` and `defaultForNewSessions` (deprecated, always `true`).
- 97d4f07: Require an explicit server-enforced screen grant for managed ComputerSession RFB input. Preserve viewing with pixel-only grants, recheck controller and target authority before forwarding packets, and use canonical frames and actions with older controllers. Desktop viewers default old attachments to view only.
- 1826595: Preserve the published SDK root exports for `humanizeModelSlug`, `isRawModelLabel`, `modelDisplayName`, `modelSlug`, and `modelVendor`. The aliases use the dependency-free model-display leaf without loading the contracts schema runtime in React Native bundles.
- Updated dependencies [aa41b15]
- Updated dependencies [af57cf9]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3395acc]
- Updated dependencies [18216d2]
- Updated dependencies [746464c]
- Updated dependencies [6cdc0aa]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
  - @opengeni/contracts@5.8.0

## 7.7.0

### Minor Changes

- 351cd79: Add `includePinned: false` to session-page reads so callers loading the pinned section separately can skip repeated pin hydration. The default response and ordinary-page pin exclusion are unchanged.

  Bound the browser event working set to 16 MiB or 20,000 events, with durable history accessible through existing navigation. Avoid copying the event window when no additional question evidence is needed.

- 56584f9: Expose additive, defaulted private-chat amount summaries and organization model payer totals. Organization and workspace totals include every usage ledger row, including another member's Only me chats and retained usage for missing or deleted sessions, without changing billing debits.

  Private-chat breakdowns disclose person-level amounts only, never unseen content, titles, session/root identities, or drilldown links; detail and sample lists remain actor-visible. Workspace breakdowns share provider/model filters and are empty for root/session scopes. Organization payer totals use all model facts independently of the capped model list, distinguishing OpenGeni credits, subscriptions, and own-key billing. New lists default to empty for older responses, truncation defaults to false, and unknown cost remains unknown.

  The released v1 cache percentages retain their numeric types and original computation. Nullable cache-contract changes are deferred to a separate follow-up; this release adds no cache deprecation, response-version selector, or breaking-change exception.

- 479ec20: Add the selectable opengeni-schedules bundled Skill for schedule creation. The
  Schedules chat shortcut keeps setup guidance in the Skill and sends only the
  user's scheduling request and time zone.
- 70af8bb: Fence subscription lease renewal against expired ownership under lock contention. Share account selection and worker lease deadlines between subscription providers. Preserve Claude model-specific quota evidence and exact dispatched-token identity through concurrent responses, refreshes and delayed finalization.

### Patch Changes

- 7798558: Treat successful automation source and trigger disable responses as void, so empty HTTP 204 responses resolve without attempting to parse JSON or reporting an unknown mutation outcome.
- 45e1b4f: Advertise background window input separately from background semantic controls. The CUA pilot viewer accepts targeted clicks and typing without offering unsupported foreground focus; existing native backends retain their focus guard.
- da4ba6f: Expose exact managed browser download discovery and workspace save through attempt-scoped tools and the typed Code Mode facade, retaining existing authority, integrity checks and operation identity.
- 31e3771: Expose stored Connected Machine command reconciliation diagnostics and unavailable observations through existing session-authorized reads, preserving provider execution and acknowledgement behavior.
- 76ff363: Support workspace OpenAI and Azure OpenAI API keys with provider verification, isolated encrypted credentials, and externally billed model selection. Add the optional model verification flag to connection creation and preserve shell cancellation on macOS local sandboxes.
- d2fe11d: Add capability-gated media instructions and bounded discovery hints so agents can find deferred image tools after an unmatched literal-prefix lookup. Preserve tool-family authorization, approval checks, and deferred schema visibility.
- 5dacdd7: Add brand-neutral SDK error presentation and a shared native React host error-copy override, preserving diagnostic errors and delivery/retry state.

  Keep NewChat's full-height composer contained when using shipped CSS without a host reset.

- 351cd79: Resolve session-page connector availability and defaults from one current registry read instead of loading it twice. Keep workspace and subject scopes unchanged.

  Reduce temporary query allocations and repeated session-path strings in the SDK without changing request values or legacy response handling.

- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [946f6c3]
- Updated dependencies [cbb3e36]
- Updated dependencies [479ec20]
- Updated dependencies [70af8bb]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/connect@0.3.2

## 7.6.1

### Patch Changes

- 3f7ff5b: Fix composer draft save and submit through a session proxy with model selection disabled. Saves ignore browser model, reasoning effort, and latency choices and use the authenticated actor's server-side draft policy (initially the session defaults). Submit preserves the mandatory saved-policy snapshot as an API revision/content integrity fence, so identical retries replay the original receipt even after another draft replaces that actor's policy; missing, invalid, or changed submit policy is rejected, not rewritten into a new selection.

## 7.6.0

### Minor Changes

- e5b0123: Release the developer-setup API-key preset and SDK mirror with its credential ceiling preserved across sessions, delegated tools, automations and scheduled runs. Include the scheduled setup-policy identity migration and the bundled skills-only developer setup guide.

### Patch Changes

- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0

## 7.5.0

### Minor Changes

- a6ff780: Add optional direct API-key credential metadata to access contexts, including
  organization/workspace scope and effective workspace permissions. Export the
  SDK AccessCredential type and document full organization-key provisioning of
  workspaces, external members, and asUser sessions without changing existing
  grants, membership requirements, session visibility, or literal secrets authority.
- fd5fb34: Let workspace administrators test integration endpoints and see what they inherit. `testWorkspaceWebhook` sends a signed `webhook.test` event (accepted by `verifyWebhookEvent`, never queued), `testWorkspaceCredentialProvider` sends a `credentials.request` with `purpose: "test"` and returns only the names of what a run would get, and `getWorkspaceInheritedIntegrations` lists the organization provider and webhooks that reach a workspace. The web app's Developer settings now explain both integrations, give each webhook and the provider its own page with deliveries and a test, and manage organization-wide registrations under Organization settings > Developer.
- b45621d: Artifacts and Sites now work inside an embedding product with the same components the OpenGeni console uses. `@opengeni/react/artifacts` gains the console's inline Site/HTML preview (`ChatInteractiveBlock`, `ArtifactSandbox`, `DeferredChatMedia`), `SiteView`, `EditableArtifactView`, and a host-mountable `SessionArtifactViewer`; `SessionConversation` renders `opengeni-site` fences inline and opens agent artifact links through `onOpenArtifact` (`viewerLinkResolver` for a custom timeline). `createSessionProxyHandler({ artifacts: true })` serves only the artifacts OpenGeni lists for the requesting session (read, editor live ticket, Site detail and sandboxed HTML), and client config advertises the live socket URL and browser cache partition. The SDK client adds `withHeaders`, `apiUrl`, and `fetchApi` for host-authenticated transports. Every built-in artifact string is translatable through a `labels` prop (partial `ArtifactLabels`) on `SessionArtifactViewer` and `ChatInteractiveBlock`, or `ArtifactLabelsProvider`. Document and presentation editors compose one projection at a time, so opening an artifact with a long history no longer floods the artifact Worker's request queue.
- f874217: Make browser sign-in the default Claude subscription connection flow, with profile access for current usage/reset times and encrypted automatic token renewal. Reuse native workspace/organization connection ownership and access policy, bind one-use PKCE attempts to the human/browser/current generation, and preserve original model-request bindings across token renewal. Keep inference-only setup tokens as a clearly labelled fallback, and send JSON for browser usage-refresh mutations.
- b45621d: Fix embedded artifact viewing for external users by resolving fresh effective workspace grants, checking exact session associations on every request, and binding live editor tickets to their source session. Keep editor authority and reconnect reads current when clients or sessions change, and allow retrying temporary viewer configuration failures.

  Source-bound editor sockets renew a 15-second lease through the host proxy, rechecking product authorization; existing unbound console sockets are unchanged. Compact authenticated source tickets remain within the existing wire limit.

  Add server-only `@opengeni/sdk/session-proxy` helpers. Stream embedded Site HTML with backpressure and cancellation and enforce a 25 MiB actual-byte ceiling; oversized streams fail with `site_html_too_large`. Preserve the console's existing shared artifact components and list behavior.

  Allow PostgreSQL test fixtures to use an explicitly configured native server while preserving restricted-role and FORCE-RLS verification.

- 0bbe2e7: Add `chats: "private" | "shared" | "isolated"` to the session proxy and chat facade,
  and `agent` to the facade. With an authenticated `user`, the facade now defaults
  to private chats with personal Knowledge on, instead of session-only agent reach
  with Knowledge authoring off. Without a user, omitting `chats` keeps the legacy
  workspace visibility, session-only reach and Knowledge authoring off. Explicit
  private chats require a user.

  The implicit renderer defaults to markdown when admitted by the server. On an
  older or rollout-disabled server's `422 agent_config_not_enabled`, the facade
  retries once without only that implicit agent and caches the refusal per instance.
  Explicit agent settings are never stripped; their 422 gives actionable setup guidance.

  Private uses private visibility, session-only agent reach and user Knowledge;
  shared uses workspace visibility, reach and Knowledge. Isolated additionally
  provisions a separate workspace and external member for each tenant/user.
  Explicit create fields override the defaults without changing server privacy rules.
  The server-only `tenant-workspaces` subpath exposes `createWorkspaceIdResolver`;
  the facade exposes `workspaceIdFor({ tenant, user }, { isolation: "user" })`.
  Missing private-session enablement raises `OpenGeniSetupError` with owner/admin
  API, SDK and web-app remediation.

- 3545ca3: Include exact accepted-turn initiator context in signed credential-provider
  requests, with human/service/agent attribution and bounded causal lineage for
  children, continuations, and coalesced updates. Preserve initiating-human fields
  and authorization; expose the additive context through the SDK verifier.
- 5b48f00: Add recoverable allowance lifecycle state and idempotent clear receipts.
  Preserve typed allowance scope and reset details in web, MCP, and Slack
  refusals with administrator-specific remedies.
  Expose browser-safe refusal helpers through `@opengeni/sdk/allowance-refusal`
  without widening React's runtime dependency boundary.

  Recheck allowance after paid compaction and align continuation admission with
  its frozen causal lineage. Keep allowance storage compatible with rolling
  deployment, preserve settled usage across period edits, harden definer search
  paths, and order organization locks before tenancy fences.

- 709eef2: Usage allowance UI. `@opengeni/react/usage` adds `useUsage`, `UsageMeter`,
  `UsageLimitNotice` (the calm near/at-limit composer line) and
  `UsageMemberList` (an admin roster with a share-of-budget slider that shows
  oversubscription as allowed). The conversation renders an allowance refusal as
  a structured "usage limit reached" row that hosts reword with
  `allowanceExhaustedLabels` or replace with `renderAllowanceExhausted`, and a
  queued prompt refused before it starts stays above that row.
  `@opengeni/sdk/usage-allowances` exposes allowance reads and administration as
  free functions over `requestJson` for browser code without the root client.
- 5b48f00: Add workspace and member usage allowances in integer USD micros, with
  versioned configuration and member rules, operation-keyed credit grants,
  current/historical usage reads, and a typed allowance-exhaustion error.
  The session proxy exposes only the authenticated user's own usage read;
  organization budget authority remains separate from workspace-admin member
  splits, and agents cannot write allowance policy or grants.

  Document per-seat equal splits, administrator sliders, custom shares,
  top-ups, monthly team budgets, UTC month-end anchors, frozen causal usage
  attribution, and model-call soft-ceiling semantics. Shares are oversubscribable
  ceilings rather than reserved funds; admitted and concurrent calls may
  overshoot before the next admission check.

  Keep usage reads side-effect-free, retain active accounting windows across
  period/anchor edits, and evaluate rollover, expiry, and usage notifications
  through bounded periodic API maintenance. Preserve existing prepaid video
  billing with exact, idempotent allowance-allocation reversal for matching
  refunds.

### Patch Changes

- 0bbe2e7: `installApiIntegration` accepts `autoApprovedTools`: selected write or destructive tools of a custom or curated API Integration (a curated definition may forbid specific operations) that run without per-call human approval, so scheduled and other unattended runs no longer wait forever on an approval. It needs `capabilities:manage`, passes organization integration policy again, and is declarative (omit it and every write tool asks again). Connector tool-permission and session approval-policy errors for API Integration ids now point to this setting.
- 45d1301: Resolve caller-scoped client model lists and fresh session creation through the same workspace selection rules, including credential readiness, policy, and connection model permissions. Hide unavailable subscription models from public bootstrap, support an explicit workspace selector in client config, and allow an empty selectable model list.
- b45621d: Revalidate live editor source-session authority in the mutation commit transaction, and enforce source-bound socket lease expiry independently of stalled authorization. Publish the session-proxy JavaScript entry and negotiate artifact support without breaking conversation bootstrap against older APIs.
- 45d1301: Expose repeated empty final replies as a typed, informational completed-turn notice without failing goals or deferring later updates.
- 0bbe2e7: `previewApiIntegration` and `installApiIntegration` accept an inline OpenAPI document: `source: { kind: "openapi_document", sourceKey, document, baseUrl? }` (JSON or YAML, at most 8 MiB). `sourceKey` is the stable installation identity, server URLs must be absolute (or `baseUrl` given), and the preview echoes only the document's SHA-256. Calls still follow the deployment network policy, so a product on a private or loopback address still needs a public tunnel unless the operator enables private targets.
- 0bbe2e7: Allow isolated embedded users to attach the host's per-session MCP servers with the default non-admin conversation permissions. Add `memberPermissions` to the chat facade and standalone workspace resolver to replace initial onboarding permissions without modifying existing or revoked memberships.

  Keep resolving existing workspace addresses when permission changes conflict with earlier keyed onboarding, without retrying or replacing a cancelled grant. Existing users need an explicit membership update to gain new permissions.

- 0bbe2e7: `ScheduledTaskAgentConfigInput` accepts `agent`, so `createScheduledTask` and
  `updateScheduledTask` can set a schedule's agent configuration with the SDK types.
- 0bbe2e7: A top-level `createSession` now selects every server it attaches through `mcpServers`, whether `tools` is omitted or explicit (including `tools: []`). Previously an attached server that `tools` did not name was stored but never contacted, so the model reported that no tools were available. An explicit ref for the same id is kept unchanged, so `tools` is only needed to set `eager` or `optional`.
- 0bbe2e7: Every `session.requiresAction` approval entry now carries the same top-level `id`, `name`, and `arguments`, whether it is the first pause of a turn or a later one after a decision. `id` is the `approvalId` that `sendApprovalDecision` accepts (the pending tool call id). Historical fields (`rawItem`, `raw`) remain for compatibility. The SDK exports this as `SessionApprovalRequest`.
- b45621d: Refresh the generated Site browser runtime from the existing SDK source during the package build, including current deprecation notices, service-attribution safeguards and response-body cleanup. This generated synchronization is separate from the embedded artifact authorization fixes.
- 5b48f00: Default missing webhook lanes only after signature verification, preserve the
  public organization webhook event vocabulary while rejecting usage subscriptions,
  and keep allowance refusal presentation schema-runtime-free for browsers and
  React Native. Emit the focused integration and refusal entries in published builds.

  Fence the next model dispatch on settled usage and frozen-human admission, refuse
  fresh delegated work before interruption, and repair workspace-less Knowledge
  indexing and historical migration fixture dependencies.

- 0bbe2e7: `api_key` Connections now must store `{ headers: {...} }` or `{ placements: [...] }`; create and update reject any other shape (such as a bare `{ apiKey }`) with 422 instead of accepting it and failing every tool call later. The SDK types this as `ApiKeyConnectionCredential`. `previewApiIntegration` warns when the selected Connection does not place its credential where the API description declares.
- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [d9ec660]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [fd5fb34]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [3545ca3]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
  - @opengeni/contracts@5.5.0
  - @opengeni/connect@0.3.1

## 7.4.0

### Minor Changes

- 3f9c757: Bad client input no longer answers `500`. A request body that fails its schema
  is `400 validation_failed` naming each offending field (malformed JSON too); a
  server-side projection failure stays `500`. An unknown `/v1` method or path
  answers `405` (with `Allow`) or `404` before authentication, instead of the
  retryable `503` the session authorization layer used to return (for example
  `GET .../sessions/:id/tool-policy`). `PATCH /v1/workspaces/:id` with `settings`
  points at `PATCH /v1/workspaces/:id/settings`, and an Integration install whose
  `allowedTools` names a preview `operationKey` (or any unknown value) is a `422`
  listing the valid tool ids and the id each operationKey maps to.
  `PUT /v1/workspaces/external` (`ensureWorkspace`) accepts an omitted
  `accountId` from an organization API key, which creates the workspace in the
  key's own organization; every other caller must still send it.
- 304ddc5: Make the public API compatibility policy explicit and enforced
  (`docs/design/api-compatibility-policy.md`). Deprecated public routes now answer
  with standard `Deprecation`, `Sunset`, and `Link: rel="deprecation"` headers
  (exposed through CORS), and `OpenGeniClient` reports each deprecated route once
  through the new `onDeprecation` option (default: one `console.warn` per route;
  `false` silences it; `parseDeprecationNotice` is exported). The API no longer
  advertises its `x-opengeni-api-contract` revision to a bearer-authenticated
  caller that announced a different one, so published SDKs, which reject any
  other revision on every response, keep working across additive contract bumps.
- 3f9c757: The `x-opengeni-api-contract` fence is now a stale-browser-tab guard only.
  Cookie-authenticated (and unauthenticated local) mutations still need the exact
  revision and receive `409 API_CONTRACT_CHANGED` otherwise, but
  bearer-authenticated callers (API keys, delegated tokens) are admitted with an
  older revision or none, so a backend pinned to an older `@opengeni/sdk` keeps
  working across deployments. A truly breaking revision can still be refused for
  every caller through `REFUSED_API_CONTRACT_REVISIONS`. The SDK gains an
  `apiContract: "strict" | "compatible"` option: it defaults to `"strict"` only for
  a browser client without an `apiKey`, and otherwise no longer throws
  `OpenGeniApiContractMismatchError` from `getClientConfig()` or responses when
  the API advertises a newer revision.
- a6644b6: Fix `Chat.stream()` / `Chat.send()` hanging after the `done` chunk on fetch
  implementations that settle a body `cancel()` only after the request aborts
  (Next.js on Node): the chat now aborts the event stream before unwinding, and
  the SSE parser and heartbeat wrapper never await `cancel()`.

  The chat facade accepts per-message `model`, `reasoningEffort`, `latencyMode`,
  and `modelContext` on `send`, `stream`, and `steer`, and exports
  `formatImportedHistory`. The Vercel UI message stream (AI SDK 5, 6, and 7)
  no longer emits OpenGeni's own tool activity unless `toolParts: true`; opted-in
  and approval tool parts are marked `dynamic` and `providerExecuted`, and
  `uiMessageStreamParts(chunks, { framing: false })` writes into an existing AI
  SDK `createUIMessageStream` route.

- aad6598: Claude subscription setup and replacement require only the setup token. Observe
  provider usage and reset windows from ordinary model responses, including quota
  errors, and expose scoped cached reads and authorized refreshes. Preserve the last
  reading when inference-only tokens cannot use the separate usage endpoint; fence
  cached readings against credential replacement and revocation.
- a6644b6: Framework adapters for web-standard handlers such as
  `createSessionProxyHandler` and `createChatHandler`: `@opengeni/sdk/next`
  (`toNextRouteHandlers`, `createSessionProxyRoute` for an App Router catch-all
  route), `@opengeni/sdk/express` (`toNodeMiddleware` for Express, Connect, and
  `node:http`, streaming SSE and aborting on disconnect), and
  `@opengeni/sdk/hono` (`toHonoHandler`).

  The session proxy serves the chat list (`listSessionPage`, limited by default
  to the chats the resolved user created; `sessionList: "visible" | false`) and
  archive/restore (`archive: false` to disable). `@opengeni/react` adds
  `SessionList` and `OpenGeniChat`, a list-plus-conversation experience with a
  responsive sidebar/drawer, a new-chat composer, and rename/archive.

- d480872: Agent links to OpenGeni objects now work inside an embedding product. `artifact:` files download by default from `SessionConversation`; sandbox-path downloads require explicit proxy `sandboxFiles: true` and use bounded, no-symlink reads within the session working directory. Editable artifacts and Sites route through a new `resolveLink` prop (`MessageTimeline`, `SessionConversation`, `Markdown`, `OpenGeniLinkProvider`) instead of rendering console paths that 404 on the host origin. Invalid reserved references render unavailable. `parseOpenGeniLink` in `@opengeni/sdk` classifies the same hrefs for non-React clients and preserves validated console return hints. Editable-artifact export uses configured exporter capabilities and preflights the exact format and options before creating a snapshot or pinning a version. Stock deployments serve spreadsheet XLSX; the artifact Skills stop promising unsupported PDF/DOCX/PPTX exports.
- 3f9c757: An organization service key can change an existing external member's
  permissions in one shared workspace without removing and re-adding them:
  `PATCH /v1/organizations/:organizationId/workspaces/:workspaceId/external-members/:membershipId`
  (`updateExternalWorkspaceMember` in the SDK) with `{ operationId, permissions }`.
  It is keyed and idempotent like a grant, capped by the key's permissions, and
  never cancels or tears down work. Narrowing also advances the member's
  organization authorization revision so frozen authority re-checks on next use.
  Rolling migration 0540 adds the `update` action to the external membership
  operation ledger.
- 9732749: Knowledge saves can omit `entryId` when creating an entry. OpenGeni derives the id from `operationId`, so an exact retry replays the same entry instead of creating a duplicate. The all-zero UUID is rejected. A create whose `entryId` belongs to another entry now fails with a clear "entry id taken" error (HTTP 409, `knowledge_entry_id_taken`). Previously this was reported as operation-ID reuse, so agents retried forever and the fact was never saved.
- a6644b6: `@opengeni/react` no longer names the optional `@pierre/diffs` peer in any
  `import()` reachable from the conversation, so a Next.js (Turbopack) or Vite
  host that imports only `OpenGeniProvider` and `SessionConversation` builds
  without it. Hosts that install `@pierre/diffs` opt in once with
  `enablePierreDiffs()` from the new `@opengeni/react/diffs` entry (or
  `registerPierreDiffs(loader)`); otherwise diffs and file views are plain text.
  `SessionConversation` hides its model picker when the client config reports
  `modelSelection: false`, with a `modelPicker` prop to override.

  `createSessionProxyHandler` adds `beforeForwardMessage`, which returns
  server-owned `modelContext` and MCP credential rotations
  (`mcpCredentialUpdates`) for every forwarded message, steer, composer submit,
  and browser-started create, or a `Response` to refuse it. With
  `modelSelection: false` the proxy reports it in the client config.
  `ClientConfig` gains the optional `modelSelection` field.

- a82657f: Register signed credential providers and webhooks once per organization with explicit external-source filters and workspace overrides, excluding Personal workspaces. Include authorized initiating-human identity, registration lane, workspace routing and selected remote targets. Bind renewable MCP headers to normalized URLs only, restrict transport headers, skip unavailable targets and fail closed on expiry. Add immediate signing-secret rotation and canonical browser/organization-key administration. Server-only organization helpers, individual webhook reads, and secret rotation are opt-in functions from `@opengeni/sdk/workspace-integrations`, taking `client` first rather than expanding the eager browser client.
- 3f9c757: A scheduled occurrence the scheduler refuses before running it is now a visible
  run instead of a thrown, retried activity or a silently dropped occurrence.
  `ScheduledTaskRun.admissionRefusal` (`{ version, reason, retryable }`, with
  `error` equal to `reason`) covers unprovable authority, an unavailable
  Connected Machine target, a missing Variable Set, a Sandbox Environment without
  an active version (terminal, status `failed`), and an inactive machine
  enrollment, insufficient credits or monthly limits (transient, status
  `skipped`; later occurrences run normally). Redelivery never adds a second run.
- 3f9c757: A scheduled run whose turn waits for a tool approval or a structured question
  is now visible: `ScheduledTaskRun.awaitingHuman` (`{ since, expiresAt }`) on run
  listings and `awaitingHuman` on the scheduled-task attention list, instead of the
  run looking merely "dispatched". The new optional
  `agentConfig.approvalTimeoutSeconds` (60 s to 30 days; default none) lets the
  scheduler reject the pending approval (or skip the question) as a labelled
  system decision once nobody answered in time, driven by a durable workflow
  timer.
- f986809: Scheduled tasks can post to one Slack channel as the OpenGeni workspace bot. A person chooses the channel in the schedule editor ("Post to Slack" under Advanced), stored as `agentConfig.slackBotChannelId` next to `slackBotConnectionId`. Choosing or changing it needs a signed-in person with `connections:write`, and the bot must be a member of an active channel that is not shared with another organization. Agents, services and API keys cannot set or change it. `listScheduledTaskSlackChannels` in the SDK lists the eligible channels.

  Runs of such a task get two tools, `slack_bot_prepare_message` and `slack_bot_send_prepared_message`, which take no channel. Prepare saves the exact text; send posts it to the task's channel with the saved server-owned id as the Slack post operation id, so a retried send never posts twice. Both re-read the task at every call, so clearing or changing the channel takes effect immediately and never redirects an already prepared message. Rolling migration 0530 adds the private prepared-message table and its two capabilities.

- 1ea4c69: Show when a scheduled task's frozen access is out of date, let its owner refresh it, and tell the owner when a run could not use a connector.

  For the task owner (or, for a task without an owner, people who manage schedules), scheduled task reads include a read-only `policyDrift`: workspace default connectors the task lacks, connectors the workspace no longer sets up, default OpenGeni tools missing from an agent-created task's frozen creator policy, connectors whose chosen account can no longer be used, and connectors with no account although one is now available. `POST /v1/workspaces/:workspaceId/scheduled-tasks/:taskId/refresh-access` (SDK `refreshScheduledTaskAccess`) re-freezes exactly that with the calling person's current authority through the ordinary owner update path. Only a signed-in person may call it; API keys, services, delegated bearers and agents cannot, a changed task returns 409, and a refreshed creator policy keeps a frozen permission only while that person holds it, adds only the permissions its newly added tools need (within the default worker set and that person's grant), and never changes the creator session policy.

  Scheduled runs whose own turn recorded `tool.auth_needed` carry `accessFailures`, and `GET .../scheduled-tasks/attention` (SDK `listScheduledTaskAccessAttention`) lists schedules whose latest run failed that way until a later run succeeds. It also lists schedules the scheduler refuses before creating a run because a chosen connector account can no longer be used (`unavailableAccounts`, with a null `runId` and `firedAt`), checked at read time with the same account plan as the drift; each item carries the task's `executionDigest`. The web console shows a dot on the Schedules navigation item, a badge on the schedule's row, a notice on the schedule's page with a one-click refresh, and the failure on each run row.

  The refresh accepts an optional `leaveOut` naming default connectors and OpenGeni tools to keep off the schedule; it only narrows what the refresh adds. The schedule page's "Keep without these" hides those defaults in that browser for the reviewed task head and passes them as `leaveOut` when the owner refreshes.

  `@opengeni/contracts` exports `ScheduledTaskPolicyDrift`, `ScheduledTaskAccessConnector`, `ScheduledTaskRunAccessFailure`, `ScheduledTaskAccessAttention`, `ListScheduledTaskAccessAttentionResponse`, and `RefreshScheduledTaskAccessRequest`; `ToolAuthNeededReason` is unchanged but now declared earlier in the module. `@opengeni/db` adds `listScheduledTaskCreatorPolicies`, `listScheduledTaskRunAuthNeededEvents`, `listScheduledTaskAccessAttentionEvents`, `listActiveScheduledTasksWithConnectionAccounts`, and `ScheduledTaskHeadChangedError`, and `updateScheduledTask` accepts `expectedExecutionDigest` and `creatorFirstPartyPolicy`.

- 12bc3de: Add the server-side `client.asService(name, context?)` helper for explicit
  automation attribution without changing the original client's credentials or
  permissions. Validate bounded service names and flat JSON context, preserve the
  client class and options, and reject mixed service/user attribution rather than
  silently switching authority. Document product-owned background jobs and
  repository credential providers in the integration guide and client Skill.
- a6644b6: Add `createSessionProxyHandler(client | og, { resolve, ... })`, a packaged
  same-origin backend for `@opengeni/react`'s `SessionConversation`. It
  authenticates every request through the host's `resolve` hook, runs as the
  resolved external user through `asUser` (never the organization key's service
  authority), rejects any workspace other than the resolved one, and serves only
  the native `/v1/workspaces/:workspaceId/...` routes the conversation surfaces
  use, so an unmodified browser `OpenGeniClient({ baseUrl: "/api/opengeni" })`
  works against it. Session creation is server-controlled through a
  `createSession` hook (the browser supplies only the message and a retry key);
  message bodies are bounded, cannot rotate MCP credentials or attach non-file
  resources, and mutations go through an optional `authorizeMutation` CSRF hook.
  It also serves the workspace read, live control stream, and workspace Resume
  that `<OpenGeniProvider>` uses, and passes unknown query parameters through on
  served reads so newer browser SDKs keep working.
- 8a9d19e: Add human-authorized removal of saved personal/workspace Skills with version checks and replay after deletion. Allow installed capability shortcuts to display their status visibly.
- 14990d0: A task started from Slack now starts from what the workspace offers every new session instead of the person's last website composer selection. Connectors follow the workspace default connector policy (including the person's own personal connections when that policy includes connected servers, still executable only through the frozen delegation snapshot), OpenGeni tools follow the workspace default selection, and the Sandbox Environment and its Variable Sets follow the workspace default. Only an explicitly chosen model carries over. Mentions, commands, DMs and shortcuts now always add the read-only Slack context tools, including when the workspace has its own default OpenGeni tool selection; reactions still do not.

  Repositories are the person's own recently used repositories in that workspace: those on the top-level sessions they started there in the last 30 days, most recent first, at most five, and only through their current entry in the workspace GitHub App catalog (same catalog and `github:use` permission as the website picker), on the default branch. Archived and empty repositories are skipped. A person with no recent repositories gets none; GitHub is asked only when there is something to look up, and an outage starts the task without repositories. These repositories are attached best effort.

  Repository resources gain an optional `optional: true` flag (contracts and SDK). A failed clone of such a repository logs a warning, is reported as `skippedOptionalRepositories` on the `repository-clone` operation event, and no longer fails sandbox setup; a repository without the flag keeps the strict behavior. `GitHubRepository` gains optional `archived` and `sizeKb`, filled from GitHub when reported.

  The Slack acknowledgement adds one line naming what the task started with, for example `Using connectors: Gmail, Linear; repos: opengeni.` It names only connectors the first accepted turn can reach, so a personal-only connector the person never connected is not claimed. The line is frozen on the interaction when its session binds (rolling migration 0529 adds the nullable `slack_interactions.session_defaults_line`), so a repaired acknowledgement re-renders identical bytes. A Slack message or a reacted-to message that links a workspace or session on a different deployment under the same parent domain (for example staging versus production) now carries a model-context note, so the agent says the link is for the other deployment instead of reporting the session as not found.

  Breaking: `@opengeni/core` removes `getActorNewSessionDefaults`. Use `getActorNewSessionModelChoice`, which returns only an explicitly chosen model policy. `@opengeni/db` adds `SlackInteraction.sessionDefaultsLine`, an optional `sessionDefaultsLine` input to `bindSlackInteractionSession` (written only by the bind that wins), `listRecentSessionRepositoryResources`, and `getSessionFirstTurnConnectionAuthority`.

### Patch Changes

- 378327b: Emit one `agent.message.completed` per assistant message with its `phase` and, when the provider sent one, its `messageId`. Runtime normalization read a text field that Agents SDK message items do not have, so no per-message completion or phase ever reached events. Deltas now carry the phase a Responses provider declares, also through compact delta coalescing. An undeclared message gets the SDK's own rule: `commentary` when the same response asks for client tool work (including a client tool search) or ends with a later message, `final_answer` for the message the SDK returns. A Responses message completes as soon as it finishes, before the next message streams, instead of after the whole response. The worker skips the phase-less settlement copy once the stream completed the final text.

  Commentary is activity: it no longer marks a session unread (rolling migration 0527 indexes the new attention predicate), wakes `session_wait` change mode, becomes a Slack post, or enters the SDK chat reply. A turn that settles with only commentary still replies with its latest note. When a human or API message's turn ends waiting for input (`wait_for_input`), settlement records its latest assistant message on `turn.completed` as `reply` (the output stays empty; a child an agent spawned and a scheduled, automation or maintenance session's first turn record none), so a status answer given before waiting again marks the session unread and becomes a Slack post with the requester mention while delivery stays open for the result; stored history keeps the provider's phase. The SDK chat fold completes each segment by `messageId`, so a note completed after its answer streamed never repeats the answer. The MCP conversation view labels commentary, `latest: "terminal"` skips it, and the React timeline knows a streaming note is commentary from its first delta. `phase` stays optional.

  Older SDK clients see the new completions too: their live reply now separates a note from the answer that follows it in the same response with a blank line (it was run together before), and `history()` lists each completed note as its own assistant message. Roll the API before the workers: an older API process next to a newer worker can briefly post notes to Slack, wake `session_wait` change mode on them, and mark sessions unread for them.

- e14db2a: Recognize a ChatGPT account whose plan no longer includes the requested Codex
  model (an explicit plan refusal, `usage_not_included`, or an empty HTTP 400).
  The worker re-checks the account's current plan, excludes that account for that
  model only, and moves the same turn to another eligible account, or fails with a
  typed `codex_plan_entitlement` or `codex_request_rejected` code and plain copy.
  Plan metadata now refreshes from token refreshes and usage reads, a plan change
  is recorded as lasting evidence, the remote compaction request takes the same
  path, and each exclusion expires after 24 hours. Codex accounts report
  `planCheckedAt`, `planChangedFrom`, `planChangedAt`, and `planExcludedModels`.
- a6644b6: `OpenGeniProvider` no longer blocks or reloads the page when the server's API
  contract revision differs from the bundle's; that stale-tab protection is now
  the opt-in `reloadOnApiContractChange` prop used by the stock OpenGeni console,
  so an OpenGeni deploy never reloads an embedding product's page. The session
  proxy reports its own SDK contract revision in `/v1/config/client` and never
  forwards the upstream `x-opengeni-api-contract` header to the browser.
- 6f28afd: A definitively lost managed Modal sandbox no longer dead-ends its sessions. Shared sandbox groups (a parent with its children) now get the automatic checkpoint fallback, and every member receives the durable filesystem-discontinuity warning. When no checkpoint can be restored automatically (no archive, an unverified or legacy archive, an invalid artifact, or a definitive, non-retryable content-integrity failure of the selected checkpoint), the whole quiescent group continues on a new empty workspace after a separate audited decision that warns every member the previous files are not available. Loss must be proven by a loss transition (a failed replacement box never counts), the empty workspace waits until the lost box is past its hard provider lifetime, other restore failures (including a missing archive object, now `archive_object_missing`, or unconfigured archive storage, now `archive_storage_unavailable`) retry the checkpoint with backoff and then wait for an operator, and a complete archive is never bypassed. Ambiguous provider states and live writers in any member still block, unknown command outcomes are never replayed, and the lost archive evidence is kept. Sessions stuck before this release recover on their next turn or Retry. The recovery projection adds `automaticLane` (`checkpoint` or `fresh_workspace`) and, for a timed wait, `availableAt` (when a Retry or a new message can decide again), and the failed-session banner says what Retry will do and when. Rolling migration 0548 requires warning protocol v3 to claim a session with an empty-workspace receipt.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- 3f9c757: `deleteOrganizationWorkspace` (`DELETE /v1/organizations/:organizationId/workspaces/:workspaceId`)
  now accepts an organization API key with `workspace:admin`, so an integrating
  backend can delete the organization workspaces it provisions with
  `ensureWorkspace`. It previously answered 401 "managed human session required"
  to every key. Personal workspaces stay undeletable by keys, a read key gets 403,
  and the existing quiescence rules still apply.
- 57f030c: Retain failed scheduled occurrences when connection-account selection blocks
  dispatch. Run history includes structured connector/account identifiers and
  safe eligibility reasons without credential values or raw error messages.
  Replaying an occurrence retains its original outcome without admitting work.
- 11151c6: Support a lossless scheduled-task model and reasoning patch through MCP, HTTP and the SDK. Preserve unrelated stored configuration and existing-session settings, keep normal authority validation, and reject concurrent execution-config changes instead of overwriting them.
- 30414a0: Add the first-party `session_set_model` MCP tool for changing an existing session's future model and reasoning defaults without waking it or rewriting accepted work. Preserve ordinary target authorization and exact-attempt fencing, provide stable idempotent receipts across reconnects, and report canonical model, reasoning and latency settings in full session readback. Share effective defaults across prompt admission, goal continuation, compaction and scheduled snapshots so older queued or resumed turns cannot undo an explicit choice. Deploy API and workers from a matched source cohort before using the new operation.
- e193b13: Add optional workspace-bot file-upload scope and an explicit, session-bound Slack retained-file delivery tool with durable upload checkpoints and uncertain-completion reconciliation. Existing bot installations remain eligible without files:write; administrators apply the canonical manifest and reinstall to enable uploads.
- d1f4724: Every accepted turn now records the product surface its request entered through: `web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`, `voice`, `site`, `automation`, `mcp`, or `system`. Slack, realtime voice, automations and maintenance name their surface; other requests derive it once from the verified access path (a managed or local browser session is `web`, an API or configured key is `api_key`, signed delegation or an external actor is `embedded`, workspace MCP OAuth is `mcp`, an agent attempt is `agent`, and a validated Site origin is `site`, including follow-up Send and Steer from the Site bridge). A scheduled occurrence records `scheduled` and another agent's message records `agent`, so scheduled runs no longer look like generic system work; other machine turns inherit the session's latest surface. `origin` is unchanged. Embedding hosts that call core directly can pass `surface` to `createSessionForRequest` and `acceptSessionUserMessage`.

  The durable host export carries `surface` and `modelProvider` (the provider family from the turn's execution policy, with operator-configured providers reported as `registry`) on session events and usage facts, and `toolFamily` on `agent.toolCall.created` (a first-party tool name, `integration:<reviewed domain>`, or `custom`). The worker stamps `toolFamily` on the tool-call event payload. All values come from fixed lists and carry no content. Rolling migration 0533 adds the immutable, checked `session_turns.surface` column, the three export columns, and the `host_export_claim_analytics_sidecars` companion, which inherits the claim function's exporter grants. Published export function signatures are unchanged.

- c823664: New scheduled tasks and new web sessions now pick up the workspace default Sandbox Environment and the default Variable Sets it carries. A scheduled task that omits `rigId` stores the workspace default at creation, the way session create resolves it (an existing-session task keeps its target session's environment, a Connected Machine task stores none, and `null` still opts out); a later change to the workspace default does not move an existing task. Binding an environment to a task's generated sessions, whether by default, by an explicit `rigId` on create or edit, or by switching an existing-session task to generated sessions, now requires permission to attach that environment's default Variable Sets, as session create already did. In a workspace with a default, a Sandbox Environment picked in the composer applies to that session only and is no longer carried into the next new-session form, so later sessions return to the workspace default.
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [3f9c757]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [8669490]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [30414a0]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [bcd9988]
- Updated dependencies [d1f4724]
  - @opengeni/contracts@5.4.0

## 7.3.0

### Minor Changes

- 585f2c1: Add an operator-disabled ephemeral Chromium BrowserSession mode for disposable sandbox verification. Explicit requests use isolated browser contexts within a trusted actor and placement partition, preserve existing private-profile defaults, and become terminal after shared process loss instead of silently recreating or replaying work.

### Patch Changes

- 1842911: Recover managed browser viewers through the existing session when an unrelated attached Chrome profile loses its connection. Negotiate focused-input observations so native select choices appear after a viewer click, with existing generation fences and explicit fallback for older controllers.
- ec707de: Negotiate bounded viewer typing batches from the active browser controller. Preserve
  individual text events and input order while reducing request overhead; recheck the
  original document fence before each action and discard uncertain queued input
  without replay. Older controllers retain sequential input.
- Updated dependencies [1842911]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [3aab8f9]
  - @opengeni/contracts@5.3.0

## 7.2.0

### Minor Changes

- 1a427e0: Add the optional Jev-backed `code_search` agent tool. It finds where something is implemented, configured or decided in the workspace in one call and returns verbatim, line-numbered passages with a coverage status. It is controlled by `OPENGENI_CODE_SEARCH_MODE` (`off` by default, `opt_in`, `default_on`, or `experiment` for a fixed per-session half), the `OPENGENI_JEV_*` settings, and a per-workspace `codeSearchEnabled` setting (`null` follows the deployment). Each session freezes its decision when it is created (`sessions.code_search_enabled`, rolling migration 0520, exposed as `codeSearchEnabled` on the session), and children keep their parent's, so later setting changes never add the tool to a running session's cached prompt; only the deployment switch-off and a workspace Off, and undoing them, reach running sessions. Each call records Jev usage per workspace. The Jev key stays on the server (API and worker processes) and never reaches a sandbox or Connected Machine, which only run allowlisted read-only ripgrep and file reads. Windows Connected Machines do not get the tool. `tool_search` now lists every tool the query names exactly before BM25 results.
- 6eb431b: Allow authenticated hosts to replace an existing session MCP attachment with an accessible native connection through the standalone credential rotation API. An optional explicit replacement URL must match the native account's stored destination while the old URL remains a compare-and-set precondition. Preserve resource restrictions, version fencing, quiescence and idempotent receipts without replacing session history or accepted-attempt identity.

### Patch Changes

- 084616e: Advertise the product documentation the web console links from its Help menu.
  `ClientConfig` gains an optional `documentationUrl` field (an absolute http(s)
  URL, or `null` when the deployment hides the link) served by
  `/v1/config/client`, and `@opengeni/contracts` exports
  `DEFAULT_OPENGENI_DOCUMENTATION_URL`. Operators set it with the new
  `OPENGENI_DOCUMENTATION_URL` setting: unset means `https://docs.opengeni.ai`,
  `none` hides the link, and any other value fails startup. An absent
  field means a server that predates it, so clients show no link.
- Updated dependencies [084616e]
- Updated dependencies [1a427e0]
- Updated dependencies [6eb431b]
- Updated dependencies [48a8774]
- Updated dependencies [e422b62]
- Updated dependencies [bd365b7]
  - @opengeni/contracts@5.2.0

## 7.1.1

### Patch Changes

- 3d33f17: Allow the authenticated screenshot downloader to render retained browser JPEG and WebP captures while preserving PNG-only computer screenshot validation.
- Updated dependencies [23f4717]
  - @opengeni/contracts@5.1.1

## 7.1.0

### Minor Changes

- 86c710a: Expose a first-party Connected Machine enrollment-token tool with existing enrollment-management authority, short-lived tokens and deployment-bound installer commands. Include agent guidance without introducing an additional approval flow.

### Patch Changes

- d92af11: Keep original command text through ambiguous launch recovery and persist it separately from bounded previews. Preserve whitespace, mark clipped previews with an ellipsis, and show complete commands on expansion and hover.
- 2f8bc58: Use bounded readable MCP tool aliases while preserving exact account routing and historical approval rehydration. Retain action and account display metadata in native and Codemode timeline events and approval cards without changing execution or approval identity. Legacy opaque calls resolve only against the current authorized tool catalog.
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [86c710a]
- Updated dependencies [2f8bc58]
  - @opengeni/contracts@5.1.0

## 7.0.0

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

### Minor Changes

- 6d0a4de: Include opengeni-client in the default Skill catalog in local, self-hosted and
  managed deployments. The repository guide is the sole authored source; generated
  runtime assets include every reference and require no Pack, installation, network
  fetch or sandbox to read. Explicit bundledSkillIds selections still narrow it.

  Improve adaptive resource discovery, UI selection, runtime behavior, tool data
  semantics, and outcome-based verification without prescribing a fixed product
  architecture or answer format.

- 3b73fc0: Add server-authoritative session-page sorting by last activity, creation date, or durable name and explicit active, archived, or all archive status. Pagination cursors bind these choices, and clients reject servers that do not acknowledge requested ordering or archive filtering.

  The stock sidebar offers compact Status, Group by, Sort by, and Show empty groups controls with workspace- and subject-scoped persisted preferences.

- 1c924ed: Add authorized, resumable literal search of saved user and completed assistant
  messages, including unloaded history. Workspace search can return one
  representative match per session; in-session Find returns every occurrence with
  stable event identity and original-text UTF-16 offsets. Requests and browser
  result batches remain bounded, with explicit continuation and provisional counts.

  Expose bounded exact-sequence history navigation and message highlighting for
  React hosts. The web console connects a contextual session-search dialog to
  full-history Find, preserves search state across navigation, and keeps ended
  conversations readable. Tool output, reasoning and unfinished delta-only
  assistant messages are outside the initial searchable scope. Exact Markdown
  matches use a labeled source excerpt that stays in place when Find closes;
  readers can explicitly restore the formatted message.

- 3fa175e: Provide bundled OpenGeni product help with official documentation links,
  integration and billing boundaries, and dependency recovery guidance. Hosts can
  exclude it with the existing bundledSkillIds selection, including an empty list
  for embedded agents. Update the canonical integration guide.
- 132b945: Add organization-owned integration acquisition policy with a discoverable catalog,
  revisioned administration API and SDK, and organization settings. Enforce selected
  provider and custom-protocol permissions on supported setup and installation paths
  at preparation and persistence boundaries.

  Preserve ordinary ownership and authorization, exact completed-request replay,
  unchanged reconciliation, cancellation and other reducing operations. Existing
  connection execution and credential refresh are not revoked by this policy.
  Deployment-configured tools and embedding-host session-local MCP configuration
  retain their existing admission rules; this is not a network or execution allowlist.

  Apply the organization integration policy migration and matching role provisioning
  with the matching runtime before enabling the setting. Older runtimes do not enforce
  the new acquisition policy. See `docs/organization-integration-policy.md` for the
  administration, identity, persistence and recovery contract.

- 779b16b: Add an account-authorized organization usage summary with bounded UTC periods,
  lossless metered totals, chart buckets, and paginated workspace totals. The
  organization Billing dashboard uses this summary instead of recent-event sums.

  Use a transaction-scoped, owner-only analytical capability to apply private
  session visibility once per session before aggregating. Separate workspace-page
  reads retain the selected cutoff and do not recompute organization totals.

- 1cb688d: Add explicit permanent Skill removal review bindings and truthful removal receipts.
  Deletion approval is bound to the exact removal proposal; existing save approvals
  cannot authorize irreversible deletion. Review surfaces distinguish removal from
  activation and preserve conversations.
- 7e2436a: Keep ordinary chat attachments out of Knowledge unless selected as useful evidence or a reusable reference. Distinguish supporting evidence from discoverable references, preserve exact originals and revisions, and add read-only collection and duplicate discovery before saving. Includes maintenance migration 0469; old runtimes must be drained before activation.
- 0bf014d: Add a session-authorized Codex account projection. Capacity retry choices follow
  the waiting turn's accepted subscription pool after source changes, including
  Disabled. Running turns keep their accepted account label while next-turn
  choices and workspace settings continue to use the current source.
- 0ea365c: Route user-facing reports, including secondary audit outputs, to native document
  Artifacts before authoring. Persist explicit report requirements and require
  server-verified current-head inspection evidence at goal completion, preserving
  ordinary chat, internal worker findings, code navigation and explicitly requested
  local-file workflows. Keep unavailable or failed report delivery incomplete
  instead of silently substituting sandbox links.

### Patch Changes

- c64a94f: Support simultaneous authorized personal and workspace MCP account attachments with immutable account-qualified routing, sender isolation, and scheduled execution binding. Move attachment controls inside Connectors with readable ownership labels; keep account setup on the Capabilities page.
- c31a951: Add connection-bound MCP tool permission discovery and Allow/Ask/Block management through the existing approval ledger, enforced consistently for direct tools and Codemode.

  Let workspace-default sessions inherit newly connected apps while retaining per-session connector exclusions and exact explicit selections. Present connected apps, logos, health, and reconnection in the composer connector menu. Keep internal runtime controls out of workspace settings and use Capabilities consistently in settings navigation.

- f90d628: Add explicit managed-human consent for same-session singleton Modal recovery from
  an exact older CURRENT checkpoint. Protect membership, route and artifact identity,
  retain durable replay receipts and generation provenance, and reconstruct a model
  warning before later inference. Separate consent from verified restoration and
  never replay failed commands. Refuse Retry on an unchanged blocked effective route
  without blocking an independently selected Connected Machine. Additive migration
  0495 keeps consent DB-disabled until operator-verified compatible rollout; permanent
  consent receipts reject old inference claims even after disabling consent or lease
  replacement. Only the warning-aware worker declares the scoped protocol.
  Preserve explicit failed-turn Retry after verified recovery or Connected Machine
  selection, and retain consent identity when post-accept status reads lose access.
  Keep fresh migration-before-role-provisioning and later runtime-role provisioning
  safe, with SELECT-only rollout access and owner-only activation.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- 621201d: Distinguish queued sessions from running agents and expose durable dispatch wait
  evidence in session detail reads, including retry timing and recorded errors.
- 1641006: Recover serialized document and presentation edits after reload without treating an already committed local edit as a stale pending conflict.
- c9e2743: Accept an explicit null skill-review reference on structured human-input questions, matching the contracts wire type without changing API runtime validation.
- Updated dependencies [6d0a4de]
- Updated dependencies [c64a94f]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [c8bb974]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [1cb688d]
- Updated dependencies [621201d]
- Updated dependencies [f90d628]
- Updated dependencies [1bfb6a4]
- Updated dependencies [7e2436a]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
  - @opengeni/contracts@5.0.0
  - @opengeni/connect@0.3.0

## 6.1.0

### Minor Changes

- 85cafd0: Add a shared workspace/session artifact catalog over existing Sites, editable artifacts, generated images, and published files. Keep file bytes and content authorization in their existing domains, expose bounded filtered discovery through the SDK, and retain explicit sandbox-file publication provenance. The web Artifacts library includes type/search/sort controls, grid/list views, retained image previews, and file viewers that do not wake compute. Published images use the shared chat image/lightbox presentation; ordinary HTML file downloads remain non-executable.

### Patch Changes

- Updated dependencies [7746251]
- Updated dependencies [85cafd0]
  - @opengeni/contracts@4.1.0

## 6.0.0

### Major Changes

- efeaa9c: Replace autonomous Memory and reviewed Knowledge authoring with structured Knowledge entries, exact revisions, evidence, groups and nonblocking review. Add centralized Agent learning defaults with chat and scheduled-task overrides, private original-file ownership, canonical source preparation and rebuildable retrieval. Retire legacy Memory/learning mutation APIs and SDK methods; migration 0461 requires a drained maintenance cutover and the matching runtime. See docs/knowledge.md and docs/deployment.md.

### Minor Changes

- ad9dc2f: Add a non-provisioning external identity lookup and opt-in, operation-keyed service workspace onboarding. Cancellation-bearing revocation reuses native membership teardown and the organization-workspace receipt ledger to fence a delayed grant, including when no membership exists yet. Legacy unkeyed onboarding remains unchanged and cannot be fenced retroactively.
- 750060c: Support inline HTML visualizations, retained images, and embedded Sites in chat. Add a plain HTML Site client, preserve application request headers through the shared bridge, document visualization workflows, and use Image 2.5 Sunburst for Codex image generation.
- da4a85f: Add native organization-admin MCP credential resolver registration by stable workspace externalSource. Support encrypted, idempotent generation-checked endpoint/secret rotation and revocation with fail-closed namespace routing and live physical-use fencing. Existing accepted participant, schedule and child authority remains unchanged. Migration 0463 requires maintenance and matching API/worker binaries.

### Patch Changes

- 50ac837: Add explicit accepted-turn host binding selection for shared conversations. Capture each participant's exact owner delegation without changing the configured destination or borrowing creator credentials, preserve fixed bindings and scheduled/child live authority checks, and apply session-local server configuration to follow-up selection. Document the supported empty-session then first-text admission flow.
- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0

## 5.1.0

### Minor Changes

- 935af4e: Add an authorized standalone session inline MCP credential rotation operation with durable idempotent receipts, exact destination and credential-version fencing, and atomic quiescence checks. Expose the operation through HTTP and the SDK without sending messages, scheduling work, retrying external mutations, or widening connection or attempt authority. Keep existing message-bound credential updates unchanged.
- d08dbb6: Support capability-gated transactional large-file edits on Connected Machines,
  with bounded transfers, verified outcomes, and live authorization checks. Keep
  legacy agent writes compatible and report oversized outbound requests accurately
  instead of marking a healthy agent offline. Native agent support is required;
  unsupported filesystem semantics fail closed.

### Patch Changes

- 4e2b59d: Align the optional plugin installation logo field with the API schema under exact optional property checking.
- 4e2b59d: Route plugin discovery types and endpoint compatibility through the public SDK boundary, using a narrow contracts entry without schema-runtime imports.
- 488a69b: Expose bounded current-failure evidence on session detail reads so recovery diagnostics do not depend on timeline pagination. Show recorded consecutive retry streaks without inventing lifetime totals, and distinguish Codex account assignment, affinity/lease reuse, and actual switches without changing allocation policy.

  Read session status and its replay cursor coherently, decode bounded diagnostics through the lossless storage codec, and record account transitions atomically against the current assignment with attempt-keyed replay and compatible switch reasons.

- Updated dependencies [4e2b59d]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [d08dbb6]
  - @opengeni/contracts@3.1.0

## 5.0.5

### Patch Changes

- Updated dependencies [e1a50ba]
  - @opengeni/contracts@3.0.2

## 5.0.3

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/contracts@3.0.1

## 5.0.0

### Major Changes

- cffd21b: Use authenticated canonical users instead of session end-user labels. Session
  creation rejects caller-supplied identity scope; list filters use scopeSubjectId.
  Chat user mode uses asUser and explicit workspace membership, while collaborators
  address the same session ID. Reopen legacy user-namespaced chats by session ID.

  Retire active session Memory in favor of task notes. Historical session Memory
  remains stored and old selectors hydrate as off, never workspace. User Memory
  uses the verified active-turn user. Preserve frozen scheduled agent-reach policy.
  Migration 0457 requires the documented maintenance cutover and matching writers.

### Minor Changes

- f8be7df: Allow hosts to render inline connection setup for timeline authentication requests. Add an optional safe return path to Fiken OAuth so setup can return to the originating conversation.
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
  - @opengeni/connect@0.2.0

## 4.0.2

### Patch Changes

- 1b0f4f2: Expose unavailable background command observations separately from command lifecycle state, and render that uncertainty in command and session status.
- Updated dependencies [1b0f4f2]
  - @opengeni/contracts@2.15.2

## 4.0.1

### Patch Changes

- 068be26: Complete a Skill save in the same transaction as its one verified human chat decision. Show the full immutable Skill folder, preserve exact scope and revision checks, and refuse delegated, stale, or mismatched approval. Autonomous saves activate directly; declining a proposal preserves existing active guidance.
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

## 4.0.0

### Minor Changes

- 14dd6fe: Add workspace transcription provider preferences and optional fallback after explicit rejection, preserving recording pins after uncertain or successful attempts. Refresh expired SuperGrok credentials and recover the provider's invalid-credential 403 response.

### Patch Changes

- 231b103: Apply explicit Codex account switches and unpins to capacity-blocked turns, preserving the same turn and history through recovery. Display current account selection separately from future preferences and report when a switch requests a capacity recheck.
- 9827c25: Add message action slots and an optional source message boundary for managed-human forks. The web UI places turn feedback and Fork from here beside Copy and the timestamp. Message forks preserve existing authorization and idempotency, copy only the selected canonical history prefix, and reject ambiguous, compacted, or incomplete boundaries.

  Migration 0429 requires draining the API and both worker pools and provisioning the updated runtime routine contract before starting the new binary.

- 5904fd1: Remove the Site SDK endpoint allowlist. Workspace API requests now reach ordinary authorization handlers in published Sites and sandbox previews; tenant routing, agent permission limits, and direct integration-tool checks remain unchanged. Clarify the distinction between authoring, preview, and viewer access in the Sites skill, including honest reporting of viewer-only verification.
- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [9827c25]
- Updated dependencies [5904fd1]
- Updated dependencies [14dd6fe]
  - @opengeni/contracts@2.15.0

## 3.8.0

### Minor Changes

- 4536385: Expose independently configurable GitHub action approval policies for routine writes, review submission, and pull-request merges, while preserving capability-first defaults, explicit policies, and attempt-frozen execution authority.
- fa12951: Separate command interaction from session history. Add bounded retained-output command reads and use the same operation for command waits. Terminal reads observe completion and suppress only still-pending completion notifications; running reads, claimed notifications, and historical tool results remain unchanged.

  Make session history conversation-first with complete-message pagination and explicit results, tools, and debug views. Preserve cursor detail selection, provide oversized-message continuation, and keep queued prompts distinct from processed conversation. Update concise model guidance for the new surfaces.

  `command_wait` now uses `waitSeconds`, an output cursor, and the same flat result as `command_read`; clients using the previous command wrapper must update. Apply the additive command-observation migration before starting the new readers.

- d9dbd5d: Add authenticated general feedback and session/turn ratings with exact comments,
  author attribution, idempotent submission, and private-session isolation.
- c90f3fc: Make workspace tool and plugin defaults independently inheritable. Add explicit reset patches, preserve existing custom lists, and prevent unrelated plugin saves from freezing built-in defaults. Show inherited/custom mode and partial group counts, with deliberate customization and inspectable individual tools.
- 0c39126: Add per-connection turn-model permissions and organization workspace assignment
  for subscriptions and model gateways. Migration 0424 requires draining APIs and
  workers; do not restart older workers after policies are enabled.

  Fix organization Codex sign-in in local mode without granting managed-human reset-credit ownership to the local administrator.

- 0c39126: Add organization SuperGrok subscription pools with multiple accounts, active selection, rotation, and shared/Personal workspace inheritance. Preserve the exact subscription scope of accepted work and organization-only management authority. Unify Codex and SuperGrok account rows and connection actions in the web settings.

  Maintenance migration 0423 requires draining API and workers before upgrading. Older workers cannot parse the organization subscription scope.

- 575af5b: Expose workspace project management through MCP, including shared pins/order, session filing, project-filtered discovery and project selection at session creation. Bundle concise, on-demand project organization guidance for every agent, independent of compute backend and retain existing session authorization checks.
- b1d3673: Add the `@opengeni/sdk/chat` facade (`OpenGeni`, `Chat`, `createChatHandler`, Vercel AI SDK and OpenAI adapters) and the `@opengeni/react/chat` drop-in component. Sessions gain `agentAccess`, an opaque `endUser` label, and `memoryScope`, enforced in the session-authorization seam so one workspace per customer can hold isolated, per-user, or shared chats. Organization API keys gain `access: "read"` and `GET /v1/organizations/:id/sessions`. Close the tool-widening paths: child tool selection, agent tool-policy updates, scheduled-task sessions, and the Codemode SDK proxy can no longer exceed the creating session.

  Private-memory identities use bounded hashes of exact source/user tuples. Correction, archival, and replacement enforce the private writable scope. Chat reload restores unresolved approvals and questions, and the chat component uses the complete human-input form with multiple selections and Other answers.

  Session-scoped discovery preserves the embedding host's allowlist. Responses streams emit the complete message/content lifecycle with stable per-response IDs, including incomplete settlement for human waits and cancellation. Streaming text preserves the same paragraph separators as the final reply.

- 2fb17fd: Track published Site session origin automatically; add origin-filtered session
  listing and skill defaults for reusable in-Site conversations. Site provenance
  remains independent of project placement and session authorization.
- 107aa14: Support standard SDK/React conversations in Sites and sandbox previews, direct
  HTML/source uploads, exact deployment package pins, and embedded layout/queue
  defaults. Refresh exhausted Grok capacity after external resets.
- 0a81cc8: Add durable workspace pause/resume timers with duration controls, countdowns,
  manual cancellation, and idempotent worker execution. Migration 0420 requires a
  maintenance deployment: drain old writers and deploy matching API/workers.

### Patch Changes

- fa2b99a: Preserve workflow wake retries until pending input is admitted, while future waits stay parked at their deadline, and expose current session waits and waiting descendant counts. Refresh wait status on live events and retain the status projection sequence so newer session reads cannot be overwritten by older events.
- d06450c: Capture final provider HTTP request bodies for the context inspector, including conversation input and provider-normalized tools/settings. Keep unsupported or oversized captures explicitly unavailable, label section/item token estimates, and preserve transport cancellation and streaming behavior.
- 1c4b707: Expose goal_resume so agents can resume any paused goal without a pause-reason restriction; include it for existing sessions with goal_pause.
- cc1bfe0: Add cursor-bound project, creator, and date filters to session pages so grouped sidebars can load older sessions independently within the group being viewed.
- 3db0b05: Bound instruction draft and activation requests, including response-body reads, and accept caller cancellation and timeout options. The web instruction editor confirms saves directly from activation responses and reuses operation IDs when retrying uncertain saves.
- 4708cfb: Preserve compact session-event coverage when re-streaming through the SDK proxy helpers so downstream gap recovery does not replay already-covered deltas.
- 6de9fe3: Preserve newer composer draft content and project provenance when a stale realtime create records selection history, while exposing optional project provenance consistently across contracts and SDK types. Store project provenance in rolling-upgrade-safe additive draft columns behind a metadata fence, concurrent partial index, bounded resumable backfill, and separately committed validation; dual-write mixed-version draft writers without holding schema locks across legacy-row scans. Avoid passive hydration autosaves and honor the latest route launch intent when hydration completes.
- cda46e8: Resolve session schedule indicators from current indexed schedule targets, including paused schedules. Add a session-filtered schedules list so existing chats link to all schedules targeting them without reading workspace schedules in the browser.
- 3a29372: Keep embedded conversation foreground and background theme-matched. Support filtering published Sites by creating or publishing session for the session Artifacts panel.
- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [fa2b99a]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [1fc0889]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [1c4b707]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [0c39126]
- Updated dependencies [0c39126]
- Updated dependencies [575af5b]
- Updated dependencies [6de9fe3]
- Updated dependencies [cda46e8]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/contracts@2.14.0

## 3.7.0

### Minor Changes

- 6b65383: Replace goal-scoped long waits with self-only session-level `wait_for_input`, add provider-neutral `command_wait`, and deliver terminal background-command proof as exactly-once durable agent input with workflow wakes for nonterminal sessions while preserving event-only audit for terminal sessions.

### Patch Changes

- 6f84c02: Make durable Codex credential leasing unconditional, preserve rotation-off as an active-account-only capacity policy, and recover definitive credential failures through same-turn failover or durable capacity waiting.
- Updated dependencies [6b65383]
  - @opengeni/contracts@2.13.0

## 3.6.0

### Minor Changes

- b420912: Show the exact model-visible system instructions, tools, skills, and token counts in the session Debug inspector.

### Patch Changes

- d63ee0f: Keep Connected Machine file links in the target's canonical filesystem namespace, including Windows drive and UNC roots, and reject stale file requests with a retryable route conflict.
- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
  - @opengeni/contracts@2.12.0

## 3.5.1

### Patch Changes

- 8b42f58: Add the managed-human API, SDK, and atomic tenant lifecycle for creating additional organizations with an isolated Personal workspace and a first shared team workspace.
- 0214875: Price model usage with a 5% default markup and dedicated cache-write rates, and show provider estimates, equivalent OpenGeni credit prices, and actual credit-path prices separately in Insights.
- e2a668b: Add the built-in, instruction-only OpenGeni Product Integration Pack for adaptive, tenant-safe customer integrations, with explicit per-session activation that prevents its implementation guidance from entering ordinary customer chats.
- 9c45eae: Keep pending sessions distinguishable with a sensitive-safe opening-prompt preview or short session reference, and let bounded parallel semantic title generation finish after quick responses instead of cancelling it at turn settlement.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
  - @opengeni/contracts@2.11.1

## 3.5.0

### Minor Changes

- 8f81b57: Add authenticated, bounded GitHub branch suggestions for exact workspace App
  repositories and exact selected personal OAuth repositories, including focused
  contract and SDK subpaths. Recheck repository authority around provider
  requests, keep provider credentials server-side, and preserve arbitrary refs at
  the session resource boundary. Add lazy branch pickers, verified public GitHub
  URL attachment with immutable commit fencing, explicit anonymous-clone warnings
  for other HTTPS hosts, render-safe manual drafts, idempotent unlink
  reconciliation, and debounced live repository refreshes across new and existing
  sessions.

### Patch Changes

- 32b9de4: Accept web-standard custom fetch responses without requiring Bun's non-standard `Response.textStream()` extension or the newer, non-universal `Response.bytes()` method.
- Updated dependencies [8f81b57]
  - @opengeni/contracts@2.11.0

## 3.4.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.
- 9fe5c5b: Add organization-scoped Vercel AI Gateway and OpenRouter BYOK/custom models for shared workspaces while preserving independent workspace connections.

### Patch Changes

- c356468: Add explicit host authority provenance for opaque MCP connection references so embedding hosts can resolve any binding identity, including UUID values, without native delegation, catalog, attachment reauthorization, or reconnect flows reinterpreting it. Preserve the legacy non-UUID host-binding lane during rolling upgrades, retain host provenance after successful credential resolution, make auth-needed events inert in legacy browsers, and gate newly marked refs behind a default-off two-phase fleet activation.
- dd98677: Fail browser uploads before any network request with a typed `secure_context_required` error when HTTPS-only Web Crypto is unavailable, and surface actionable HTTPS guidance directly on failed attachment cards.
- 9af1666: Keep backward session-history pagination advancing across oversized legacy events by applying the canonical bounded read projection instead of failing the page, and report when a forensic response is no longer byte-for-byte exact.
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [c356468]
- Updated dependencies [9af1666]
  - @opengeni/contracts@2.10.0

## 3.3.2

### Patch Changes

- 5b9acd1: Make session attention monotonic across rapid navigation and nested trees. Failed sessions now remain red only until the viewer or their parent agent acknowledges the latest event, while historical failure lifecycle state remains intact.
- Updated dependencies [5b9acd1]
  - @opengeni/contracts@2.9.2

## 3.3.1

### Patch Changes

- b471a90: Add an organization-owner Off, Review first, or Autonomous policy for agent-managed organization identity, including owner-only API and SDK controls, exact-attempt automatic activation, immutable receipts, and the organization settings control.
- 96624a7: Move agent computer interaction to managed ComputerSession tools. The legacy runtime desktop API remains exported only as a deprecated, fail-closed migration shell; because direct sandbox desktop control and model-bound tools are no longer functional, release `@opengeni/runtime` as the next major. Managed observations now carry bounded native image content for visual model input while preserving viewer control, explicit manual/on-verify recording, and historical contract parsing.
- 4bacdd3: Add fixed-scope organization API keys, idempotent external tenant workspace provisioning, Personal-workspace exclusion, and the matching SDK and integration guidance.
- Updated dependencies [b471a90]
- Updated dependencies [96624a7]
- Updated dependencies [4bacdd3]
  - @opengeni/contracts@2.9.1

## 3.3.0

### Minor Changes

- ddce5cc: Allow scheduled generated sessions and nested workers to target an exact Connected Machine, and fail closed without leaving an unstarted generated session behind when that route cannot be established.
- 132c8d3: Require self-hosted-only session defaults to resolve to a reachable Connected Machine. Keep the composer blocked when no eligible machine exists instead of submitting an unroutable session.

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0

## 3.2.1

### Patch Changes

- fd05df1: Cancel abandoned session detail, lineage, and goal reads after their final mounted consumer leaves while preserving shared reads for consumers that are still active.
- 7988c84: Fence the initiating browser tab before account-changing mutations and cancel abandoned session-page, draft, turn-policy, model-catalog, and realtime-catalog reads without interrupting remaining shared consumers.

## 3.2.0

### Minor Changes

- 80d7594: Show a bounded, sensitive-safe opening-prompt preview while a session's durable automatic title is still pending, then yield automatically to the semantic agent title or a human rename.

### Patch Changes

- 595939e: Add managed Google and GitHub sign-in through fenced browser session-set transactions, server-side OAuth state, provider-aware canonical login bindings, and isolated popup UI flows.
- Updated dependencies [595939e]
- Updated dependencies [80d7594]
  - @opengeni/contracts@2.8.0

## 3.1.1

### Patch Changes

- 17d253b: Complete personal GitHub identity support across managed, self-hosted, and local modes. Add a compact connect-and-repository UI, exact local-human authority persistence, Docker-safe credential brokering, durable child and goal propagation, and reviewed GitHub tools for pull-request reviews and merges without exposing provider tokens to agents.
- c116379: Improve organization and workspace administration with compact people management, workspace-admin member controls, personal integration and Codex subscription setup, clearer permission presets, consistent connector presentation, and organization-scoped resource navigation.
- Updated dependencies [c116379]
  - @opengeni/contracts@2.7.1

## 3.1.0

### Minor Changes

- 7238fa4: Add permission-scoped advisory work discovery, durable non-exclusive typed work claims, bounded related-work projections, independent rollout controls, observability, and SDK topology filters.

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/contracts@2.7.0

## 2.6.0

### Minor Changes

- a7912ea: Add a one-click, owner-authorized OpenGeni Lens GitHub App installation flow for the PR Review Pack, backed by durable single-use OAuth authority, shared signed-webhook routing, and exact-repository least-privilege installation tokens. Keep bring-your-own GitHub App, GitLab, and Azure DevOps registration as the provider-neutral advanced path.
- 986f5fe: Add provider-neutral browser login session sets with bounded independently revocable slots, explicit actor switching, isolated add and re-authentication, scoped logout, non-enumerating cross-slot deep-link recovery, and rolling legacy/dual/broker compatibility.
- 6e12f3a: Add canonical-human organization recovery custody with exactly three accepted custodians, two-person approval, a fixed seven-day cooldown, promotion-only co-owner execution, durable notification evidence, and immutable workspace organization ownership.

### Patch Changes

- 9ef491b: Add the Agent Knowledge product surface, Personal workspace knowledge views and defaults, workspace learning-autonomy administration, explicit routing guidance between Memory, Skills, and Workspace instructions, authority-first organization Document search, exact replay-safe confirmed Memory materialization, and the narrower organization identity/mission boundary with richer facts retrieved from organization knowledge.
- 9a8c822: Add a focused `@opengeni/sdk/browser` client that keeps operator-only Document authority and tenancy-backfill methods out of browser bundles while preserving them on the root and `core` clients and exposing `@opengeni/sdk/document-authority` directly.
- Updated dependencies [a7912ea]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [6e12f3a]
  - @opengeni/contracts@2.6.0

## 2.5.0

### Minor Changes

- b5071cf: Require every Rig to layer setup and checks on the deployment-managed platform sandbox, reject new explicit Rig image overrides, keep provider-native image ids out of durable lease identity, and verify Browser, Terminal, and Computer services before publishing a Rig provider image.

### Patch Changes

- d741f38: Make fresh session reads generation-aware, expose authoritative detail and list read revisions plus causal read generations, and keep retained pagination and independently polled pinned projections from overriding newer session channel authority.
- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0

## 2.4.0

### Minor Changes

- 47b88d3: Add explicit managed onboarding: ordinary verified signup completes an organization-name-only setup that creates only the owner membership and canonical Personal workspace, while unregistered invitees can use a digest-only one-time account setup link before signing in normally.
- c5e4684: Expose bounded organization-admin audit APIs and SDK methods for Default-collection backfill runs, operations, workspace receipts, and organization-wide Document authority reclassifications.
- dc10a36: Let an administrator see and set which OpenGeni workspace each Slack channel starts work in, from the Slack capability sheet. A channel with no choice is not broken: it asks the first person who uses it and remembers the answer, and the sheet says so.

### Patch Changes

- 977fa0f: Add durable provider-neutral invited-user email delivery with scope-bound retention fences, ambiguity-preserving retries, digest-only setup preview, and explicit delivery state across the API, SDK, and organization administration experience.
- 9d251cb: Add server-owned viewer, member, and administrator roles for shared organization workspaces, an explicit Personal/shared workspace kind, a privacy-safe administration projection, and audited idempotent grant and revocation commands.
- Updated dependencies [47b88d3]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
  - @opengeni/contracts@2.4.0

## 2.3.0

### Minor Changes

- f30555c: Add atomic same-workspace session forks with an explicit private or workspace destination. Private-to-workspace copies require a durable acknowledgement, workspace members may fork a shared source into fresh authority of their own, and private sources remain owner-only. Exact applied receipts remain recoverable by the same live workspace actor after mutable source authority changes, while changed requests conflict and fresh keys still require current source authority. Every fork receives fresh authority, provenance, root, and sandbox-group identity without inheriting live grants, credentials, Connections, turns, goals, MCP, resource attachments, processes, or pins. The managed web control now exposes the generic Fork dialog to authorized shared-session members and verifies the returned owned destination before navigation.
- 47ccfab: Workspaces can persist exact default MCP servers and first-party OpenGeni tools for new sessions. Session creation, workspace-default policy updates, and scheduled session creation apply that policy while preserving the previous deployment defaults for workspaces without an override.
- b74e557: Add an explicit, replay-safe Document authority-reclassification lifecycle and
  a resumable organization Default-collection backfill. Reclassification requires
  the exact expected authority tuple, updates the Document and every chunk in one
  transaction, and retains immutable before/after receipts. The SDK and API expose
  the account-admin and actor-fenced operations, bounded cursor-paginated receipt
  history, and same-organization portable-personal behavior without making
  collections an authority boundary.
- 6fd5aee: Codex reset-credit overview responses now explain whether redemption belongs to the current managed human, an unowned legacy connection, another human, or an unavailable managed identity. Eligible admins can follow an explicit same-account reconnect path that claims only a null owner; existing ownership remains non-transferable without disconnect.
- b2cd0f0: Slack can notify the human when work they started stops making progress, **off by default and switched on per workspace**. The new `slackOrchestrationNotices` workspace setting carries one boolean per notice (`childRequiresAction`, `goalPaused`), two checkboxes sit beside the reaction shortcut in the Slack integration settings, and `resolveWorkspaceSlackOrchestrationNoticeSettings` fails closed: absent, malformed, or partially invalid settings resolve to both disabled, so only an explicit opt-in ever posts. An unsolicited Slack post is worse than a missed one, and the in-app rail and priority feed already surface this work.

  When a workspace opts in, a Slack-originated session's `child_requires_action` notice becomes one bounded pointer card ("A worker you started needs input", a single-line first-question or waiting-approval preview, and an **Open in OpenGeni** link to the child session), and a goal that pauses for `limits` or `max_auto_continuations` becomes one bounded line. Deferred child lifecycle notices, `user_pause` / `api` / `agent` / `no_progress` pauses, and `goal.resumed` stay silent, and so does a blocked-worker notice whose exact `(child, turn, generation)` boundary already carries a resolution or whose own row is `superseded` or `cancelled` - Slack delivery runs behind the session, and a card announcing a worker that is no longer blocked is worse than no card. Both notices draw on the same durable per-interaction slot budget as assistant progress, so an orchestration that fans out to many blocked children cannot turn one thread into a feed; a slot is claimed only when a card is actually going to be posted.

  A disabled notice takes the same "nothing to post for this event" path as an undeliverable one - no post, no ledger row, and the delivery cursor advances identically - and every pre-existing Slack card type is unaffected. Both reuse the durable per-event post-operation ledger, so reaper retries and replica claims cannot double-post. Rolling migration `0329_slack_orchestration_delivery_events.sql` adds `system.update.pending` and `goal.paused` to the Slack delivery claim's event types, and `@opengeni/db` exports the read-only `getSessionSystemUpdateById` and `childRequiresActionResolutionExists` used to resolve the exact typed notice and prove it is still current.

### Patch Changes

- 1b21135: Attach a selected user-owned Connected Machine atomically when creating a session from the managed web console, including recovery-stable `once` authority.
- 0fbf6b0: Align queued and steered message inputs with the API contract, expose the accepted control and connection-authority fields, and reject the retired per-message tools field before transport.
- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [47ccfab]
- Updated dependencies [b74e557]
- Updated dependencies [b2cd0f0]
  - @opengeni/contracts@2.3.0

## 2.2.0

### Minor Changes

- 4be2055: Child lifecycle notices. `SessionSystemUpdateKind` gains `child_requires_action`, `child_requires_action_resolved`, `child_paused`, `child_waiting_capacity`, and `child_progress` with typed, bounded payload schemas (no subject ids, credentials, or raw tool arguments), plus `SESSION_SYSTEM_UPDATE_WAKE_CLASS` (`immediate` for every pre-existing kind and `child_requires_action`; `deferred` for the other four) and `CHILD_LIFECYCLE_SYSTEM_UPDATE_KINDS`. The first-party tool catalog gains `session_human_input_respond` (default selection, not goal-required). The SDK mirrors the new kinds and tool name.
- e6ffdc7: Add the `backoff_pending` goal continuation reason (idle pacing between consecutive no-input continuations, `nextAttemptAt` at the pacing deadline) and the `SessionGoalResumedReason` / `SessionGoalResumedEventPayload` contracts for `goal.resumed` (`api` for the operator PATCH, `external_input` for the system resume of a `max_auto_continuations` pause). The React goal pill treats `backoff_pending` as ordinary scheduled work.
- 0b3b8df: Add an explicit organization-owner-confirmed agent path for company-profile and
  strategic-goal administration. The two-step MCP flow stages an immutable inactive
  full-profile proposal, binds activation to the initiating human's exact
  structured confirmation, revalidates current organization authority and profile
  CAS in PostgreSQL under the canonical workspace/session lock order, and remains
  independent of workspace learning mode. The manual `account:admin` route keeps
  its admission contract, and the earlier proposal-only `company_profile_propose`
  tool (`durable_learning` provenance) is retired in favor of this path.
- bbd19e0: Add an owner/admin organization setting that enables Only-me chats in shared
  workspaces for organizations holding the session-tenancy readiness receipt
  (`GET`/`PATCH /v1/organizations/:organizationId/private-session-settings`,
  `@opengeni/sdk/organization-private-session-settings`, and the organization
  settings page). Already activated organizations are backfilled enabled.
- 5d664d8: Surface why a goal is not pursuing and how long children have waited for a human. `Session.treeStats` gains optional `attentionSince` (earliest `requires_action` entry among the counted attention descendants), `Session` gains optional `requiresActionSince` on list and lineage reads, and the goal continuation projection gains optional `holdReason` for a `held_for_input` hold. `SessionChrome`'s goal pill spells out the pause reason ("Paused · cap" / "budget" / "by you" / "agent"), explains an idle-backoff check time and an agent `goal_wait` hold, and exports `sessionChromeGoalPillLabel` / `sessionChromeGoalPillExplanation`.

### Patch Changes

- Updated dependencies [4be2055]
- Updated dependencies [de3f376]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [bbd19e0]
- Updated dependencies [e91d89e]
- Updated dependencies [5d664d8]
  - @opengeni/contracts@2.2.0

## 2.1.1

### Patch Changes

- ab81e47: Allow the managed staging Slack app and bot to use the visibly distinct `OpenGeni Staging` identity. The manifest, runtime configuration, installation verification, durable binding contract, SDK, web projection, and deployment artifacts now preserve one closed environment-qualified display-name setting while production continues to default to `OpenGeni`.
- Updated dependencies [ab81e47]
  - @opengeni/contracts@2.1.1

## 2.1.0

### Minor Changes

- 3e1ad07: Add turn-atomic personal Variable Set and Rig attachments for create, Send, and
  Steer, including logical-turn once receipts, recovery-safe snapshots, warning
  acknowledgement, and SDK contracts.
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
- ebb3669: Add the agent-facing `company_profile_propose` first-party MCP tool over a new `proposeCompanyProfile` seam: an exact agent attempt records one inactive organization company-profile proposal (durable-learning provenance, `agent-attempt:<attemptId>` source) that an organization account admin reviews and activates from Company Brain → Company profile & goals, which now lists pending proposals with their content.
- dc8c73f: Add professional organization administration with canonical rename and a
  Personal-safe shared-workspace access inventory, explicit Organization /
  Workspace / Only-me scope at Rig and Variable Set creation, and activation-gated
  atomic private visibility when creating sessions.
- fbc760e: Add the first-party `goal_wait` MCP tool and a durable goal continuation hold.
  An orchestrator whose active goal depends on child sessions or an external
  event records a bounded hold (reason plus mandatory deadline, at most 7 days)
  with a `goal.held` timeline fact instead of busy-polling. The continuation
  materializer returns `held` while the declaring turn is still the latest
  finished turn and the deadline is ahead: it never consumes the goal wake
  revision and re-arms a delayed workflow wake at the deadline on every idle
  evaluation. Pending machine input wins with `queue`, and any newer finished
  turn, a passed deadline, or a human/API/agent goal mutation clears the hold.
  The goal projection reports a current hold as `blocked` / `held_for_input`
  with `nextAttemptAt` at the deadline (rolling migration 0317).
- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- fe54954: Add an authorized, quiescence-fenced API and SDK operation for permanently deleting a root session tree.
- f7497fd: Add a disabled-by-default, user-owned personal GitHub OAuth lifecycle with
  separate deployment credentials, signed PKCE state, encrypted token custody,
  verified GitHub identity, typed SDK routes, reconnect fencing, and idempotent
  disconnect.
- ff011e6: Add bounded owner-only personal GitHub repository discovery, immutable selected-repository
  authority storage, full-replacement and verification APIs, typed SDK methods, and exact
  accepted-turn/scheduled-task authority snapshots for explicitly bound repository resources.
  The dedicated `connectionType: "github_personal"` resource discriminator preserves existing
  host-opaque Git credential bindings without reclassifying them as personal OAuth authority.
  Runtime Git and GitHub API execution remain unavailable until their separately audited broker
  and provider-consumer phases land.
- ba0be3d: Add activation-gated owner management for personal-resource session and standing grants, with kind-derived actions and permissions, exact session authority epochs, route-workspace-fenced revocation, RFC3339 lifecycle timestamps, bounded keyset pages, complete credential-free delegation receipts, FORCE-RLS-safe expiry and invalid-action settlement, and SDK methods that intentionally exclude standalone `once` and custom expiry.
- c7cafb1: Activate owner-only session visibility changes and same-workspace private forks
  through the public API and SDK after per-organization tenancy activation.

  Expose activation-gated session tenancy metadata, typed quiescence and
  idempotency conflicts, exact durable event fanout, and explicit retry fences.

- 5a651c8: Add the blocking first-party `session_wait` MCP tool so an agent can wait for new durable events on child or peer sessions, or for its own pending machine input, in one bounded call instead of sleeping and polling `session_events`/`session_get`/`sessions_list`.
- 48b9f09: Allow organization administrators to invite an email before registration, bind
  the invitation only after exact Better Auth email verification, and apply its
  initial shared-workspace access when the invited user joins without creating a
  redundant fallback organization.

### Patch Changes

- 9b4d5d5: Create Stripe invoices for prepaid-credit Checkout payments and expose an authorized Stripe Customer Portal session for invoices and payment information.
- 492fb71: Allow foreground session readers to acknowledge an exact rendered event sequence so later unseen events remain unread.
- 52456f9: Expose the personal-resource attachment contracts from the SDK and preserve
  atomic attachment intent through durable React composer Send/Steer delivery,
  including exact uncertain retries and authoritative stale-epoch
  reconfirmation. The managed web console can now choose fixed personal Variable
  Sets and Rigs for create and attach them with once, session, or always scope.
- Updated dependencies [3e1ad07]
- Updated dependencies [438e476]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [5b509be]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [48b9f09]
  - @opengeni/contracts@2.1.0

## 2.0.1

### Patch Changes

- 6f61d6e: Mint public `wss` live-view proxy URLs behind TLS terminators. Drain existing sandbox leases even when ownership is off. Treat ownership-disabled stream-capabilities as no live sandbox.

## 2.0.0

### Major Changes

- 2cb04e0: Retire Memory V1's standing prompt block and its agent writes. `memoryPromptMode` is now always `retrieval_only`: no pinned/recency working set is injected into any agent prompt, and the `legacy_standing` rollback opt-out can no longer be selected. The `memory_save` and `memory_correct` first-party tools are removed; durable agent writes go through `remember` (explicit user-directed) and task-note promotion (the agent's own findings), while `memory_search` remains so an agent can still read what a workspace knows.

  Nothing is rewritten or deleted: `knowledge_memories` rows, human REST/UI audit, search, correction, export, and the Memory Slack publication path are unchanged. A workspace that stored `legacy_standing` keeps the stored value in its passthrough settings bag, where it simply stops meaning anything, and already accepted turns keep the mode they recorded because those snapshots are immutable facts about what was composed. Migration 0295 changes no data; it reports whether anything was still relying on the mode rather than assuming it was unused.

### Minor Changes

- 1c78ed0: Separate new-session and established-session composer policy authority. Exact draft submission now atomically freezes queued-turn text, resources, model, reasoning, and latency, then rotates the server draft; queue Edit restores that exact snapshot and stale revisions surface as conflicts instead of silent rebases.
- 79ee99b: Preference descriptors now carry `activationAuthority` (`human_confirmed` | `automatic` | `null`) alongside `provenance.trust`. Trust stays the frozen creation-time fact - a revision an agent proposed reads `untrusted_proposal` forever, and both activation adapters still require that value - while the new field answers the separate question of whether a human explicitly confirmed the activation or policy activated it automatically, read from the governed-learning activation receipt at descriptor-build time. Descriptors built before this field existed parse as `null`, which keeps their immutable stored JSON and pinned descriptor hash valid.

### Patch Changes

- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [8583779]
- Updated dependencies [79ee99b]
- Updated dependencies [2cb04e0]
- Updated dependencies [6d22ab5]
  - @opengeni/contracts@2.0.0

## 1.2.0

### Minor Changes

- b05130a: Hard-cut editable spreadsheets to authored-only canonical state, deterministic formula projections, and explicit current compatibility protocols. Preserve React compatibility with artifact-tool 0.1 and 0.2 while adding the 0.3 line.

### Patch Changes

- Updated dependencies [b05130a]
- Updated dependencies [55e0417]
  - @opengeni/contracts@1.4.0

## 1.1.1

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0

## 1.1.0

### Minor Changes

- ca75ed9: Add the governed-learning activation controller with exact authority revalidation, destination-native workspace activation, immutable content-free receipts, and supersession-safe append-only undo.
- c297fc0: Add permission-first Company Brain guidance, Knowledge, proposal, and content-free accepted-turn context inspection surfaces.
- c297fc0: Add the permission-filtered Company Brain read and deterministic OKF export
  surface, subject-scoped full guidance history, and the Company Brain discovery
  and export experience.
- c297fc0: Route derived Company Brain proposals through the immutable workspace learning-policy snapshot before destination admission.
  Add exact rooted Task-note to proposed workspace Knowledge promotion with immutable value-free provenance and replay-safe MCP tools.
  Add atomic Task-note correction/revert with immutable old/new lineage, strict attempt/version fencing, and replay-safe first-party tooling.
- 1f860f0: Add durable publication and authenticated download support for session sandbox files. Agents can publish bounded `/workspace` outputs through a first-party tool, raw sandbox links can recover through the session API, retained file receipts render with downloads, and retained screenshots expose an explicit download action.
- c297fc0: Add atomic rooted Task-note promotion into inactive instruction-policy and
  preference proposals while preserving exact source evidence, replay identity,
  and human-only activation.
- 22c0c21: Add the managed-human organization invitation, role, suspension, offboarding,
  and retention lifecycle with revision-fenced APIs and SDK methods. Self
  invitation history is exposed only through bounded keyset pages, and acceptance
  resolves one exact subject-bound invitation. Already-open session,
  workspace-control, live, and interaction streams periodically recheck current
  membership authority and close after revocation. A bounded operator command
  commits expired offboarded personal database deletion together with a closed,
  exact-key cleanup-obligation set before deleting external objects. Provider
  failures retry only unfinished obligations, retained references abort before
  external bytes are touched, File bucket identity stays frozen across retries,
  and immutable lifecycle evidence survives cleanup.
- 30ba620: Make every accepted scheduled agent occurrence an immutable, credential-free
  execution snapshot bound to one run, session, scheduled update, logical turn,
  and attempt chain. Agent tasks accept explicit `connectionAuthorities`
  (omitted preserves, `[]` clears, an array replaces), execution-affecting edits
  require the same causal human, `once` grants are consumed exactly once per
  run, cold reusable sessions converge on one revision-bound materialization
  receipt, and task deletion becomes a one-way paused tombstone with durable
  connector cleanup. Create/update requests are byte-bounded at ingress while
  stored rows stay readable. Migration `0275` is a maintenance cutover.
- c297fc0: Complete governed goal rewrites with strict agent change metadata, immutable
  proposal rejection and CAS-fenced rollback, bounded revision pagination, and
  accepted-turn root constraints that child agents may inherit or narrow. The
  original raw-array goal-revision list remains unchanged; bounded pagination is
  available through a separately named API and SDK surface.

### Patch Changes

- 6860c5f: Add organization, workspace, and owner-private scopes for Rigs and Connected Machines. Personal machine use and Rig materialization now revalidate exact-attempt grants, membership, workspace access, authority epochs, and generations before runtime access.
- 6c45ceb: Start fresh progressive-disclosure turns with only local tools, `tool_search`,
  and MCP servers explicitly marked eager by the session. Prepare every other
  strict or optional MCP concurrently, join the exact catalog only when searched
  or invoked, and keep worker first-party MCP traffic on an internal endpoint
  instead of a sandbox-facing public route while preserving the distinct root,
  documents, and files MCP paths.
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
  - @opengeni/contracts@1.2.0

## 1.0.2

### Patch Changes

- 90c0c3e: Persist bounded, content-free Company Brain prompt contribution estimates on authoritative model-call facts and expose their source breakdown and coverage in Workspace Insights.
- e0e0102: Unify browser, computer, identity, realtime, and Codemode behavior across managed sandboxes and connected machines.
- d7dfc01: Add typed workspace model-access policy reads and full-replacement updates for admin settings surfaces, plus a provider-private per-model policy verdict in the authenticated catalog.
- ffbbf4c: Add organization, workspace, and owner-private Variable Set scopes with independent metadata, plaintext-read, write, attachment, and runtime-use authority. Runtime secret materialization now revalidates the exact live attempt and personal grant immediately before ciphertext egress while audits remain value-free.
- d34dd9a: Add revision-fenced per-command memory and CPU policies for Connected Machines, exact live runner capability gating, and lifecycle-safe Linux operation accounting without introducing default resource limits.
- d2f172c: Add fail-closed, metadata-only capability, exact rig-version health, exact alert-selector data-source checks, and source/claim authority fencing for scheduled incident telemetry responders before expensive retrieval.
- c056063: Project exact Integration Facet ownership so shared or externally managed bindings are read-only and direct removal reports retained owners truthfully.
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [d7dfc01]
- Updated dependencies [ffbbf4c]
- Updated dependencies [d34dd9a]
- Updated dependencies [eeb7cb6]
- Updated dependencies [c3f0598]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/contracts@1.1.0

## 1.0.1

### Patch Changes

- 8bb860b: Keep embedded client configurations synchronized with the exported API contract revision and document the fail-closed host integration boundary.
- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1

## 1.0.0

### Major Changes

- 083387e: Replace the removed per-turn `turnInstructions` system-prefix contract with generic per-message `modelContext` content. This is a breaking release-train cutover: old mutating clients are rejected after migration 0240. Context now enters canonical user history without standard timeline rendering, preserves the persistent prompt-cache prefix, and works across initial, queued, steer, realtime delegation, and transcript handoff paths.

### Patch Changes

- 11913b7: Add separately consented Google Drive editable-artifact publishing with an explicit writable destination, connector-action approval policy, Google-native conversion, and retry-safe provider reconciliation.
- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0

## 0.57.0

### Minor Changes

- 478d7fe: Add explicit, bounded root-task-tree coordination note tools with exact-attempt authority, private-session visibility, expiry, immutable create/archive receipts, and safe retry semantics.
- 478d7fe: Add a reversible workspace memory prompt mode that removes the legacy standing memory block, keeps preference observations out of agent behavioral authority, contains company-profile context for child agents, and reports metadata-only model-context contribution telemetry.
- 478d7fe: Persist exact accepted-turn goal authority, separate semantic goal revisions
  from execution progress, and add policy-controlled rewrite proposals with API,
  SDK, MCP, and runtime support.

### Patch Changes

- d86610d: Run published HTML artifacts as exact source in an opaque-origin sandbox, raise their UTF-8 ceiling to 4 MiB, and expose reusable React rendering. Add deployment-configurable default and allowed built-in session tools plus configured shared-key delegation fallback.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0

## 0.56.0

### Minor Changes

- b0b2bed: Add unified browser and computer interaction APIs, reusable browser identities, native input, live streaming, and React viewer controls across managed sandboxes and connected machines.

### Patch Changes

- Updated dependencies [b0b2bed]
  - @opengeni/contracts@0.49.0

## 0.55.0

### Minor Changes

- 8beed26: Add managed-human organization membership discovery. Expose the exact active
  self-membership and personal-workspace identity returned by the existing
  narrow provisioning capability through a managed-session-only API route and
  typed SDK method, while denying delegated/API-key principals and terminal
  memberships.

### Patch Changes

- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0

## 0.54.0

### Minor Changes

- 1e78f58: Replace provider presets and nullable integration identities with immutable Integration Definitions. Curated and workspace-authored integrations now share one definition-based contract, provenance model, OAuth callback, SDK route, runtime projection, and maintenance migration with no legacy API alias or fallback authority.
- 1e78f58: Make Facet definitions and bindings authoritative throughout the Integration domain. Public routes, SDK methods, Pack components, owner identities, physical tables, persisted manifests, and runtime projections now use one Facet vocabulary with a maintenance cutover and no compatibility aliases.
- 1e78f58: Make normalized Plugin, Version, Skill Facet, and component-owner records authoritative for curated and imported Skills. Add reviewed library install, list, update, preview, and uninstall contracts; preserve Pack and Plugin ownership independently; and retire every non-MCP row from the generic capability catalog and installation ledger through a collision-free maintenance migration.

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/contracts@0.47.0

## 0.53.1

### Patch Changes

- Updated dependencies [3d74340]
  - @opengeni/contracts@0.46.0

## 0.53.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.
- 5215c0e: Add the first-party Fiken connector: a registered-app OAuth flow (`startFikenOAuth` + public callback, Basic-auth code exchange, broker-owned refresh with rotating refresh tokens) and a verified paste-a-token install route, both storing one workspace-owned `fiken.no` connection; explicit-only `fiken_*` first-party MCP tools (reads plus contact-create and idempotent invoice-draft-create); a serialized single-concurrent-request Fiken client; an `api:fiken` capability tile whose connect sheet leads with OAuth and folds the token form behind a toggle; and operator config `OPENGENI_FIKEN_OAUTH_CLIENT_ID`/`_SECRET`.

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [733c22f]
  - @opengeni/contracts@0.45.0

## 0.52.1

### Patch Changes

- 5c5ea4a: Add the universal capabilities platform with named API integration instances,
  provider-specific feature bindings, and local runtime adapters.
- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
  - @opengeni/contracts@0.44.1

## 0.52.0

### Minor Changes

- aeb07f4: Add durable workspace decision publication to verified Slack bot channels with immutable configuration revisions, outbox attempts and receipts, bounded retries and terminal states, admin review/history UX, typed SDK methods, and a post-persistence governed-learning outcome adapter.

### Patch Changes

- 8b6803a: Make Modal sandbox recovery command-ready and accurately diagnosed, use workspace-only snapshots for new sessions, enforce checkpoint cadence, and publish cached rig images only after an independent cold boot.
- ff7203c: Add a read-only Atlassian Jira and Confluence connector with shared OAuth setup, selected-source live agent search and reads, and optional governed knowledge synchronization.
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/contracts@0.44.0

## 0.51.0

### Minor Changes

- b46f4de: Add a compact, cursor-paginated agent-topology read surface with root, direct-child, and search filters for lazy hierarchy browsers.
- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.
- a858835: Add unambiguous Slack installation bindings and a token-free, subject-bound workspace access-request lifecycle for signed Slack identity links.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- d55a093: Use truthful Google Drive read-only source-sync metadata for new connections while retaining compatibility with the legacy metadata-browser label.
- ad9123b: Pin the Slack reaction shortcut to the OpenGeni genie emoji across contracts and SDK types.
- bd5514e: Add explicitly enabled provider-neutral knowledge-source schedules with durable wake provenance, generation-fenced execution checkpoints and index obligations, fail-closed ACL activation seams, no-agent execution, layered pause state, shared schedule administration, and Google Drive source lifecycle integration.
- 90eea29: Make connected-machine removal show every dependent session and support an explicit canonical move-to-default-sandbox confirmation before revocation. Default moves prove managed sandbox readiness through the existing fleet route, active turns remain fail-closed, and typed swap rejections surface as visible errors instead of false success.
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

## 0.50.1

### Patch Changes

- 98b94e8: Project physical cancellation immediately from atomic Steer and Pause receipts, then reconcile it against durable queue truth.
- 2cd6dce: Build and reuse version-bound immutable provider images after clean rig verification, with content-hash invalidation and runtime-setup fallback for missing or unsupported providers.
- Updated dependencies [2cd6dce]
  - @opengeni/contracts@0.42.1

## 0.50.0

### Minor Changes

- 7b2d5ff: Add trust-gated in-session capability recommendations, human-owned authorization
  requests, and a GitHub owner-consent flow that returns to the initiating session.
- d1189ba: Add the OpenGeni-owned document, spreadsheet, and presentation authoring engine,
  its durable API/domain/live-sync surfaces, first-party React workbench, and
  editable-artifact client SDK. Publish independently lazy, identity-pinned browser
  WASM runtimes for each editor modality.

### Patch Changes

- Updated dependencies [7b2d5ff]
- Updated dependencies [d1189ba]
  - @opengeni/contracts@0.42.0

## 0.49.8

### Patch Changes

- ef78ecf: Separate credential-free capability discovery from exact, permission-checked live-plane grants; mint terminal credentials just in time, preserve first input across connection setup, and bound pre-open terminal memory.

## 0.49.3

### Patch Changes

- e2edfbc: Add provider-aware image generation with permanent verified artifacts,
  prompt-cache-safe history, sandbox materialization, and SDK/React rendering.

## 0.49.0

### Minor Changes

- bb9a346: Add token and cache coverage plus nullable provider-rate cost comparisons to Workspace Insights, preserving exact Gateway billing while keeping incomplete configured telemetry unpriced.

## 0.48.0

### Minor Changes

- fed43cf: Make embedded Files and Changes durable and responsive: capture complete branch comparisons, batch file-frontier and multi-repository Git reads behind one sandbox lease, preserve live stream responsiveness during reconciliation, harden portable sandbox reads, and polish the workbench's file tree, resizable panes, machine/terminal states, and embedded composer geometry.

## 0.47.1

### Patch Changes

- 200586a: Allow workspace administrators to disable structured agent human-input requests while preserving ordinary user messages.

## 0.46.6

### Patch Changes

- 70ced80: Add an offline-safe Connected Machine enrollment removal lifecycle with credential revocation, durable audit history, guarded route and lease handling, SDK/MCP support, and accessible active-list reconciliation.

## 0.46.4

### Patch Changes

- 5d8bb99: Allow scheduled tasks to target and durably wake one authorized existing session without creating a helper session or replacing its goal.
- 34c5cdb: Retain validated computer screenshots as authenticated, integrity-checked session artifacts with bounded event/history receipts, SDK range assembly, and React rendering while preserving historical inline-image compatibility.

  Fence screenshot cleanup and quota accounting across parent deletion, duplicate settlement, expiry, compensation, and garbage-collection races so provider objects are deleted only after durable lifecycle ownership and quota is released exactly once.

## 0.46.3

### Patch Changes

- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.
- 23de73b: Add explicitly permissioned, audited plaintext reads for encrypted workspace variable-set values across REST, SDK, React, MCP, and UI surfaces.

## 0.46.2

### Patch Changes

- 5d1d0c2: Make browser live streams visibility-aware, share one routed session feed,
  bound reconciliation and heartbeat recovery, coalesce overlapping reads, and
  expose the append, publish, and SSE connection lifecycle in metrics.

## 0.46.0

### Minor Changes

- 6eb0b23: Add production resumable composer transcription with exact-subject durable
  manifests, idempotent SHA-256 chunk uploads, bounded ffmpeg segmentation, one
  recording-wide provider pin, persisted retryable segment results, deterministic
  assembly, cross-browser SDK recovery, object-ledger cleanup, and expiry purging
  of transcript metadata after every provider object is confirmed deleted. Legacy
  one-shot voice input remains compatible.

## 0.44.6

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.
- c0f8e40: Prevent model-visible GitHub installation credential exposure and duplicate brokered MCP side effects after ambiguous 401 responses.

## 0.44.3

### Patch Changes

- 4502474: Add workspace-default and explicitly personal ownership for first-party social connections, preserve causal personal authority for agent work, and retain actionable structured gateway errors.

## 0.44.0

### Minor Changes

- 664c1d8: Bound MCP OAuth setup with an absolute server deadline, abort stalled response streams, and preserve safe stage-specific API error details in SDK clients.

## 0.43.1

### Patch Changes

- c9d8b69: Make Connected Machine project paths portable and diagnosable: session responses now expose `workingDir`, and the native agent consistently supports the service user's `~` path across exec, filesystem, git, and terminal operations while reporting missing working directories accurately.

## 0.43.0

### Minor Changes

- bef5920: Add subject-scoped Workspace State preference and document-authority inventory
  metadata plus a canonical, explicitly sanitized export API and SDK method.

### Patch Changes

- b6e39fc: Polish session chrome and apply_patch rendering; clarify realtime voice-end handoff.

  SessionChrome gets denser selected-chip UX and Codex function-tool apply_patch shapes render in the specialized diff UI. Solo goal_continuation machine-input rows are suppressed in favor of the GoalRow landmark. The realtime transcript-tail instruction now keeps in-flight work going after voice ends.

## 0.42.1

### Patch Changes

- 4976e1c: Fix DNS-pinned OAuth response streaming under Bun and expose X as a built-in workspace social capability.

## 0.42.0

### Minor Changes

- fd13ba9: Add one immutable organization, workspace, or personal document destination contract for connector configuration, and make Google Drive persist and consume that authority independently from optional collections.

## 0.41.1

### Patch Changes

- abe0de6: Persist timesliced composer voice recordings in browser storage with reload-safe document ownership, opener/duplicate-tab fencing, oldest-first recovery, byte-ceiling enforcement, and durable transcript-before-draft handoff. Interrupted audio retries reuse the same recording, uncertain saved transcripts require explicit insertion instead of automatic retranscription or duplicate append, and transient handed-off cleanup failures are retried and garbage-collected owner-safely.

## 0.41.0

### Minor Changes

- 00f7d3b: Add durable, tenant-isolated onboarding proposals that atomically create inactive instruction-policy drafts with typed replay, stale-baseline, conflict, and audit contracts, plus a bounded Workspace State admin composer.

## 0.40.0

### Minor Changes

- b121e7c: Add durable Google Drive pause, resume, disconnect, reconnect, revoked-token,
  removed-app, and permission re-consent lifecycle handling with version-fenced
  state transitions, generation-bound disconnect idempotency, stale-replay
  protection, and secret-safe provider error classification.
- a49692d: Publish the provider-neutral realtime controller and the exact OpenGeni realtime composer experience at `@opengeni/sdk/realtime` and `@opengeni/react/realtime`, including proxy-friendly client contracts, batteries-included existing/new-session controls, and the public reference demo.

## 0.39.0

### Minor Changes

- b83af7a: Add replay-safe workspace instruction policy administration across the API,
  contracts, database, and SDK, including immutable operation receipts that reject
  changed requests reusing the same operation identifier.

## 0.38.0

### Minor Changes

- 1d0f2ae: Expose one effective document retrieval contract across REST, SDK, and MCP that binds the immutable initiating subject outside caller input, filters organization/workspace/personal authority before ranking, and preserves source plus authorization provenance in typed results.
- 3e4842d: Add subject-authorized accepted-attempt governance inspection to Workspace State,
  including immutable policy/preference snapshot metadata and deterministic current
  drift classification without exposing prompt or personal preference content.

## 0.37.0

### Minor Changes

- 13b961e: Add an atomic terminal session-subtree cancellation command that drains queued work, fences concurrent prompts and child creation, interrupts live attempts, durably reports cancelled children to surviving parents, and exposes the operation through the API/core/SDK control surface.
- e03397d: Freeze workspace instruction policies and structured preference descriptors at
  the accepted logical-turn boundary, add immutable per-session policy roles, and
  compose the resulting exact-attempt governance into agent and compaction prompts.
- 3baaebd: Add configurable Slack emoji-reaction summons with a least-privilege manifest, bounded thread context, and workspace-admin settings.

### Patch Changes

- 4f15920: Add an authorized, server-mediated connected-Codex GPT-Live V3 WebRTC SDP path with credential-safe negotiation and browser lifecycle helpers.

## 0.36.2

### Patch Changes

- e62495f: Allow session creators to explicitly opt out of a workspace default rig, and make live release acceptance prove its fixture command completed before waiting for a workspace capture.
- b4982fa: Expose GPT-5.6 Max reasoning end to end for managed and connected Codex models.

## 0.36.1

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.

## 0.36.0

### Minor Changes

- 8b3e46f: Allow a digest-pinned capability-pack sandbox image to bind an immutable Modal image ID. OpenGeni now preserves the logical OCI digest on the lease, starts the provider-native image through `ModalImageSelector.fromId`, records the actual ID in the Modal session envelope, clears lower-precedence IDs when a rig overrides the image, and keeps catalog image metadata aligned with the runtime manifest.

## 0.35.0

### Minor Changes

- dd71248: Make workspace-owned MCP OAuth connections the default, add explicit personal
  connection ownership, and preserve exact delegated personal authority across
  turns, child sessions, goals, schedules, retries, and recovery with safe
  tool-level degradation when a personal connection is unavailable.

## 0.34.1

### Patch Changes

- 408543f: Keep signed object-storage uploads credential-free so browser integrations can use provider CORS safely without sending ambient API or session credentials.

## 0.34.0

### Minor Changes

- ec0bc02: Add an opt-in browser analytics runtime contract with consent-gated, allowlisted
  Reo, PostHog, and GA4 provider configuration. Self-hosted deployments remain
  disabled by default, and public client configuration exposes no provider
  administrative credentials. Third-party modules load lazily, Reo clipboard/AI
  capture is disabled, query-bearing routes are excluded, and consent can be
  withdrawn without destabilizing the console.
- 5a4c559: Add first-party X and Reddit social connectors: OAuth connect flows (X PKCE
  S256, Reddit permanent grant) with encrypted token storage and just-in-time
  refresh, live first-party MCP tools (search, mentions, thread fetch, own-post
  sync, permission-gated reply publishing), a reddit provider in the marketing
  pack, operator config via OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON, and SDK
  startSocialOAuth/listSocialConnections.

## 0.33.1

### Patch Changes

- 8243ffe: Allow browser SDK clients to call the public API from arbitrary origins with explicit bearer credentials while keeping cross-origin cookie sessions limited to operator-configured trusted origins.

## 0.33.0

### Minor Changes

- 1ec9912: Add generic, versioned workspace artifacts with content-addressed HTML storage, a static HTML/CSS renderer, rollback history, and first-party agent publishing tools. JavaScript and active or navigation-capable markup are removed from the initial renderer until executable artifacts have a stronger isolation boundary.

## 0.32.1

### Patch Changes

- c52acc0: Ship Fast latency mode with turn-column inheritance, Codex ChatGPT honor-skip for response service_tier, and model picker UX polish.

## 0.32.0

### Minor Changes

- f413e6c: Add real Workspace Insights: durable `model_call_facts` after authoritative
  `agent.model.usage`, a `workspace:admin` insights API over usage_events + facts +
  live joins, SDK client, and a web console that drops mock rollups for honest
  UTC credit/token/cache/warm/caps reporting.

## 0.31.0

### Minor Changes

- 42428a2: Add per-session Codex remote compaction v2 (`remote_v2` / `portable`), with UI landmarks, Codex-only model locking, and opaque token accounting aligned to Codex CLI.

### Patch Changes

- 0199108: Harden the workspace Slack bot with one fail-closed scope policy, deterministic legacy connection selection, and durable replay-safe message deletion operation identities.
- b2e975f: Advance the merged knowledge release train to fresh publication identities without changing runtime behavior. This corrective source is derived from current main and does not reuse generated release output.

## Unreleased

- Add native voice-input configuration mirrors, workspace toggle resolution, and one-shot multipart `transcribeAudio` uploads.

## 0.30.2

### Patch Changes

- 96eb64b: Advance the reviewed knowledge release package graph to fresh publishable identities after the previous version projection was invalidated. This changes release metadata only and does not alter runtime behavior.

## 0.30.1

### Patch Changes

- bbcbef5: Allow callers to cancel MCP OAuth-start requests so capability activation can fail visibly instead of spinning forever when browser transport stalls.
- ddff8db: Add the read-only Workspace State inventory with bounded, authorization-scoped
  Documents aggregates and a deterministic metadata-only Memory projection. The
  projection explicitly labels legacy `knowledge_memories` preference-kind counts
  as non-authoritative observations while preserving the structured preference
  registry as the sole active preference authority.

## 0.30.0

### Minor Changes

- 1f6f13f: Add the isolated, versioned organization/workspace/user preference registry,
  including audited proposal and activation flows, deterministic attempt-bound
  descriptors, authorized full-content retrieval, REST/MCP tools, and SDK types.
  Attempt reads revalidate current generation and immutable-human authority in one
  locked transaction; lifecycle writes use scope-version CAS and database-owned
  audit functions that prevent direct head mutation or history erasure. Snapshot
  creation is database-canonical and lifecycle governance requires a signed
  `human_session` principal; expiry filtering and supersession are transactionally
  enforced before bounds or terminal mutation.

## 0.29.0

### Minor Changes

- 33dc88f: Restore managed GitHub App installation with OAuth-first existing-installation
  discovery, exact owner revalidation, and hosted/operator setup-mode separation.

## 0.28.3

### Patch Changes

- 28c678d: Publish the current session first-party MCP tool selection types under a new SDK version.
- 1c4018e: Replace one-turn tool overrides with one durable session tool policy, expose
  OpenGeni-native tools in the same selection, default available tools on, and
  render delivered machine inputs as compact typed timeline updates instead of
  raw protocol JSON.

## 0.28.2

### Patch Changes

- c1dcccc: Publish the current client surfaces from one exact reviewed source revision.

## 0.28.1

### Patch Changes

- 2ec6494: Publish the current client surfaces from one exact reviewed source revision.

## 0.28.0

### Minor Changes

- 29ad09b: Persist typed machine inputs into canonical model history at turn claim, expose
  authoritative pending-input queue projections and lifecycle events, render
  delivered batches in the timeline, and preserve append-only prompt-cache
  prefixes across tools, later turns, recovery, and explicit compaction.

### Patch Changes

- 8eaa377: Expose transport-tolerant MCP output normalization from the SDK and reuse it in the React timeline parser.
- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.

## 0.27.0

### Minor Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.

## 0.26.3

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.

## 0.26.1

### Patch Changes

- ffd246c: Keep workspace-capture Git status, diffs, and untracked files below provider retained-output limits, and publish an explicit degraded revision instead of an authoritative empty diff when repository reads fail.

## 0.26.0

### Minor Changes

- 06a5801: Add the backend workspace instruction-policy revision, activation, rollback, audit, API, and SDK control surface.
- 5511c24: Add a secure workspace-shared OpenGeni Slack bot connection with schema-backed verified-install eligibility, immutable team/bot identity across reinstall, idempotent post-operation convergence, exact scope validation, first-party channel/history/user/post tools, explicit scheduled-task routing and rebinding, and install/reinstall/recovery UI and documentation.

## 0.25.5

### Patch Changes

- 9a8f793: Add fail-closed GitHub personal/organization owner authority proofs, audited
  workspace installation bindings with explicit repository allowlists, and
  truthful disabled/unbound/bound lifecycle contracts.
- c135339: Persist safe new-session defaults after successful creates while preserving explicit tool-policy semantics and revalidating stale workspace resources before reuse.

## 0.25.3

### Patch Changes

- a0f2442: Return typed correlation-safe API failures, discard bounded non-JSON gateway bodies in the SDK, preserve retryability and ambiguous mutation outcomes, and keep composer drafts stable across transient failures and live policy rerenders.

## 0.25.2

### Patch Changes

- 85cb323: Restore provider-native web search for workspace-default Codex sessions while preserving explicit
  tool narrowing, child policy ceilings, version-fenced policy adoption, and structured URL citations.

## 0.25.0

### Minor Changes

- 46bac05: Enforce a configurable inclusive nested-agent depth at the transactional
  session-creation boundary with a server default of three. Persist immutable
  lineage and policy snapshots, and return idempotent typed denial evidence without
  creating run, workflow, sandbox, usage, or billing artifacts.

### Patch Changes

- c549ed8: Persist and transactionally materialize revisioned active-goal continuation
  obligations, recover their Temporal delivery without human input or model
  polling, preserve authoritative human/Steer ordering, and expose truthful
  scheduled, running, blocked, and invariant-broken continuation state to clients.
  Make agent goal updates revisioned, attempt-recoverable commands so ambiguous
  commit responses reconcile without duplicate mutation or stale overwrites.
- 860de22: Persist actor-private pre-session drafts on the server, consume only the exact accepted revision after durable session initialization, return structured create errors, deduplicate create resources, derive checksums for SDK uploads, restore finalized attachments without browser-local byte authority, and preserve attachments added while an earlier send is in flight.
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

## 0.24.0

### Minor Changes

- 0ed0f01: Add per-member session pin preferences with isolated server persistence, bounded/reused stable
  pagination snapshots, snapshot-free pin polling, typed SDK and React reconciliation, and accessible
  list and header controls.

### Patch Changes

- 744a93d: Add default-off, bounded adaptive Codex fleet decision telemetry with strict deterministic replay, cache-aware and work-conserving policy simulation, secret-safe event/UI observability, and independent future policy gates.

## 0.23.0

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
- 3214d70: Materialize the linked SDK and React model-provider readiness APIs from a fresh immutable release revision.

## 0.22.1

### Patch Changes

- 524599e: Normalize model, provider, upstream deployment, credential source, billing,
  capability, health, and pricing identity; expose a secret-safe authenticated
  workspace catalog with separate fail-closed credential readiness for federated
  providers; and persist the accepted model/reasoning execution policy on new
  logical turns.

## 0.22.0

### Minor Changes

- 229902b: Add trustworthy per-subscription Codex quota/reset-credit overview and allocator OCC controls, plus an owning-human managed-cookie-only reset redemption flow with durable ambiguity-safe provider idempotency.

## 0.21.2

### Patch Changes

- 4966649: Add bounded authoritative terminal-result projections to session event monitoring APIs and SDK types.

## 0.21.1

### Patch Changes

- ff23da5: Keep oversized event previews bounded while optionally linking them to integrity-addressed workspace-file evidence, and expose access-controlled metadata plus capped provider-native range retrieval through the API and SDK.

## 0.21.0

### Minor Changes

- d1dee7a: Let embedding hosts read and update an existing session MCP server's approval
  policy through the public API, SDK, and React session hook. Each claimed
  attempt freezes its policy under the session lock, so updates affect the next
  attempt without reinterpreting work already running; model MCP and
  Toolspace/Code Mode consume the same exact snapshot. Toolspace tokens and
  side-effect receipts bind every proxied call to the exact active attempt, so
  Pause, Steer, recovery, and late outputs preserve one authoritative owner.

## 0.20.0

### Minor Changes

- 9f84cc9: Add durable host-provided per-turn instructions, headless structured-input hooks, host-local queue
  focus, and reusable approval and human-input surfaces for embedded session consumers.

## 0.19.0

### Minor Changes

- 136227e: Add an immutable, versioned curated skill library with explicit workspace selection and inspectable provenance, and preserve WCAG AA contrast for dark-theme primary actions.
- 3aee519: Add a workspace-accepted, provider-agnostic transcription policy and host-adapter contract, plus an accessible composer microphone that keeps partials ephemeral and appends non-empty accepted finals to the editable draft exactly once. Policies explicitly accept automatic language detection and speaker diarization, events can carry strict neutral result metadata, pending starts and cleanup are abortable/bounded, and adapter failures stay behind controlled UI copy with redacted non-UI diagnostics.

## 0.18.0

### Minor Changes

- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- c389adc: Add a provider-neutral host run-credential port with frozen turn/session lineage,
  off-manifest environment and file generations, proactive renewal, attempt-safe
  cleanup with bounded generation retention, output redaction hints, and structured
  reconnect UI support. Hosts can explicitly opt a frozen target out, and the
  POSIX materializer supports both Linux `flock` and a portable directory-lock
  fallback with cross-platform base64 decoding.
- d249403: Allow embedding hosts to preallocate a session UUID before OpenGeni admits the
  initial turn. Session creation preserves idempotent replays of the same UUID and
  returns a conflict for UUID reuse or an idempotency replay that changes identity.
  The additive create response also returns `initialTurnId`, so an embedding host
  can correlate a preallocated host run without misusing the nullable
  `activeTurnId` execution pointer.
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
- e8ca4f6: Let trusted embedding hosts sign a service-only causal initiator separately
  from the delegated subject that authorizes a create, Send, or Steer command.
  Freeze that service and its non-secret provenance onto the new session/turn,
  while rejecting human impersonation, exact agent-attempt replacement, reserved
  lineage fields, the legacy migration sentinel, and oversized provenance.
  Service-provenance HTTP tokens use a prefix-bound `ogd2_` envelope so older
  rolling-deploy verifiers fail closed instead of silently stripping attribution.
- 736f4fe: Persist and expose one immutable subject-or-service initiator for every accepted turn, including creator-safe idempotent repair, queue-edit preservation, exact live-attempt fencing for agent-created sessions, signed agent inheritance, causally dominant Agent Steer attribution, explicit service producers, rolling legacy backfill, and database-enforced immutability.
  Bounded agent provenance now retains its first causal hop together with the
  newest hops, so deep child chains do not discard their root authority when the
  middle of the audit path is truncated.

### Patch Changes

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

- 51f45a3: Publish the session-only React entry point and typed session control surface in a stable registry release.

## 0.17.0

### Minor Changes

- dbb6232: Support linking an existing GitHub App installation to multiple OpenGeni workspaces with independent repository allowlists.

  - Discover installations through GitHub App user OAuth, require repository-level administrator permission, and configure the OAuth callback in generated App manifests.
  - Persist workspace-scoped installation bindings and repository selections while retaining legacy `all` bindings for compatibility.
  - Enforce the current binding during repository listing, session admission, MCP token minting, and GitHub-authenticated worker turn startup.
  - Add SDK and web controls to link, rescope, and unlink a workspace without uninstalling the GitHub App or affecting another workspace.

### Patch Changes

- bb09be8: Add a session-only React entrypoint and mirror MCP approval policy in
  the public SDK type.
- Bound model-facing tool output, complete input accounting, compact session discovery,
  event and realtime projections, authorized evidence retrieval, and compaction failure
  convergence with explicit truncation and loss metadata throughout the output lifecycle.
  Session event `latest` lookups are now class-exclusive across REST, MCP, and SDK clients.
  Updated-order session discovery now uses a transactional workspace activity-revision fence,
  and the workspace-control bounds migration rewrites only historical cap violations.

## 0.16.0

### Minor Changes

- ec0697a: Ship the production-hardened captured workspace workbench, physically verified Steer/Pause cancellation across cloud, local, and self-hosted model tools, pre-model preparation, sandbox provisioning, and lifecycle/setup commands, durable quiescence admission fencing, cancellation-aware SDK reads and turn cleanup, single-round-trip pruned workspace indexing, truthful shutdown states, a responsive and accessible review dock, Unicode coverage, and package-safe CSS/SSR integration.

## 0.15.0

### Minor Changes

- f42cd4a: Replace the old queue and interruption surface with one revisioned prompt queue, durable composer drafts, atomic Steer, recursive Pause/Resume, workspace control invalidation, stale-client contract fencing, and a shared accessible queue UI for first- and third-party consumers. Remove the obsolete passive child-notification setting so every child terminal result follows the one bounded, coalescible internal-update contract.

## 0.13.0

### Minor Changes

- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- e4d3569: Add per-member workspace session pins with stable pinned-first listing, subject-scoped FORCE-RLS persistence, snapshot-backed activity pagination, optimistic OCC-safe pin/unpin updates, and accessible responsive web controls.

### Patch Changes

- ad4502a: Make the workbench and console dependency-safe, keep list identities stable, preserve caught error causes, isolate desktop consent tests from real transports, and enforce warning-free repository lint plus aggregate React tests in CI.
- 04d7595: Discover repositories at any workspace nesting depth, including linked worktrees whose `.git` marker is a file, while pruning dependency/build residue and enforcing timeout and repository-count bounds. An incomplete discovery now persists an epoch-fenced degraded capture revision, announces its typed reason, and makes clients prefer live workspace data instead of presenting a misleading empty capture.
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

- 4a25bfc: Add the `machine.link.lost`, `machine.link.restored`, and `machine.runner.restarted` session-event types for Connected Machine control-link observability (the failure-visibility doctrine's link plane). These are session-scoped, announce-only diagnostics fanned out only to the sessions that had an active op running on the machine when its control link changed — never to idle or historical sessions. A clean going-offline emits `machine.link.lost` (plus `machine.runner.restarted` when the reason is a self-update restart), and a reconnect Hello that actually cleared a going-offline marker emits `machine.link.restored`. All three project to the timeline's quiet tier (no rendered item) and are mirrored in the SDK event-type list. Adds the `sessionsWithActiveOpOnEnrollment` DB helper (one indexed lookup, no per-op tracking table) that resolves the fan-out target set.
- 3148404: Add the `machine.op.failed` and `machine.op.recovered` session-event types for Connected Machine op-outcome observability (the failure-visibility doctrine's out-of-band plane). These are session-scoped, announce-only diagnostics: `machine.op.failed` fires for infrastructure fault classes only (offline, draining-exhausted, payload-too-large, reconnecting-timeout, OS/stream/protocol) — never for a semantic miss the model asked about (a missing path, a consent gate, a nonzero exit); `machine.op.recovered` is the quiet healed-fault leading indicator. Both project to the timeline's quiet tier (no rendered item), mirrored in the SDK event-type list.
- a5f58f9: Make "stop" mean stop, and stop the child-completion flood from outrunning it.

  - **Stop drains the queue.** A non-steer interrupt now cancels the active turn AND all queued turns, emitting one `turn.queue_drained` summary event. Steer still promotes exactly one steered message.
  - **A user-paused goal is sacred.** A machine child-completion turn can no longer re-activate a goal the user paused (`goal_set` is refused for such callers), and the wake text drops the "resume it now" nudge when the manager's own goal is user-paused. The caller is classified by its own signed turn identity (a new `turnId` claim on the first-party MCP token), not the session's live active pointer — so the guard cannot be raced into refusing a legitimate human `goal_set`.
  - **Child-completion notifications coalesce.** N spawned workers reaching terminal states now fold into ONE queued digest turn (one model run) instead of N turns, so the flood can no longer outrun a human's stop button. Each worker still gets its own result card.
  - **Human messages preempt machine notifications.** A person's message jumps ahead of any queued child-completion notification turns (behind the running turn and earlier human turns) — it never waits behind a flood of "worker FAILED" notices.
  - **Child-completion suppression opt-in.** A new first-party `set_child_notifications_mode` tool lets a manager switch spawned-worker completions to `passive`: they appear as timeline cards only and never queue a turn or a model run. `digest` remains the default.
  - **Honest steering copy.** The composer no longer claims steer "injects this message now"; it cancels the current step and runs the message next while the goal continues, and the stop button says it clears queued messages and pauses the goal.

## 0.11.0

### Minor Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

## 0.10.0

### Minor Changes

- 7bfe593: Surface the desktop-capture-blocked reason as server-visible enrollment state.

  A machine can have a display it cannot CAPTURE (macOS Screen Recording / TCC not granted). The agent's connect Hello already withholds the desktop cell in that case; this persists a human, actionable reason alongside it so the Machines dashboard / VM picker can render "display: capture not granted" instead of a bare `display_unavailable`.

  - **Contracts / SDK**: `MachineView` (and `EnrollmentSummary`) gain an additive, nullable `desktopUnavailableReason`. Non-null only when a display exists but capture is blocked; `null` == capture permitted OR genuinely headless. Absent/`null` ⇒ byte-identical to today's shape for existing consumers.
  - **DB**: new nullable `enrollments.desktop_unavailable_reason` column (no backfill — `NULL` preserves the existing "capture-permitted or headless" semantics). The display-cursor writer now persists `has_display` AND the reason together, change-guarded on either field, and self-heals to `null` on the next Hello once the grant is restored.

## 0.9.0

### Minor Changes

- e513236: Add an optional per-session `instructions` field to `CreateSessionRequest`: a first-class, system-level agent persona lever composed AFTER the per-workspace `agentInstructions` (session-specific last, non-bypassable CORE preserved). It is org-visible session metadata (returned on the session record) but is never emitted as a timeline event, so hosts can deliver per-agent-type prompts without leaking prompt content into the user-visible timeline or weakening instruction authority. Absent ⇒ byte-identical to today's composition.

## 0.8.0

### Minor Changes

- 3d708b5: Add compact event replay support for history windows and switch React session-event loading to capped compact pages with coalesced-delta resume cursors.

## 0.7.0

### Minor Changes

- 15deca0: Add per-session third-party MCP servers with write-only encrypted headers, metadata-only responses/events, `mcp_servers:attach` permission gating, and per-message credential rotation.
- 5e56bcd: Add tail-first session event loading with reverse durable pagination, older-history loading controls, and timeline props for smooth prepend pagination.

## 0.6.3

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.

## 0.6.0

### Minor Changes

- a4f370f: Carve the connected-machine UI into a dedicated `@opengeni/react/machines` subpath, and add `workingDir` to the SDK create-session request.

  - **`@opengeni/react`**: the bring-your-own-compute surface (`useMachines`, `MachinesDashboard`, `MachineCard`, `MachineDockBar`, `SharedMachineDisclosure`, `MachineStatusPill`, `ConnectionStatusPill`, `ConnectionDot`, `MachineMetrics`, `EnrollmentDeviceFlow`, `EnrollmentConsent`, `connectionStatusForState`, and the `MachineView` / `MachineState` / `MachineKind` / `MachinesResponse` / `MetricSample` view-model types) now lives at `@opengeni/react/machines`. The root keeps re-exporting it for backwards compatibility — **non-breaking** — but the root re-export is **deprecated** and will move in a future major. Import from `@opengeni/react/machines` going forward.
  - **`@opengeni/sdk`**: `CreateSessionRequest` gains an optional `workingDir?: string` field — the host working directory for a connected-machine target (the agent runs there; defaults to the machine's launch dir). Ignored for managed sandboxes.

- d9d7743: Render the self-hosted desktop stream: a PNG-frame canvas client for `transport: "relay-frames"`.

  Self-hosted machines stream their desktop as PNG-per-frame protobuf datagrams over the relay (not RFB), so the noVNC/RFB viewer could never render them — the desktop went "warm" but the live stream never came up. This adds `useRelayFrameStream`, a view-only canvas renderer that opens the relay channel, decodes each PNG frame, and paints it (latest-wins backpressure so a slow decode never queues). `useDesktopStream` now dispatches on `DesktopStream.transport`: `"vnc-ws"` → noVNC (Modal boxes), `"relay-frames"` → the frame renderer (self-hosted machines). The `DesktopStream.transport` / `client` unions gain `"relay-frames"` / `"frames"`. View-only in v1 (matches the machine's read-only mode); interactive input is a follow-up.

## 0.5.0

### Minor Changes

- 48c0d2e: Add session titles. A session now has a short display title that the agent generates itself: on the genesis turn a hidden, non-persisted directive asks the agent to call the new `set_session_title` tool, so the session is named on its own model with no extra LLM call. Users (and agents with `sessions:control`, via `set_other_session_title`) can rename; a user-set title is permanent and is never clobbered by agent writes.

  - `@opengeni/contracts`: `Session.title` / `Session.titleSource`, `UpdateSessionRequest`, and the `session.title_set` event.
  - `@opengeni/sdk`: `client.updateSession(workspaceId, sessionId, { title })`.
  - `@opengeni/react`: `useSession().updateTitle(...)`, live `session.title_set` handling, and `sessionDisplayTitle` now prefers `session.title`.

## 0.4.0

### Minor Changes

- a1c82c5: Add the world-class timeline tool-call renderer module and the sandbox workspace client surface to `@opengeni/react`.

  - **Timeline renderers**: per-tool disclosure cards (full-row toggle, keyboard-accessible), screenshots → lightbox, theme-aware Pierre diffs, turn-collapse summary chips, sub-agent worker/goal landmarks, a consumer-extensible tool registry, and complete state handling (running / complete / failed / cancelled), each with its own affordance.
  - **Sandbox surfacing**: file/terminal/git/desktop hooks and components (`useSandboxFiles`, `useSandboxTerminal`, `useSandboxGit`, `useDesktopStream`, `useTerminalStream`, `useSessionCapabilities`, `SandboxFiles`, `SandboxTerminal`, `DesktopViewer`, `WorkspaceDock`, Pierre diff/file views, `CodeEditor`).

  All additive; `MessageTimeline`'s `items` contract is unchanged. The internal `compactPayloadPreview` helper was removed from the public surface.

### Patch Changes

- 2989163: Add a `deleteDocument` client helper for removing documents from document bases.

## 0.3.1

### Patch Changes

- a78a09b: Publish the SDK source that adds `OpenGeniClient.getClientConfig()` (returns `ClientConfig`). The method was added to the source but never republished, while `@opengeni/react@0.3.0` already depends on it — so react@0.3.0 consumers could not typecheck against the published sdk@0.2.0. Released as a patch so it stays within react@0.3.0's `^0.2.0` range.

## 0.2.0

### Minor Changes

- 21c1535: Initial public release of the OpenGeni client packages.

  - `@opengeni/contracts`: shared zod wire-contract schemas and types.
  - `@opengeni/sdk`: zero-dependency, framework-agnostic TypeScript client with typed API, session lifecycle, and SSE streaming (reconnect + replay-by-sequence).
  - `@opengeni/react`: React hooks and styled components built on `@opengeni/sdk`.

  All three now ship ESM + `.d.ts` builds via tsup and are published to npm with provenance.
