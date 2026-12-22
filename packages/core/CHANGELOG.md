# @opengeni/core

## 6.61.1

### Patch Changes

- Updated dependencies [e4c9e6f]
  - @opengeni/db@6.61.1
  - @opengeni/documents@6.61.1
  - @opengeni/events@6.61.1
  - @opengeni/capabilities@6.61.1
  - @opengeni/codex@6.61.1
  - @opengeni/config@6.61.1
  - @opengeni/contracts@6.61.1
  - @opengeni/github@6.61.1
  - @opengeni/network@6.61.1
  - @opengeni/observability@6.61.1
  - @opengeni/runtime@6.61.1
  - @opengeni/storage@6.61.1
  - @opengeni/tool-gateway@6.61.1
  - @opengeni/vaults@6.61.1
  - @opengeni/xai-subscription@6.61.1

## 6.61.0

### Minor Changes

- e78588c: OpenAI-compatible endpoints (workspace and organization) take two optional request options: `authHeader` (`authorization_bearer`, the default, or `api_key_header` to send the key as `api-key`) and `apiVersion` (a validated `api-version` query parameter on every request). Both are additive; an endpoint without them behaves as before. Migration 2080 adds the two nullable organization endpoint columns.

  The Azure OpenAI connection accepts the resource endpoints Azure AI Foundry shows (`RESOURCE.cognitiveservices.azure.com`, `RESOURCE.services.ai.azure.com`, optionally with a project path) and stores them as the resource's v1 endpoint. A Foundry inference base URL ending in `/models` keeps that path.

  Organization Azure OpenAI accounts can sign in with the host's managed identity: `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_AUTH=managed_identity` (user-assigned through `AZURE_CLIENT_ID`, system-assigned otherwise). There is no fallback to another credential, and startup refuses the setting without `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true`. `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ALLOWED_RESOURCES` limits the deployment's identity to named Azure OpenAI resources, checked on save and on every request. A managed identity endpoint that refuses the identity (400, 401 or 403, such as a wrong `AZURE_CLIENT_ID`; a 404 stays temporary because the instance metadata service answers 404 while it updates) is now a non-retryable rejection: setup answers 422 and runs fail as unavailable instead of being retried.

### Patch Changes

- Updated dependencies [ec86ecf]
- Updated dependencies [b6c33b5]
- Updated dependencies [c979328]
- Updated dependencies [03ad2ad]
- Updated dependencies [e78588c]
- Updated dependencies [2b3ea24]
- Updated dependencies [b4ecf03]
- Updated dependencies [6058c5a]
- Updated dependencies [9327051]
- Updated dependencies [e0a076c]
- Updated dependencies [afce87f]
- Updated dependencies [c8e46bb]
- Updated dependencies [f7df82d]
- Updated dependencies [1c5b98f]
- Updated dependencies [6796821]
- Updated dependencies [d8cff18]
  - @opengeni/db@6.61.0
  - @opengeni/contracts@6.61.0
  - @opengeni/runtime@6.61.0
  - @opengeni/config@6.61.0
  - @opengeni/network@6.61.0
  - @opengeni/codex@6.61.0
  - @opengeni/documents@6.61.0
  - @opengeni/events@6.61.0
  - @opengeni/capabilities@6.61.0
  - @opengeni/github@6.61.0
  - @opengeni/observability@6.61.0
  - @opengeni/storage@6.61.0
  - @opengeni/tool-gateway@6.61.0
  - @opengeni/vaults@6.61.0
  - @opengeni/xai-subscription@6.61.0

## 6.60.0

### Minor Changes

- fce46ac: Let an organization owner or admin price the models a deployment configures itself when the deployment gives them no price, such as Azure OpenAI deployments a self-hosted deployment serves by deployment name. `GET /v1/organizations/:id/deployment-models` lists them with `listPrice`, `listPriceKnown` and `deploymentPriced`, and `PUT /v1/organizations/:id/deployment-models/:modelId/list-price` with `{ expectedVersion, listPrice }` sets a base model (with an Azure deployment type) or the organization's own rate, the same shape as connected models. The price feeds usage estimates, Insights, task limits and allowances counting unbilled usage for that organization only. An operator `OPENGENI_MODEL_PRICING_JSON` entry, a registry or catalogue rate always comes first; the price never becomes debit authority or part of a model's definition, and usage already recorded keeps its cost. New SDK methods `listOrganizationDeploymentModels` and `setOrganizationDeploymentModelListPrice`. The console's price dialog also gains an optional cache-write rate, so every rate the price accepts can be set.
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

- 9e517c7: Knowledge keyword search finds entries that hold any meaningful word of the query, not only entries that hold every word. Entries holding more of the query's words, and rarer ones, rank first, and an entry matching the whole query or a quoted phrase always ranks above a partial match. Excluded words and phrases (`-staging`, `-"staging environment"`) exclude exactly what they name. Words that a thousand or more of the entries you may read hold still count for ranking but no longer pull every such entry into the search; that count includes only entries you may read, so entries you cannot see never change your results. Keyword search now finds its candidates through the full-text index instead of checking every keyword row, and the excerpt it returns is the passage holding the most, and rarest, query words. Paging through keyword results keeps the first page's word weights, so an entry nobody changed never repeats or goes missing when others add or remove entries between pages. At most the 32 longest words of a query are used, so even the longest query a search accepts pages with cursors it accepts. A keyword-search cursor from before this change asks you to refresh the results instead of continuing. Access rules, review views, evidence filtering and result fields are unchanged.
- Updated dependencies [cb0301b]
- Updated dependencies [2d6de27]
- Updated dependencies [fce46ac]
- Updated dependencies [9e517c7]
- Updated dependencies [23ab07f]
- Updated dependencies [2d6cc67]
- Updated dependencies [14ef71d]
- Updated dependencies [e8e86af]
- Updated dependencies [7686dd4]
  - @opengeni/contracts@6.60.0
  - @opengeni/runtime@6.60.0
  - @opengeni/db@6.60.0
  - @opengeni/config@6.60.0
  - @opengeni/observability@6.60.0
  - @opengeni/storage@6.60.0
  - @opengeni/capabilities@6.60.0
  - @opengeni/codex@6.60.0
  - @opengeni/documents@6.60.0
  - @opengeni/events@6.60.0
  - @opengeni/github@6.60.0
  - @opengeni/tool-gateway@6.60.0
  - @opengeni/vaults@6.60.0
  - @opengeni/network@6.60.0
  - @opengeni/xai-subscription@6.60.0

## 6.59.1

### Patch Changes

- Updated dependencies [d5576a9]
  - @opengeni/storage@6.59.1
  - @opengeni/documents@6.59.1
  - @opengeni/capabilities@6.59.1
  - @opengeni/codex@6.59.1
  - @opengeni/config@6.59.1
  - @opengeni/contracts@6.59.1
  - @opengeni/db@6.59.1
  - @opengeni/events@6.59.1
  - @opengeni/github@6.59.1
  - @opengeni/network@6.59.1
  - @opengeni/observability@6.59.1
  - @opengeni/runtime@6.59.1
  - @opengeni/tool-gateway@6.59.1
  - @opengeni/vaults@6.59.1
  - @opengeni/xai-subscription@6.59.1

## 6.59.0

### Patch Changes

- Updated dependencies [95fbc4a]
- Updated dependencies [12343f7]
- Updated dependencies [adace2c]
- Updated dependencies [c236bc7]
- Updated dependencies [d8f8390]
- Updated dependencies [95fbc4a]
- Updated dependencies [9bc57aa]
  - @opengeni/contracts@6.59.0
  - @opengeni/runtime@6.59.0
  - @opengeni/db@6.59.0
  - @opengeni/storage@6.59.0
  - @opengeni/capabilities@6.59.0
  - @opengeni/codex@6.59.0
  - @opengeni/config@6.59.0
  - @opengeni/documents@6.59.0
  - @opengeni/events@6.59.0
  - @opengeni/github@6.59.0
  - @opengeni/observability@6.59.0
  - @opengeni/tool-gateway@6.59.0
  - @opengeni/vaults@6.59.0
  - @opengeni/network@6.59.0
  - @opengeni/xai-subscription@6.59.0

## 6.58.0

### Patch Changes

- 41fcff4: The phone app's new-chat "Runs on" menu now treats Connected Machines as the web does: a machine that can run chats (including one without a usable screen, such as a headless server or a locked Mac) is selectable and named plainly, and only machines that really can't take work say why ("Offline", "Reconnecting"). It starts on the person's own or the workspace's default machine, as the web does, and choosing Managed sandbox now overrides a default machine. A new chat whose machine is offline is held in the composer with a message naming the machine, never sent somewhere else.

  A new chat refused because its Connected Machine is offline now returns `details: { code: "machine_offline", sandboxId, machineName }` on the `SESSION_CREATE_REJECTED` envelope, with a message that names the machine instead of its id; clients word it from the message catalog (`lib.format.newChatMachineOffline`). A machine whose connection lapsed is reported as offline rather than "enrollment not found"; only a machine whose enrollment is gone is not found (`stale_pointer`). `@opengeni/react` adds `@opengeni/react/runs-on-model` and `machineRunsOnMeta` / `machineUnavailableLabel` in `@opengeni/react/sandbox-label-model`, shared by the web and native Runs on menus.

- 412fd9f: `secret_delete` with `erase: true` no longer erases an item that a schedule, app sync, event trigger or credential profile names when an earlier release saved that reference. Releases before migration 2060 store these references without marking the item archive-only, so during a rolling update, or on a self-hosted install running or rolled back to an earlier release, a chat could erase an item a schedule still needed. Just before erasing, the erase now reads the references to the item that this workspace stored since it was created, and archives the item when one names it. When that read fails, it archives the item and says it couldn't confirm that nothing saved for later still uses it.

  Editing a schedule's event triggers now also marks the items their references name as archive-only, as creating them already did.

  Migrations 2061 and 2062 add an index on the chat origins' account and one on schedules by workspace and last change, so saving a reference for later and the erase-time read stay fast as data grows.

- Updated dependencies [fb22da1]
- Updated dependencies [41f0038]
- Updated dependencies [41fcff4]
- Updated dependencies [6309d81]
- Updated dependencies [296c064]
- Updated dependencies [715569b]
- Updated dependencies [412fd9f]
- Updated dependencies [c06fa87]
- Updated dependencies [4a00a0b]
- Updated dependencies [340e61e]
- Updated dependencies [d87cd55]
- Updated dependencies [4a00a0b]
- Updated dependencies [7dcc7cc]
- Updated dependencies [c762352]
  - @opengeni/contracts@6.58.0
  - @opengeni/db@6.58.0
  - @opengeni/runtime@6.58.0
  - @opengeni/config@6.58.0
  - @opengeni/storage@6.58.0
  - @opengeni/network@6.58.0
  - @opengeni/capabilities@6.58.0
  - @opengeni/codex@6.58.0
  - @opengeni/documents@6.58.0
  - @opengeni/events@6.58.0
  - @opengeni/github@6.58.0
  - @opengeni/observability@6.58.0
  - @opengeni/tool-gateway@6.58.0
  - @opengeni/vaults@6.58.0
  - @opengeni/xai-subscription@6.58.0

## 6.57.0

### Minor Changes

- 7c35d1a: The Steer route accepts `delivery: "add_or_send"`: the message is added to the running turn, which reads it at its next model step and keeps going without being replaced; its pending approvals and questions stay open. It needs only Send's permission. When nothing is running, or the running turn cannot read it as its own sender's input, it runs as its own turn like a Send that never steers or replaces a wait. `steerMessage` in the SDK takes the new option.

  Hosts that authorize sessions themselves now see `session.append` at the `/steer` HTTP gate, as on `/composer-draft/submit`; `session.steer` is still checked for `steer` and `steer_or_send`.

- 90509d5: Add a default-off personal Google Antigravity subscription adapter for managed deployments. Sign-in uses the OAuth client of Google's Antigravity CLI (the deployment supplies its id, secret and redirect) and the person pastes back the code Google shows; every request is then written the way that CLI writes it. Opengeni owns Gemini tool calls and history. A missing grant or model never routes the request to a paid Gemini API.
- e8af5f1: Agents can reach the right passage of a long Knowledge source. A `knowledge_search` card now says where its passage starts (`at`, the character offset `knowledge_get` accepts) and lists up to two further matching passages of the same entry in `more`. A card with an offset also names the revision that was searched (`revisionId`), which the reader passes to `knowledge_get` with the offset, so an entry republished between the search and the read cannot shift the text under it; a revision that is no longer readable is refused (`found: false`, `reason: "revision_not_readable"`) and never answered from another revision. `knowledge_get` takes `find`, a phrase or a few words, and returns where they occur in the entry and a page that starts at the first match; it reads the stored text, so it also works while the vector index is pending or search has fallen back to keywords. When the phrase occurs nowhere in the entry, `find` lists the places where the most of its words occur close together as whole words, in reading order, and `more` with an `offset` past the last match continues with exactly the matches one long listing would show next. A page opened by `find` leads with at most a quarter of `maxChars`, so the match starts inside even a short page, and no page starts or ends inside a surrogate pair. Reads without `find` return what they returned before.

  Both agent search tools ask for up to three matching passages per entry (migration 2035, rolling); index chunks that share text with a passage already chosen do not count towards the three. HTTP and SDK lists and `knowledge_prepare_save` still return one excerpt per entry. `@opengeni/db` exports `KNOWLEDGE_SEARCH_MAX_PASSAGES` and the `passages` option of `listKnowledgeEntries`; `@opengeni/core` exports `readKnowledgeContent`, `findKnowledgePassages` and `knowledgeEntryNotFound`.

- 308f03b: Session notifications record who wrote them. `session.notification.posted` and `session.notification.withdrawn` events and their webhook deliveries carry `origin`: `{ kind: "agent" }` for a notice an agent wrote with its notify tool, or `{ kind: "platform", type, facts }` for one Opengeni wrote about its own workings, with a stable snake_case `type` and the facts its English text is built from, so a product that relays notifications can word or suppress them itself. The origin is set by the code that writes the notification, never inferred from its key; a withdrawal carries the origin of what it withdrew. The platform types are listed in `NOTIFICATION_PLATFORM_ORIGIN_TYPES` (also exported by the SDK with `isKnownNotificationPlatformOriginType`); treat an unknown platform type as not relayable. Migrations 2029-2034 fill the origin of stored notifications from their key, in batches, and of notices written without one; readers tolerate a missing origin.
- f1a565d: Opengeni can run without Temporal. Set `OPENGENI_ORCHESTRATOR=postgres` to run session loops, turn dispatch, background jobs and scheduled tasks on PostgreSQL. Temporal stays the default, and nothing changes unless you set it.

  - `OPENGENI_ORCHESTRATOR` (`temporal` or `postgres`, default `temporal`) picks the engine for new work.
  - `OPENGENI_ORCHESTRATOR_DRAIN` (`auto`, `true` or `false`, default `auto`) keeps the other engine running until the work it owns has finished, so you can switch and switch back without stopping chats.
  - `OPENGENI_ORCHESTRATOR_TURN_LEASE_MS` (default 60000), `OPENGENI_ORCHESTRATOR_MAX_SESSION_LOOPS` (default 512), `OPENGENI_ORCHESTRATOR_CONTROL_POOL_MAX` (default 10) and `OPENGENI_ORCHESTRATOR_TURN_POOL_MAX` (default 3) tune the Postgres engine.
  - Temporal settings in `runOpenGeniWorker` and the API are optional when the Postgres engine is selected. Existing options and exports are unchanged.
  - Helm (`orchestrator.backend`, `orchestrator.drain`), Terraform (`orchestrator`, `temporal.mode = "none"`) and local development can install Opengeni without a Temporal server.

  See `docs/postgres-orchestrator.md` for the design and the switch-over steps.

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

- a3006e1: Dictation and recordings transcribed with Azure Speech now keep swear words as they were said. Azure hides them behind asterisks unless a request says otherwise, so every Azure Speech transcription now asks for no profanity filtering. The other transcription providers already return words unmasked by default.
- 339ca1b: Keep GitHub webhook delivery attempt ids exact. They are past 2^53, so parsing them as numbers rounded them, and every redelivery request named an attempt GitHub didn't have (404).

  `GitHubAppWebhookDeliveryAttempt` (@opengeni/github) gains an optional `attemptId`, the exact id as a decimal string, which `listGitHubAppWebhookDeliveries` always sets (its result type, `ListedGitHubAppWebhookDeliveryAttempt`, requires it); the `id` number is deprecated because it can be rounded. `redeliverGitHubAppWebhookDelivery` takes either, and refuses a number past 2^53. In @opengeni/core, `GitHubWebhookAttempt` gains an optional `attemptId` and the redelivery port an optional `redeliverExact(attemptId: string)`, used instead of `redeliver(number)` when given; `redelivery` is optional. An attempt the port can't name exactly (no exact id and an unsafe `id`, or, without `redeliverExact`, an id past 2^53) is skipped.

- efb1c6d: Failed GitHub App webhook deliveries are redelivered again on busy Apps. The reconciler used to read up to three days of delivery attempts in one pass and start over when any page timed out, so on an App with tens of thousands of deliveries a day no pass finished. It now saves its place after each page, reads for a bounded time per pass and continues on the next one, and later passes read only what is new. It keeps the scan position and a small per-delivery table from migration 2023 (migration 2011's are superseded and unused; see the note on exact attempt ids). A failed pass now logs which step failed, the error kind and HTTP status, and stores the step in its last error.
- 14c55da: Knowledge vector indexing keeps working while work remains and takes turns between organizations. One pass used to embed at most 2 jobs of 32 chunks every 15 seconds (256 chunks per minute), in strict oldest-first order, so one large import held back every other organization's new entries. A pass now runs rounds until nothing is due or its time budget is spent, paced by a long-run chunk cap (256 chunks per minute by default) that holds across passes and control workers: each request waits until the cap allows its own chunks, so a one-chunk note is sent within a quarter of a second instead of after a full round's allowance, a job waits only after its funding and other gates have passed (outside its transaction, which is rolled back first so the gates' writes such as the frozen billing mode are not kept, with every gate run again in the transaction that sends the request) so a job that will not be sent never delays the next one, a request's chunks are counted when it is sent, a rate below the configured round sends smaller requests, and an indexing request is sent once (`embedMany(texts, { retry: false })`; the job's backoff retries it, search requests keep the client's retries), so any 60 seconds hold at most the rate plus one round, and the claim gives one place to the longest-waiting job and the others to one job per organization in turn. Every per-batch gate (funding, allowances, usage limits, EU residency) is unchanged. New settings: `OPENGENI_KNOWLEDGE_INDEX_JOBS_PER_ROUND` (4), `OPENGENI_KNOWLEDGE_INDEX_CHUNKS_PER_REQUEST` (32), `OPENGENI_KNOWLEDGE_INDEX_PASS_BUDGET_MS` (180000; 0 restores one round per pass) and `OPENGENI_KNOWLEDGE_INDEX_MAX_CHUNKS_PER_MINUTE` (256; raise it up to your embedding provider's quota, 0 removes the cap for unlimited indexing). The cap is a long-run limit, not a promise of unchanged embedding usage: the old schedule reached 256 chunks a minute only with full 32-chunk jobs (a backlog of one-chunk notes went at 8 a minute), while the new pass uses the cap whenever work is due. Size provider headroom from the burst bound, the cap plus one round in any 60 seconds (384 chunks with the defaults), leaving room for search traffic. A chunk is a Knowledge excerpt of up to 1,200 UTF-16 code units with the entry title added (`OPENGENI_DOCUMENT_CHUNK_SIZE` does not change it); token usage depends on the text, so measure representative inputs. New control-worker metrics: `opengeni_knowledge_index_chunks_embedded_total`, `opengeni_knowledge_index_jobs_total`, `opengeni_knowledge_index_passes_total`, `opengeni_knowledge_index_oldest_due_wait_seconds` and `opengeni_knowledge_index_due`. A locked job never hides a due job behind it from the claim. A pass ends itself inside its five-minute activity timeout: no round starts after the pass budget (at most 4:00, read immediately before each claim), and at a fixed hard stop at 4:30, or whenever the activity is cancelled, no further request starts, the request in flight is aborted (`embedMany(texts, { signal })`) and the jobs the round had not finished go back to the queue due at once, without a backoff or a failed attempt (`outcome="released"`, `ended="hard_stop"`); a request the provider answered before the stop keeps its own outcome, stored or failed with its backoff. Migrations 2048 and 2049 are rolling.
- c763a5a: MCP event triggers on one source with overlapping but different arguments now each get every matching event. A server that sends the same webhook id to several subscriptions no longer has the later deliveries folded into the first as duplicates; deliveries are deduplicated per subscription stream, so a retry on the same stream is still recorded once.
- e8e5cdf: Attach the GitHub repositories a person's message names (a github.com URL or `owner/repo`) to the chat for that turn, when the workspace's GitHub App covers them. The person naming a repository is their consent, so no approval card is shown. A repository the app doesn't cover, or an ambiguous name, attaches nothing.

  - A bare `owner/repo` inside code (fenced or inline) or a quoted line attaches nothing; a full link there still does.
  - Only the person's own messages attach. Agents, schedules, triggers, API keys, outside agents connected over MCP, delegated tokens, and Slack reactions or message shortcuts on someone else's message attach nothing.
  - A repository removed from the chat earlier is not attached again by being named.
  - A `/tree/` link's branch is looked up by name (so a branch on any page is found), in parallel with other links. A link whose branch can't be found, or whose lookup is still running when the 5-second send limit is reached, attaches nothing rather than another branch.
  - `GitHubAppApiPort` gains an optional `findRepositoryBranch`, and `@opengeni/github` exports `findGitHubAppRepositoryBranch`.
  - `@opengeni/react`: the web app shows a chip above each of the person's messages for the repositories that message attached. Embeds are unchanged by default: the `messageRepositories` feature switch (`SessionUiFeatureOverrides`) defaults to off in the `embed` preset, and `MessageTimeline` and `SessionConversation` show chips only with `showMessageRepositories`.

- 246af9e: Event sources now resolve connectors the way chats do, so a Gmail account connected through Nango can be an event source, read through the Nango proxy. Existing Gmail sources keep reading with their own connection when Gmail moves to another backend, and move to the owner's connection of the same mailbox once they connect it the new way.
- 1f3dab6: Starting a chat with a Console agent that exists but isn't available in the chat's workspace now says so: 404 `details.code` `agent_not_available_in_workspace`, telling you to add the workspace to the agent's Available in or use a workspace your product manages. Naming a version that isn't the published one answers `agent_version_not_published`. Only callers who may read the organization's agents (`agents:read`, `agents:manage`, owners and admins) get these; everyone else still gets `agent_not_found`. The HTTP status and the rest of the response are unchanged.

  Console lets owners and admins change where a code-managed agent is available, since deploys never set it. `listAgents` and `getAgent` now say they cover the workspace's own agents and point to `organizationAgents(client, organizationId)` for Console agents.

- 71c409a: The **PR reviewer** template now says when a review starts. Its first action is a short `🔍 Reviewing abc1234…` comment on the pull request (and an 👀 reaction when a comment mentioned it), which it edits into a one-line result that links the review when it finishes, or into the reason when it cannot finish. Its ready-made "When a pull request opens" trigger starts 30 seconds after a push instead of 120, and its run stops without posting when the pull request is closed, merged or a draft by then, or its current head is already reviewed or under review (a start comment older than 30 minutes counts as left behind, and the commit is reviewed). The template also gains a "Review incomplete" verdict for a review that could not read the whole change, keeps a maintainer's decision on a finding for the rest of the pull request, makes a fix on the branch when a maintainer asks for one, and never waits for an answer in the chat of a triggered run. Agents already created from the template keep their instructions and triggers.
- 4e641c5: Record one usage row for every meeting transcript, also when nobody is charged for it (credit billing off, or the workspace's own key): the audio sent to the model and its estimated provider cost, under the meeting's recording and version.
- d60a05b: An old timer can no longer start a new run after a schedule moves, pauses or switches to manual. Saving a schedule now leaves a durable retry if the API stops before installing the timer. Runs already accepted keep their original execution.
- f1a565d: A calendar scheduled task runs once on the night the clocks change, also where Temporal fires it a second time at another local time. Temporal fires a 01:30 Europe/Oslo schedule again at 02:30 summer time on the night the clocks go back, and on Lord Howe Island fires 02:15 at both 02:30 and 02:45 on the night they go forward; the second fire now merges into the run that already happened. Fires at the schedule's own time run as before, and a fire of a schedule's earlier time that is processed after an edit moved it does not take the edited time's run.
- f1a565d: Creating or editing a scheduled task no longer answers success when the scheduler refused its schedule. When Temporal refuses the schedule for a limit (`RESOURCE_EXHAUSTED`, for example a rate or schedule-count limit), the change is undone and the API answers a retryable `503 upstream_unavailable` that says nothing was saved (`details.code` `scheduled_task_scheduler_refused`); the MCP `scheduled_tasks_create` tool returns the same error. Other scheduler failures keep their `500` but now say whether the change was saved (`details.code` `scheduled_task_scheduler_error`, with `outcomeUnknown` when it could not be undone). A scheduler that is unreachable or times out is still not treated as a rejection: the task is kept and its schedule is registered once the scheduler answers. A new task's schedule registration is now saved together with the task, so a create whose request stops before registering the schedule (a lost answer or a stopped API process) is still registered by the scheduled-task lifecycle pump, with both Temporal and the Postgres orchestrator.
- f1a565d: Pausing a scheduled task now always sticks. When the scheduler refuses the pause for a limit (Temporal `RESOURCE_EXHAUSTED`), the task stays paused and the pause succeeds, and its schedule is updated once the scheduler allows it; scheduled runs already check that the task is active, so nothing runs in the meantime. This holds for pauses by the owner, an admin and the MCP tools, with Temporal and the Postgres orchestrator. A scheduler error other than a refusal or an outage (`scheduled_task_scheduler_error`) is no longer marked `retryable`. In the web app, a failed request that may still have saved (`outcomeUnknown`) says it may have gone through and to reload and check before trying again, a `503` shows the server's own sentence when it has one, and the automation form no longer says it couldn't save when the change may have been saved.
- e62d8a7: `secret_delete` takes an optional `erase: true`. Without it, nothing changes: the item is archived with the same result. With it, an item the same chat created through a secret question or `secret_save` is erased for good, unless it was since archived, moved or copied, saved by reference in a credential profile, schedule or app sync, or edited, used or revealed outside that chat; anything else is archived and the hint says it was not erased (or that it is already archived). The result is `{ erased: true, note }` or `{ archived: true, restoreHint }`, so `SecretDeleteOutput` is now a union of the two. Migration 2060 records each item's creating chat in a new `vault_item_chat_origins` table; items saved before it stay archive-only. A use of an item erased while it was being looked up is refused as not found, and an edit, move, copy or archive that waited for an erase now fails as `vault_item_not_found` instead of writing into the deleted item. Connected vaults keep their provider's archive or Trash and are never erased.
- 4e641c5: Record stateless token counts and provider costs separately from credit charges on billing usage events. Chat completions now accept the same optional reporting label as embeddings and decisions. Opengeni's own Knowledge and tool-search embedding requests and every dictation call now leave one usage record each, and a decision served by an Azure resource is recorded as Azure.
- a131ac3: The sandbox lease sweep's interaction-idle gauge now groups warm leases in one linear pass and reads each workspace in pages of at most 1,000 leases, so its memory and statement size no longer grow with a workspace's warm-lease count. Reading an existing command's output (the sweep's Connected Machine output replay, owned-command refresh and terminal replay) now stores it in bounded batches and pauses the runner while each batch is stored, instead of holding all retained output in memory, and a foreground command no longer keeps a second decoded copy of its output that nothing reads. Compute control answers larger than 64 MiB fail with a clear `response_too_large` error instead of being read whole, and error answers are read only up to 64 KiB. A memory spike logged for a multi-step worker activity now names the step that was running.
- 7a5d1be: An organization owner or admin has the same rights on a workspace's Who has access page whatever their own role in that workspace.

  - They can change their own workspace role, like anyone else's. Their organization role keeps them in control, so this can't lock them out. Removing yourself, and taking the last workspace admin's admin role away, stay blocked for everyone.
  - They see and handle requests from Slack to use the workspace, which the page offered but the API refused with a red error. If those requests can't be shown for lack of permission, the section stays hidden instead of showing an error.
  - `@opengeni/contracts` exports the shared rule (`administersWorkspaceThroughOrganization`, `changesOwnWorkspaceAccess`, `grantManagesWorkspaceMembers`) that the API enforces and the apps read.
  - Installations whose database roles are created after migrations now let the app check and change workspace members. Before, every role change on that page was refused there.

- Updated dependencies [477c90a]
- Updated dependencies [7c35d1a]
- Updated dependencies [32664c5]
- Updated dependencies [425c5e6]
- Updated dependencies [90509d5]
- Updated dependencies [1586a89]
- Updated dependencies [e8e5cdf]
- Updated dependencies [46a15d5]
- Updated dependencies [ee2dcc8]
- Updated dependencies [dcdcf5f]
- Updated dependencies [e87bcbe]
- Updated dependencies [f7f24ea]
- Updated dependencies [ab4a1b0]
- Updated dependencies [f7081ae]
- Updated dependencies [8c84655]
- Updated dependencies [53e31d0]
- Updated dependencies [06e2474]
- Updated dependencies [be2aba5]
- Updated dependencies [f17a642]
- Updated dependencies [944b52e]
- Updated dependencies [ce08417]
- Updated dependencies [f20b4c3]
- Updated dependencies [078fba8]
- Updated dependencies [510bd9d]
- Updated dependencies [15e973a]
- Updated dependencies [e8e5cdf]
- Updated dependencies [339ca1b]
- Updated dependencies [efb1c6d]
- Updated dependencies [f61efe5]
- Updated dependencies [78fa43e]
- Updated dependencies [3535671]
- Updated dependencies [0f733ad]
- Updated dependencies [14c55da]
- Updated dependencies [e8af5f1]
- Updated dependencies [0d06d3a]
- Updated dependencies [a060fad]
- Updated dependencies [c763a5a]
- Updated dependencies [ff3612e]
- Updated dependencies [7667aa9]
- Updated dependencies [e8e5cdf]
- Updated dependencies [368d2e9]
- Updated dependencies [1baa3af]
- Updated dependencies [8218d98]
- Updated dependencies [1dad585]
- Updated dependencies [e083f49]
- Updated dependencies [308f03b]
- Updated dependencies [e81a028]
- Updated dependencies [1f3dab6]
- Updated dependencies [075253a]
- Updated dependencies [65b1206]
- Updated dependencies [3ea9228]
- Updated dependencies [f1a565d]
- Updated dependencies [fbd901b]
- Updated dependencies [7975545]
- Updated dependencies [408194d]
- Updated dependencies [ee9a6ad]
- Updated dependencies [9d28b33]
- Updated dependencies [bfb4eda]
- Updated dependencies [cb38486]
- Updated dependencies [f1a565d]
- Updated dependencies [2f7edd6]
- Updated dependencies [66bff87]
- Updated dependencies [d4f4399]
- Updated dependencies [e8e5cdf]
- Updated dependencies [13eec89]
- Updated dependencies [0aad95c]
- Updated dependencies [af0973d]
- Updated dependencies [5eff72a]
- Updated dependencies [ae5cf6f]
- Updated dependencies [d60a05b]
- Updated dependencies [f1a565d]
- Updated dependencies [f1a565d]
- Updated dependencies [66b65b5]
- Updated dependencies [744c41e]
- Updated dependencies [e62d8a7]
- Updated dependencies [5a9ca36]
- Updated dependencies [c6b3abd]
- Updated dependencies [45872f5]
- Updated dependencies [f1a565d]
- Updated dependencies [1d17a4b]
- Updated dependencies [1124a3d]
- Updated dependencies [4e641c5]
- Updated dependencies [3b98e76]
- Updated dependencies [4f2c135]
- Updated dependencies [72e26b4]
- Updated dependencies [aeebe5f]
- Updated dependencies [e8e5cdf]
- Updated dependencies [e8e5cdf]
- Updated dependencies [f1a565d]
- Updated dependencies [3c656f1]
- Updated dependencies [3c2168e]
- Updated dependencies [9376e20]
- Updated dependencies [f051e3b]
- Updated dependencies [3cd6382]
- Updated dependencies [cda6306]
- Updated dependencies [a131ac3]
- Updated dependencies [7a5d1be]
- Updated dependencies [f114c1e]
  - @opengeni/db@6.57.0
  - @opengeni/contracts@6.57.0
  - @opengeni/runtime@6.57.0
  - @opengeni/observability@6.57.0
  - @opengeni/config@6.57.0
  - @opengeni/github@6.57.0
  - @opengeni/documents@6.57.0
  - @opengeni/vaults@6.57.0
  - @opengeni/tool-gateway@6.57.0
  - @opengeni/capabilities@6.57.0
  - @opengeni/storage@6.57.0
  - @opengeni/network@6.57.0
  - @opengeni/events@6.57.0
  - @opengeni/codex@6.57.0
  - @opengeni/xai-subscription@6.57.0

## 6.56.1

### Patch Changes

- Updated dependencies [5888465]
  - @opengeni/db@6.56.1
  - @opengeni/runtime@6.56.1
  - @opengeni/documents@6.56.1
  - @opengeni/events@6.56.1
  - @opengeni/capabilities@6.56.1
  - @opengeni/codex@6.56.1
  - @opengeni/config@6.56.1
  - @opengeni/contracts@6.56.1
  - @opengeni/github@6.56.1
  - @opengeni/network@6.56.1
  - @opengeni/observability@6.56.1
  - @opengeni/storage@6.56.1
  - @opengeni/tool-gateway@6.56.1
  - @opengeni/vaults@6.56.1
  - @opengeni/xai-subscription@6.56.1

## 6.56.0

### Patch Changes

- @opengeni/capabilities@6.56.0
- @opengeni/codex@6.56.0
- @opengeni/config@6.56.0
- @opengeni/contracts@6.56.0
- @opengeni/db@6.56.0
- @opengeni/documents@6.56.0
- @opengeni/events@6.56.0
- @opengeni/github@6.56.0
- @opengeni/network@6.56.0
- @opengeni/observability@6.56.0
- @opengeni/runtime@6.56.0
- @opengeni/storage@6.56.0
- @opengeni/tool-gateway@6.56.0
- @opengeni/vaults@6.56.0
- @opengeni/xai-subscription@6.56.0

## 6.55.1

### Patch Changes

- Updated dependencies [4303499]
- Updated dependencies [f9b4ca2]
  - @opengeni/contracts@6.55.1
  - @opengeni/db@6.55.1
  - @opengeni/capabilities@6.55.1
  - @opengeni/codex@6.55.1
  - @opengeni/config@6.55.1
  - @opengeni/documents@6.55.1
  - @opengeni/events@6.55.1
  - @opengeni/github@6.55.1
  - @opengeni/observability@6.55.1
  - @opengeni/runtime@6.55.1
  - @opengeni/storage@6.55.1
  - @opengeni/tool-gateway@6.55.1
  - @opengeni/vaults@6.55.1
  - @opengeni/network@6.55.1
  - @opengeni/xai-subscription@6.55.1

## 6.55.0

### Patch Changes

- Updated dependencies [daead38]
  - @opengeni/contracts@6.55.0
  - @opengeni/db@6.55.0
  - @opengeni/runtime@6.55.0
  - @opengeni/capabilities@6.55.0
  - @opengeni/codex@6.55.0
  - @opengeni/config@6.55.0
  - @opengeni/documents@6.55.0
  - @opengeni/events@6.55.0
  - @opengeni/github@6.55.0
  - @opengeni/observability@6.55.0
  - @opengeni/storage@6.55.0
  - @opengeni/tool-gateway@6.55.0
  - @opengeni/vaults@6.55.0
  - @opengeni/network@6.55.0
  - @opengeni/xai-subscription@6.55.0

## 6.54.0

### Patch Changes

- e93f90b: Saving an automation refuses an event trigger that could never fire, instead of storing it and never running. A condition is refused when none of the trigger's event types carry its field, or when its value can never equal what that field holds: the text "true" for a field that is true or false, equals on a list (use contains) or on an object of more fields, contains on a field that isn't text or a list, and true or false for one of every event's text fields (`subject`, `summary` and the like). A "This workspace" trigger is also refused for an event type the workspace never sends. The error names the trigger and condition and what to pass instead, such as `Trigger 1, condition 2: data.recordedByYou is true or false, so "true" never matches it. Pass true or false without quotes.`

  Only what a source declares is checked. "This workspace" declares every field its events carry and their kinds; GitHub, Slack and Gmail declare the kinds of the fields their catalogs name and leave other fields and types open; webhook and MCP sources are not checked beyond every event's own fields. `RecordingEventData` now names every key a recording event carries (`purpose`, `startedAt`, `trackCount`, `interrupted`, a null `versionId`, and the `deleting` state of `recording.deleted`), and the database writes recording events through it.

- 6f41c83: One MCP server may now use the catalog's whole byte allowance. Its tools/list was trimmed at 4 MiB even when the 16 MiB budget shared by every server in the turn had room. So a large server lost the tail of its tools, by name, on every turn, and connector-permissions discovery refused its catalog outright. The per-server byte ceiling now equals the shared budget, as the per-server count ceiling already did. The shared budget still bounds all servers together, and each definition is still limited to 512 KiB. When the shared budget does trim a server, the model is now told that the connected integrations together list more tools than one turn can hold, instead of being told that this integration does.
- 53a8436: Report tool catalog limits to operators when tools are omitted or discovery is refused. The Helm warning catches a single observed loss, including the first one after startup. Tool selection, permissions and model requests are unchanged.
- Updated dependencies [50d660f]
- Updated dependencies [7dbe138]
- Updated dependencies [f433c7e]
- Updated dependencies [cc0e031]
- Updated dependencies [e93f90b]
- Updated dependencies [c02efe0]
- Updated dependencies [793550d]
- Updated dependencies [6f41c83]
- Updated dependencies [e329042]
- Updated dependencies [db7b80e]
- Updated dependencies [53a8436]
- Updated dependencies [6a5dc12]
  - @opengeni/runtime@6.54.0
  - @opengeni/config@6.54.0
  - @opengeni/contracts@6.54.0
  - @opengeni/db@6.54.0
  - @opengeni/storage@6.54.0
  - @opengeni/observability@6.54.0
  - @opengeni/tool-gateway@6.54.0
  - @opengeni/documents@6.54.0
  - @opengeni/github@6.54.0
  - @opengeni/capabilities@6.54.0
  - @opengeni/codex@6.54.0
  - @opengeni/events@6.54.0
  - @opengeni/vaults@6.54.0
  - @opengeni/network@6.54.0
  - @opengeni/xai-subscription@6.54.0

## 6.53.1

### Patch Changes

- 17a3720: Keep archived chat bundles and transcripts for 35 days after an ordinary restore so earlier database backups can still reference them. Explicit deletion and applied secret scrubs take precedence.
- Updated dependencies [17a3720]
- Updated dependencies [4f0231a]
- Updated dependencies [01fc90c]
- Updated dependencies [0ff0917]
  - @opengeni/db@6.53.1
  - @opengeni/runtime@6.53.1
  - @opengeni/documents@6.53.1
  - @opengeni/events@6.53.1
  - @opengeni/capabilities@6.53.1
  - @opengeni/codex@6.53.1
  - @opengeni/config@6.53.1
  - @opengeni/contracts@6.53.1
  - @opengeni/github@6.53.1
  - @opengeni/network@6.53.1
  - @opengeni/observability@6.53.1
  - @opengeni/storage@6.53.1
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

- ebd90b4: A Files, Git, Terminal, Browser or Computer request made straight to a sandbox now always ends. It stops at a hard limit of 30 minutes from when it starts its sandbox work (`OPENGENI_SANDBOX_DIRECT_OPERATION_DEADLINE_MS`); file transfers and browser state transfers extend that limit to their own. Its routed sandbox calls also stop it once at least 10 consecutive ones have failed over at least 2 minutes (`OPENGENI_SANDBOX_DIRECT_OPERATION_FAILURE_WINDOW_MS`); each retry after a failure waits longer, up to 5 seconds. Browser and Computer controller requests are bounded by the limit only, and are refused once the request stops, including their controller starts and retries. A stopped request answers 503 `upstream_unavailable` with `details.code` `sandbox_direct_operation_abandoned`: a read is marked retryable, and a request that may have acted is marked `outcomeUnknown` and not retryable. It then gives up its hold on the sandbox so the background reconciler can settle anything it left running, waiting first for any sandbox call, write or sandbox start still in flight; a stopped request never starts its sandbox afterwards. Each stop is counted in `opengeni_sandbox_direct_operation_abandoned_total` and logged. Before, a terminal command whose sandbox process could no longer be read retried cleanup indefinitely and kept its sandbox held. `@opengeni/runtime` exports `DirectSandboxOperationBudget`, `SandboxDirectOperationAbandonedError` and `ControllerRequestTracker`; `RoutingSandboxSession` accepts optional `admitProviderCall` and `trackWorkspaceMutation`, `SandboxChannelAService` optional `abandonSignal` and `extendDeadline`, and `BrowserControlClient` and `provisionBrowserControlClient` optional `beforeLongRequest` and `trackRequest`.
- e826d80: A meeting's decoded audio is kept in files while its transcript is made and while its speakers are scanned, instead of in the worker's memory, so a long meeting no longer raises the worker's memory with its length. Each piece sent to the model is read from the file on its own. A 77-minute two-track meeting's transcript took the worker to about 950 MB instead of 1.2 GB, and no audio stays held between pieces. `RecordingDiarizer.diarize` and `scan` may be given a `RecordingAudioFile` (`path`, `mimeType`, `fileName`) instead of the audio's bytes.
- 41e3736: A meeting's transcript after stop no longer competes with work nobody waits for. A live speaker scan stops when its meeting ends and keeps nothing it wrote after the end, and a meeting whose transcript fails drops its scans as a completed one already did, so voice features are not left beside the audio. Live scans and the encoding of a track's compact kept copy run at the lowest CPU priority (`nice` 19), below the transcript's own speaker models (`nice` 10).

  The worker now logs where each meeting track's time went: decoding, finding its sound, transcribing and telling speakers apart, plus how much an earlier scan had already gone through and how long the speaker models waited for memory and ran. These fields (`decodeMilliseconds`, `prepareMilliseconds`, `soundMilliseconds`, `transcribeMilliseconds`, `diarizeMilliseconds`, `speakerReusedMilliseconds`, `speakerModelChunks`, `speakerWaitedMilliseconds`, `speakerRanMilliseconds`, and the scan's `audioMilliseconds`, `previouslyScannedMilliseconds`, `scannedMilliseconds`, `elapsedMilliseconds`) pass the public telemetry boundary as non-negative numbers. `RecordingDiarizer.diarize` and `scan` take an optional `onRun` callback with the run's figures (`RecordingDiarizerRun`).

- Updated dependencies [202ba39]
- Updated dependencies [5c73aa3]
- Updated dependencies [d55eb56]
- Updated dependencies [1b2f0ba]
- Updated dependencies [ebd90b4]
- Updated dependencies [f8d9edf]
- Updated dependencies [e046b81]
- Updated dependencies [247c09e]
- Updated dependencies [cf7086d]
- Updated dependencies [a1bc39f]
- Updated dependencies [2b9baf6]
- Updated dependencies [a261f01]
- Updated dependencies [6385d9e]
- Updated dependencies [41e3736]
- Updated dependencies [79767a9]
- Updated dependencies [d1b36e0]
- Updated dependencies [48de3a3]
- Updated dependencies [76c1c1c]
  - @opengeni/contracts@6.53.0
  - @opengeni/runtime@6.53.0
  - @opengeni/codex@6.53.0
  - @opengeni/db@6.53.0
  - @opengeni/config@6.53.0
  - @opengeni/observability@6.53.0
  - @opengeni/github@6.53.0
  - @opengeni/capabilities@6.53.0
  - @opengeni/documents@6.53.0
  - @opengeni/events@6.53.0
  - @opengeni/storage@6.53.0
  - @opengeni/tool-gateway@6.53.0
  - @opengeni/vaults@6.53.0
  - @opengeni/network@6.53.0
  - @opengeni/xai-subscription@6.53.0

## 6.52.0

### Patch Changes

- 79ae8ba: An agent's repositories can be turned off without removing them. On the agent page, every row under When it works and Repositories now has the same ⋯ and switch in the same place, removing an entry for good is in the row's ⋯ menu instead of a trash button beside it, and Repositories adds with the same + on its title as When it works. `SelectMenu` takes `trigger="icon"` to open a combobox from a small + icon button.

  - `enabled` on an agent's repositories (`AgentRepository`, `AgentRepositoryInput`). Absent means on, so existing agents need no migration. A repository that is off stays on the agent, but new chats don't open it and its GitHub triggers don't start for events about it; with every one off they start for none. Like removing one, turning it off doesn't take it out of a chat that already has it. Turning one back on restores it.
  - `PATCH /agents/:id` with `repositories` takes `enabled` per repository; an item that omits it keeps the state the agent has (a new one is on), so older clients don't turn repositories back on. Turning one on or off is not adding one and needs no GitHub access.
  - A GitHub trigger that names its own repositories doesn't start for an event about one of the agent's repositories that is off.
  - Turning on a schedule of a ready-made agent that needs a repository is refused with "Its repositories are all off" when the agent has repositories but none is on; the Enable page and the Add automation dialog say so before.

- Updated dependencies [79ae8ba]
- Updated dependencies [d6d9046]
- Updated dependencies [2eb6fba]
- Updated dependencies [8a9ab2a]
- Updated dependencies [a0f5d3c]
- Updated dependencies [bbf7e3c]
- Updated dependencies [626b967]
- Updated dependencies [42cc004]
- Updated dependencies [4c50164]
- Updated dependencies [989f5d2]
- Updated dependencies [96d2089]
- Updated dependencies [289fba6]
  - @opengeni/contracts@6.52.0
  - @opengeni/db@6.52.0
  - @opengeni/runtime@6.52.0
  - @opengeni/capabilities@6.52.0
  - @opengeni/codex@6.52.0
  - @opengeni/config@6.52.0
  - @opengeni/documents@6.52.0
  - @opengeni/events@6.52.0
  - @opengeni/github@6.52.0
  - @opengeni/observability@6.52.0
  - @opengeni/storage@6.52.0
  - @opengeni/tool-gateway@6.52.0
  - @opengeni/vaults@6.52.0
  - @opengeni/network@6.52.0
  - @opengeni/xai-subscription@6.52.0

## 6.51.1

### Patch Changes

- Updated dependencies [0509f23]
  - @opengeni/db@6.51.1
  - @opengeni/documents@6.51.1
  - @opengeni/events@6.51.1
  - @opengeni/capabilities@6.51.1
  - @opengeni/codex@6.51.1
  - @opengeni/config@6.51.1
  - @opengeni/contracts@6.51.1
  - @opengeni/github@6.51.1
  - @opengeni/network@6.51.1
  - @opengeni/observability@6.51.1
  - @opengeni/runtime@6.51.1
  - @opengeni/storage@6.51.1
  - @opengeni/tool-gateway@6.51.1
  - @opengeni/vaults@6.51.1
  - @opengeni/xai-subscription@6.51.1

## 6.51.0

### Minor Changes

- 68d6d49: Agents can now work in several GitHub repositories. Choose them once on the agent, in its form, on its page's Repositories section, or in a ready-made agent's setup, and every chat and run of the agent opens all of them: chats people start with it, scheduled and event runs, Slack chats and delegated chats. A job that spans several repositories needs one trigger, not one per repository.

  - `repositories` on agents (at most 10). Create, template add and `PATCH /agents/:id` take `{ githubRepositoryId, githubInstallationId }`; a new one must be in the workspace's GitHub connection and is stored with GitHub's name and default branch. Migration 1986 adds the column (empty for existing agents).
  - A schedule no longer asks for a repository. A GitHub trigger of an agent with repositories starts only for events about them unless the trigger names its own; the event's repository is still checked out.
  - A ready-made agent whose template needs a repository needs at least one, and Enable's step is now Repositories with a multi-select. Turning one of its automations on (create, edit, resume, an admin's resume) is refused with `agent_setup_incomplete` while neither the agent nor the automation has a repository (an automation that starts only on GitHub events opens each event's repository, and one that posts into an existing chat uses that chat's, so both count). An edit of an active automation is refused when it takes away the repository its runs had.
  - The agent page's per-repository trigger matrix is replaced by the agent's own list. Triggers saved with a repository condition, and schedules saved with a repository, keep working as before.

- 732ed75: gh on a Connected Machine now acts as the person for a chat with repositories attached through Your GitHub, as it does in a managed sandbox, when the machine's agent supports it. Such an agent advertises `Capabilities.github_gateway_proxy`; each of the chat's commands then carries `ExecRequest.github_gateway`, and the agent runs a GitHub gateway proxy private to that command, so gh reaches GitHub only through the Opengeni personal gateway with the command's short-lived pass, never the machine's own login. No Node.js or Bun is needed on the machine. When the person's identity can't be used, gh fails with the same reason and reconnect link as Git. Older agents keep the machine's own gh login, and the workspace layout says which applies. `run_on` exec from an exact agent attempt now carries the same Your GitHub Git (and gh) environment as that attempt's commands.

  - `@opengeni/agent-proto`: `Capabilities.github_gateway_proxy` and `ExecRequest.github_gateway` (`GitHubGatewayProxy`).
  - `@opengeni/runtime`: `takeGitHubGatewayRequest`, `githubGatewayRequestEnvironment` and `GITHUB_GATEWAY_REQUEST_ENV`; Connected Machine sessions take `githubGatewayProxySupported`; `workspaceFilesystemLayout` takes `connectedMachineGitHubGateway`.
  - `@opengeni/core`: `@opengeni/core/git-credentials` holds the run Git credential minter and the Connected Machine Your GitHub environment, and adds `personalGitExecEnvironmentForAttempt` for `run_on`.

### Patch Changes

- Updated dependencies [68d6d49]
- Updated dependencies [21a4479]
- Updated dependencies [732ed75]
  - @opengeni/contracts@6.51.0
  - @opengeni/db@6.51.0
  - @opengeni/runtime@6.51.0
  - @opengeni/capabilities@6.51.0
  - @opengeni/codex@6.51.0
  - @opengeni/config@6.51.0
  - @opengeni/documents@6.51.0
  - @opengeni/events@6.51.0
  - @opengeni/github@6.51.0
  - @opengeni/observability@6.51.0
  - @opengeni/storage@6.51.0
  - @opengeni/tool-gateway@6.51.0
  - @opengeni/vaults@6.51.0
  - @opengeni/network@6.51.0
  - @opengeni/xai-subscription@6.51.0

## 6.50.0

### Minor Changes

- dc3542d: Allowed models can include newer versions. An organization's or workspace's model list gains an optional `includeNewerModels` switch, off by default, so every saved list keeps its exact meaning. When its owner turns it on, a listed model also allows the newer models the deployment catalog declares as replacing it (the new optional `supersedes` field on catalog models), only on the same provider route, credential source, billing, cost class and residency. The organization and workspace lists are each checked with their own switch. Workspace catalog models report `newerVersionOf`, and Allowed models shows the newer versions a list allows as checked and locked.

### Patch Changes

- Updated dependencies [44f6a85]
- Updated dependencies [3b0dccb]
- Updated dependencies [b5cf9bd]
- Updated dependencies [7fa96e1]
- Updated dependencies [c94d160]
- Updated dependencies [dc3542d]
- Updated dependencies [dc3542d]
  - @opengeni/contracts@6.50.0
  - @opengeni/runtime@6.50.0
  - @opengeni/config@6.50.0
  - @opengeni/db@6.50.0
  - @opengeni/capabilities@6.50.0
  - @opengeni/codex@6.50.0
  - @opengeni/documents@6.50.0
  - @opengeni/events@6.50.0
  - @opengeni/observability@6.50.0
  - @opengeni/storage@6.50.0
  - @opengeni/tool-gateway@6.50.0
  - @opengeni/vaults@6.50.0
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

- 3e8a2c7: Agents see a meeting's images. `meeting_read` puts a line for each image at its moment in the transcript and counts them in the details; with `images: true` it also returns the pictures (at most 8 a call, shrunk to 1,568 pixels) with their window's text. The built-in meeting summary and the "Meeting notes" automation template read with `images: true`, so notes can use what was on screen.
- 7b47ff1: Meeting speakers are told apart more reliably. Our own diarizer now uses NVIDIA's Nemotron 3 Diarization, a Streaming Sortformer that remembers every voice across the whole recording, instead of pyannote segmentation with VBx clustering, so there is no separate step guessing how many people spoke.

  - On 17 tracks of 12 real meetings scored against ElevenLabs Scribe v2, words given to the wrong speaker fell from 12.1 to 9.3 percent on average; an eight-minute meeting of four people in one room went from 50.5 to 31.7 percent.
  - The model goes through a meeting while it is recorded and keeps its small state beside the audio, so after stop only the last minutes are left. A track scanned in parts gets exactly the same speakers as one scanned at once.
  - Voice vectors still come from 3D-Speaker CAM++, so existing voiceprints keep matching. The same vectors join speakers the model split, and honour a given number or maximum of speakers.
  - Speaker detection takes about 4.2 CPU minutes per hour of audio instead of 7. Its memory is about 650 MB plus 2 MB per minute of audio (audio is now held as 16-bit floats).
  - The speaker models artifact has a new pinned digest: it gains the Sortformer model (OpenMDW-1.1) and loses the segmentation, ResNet34-LM and PLDA files, 794 MB in all. The chart's speaker models cache grows from 1 GiB to 2 GiB to hold two copies; raise it too if you override `worker.control.speakerModelsCache.sizeLimit`.
  - `RecordingDiarizer` no longer takes `callAudio`.

- Updated dependencies [3d9c709]
- Updated dependencies [af6bda6]
- Updated dependencies [b628998]
- Updated dependencies [5591d7f]
- Updated dependencies [2e865cf]
- Updated dependencies [996731f]
- Updated dependencies [566b2c2]
- Updated dependencies [f809da2]
- Updated dependencies [9b64628]
- Updated dependencies [290c776]
- Updated dependencies [953fc78]
- Updated dependencies [90ac6e1]
- Updated dependencies [0f58430]
- Updated dependencies [7b47ff1]
- Updated dependencies [30c013a]
- Updated dependencies [9333683]
  - @opengeni/db@6.49.0
  - @opengeni/storage@6.49.0
  - @opengeni/config@6.49.0
  - @opengeni/network@6.49.0
  - @opengeni/contracts@6.49.0
  - @opengeni/runtime@6.49.0
  - @opengeni/codex@6.49.0
  - @opengeni/observability@6.49.0
  - @opengeni/documents@6.49.0
  - @opengeni/events@6.49.0
  - @opengeni/capabilities@6.49.0
  - @opengeni/xai-subscription@6.49.0
  - @opengeni/tool-gateway@6.49.0
  - @opengeni/vaults@6.49.0

## 6.48.0

### Minor Changes

- 0c0b9a0: The delegation, Better Auth and GitHub App manifest-state secrets can now be rotated with an overlap. During a rotation, set the value being retired as `OPENGENI_DELEGATION_SECRET_PREVIOUS`, `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` or `OPENGENI_GITHUB_APP_MANIFEST_STATE_SECRET_PREVIOUS`, and it is still accepted wherever that secret is verified or decrypted. New values are always signed with the current secret. Unset, nothing changes. See "Rotating signing secrets" in docs/deployment.md for the steps and the effects that remain.

  - `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true` keeps Better Auth on versioned secrets; set it from the first Better Auth rotation on. `bun run auth:reencrypt-tokens` (in the API image) re-encrypts stored sign-in tokens under the current secret, so the previous one can be dropped.
  - Verification functions in `@opengeni/contracts` and `@opengeni/github` (`verifyDelegatedAccessToken`, `openCallingWorkspaceProof`, `verifyCallingWorkspaceProof`, `readSignedState` and related) also accept a list of secrets, current first; a single string works as before.
  - The API refuses to start with a `_PREVIOUS` value that has no current value or equals it, with `OPENGENI_BETTER_AUTH_SECRET_PREVIOUS` but without `OPENGENI_BETTER_AUTH_SECRET_VERSIONED=true`, and while rotating the delegation secret without `OPENGENI_ENROLLMENT_SIGNING_SECRET` and `OPENGENI_STREAM_TOKEN_SECRET`.
  - The API request log records, for every request with a delegated token, its principal kind, which Opengeni minter it came from, its envelope and whether the current or a retired delegation secret verified it (`delegatedKey`), so a rotation shows who still uses the old value. `signedDelegatedAccessTokenClaimsWithKey` in `@opengeni/contracts` returns which secret verified a token.

- b0c8da1: Event automations no longer lose, repeat or hold back events when replicas overlap, a writer stays open or the server is down.

  - Event source feeds and MCP Events subscriptions count their claims (`claim_generation`). Only the latest claim stores deliveries, moves the position or finishes a step, so a replica that stalled past its lease can't move a feed back. `finishEventSourceFeedStep` and `finishMcpEventSubscriptionStep` take `claimGeneration`, `recordEventSourceFeedDelivery` takes `claim` and throws `EventFeedLeaseLostError` when it lost it, and each delivery renews the lease.
  - "This workspace" feeds read by the writing transaction (`writer_xact_id`) from the oldest transaction still running at their last read, instead of looking back 10 minutes by time, so a fact whose transaction stayed open longer is still delivered, once. Stored positions carry over.
  - The API asks GitHub again, every 5 minutes, for the deployment's own App's webhook deliveries that got no answer, a 408, a 429 or a 5xx, with a wait that doubles per attempt; deliveries are recorded once by their delivery id. `listGitHubAppWebhookDeliveries` and `redeliverGitHubAppWebhookDelivery` in `@opengeni/github`, `reconcileGitHubWebhookDeliveries` in `@opengeni/core`. A GitHub delivery that fails for one workspace still reaches the others.
  - A delivery without a sender id is deduplicated by its body's digest only within 24 hours; the same body later is a new event.
  - A dispatcher that dies after claiming an automation's event runs and before starting them leaves them due a minute later, so the next claim starts them.

  Migrations 1909 to 1916 are rolling and carry existing data: new columns are nullable or defaulted without a rewrite, the two indexes are built concurrently, and `github_webhook_reconciliations` is new.

- 749d0ed: Schedules no longer run a burst after downtime, twice when the clocks go back, or not at all when they go forward.

  - Fires missed while Opengeni or Temporal was down give one catch-up run instead of one run per missed fire, whatever the overlap policy. A fire that is processed one period or more after its time runs as the catch-up; every other fire already due by then is merged into it. On-time fires run as before.
  - A calendar schedule whose local time occurs twice on the night the clocks go back runs once.
  - A calendar schedule whose local time is skipped on the night the clocks go forward runs at the first minute after the skip (02:30 in Europe/Oslo runs at 03:00 on the last Sunday of March). Existing schedules get these fires on their next fire, when the API writes their Temporal spec again.
  - Migration `1894_scheduled_task_fire_state` is rolling: a new FORCE-RLS table, no backfill. `@opengeni/core` exports `scheduledTaskLocalMinute`, `scheduledTaskNextCalendarFire` and `scheduledTaskSpringForwardFires`; `@opengeni/db` exports `claimScheduledTaskFire` and `markScheduledTaskTemporalSpecSynced`.

- 580f8b7: A person can now make a schedule or agent trigger run as the workspace, so it keeps running after they leave. Add trigger on an agent's page and the Automations form offer "Runs as: You | The workspace" to people who can manage automations. The workspace makes a schedule nobody owns, like one an API key creates: its runs use only workspace connections and secrets, nobody is notified from them, and anyone who can manage automations can change it. Schedule pages, the Automations list and agent pages show it as running as the workspace, including ownerless schedules API keys created before (they showed "You" or "Someone else").

  - Schedule create takes an optional `runAs: "creator" | "workspace"` (default `creator`, unchanged). Only a signed-in person holding `scheduled_tasks:manage` may choose `workspace`; agents get 403 and the agents' schedule tool does not offer it. For a key, service or delegated bearer, whose schedules are ownerless already, it changes nothing. It is refused in a Personal workspace, and for a member whose own usage allowance has a ceiling (unless they are a workspace admin). Client config reports `scheduledTaskRunAsWorkspace: true` on servers that accept it. `scheduled-task:` is now a reserved service-initiator prefix.
  - Its creator is recorded as a service subject of the schedule's own (`scheduled-task:<id>`) labelled with the person's name, and an audit event records who set it up, so its runs can never use that person's own machines, Sandbox Environments, accounts, Your GitHub repositories or personal knowledge. Its runs get no more Opengeni permissions than that person holds, also when only tools are chosen. It can't post into an existing chat whose permissions go beyond them (422), and a run is refused if that chat is widened later.
  - Only me, posting into an Only me chat, a creator lock, Your GitHub repositories, personal memory or Agent learning, a personal Connected Machine or Sandbox Environment and private event sources are refused with 422. The form disables Only me and hides pins and personal machines once The workspace is chosen, and keeps You when the schedule uses an Only me chat or agent or a source only you see.
  - The choice is made at creation; editing shows it read-only. The web app creates such a schedule paused and turns it on only once the response shows nobody owns it; during a rolling deploy it removes a schedule an older server made owned and says so (naming it if it can't be removed), so it never runs as the person.
  - Editing a schedule nobody owns, by a person or their agent, no longer stops its later runs (they were refused as `scheduled_authority_unavailable`), and no longer ties it to the editor's linked account. A member whose own usage allowance has a ceiling, unless a workspace admin, can no longer change, turn back on or Run now a schedule nobody owns; renaming and pausing still work. For a schedule made as the workspace, a person or their agent changing what it does needs every Opengeni permission its runs get (403 otherwise); renaming, pausing and resuming don't.

- 634f78c: A self-hosted install can create its own GitHub App from inside Opengeni. With `OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED=true` (on in the chart's `values.self-host.yaml`) and no GitHub App configured yet, organization admins see a "Create app" button in the repository picker. It runs GitHub's manifest flow against the install's public URL and then shows the exact `kubectl` command that stores the App's settings in the runtime Secret and restarts Opengeni. Members who aren't admins don't see it, and it goes away once an App is configured. Hosted and local installs are unchanged.

  - `githubAppSettingsFromManifestConversion` in `@opengeni/github` returns the App settings from a manifest conversion as name/value pairs.
  - The free OpenRouter default moves from `nvidia/nemotron-3-super-120b-a12b:free`, which OpenRouter no longer serves for free, to `nvidia/nemotron-3-ultra-550b-a55b:free`. The old product id stays accepted as an alias.
  - Settings search finds organization pages (such as Models) that the simplified settings rail hides, and the sign-up hint no longer refers to a "local stack".
  - `OPENGENI_ALLOWED_USER_EMAIL_DOMAINS` lets people at a company domain (an exact match) sign up once their address is verified, by Microsoft, Google or email verification. `OPENGENI_MANAGED_AUTH_SIGNUP_MICROSOFT_ONLY=true` creates new accounts only with Microsoft sign-in (refusals answer `403 SIGNUP_MICROSOFT_ONLY`, client config `signUpMicrosoftOnly`); the first account made with the setup code is unaffected. Both default off, are wired into the Helm chart and the VM Terraform roots, and leave hosted installs unchanged.
  - A self-hosted install can create its Slack app from inside Opengeni too. With `OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED=true` (on in `values.self-host.yaml`, off on the VM stacks, which Slack can't reach) and no Slack app configured, a workspace admin who administers the organization sees "Create Slack app" on the Slack page. It opens Slack's create-from-manifest page with this install's manifest, or copies the manifest, and then names the settings to set. The SDK adds `getOpenGeniSlackAppSetup` (`GET /v1/workspaces/{workspaceId}/connections/slack-bot/app-setup`). `docs/self-hosting.md` gains a Slack section. Hosted installs are unchanged.

- 23de966: Self-hosted deployments can send every Opengeni email (invitations, verification, password reset and notices) through their own SMTP relay instead of Resend: set `OPENGENI_MANAGED_EMAIL_DELIVERY=smtp` with `OPENGENI_SMTP_HOST` and `OPENGENI_EMAIL_FROM`. TLS is required and the relay's certificate verified by default (implicit TLS or STARTTLS, with an optional private CA); an unencrypted relay needs an explicit opt-in and cannot use a password. SMTP has no idempotency key, so a send whose outcome is unknown is never repeated automatically: the invitation shows that it needs checking against the relay's log. Resend stays the default and is unchanged.
- cca5130: Workspace cloud identities for AWS, Azure and Google Cloud, and cloud secret stores as vaults. Opengeni signs a short-lived token for each workspace (subject `workspace:<id>`) as its organization's OpenID Connect issuer; the customer's cloud trusts it for that workspace and agent commands get the cloud's standard variables and files, renewed before they expire: AWS keys through `AssumeRoleWithWebIdentity` (no worker AWS identity or `OPENGENI_AWS_ROLE_CREDENTIALS_ENABLED` needed), an Azure federated token file (`AZURE_FEDERATED_TOKEN_FILE`, `ARM_USE_OIDC`), and a GCP workload identity federation configuration (`GOOGLE_APPLICATION_CREDENTIALS`). Admins set them with `GET/PUT/DELETE /v1/workspaces/:workspaceId/cloud-identities[/:cloud]` and test them with `POST …/:cloud/verify` (`getWorkspaceCloudIdentities`, `putWorkspaceCloudIdentity`, `deleteWorkspaceCloudIdentity`, `verifyWorkspaceCloudIdentity`). AWS Secrets Manager, Azure Key Vault and Google Secret Manager connect as read-only vault providers that authenticate with the same identity, link per workspace like any provider vault, and resolve values at execution time. The `/aws-role` routes and external-ID roles keep working unchanged. Setup: `docs/credentials.md#cloud-identities`, `docs/external-vaults.md#cloud-secret-stores`. Installs on a private network can publish the issuer's discovery document and public keys to a public bucket (`OPENGENI_IDENTITY_ISSUER_URL`, `OPENGENI_IDENTITY_ISSUER_BUCKET`); the signing key stays in Opengeni. Organization admins rotate the signing key with `POST /v1/organizations/:organizationId/identity/rotate` (the next key is always published ahead and starts signing a day after clouds can read it; the previous one stays published) and publish again with `POST …/identity/publish` (`rotateOrganizationIdentityIssuer`, `publishOrganizationIdentityIssuer`).

### Patch Changes

- 548c7ae: An agent's token never exercises an organization power beyond what the one who started its turn holds in the organization right now. When a token carries `account:read`, `account:admin`, `workspace:create`, `billing:read`, `billing:manage`, `api_keys:manage`, `members:manage` or `usage_allowances:manage`, each counts at the organization only if the live turn's initiator holds it literally or holds `account:admin`; otherwise organization routes answer 403, saying that whoever started the turn doesn't hold it. So an agent in a chat started by a Workspace admin who isn't the owner can no longer list, revoke or mint the organization's keys, change billing or manage members, even if the chat carries those permissions. The owner's agents are unchanged, and workspace-level `api_keys:manage` and `members:manage` still work in the agent's own workspace. A token whose turn has ended, or whose turn was started by a key, for an external user, or under a service name a key caller asserted, holds no organization power: key-started turns are recorded like asserted service names, so neither is read as an identity. A child chat keeps a power from its parent only while the token creating it still carries it literally; one that omits its permissions inherits without it. Local and configured access are unchanged. Recorded as a security exception in docs/design/api-compatibility-policy.md#exception-log.
- 424ac05: Azure OpenAI usage is priced by the deployment type that serves it. A Global Standard deployment keeps the catalogue rate; a Data Zone Standard deployment pays Azure's published Data Zone rate (+10% in the US data zone, and in the EU data zone +20% for the GPT-6 family and +10% for GPT-5.6 and the embedding models). Regional Standard, and data zones other than the US and EU, have no verified rate and stay unpriced instead of borrowing one. A built-in or registry Azure route takes its type from its residency declaration; an undeclared one is priced as Global Standard. An organization's Azure deployment, or a workspace's Azure model key, priced from a base model can now name its deployment type (`listPrice.azureDeployment`: `global`, `data_zone_us`, `data_zone_eu` or `regional`), set in the price dialog's new Deployment type field. Explicit operator and administrator rates are never changed, and usage already recorded keeps its cost.
- c5a00a6: Azure Monitor alerts can start automations without a hand-written webhook format. `WEBHOOK_FORMAT_PRESETS` has `azure-monitor`, which reads the Azure Monitor common alert schema that metric, log search and activity log alerts share. An action group's webhook can't sign, so the preset uses the `url_token` scheme: the person adds a secret of their own to the URL they give the action group and pastes the same secret into the source. The event type is the alert's monitor condition, `Fired` or `Resolved`; an alert in one state runs automations once however often Azure sends it, and its resolution is a separate event. The whole alert is the event's data, so conditions match fields such as `data.data.essentials.severity`, and the source's event-type catalog lists both types with those fields.

  "Add a source" and an agent's Add trigger offer Azure Monitor by name, and agents add it with `event_sources_create_webhook` and `preset: "azure-monitor"`. `@opengeni/react/automations` adds the `azure-monitor` event source choice and `eventSourceChoiceSecretIsOwn(choice)`, and `PastedWebhookSetup` gains an optional `ownSecret` for an app that shows no secret to paste back, so the console no longer says such an app "shows" one. `EventTypeFamily` and `EVENT_TYPE_NAMES` gain `azure-monitor` ("Alert fired", "Alert resolved"). A source waiting for its URL secret names the app in its reason. No migration: the preset's name fits what a stored format's `preset` already allows, so servers and workers from before it read these sources unchanged.

- de9c5ad: Fixes from testing Amazon Bedrock live. A new chat, schedule or worker that names no reasoning effort now gets the deployment effort fitted to its model, so Claude Sonnet 4.6 no longer fails with the default `xhigh`. On Bedrock's Chat Completions route (Amazon Ergo), tools beyond Bedrock's strict-tool limits (20 strict tools, 16 union-typed parameters) are sent non-strict, so agent turns no longer fail with HTTP 400. A Bedrock refusal or rejected AWS credentials now names Amazon Bedrock instead of a connected Claude account. A system inference-profile ARN for the EU profile keeps its EU residency.
- 35cec06: Add `GET /v1/workspaces/:workspaceId/sessions/:sessionId/details` and `client.getSessionDetails(workspaceId, sessionId)`: a cheap summary of a chat for its Details panel, from stored data and without model calls. It returns the context in use (`usedTokens`, `windowTokens`, `compactAtTokens` and `parts` by kind, summing to `usedTokens`), the chat's connectors and how many need reconnecting, the instruction layers applied, and the Knowledge scopes the chat can search. Values the server cannot know are null. The worker now records a small content-free summary of each model request with that call's usage (migration 1943), so the read takes one small row and never loads the captured request.
- 4ca4974: Sending messages no longer makes an organization's other requests wait. Every message held the organization's membership lock exclusively, so each one queued every other message, chat creation and authenticated request of the organization behind it. Messages, chats created by a product's end users, and linked-user requests now hold it shared, and the linked-user recheck inside them reads under the shared lock too, so nothing upgrades it. Membership changes still hold it exclusively, so every check stays ordered against them. Model requests, lease renewals and placements on one subscription account also no longer wait for each other: migration 1951 makes the disconnect guard take the account's refresh lock shared, and request reservations take it shared too. Disconnect, connect, sharing changes, credential refresh and an administrator's provider reads (one at a time per account, by design) still take it exclusively.
- 3bff237: Two more deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_PUBLIC_SKILL_SOURCES_ENABLED=false` stops public Skill search and import: the API and workers never contact `skills.sh` or `api.github.com`, the search, preview and install routes answer 404 with the reason, the agent tools and `skills_sync` refuse a public source, the web app hides the public catalog and the import from a URL, and `/v1/config/client` reports the new optional `publicSkillSources: false`. Skills uploaded directly and the built-in library keep working. `OPENGENI_REMOTE_IMAGE_FETCH_ENABLED=false` stops the API fetching images from other hosts for the console: the image proxy and the sidebar link icon route answer 404 without fetching, an icon a custom MCP server names by URL is not requested, the web app shows its own fallback without asking, and `/v1/config/client` reports the new optional `remoteImageFetch: false`. The console's image policy is unchanged, so the browser does not load those images directly either. Both default to `true`, so nothing changes unless an operator sets them.
- 7a982a4: Two deployment settings let a self-hosted deployment run with a closed egress list. `OPENGENI_MCP_REGISTRY_DISCOVERY_ENABLED=false` stops the public MCP registry search: the discovery route answers an empty list without contacting `registry.modelcontextprotocol.io`, the web app stops offering the search, and `/v1/config/client` reports the new optional `mcpRegistryDiscovery: false`. `OPENGENI_DESKTOP_RELEASE_LOOKUP_ENABLED=false` stops the API asking GitHub for the newest desktop release: a pinned `OPENGENI_DESKTOP_STABLE_VERSION` is still served, and without one the `/desktop` routes answer 404, `/v1/config/client` reports the new optional `desktopDownloads: false`, and the web app stops offering desktop downloads. Both default to `true`, so nothing changes unless an operator sets them.
- 096b167: Saved secret values no longer come back to the agent in tool output. When a chat uses a saved secret, its exact value (and its JSON-escaped, URL-encoded and base64 forms) in command output (including what a Codemode program prints), file reads, browser and connector results and tool errors is replaced with `[redacted secret: Item/field]` before the result is stored or sent to the model. Values shorter than 8 characters, usernames, URLs and one-time codes are left as they are, and `secret_get` still returns the value when asked for it. Redacting command output as it is stored for the timeline is off by default for this release; turn it on with `OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED=true` once no older release runs.
- ddbba18: A self-hosted deployment without `OPENGENI_PUBLIC_BASE_URL` no longer hands out Connected Machine commands that point at the hosted Opengeni service. The install scripts it serves (`/install.sh`, `/install.ps1`) default to the address the request reached, and the `connected_machine_enroll_token` and `sandbox_provision` tools refuse with a message naming the setting instead of returning a command for `app.opengeni.ai`. Deployments that set the public base URL behave as before. The control worker also says once which endpoint Knowledge text is embedded by, and its warning for a missing embedding credential now names the settings to set. With Azure OpenAI as the built-in chat provider signed in without a key (managed, workload or deployment identity) and no embedding settings, document embeddings are now unavailable instead of sending text that Azure could only refuse.
- ab0d8c2: A person's reply in the thread of a Slack direct message an agent sent as the workspace bot now reaches the chat that sent it, under that chat's usual Slack authority; only the person messaged can reply into it, a refused reply says so in the thread, and a reply that arrives before the send has recorded its thread waits for it. Images on a reply into the person's own Only-me chat stay private to them. The bot-send approval card names the person being messaged. Agents can read a direct message only if their chat started there, or the thread of a direct message the chat sent, which `slack_bot_thread_replies` reads by the person's user ID.
- b68265e: The "Unusual credit spending" alert now compares the last hour with the busiest hour of the previous seven days instead of the average hour: it fires only when the last hour costs at least $20 and at least twice the busiest 60 minutes of that week. Ordinary working-hours use no longer looks unusual because idle nights and weekends pull the average down. Organizations are sampled in turns, so each sample judges every hour that ended since the previous one (up to an hour back), and a runaway that starts between samples is still caught. The notice is dated at the end of the hour it reports, so the inbox's "used in the last hour" is that hour; the email says "Spent in one hour", and its top spending and the usage link show that hour. The 24-hour minimum history, one email per 24 hours and once-per-incident rules are unchanged. The notice's `baselineHourlySpendMicros` now holds that busiest hour, and the email shows it.

  Organization owners (and API keys granted `billing:manage`) can turn the alert off per organization, like the low-balance threshold. `BillingAlertSettings` gains optional `unusualSpendAlertsEnabled` (on by default; servers from before it omit the field), and `PUT /v1/billing/alerts` changes only the settings it names, so `lowBalanceThresholdMicros` is now optional and a client that sends only the threshold leaves the switch unchanged. Low-balance, exhausted, top-up and cap notices are unaffected. The web billing page shows the switch under Credit alerts when the server reports it.

  The alert sample is also cheaper: it remembers that an organization is funded (the ledger is append-only) instead of searching its whole ledger every minute, and reads the week only when the last hour could be unusual.

- Updated dependencies [0c0b9a0]
- Updated dependencies [dd30ab6]
- Updated dependencies [5c2a4cc]
- Updated dependencies [548c7ae]
- Updated dependencies [f26c15a]
- Updated dependencies [4fda5d2]
- Updated dependencies [f073941]
- Updated dependencies [424ac05]
- Updated dependencies [c5a00a6]
- Updated dependencies [de9c5ad]
- Updated dependencies [5a0d37d]
- Updated dependencies [708137a]
- Updated dependencies [35cec06]
- Updated dependencies [e04f06b]
- Updated dependencies [d715ccd]
- Updated dependencies [f9a27de]
- Updated dependencies [a69cd98]
- Updated dependencies [9ffd844]
- Updated dependencies [f19ce96]
- Updated dependencies [2d4bdd5]
- Updated dependencies [b0080ef]
- Updated dependencies [594b996]
- Updated dependencies [a766240]
- Updated dependencies [92930e6]
- Updated dependencies [b2ab0ae]
- Updated dependencies [b0c8da1]
- Updated dependencies [66a28db]
- Updated dependencies [f26c15a]
- Updated dependencies [87623c4]
- Updated dependencies [5d37061]
- Updated dependencies [d7731b7]
- Updated dependencies [17e669e]
- Updated dependencies [4ca4974]
- Updated dependencies [5dedc89]
- Updated dependencies [845d1f0]
- Updated dependencies [26600c1]
- Updated dependencies [57b4c48]
- Updated dependencies [6a78610]
- Updated dependencies [0b2aac1]
- Updated dependencies [3bff237]
- Updated dependencies [7a982a4]
- Updated dependencies [d950066]
- Updated dependencies [01ca9c3]
- Updated dependencies [a7f4851]
- Updated dependencies [b5244bb]
- Updated dependencies [b3a3de3]
- Updated dependencies [91630b3]
- Updated dependencies [967a523]
- Updated dependencies [ad6813e]
- Updated dependencies [9c839d3]
- Updated dependencies [a5b202d]
- Updated dependencies [fa0866b]
- Updated dependencies [56e03d6]
- Updated dependencies [749d0ed]
- Updated dependencies [580f8b7]
- Updated dependencies [5d2c26a]
- Updated dependencies [096b167]
- Updated dependencies [ddbba18]
- Updated dependencies [8a877ea]
- Updated dependencies [634f78c]
- Updated dependencies [6aa4a07]
- Updated dependencies [9737669]
- Updated dependencies [e3095ae]
- Updated dependencies [e9e310a]
- Updated dependencies [21d4bbf]
- Updated dependencies [8397eb4]
- Updated dependencies [ab0d8c2]
- Updated dependencies [23de966]
- Updated dependencies [3b66823]
- Updated dependencies [d28199f]
- Updated dependencies [fca0257]
- Updated dependencies [b68265e]
- Updated dependencies [a5df33a]
- Updated dependencies [e700b61]
- Updated dependencies [2882ee9]
- Updated dependencies [1d542d2]
- Updated dependencies [6d14672]
- Updated dependencies [cca5130]
- Updated dependencies [b623a30]
- Updated dependencies [3d4986c]
- Updated dependencies [062843d]
- Updated dependencies [fd4c5e3]
  - @opengeni/config@6.48.0
  - @opengeni/contracts@6.48.0
  - @opengeni/observability@6.48.0
  - @opengeni/runtime@6.48.0
  - @opengeni/db@6.48.0
  - @opengeni/events@6.48.0
  - @opengeni/network@6.48.0
  - @opengeni/vaults@6.48.0
  - @opengeni/documents@6.48.0
  - @opengeni/codex@6.48.0
  - @opengeni/storage@6.48.0
  - @opengeni/capabilities@6.48.0
  - @opengeni/tool-gateway@6.48.0
  - @opengeni/xai-subscription@6.48.0

## 6.47.0

### Patch Changes

- bb9580e: Spending notices open where the credits went.

  - "Spending is higher than usual", "Credits are running low" and "General credits are used up" now open the organization's usage view, not billing. Their inbox action reads "See usage", with Manage billing as a quiet second action, and their emails list "See usage" before "Manage billing". Notices about payments and top-ups still open billing.
  - The usage view (`?section=insights&view=credits`) shows credits per day for 14 days against a usual day (the median of earlier days). A spike's link carries the instant it was noticed, so the view states the hour before it in the notice's own figure and lists that hour's top chats, people, models or agents, with links to the chats. Images, video, voice and search count in the figures and are named as an amount. Other people's private chats stay amounts only.
  - Billing's Usage row opens the same view.
  - New `GET /v1/billing/credit-spend` (billing:read): credits spent per UTC day, up to 31 days, and optionally in one hour, counted like the notices count them. `@opengeni/sdk` adds `getBillingCreditDailySpend`; `@opengeni/contracts` adds `BillingCreditDailySpend` and `BillingCreditDailySpendQuery` (at `@opengeni/contracts/billing-credit-spend`), and `billingCreditUsagePath` and `isBillingCreditUsageKind`. `@opengeni/react` adds `billingInboxUsagePath`. The notice's public `action` (label "Manage billing") is unchanged.

- Updated dependencies [13920cb]
- Updated dependencies [bb9580e]
  - @opengeni/db@6.47.0
  - @opengeni/contracts@6.47.0
  - @opengeni/documents@6.47.0
  - @opengeni/events@6.47.0
  - @opengeni/capabilities@6.47.0
  - @opengeni/codex@6.47.0
  - @opengeni/config@6.47.0
  - @opengeni/observability@6.47.0
  - @opengeni/runtime@6.47.0
  - @opengeni/storage@6.47.0
  - @opengeni/tool-gateway@6.47.0
  - @opengeni/vaults@6.47.0
  - @opengeni/network@6.47.0
  - @opengeni/xai-subscription@6.47.0

## 6.46.1

### Patch Changes

- cbfb8a7: Creating a private (Only me) or Site chat no longer makes an organization's other requests wait. Creating one, and the per-minute credit alert check, held the organization's membership lock exclusively, so each one queued every other chat creation and every authenticated request from the organization's product users behind it. They now hold it shared, like every other reader of membership; suspending, offboarding, role changes and the Only me setting still hold it exclusively, so every check stays ordered against them. Migration 1874 moves the two database steps of a create that take the same lock (the private-create capability check and the Site conversation trigger) to shared as well, so a create never asks to upgrade it. A chat created by a product's end user still reauthorizes that user under the lock held exclusively, so such a create takes it exclusively up front, before any workspace or chat lock, instead of holding it shared and upgrading (two such creates would otherwise deadlock). Database transaction and savepoint spans now also summarize the statements they ran (count, summed time, the slowest statement's shape and time, and the wait before the first statement), so a slow request still shows where its database time went after its span budget is spent.
- Updated dependencies [a33cfa9]
- Updated dependencies [cbfb8a7]
- Updated dependencies [60be8ac]
  - @opengeni/contracts@6.46.1
  - @opengeni/db@6.46.1
  - @opengeni/observability@6.46.1
  - @opengeni/capabilities@6.46.1
  - @opengeni/codex@6.46.1
  - @opengeni/config@6.46.1
  - @opengeni/documents@6.46.1
  - @opengeni/events@6.46.1
  - @opengeni/runtime@6.46.1
  - @opengeni/storage@6.46.1
  - @opengeni/tool-gateway@6.46.1
  - @opengeni/vaults@6.46.1
  - @opengeni/network@6.46.1
  - @opengeni/xai-subscription@6.46.1

## 6.46.0

### Minor Changes

- 3b5a4e9: Documents and presentations download as DOCX and PPTX. The artifact materializer now exports every editable artifact type: documents through the DOCX codec and presentations through the PPTX writer, each re-imported and compared with the source before the file is kept (for presentations, every element's kind, position, turn, text and chart numbers, in paint order). Presentation images export as placeholder frames, since media bytes live outside the snapshot. A deck the PPTX writer would silently change (a table or chart turned or mirrored by its group, a chart with no series, a pie with several series, a bubble without a positive size, or a scatter or bubble chart whose series have their own X values) fails to export instead. Document and presentation export jobs, whose sources carry no CRDT versions, are now claimed and checked against the kernel's per-type versions (an additive `modalityVersions` in the materializer identity; older kernels still serve spreadsheets only). A claimed job a worker can't read is left for another worker instead of failing the rest of its batch. Materializer children keep the JIT on under their address-space limit, so large exports no longer run in the interpreter.

  Editable artifact results and artifact catalog items gain an optional `exportFormats` list: the formats a download of that artifact can produce on this deployment. It is empty when the deployment has no materializer or the artifact is archived, and absent from older servers. The editor view and the mobile artifact menu offer Download only when the server lists the artifact's format.

- aa863a7: Documents and presentations also download as PDF where the deployment converts them. The materializer makes and verifies the DOCX or PPTX as before; a control worker then converts that exact file to PDF with the LibreOffice already in the worker image, one conversion at a time, in a fresh directory and profile, with no macros or network, kernel resource limits and a wall timeout. A failed source, a file that references anything outside its package, and a conversion that fails, runs too long or grows too large fail the export at once; only infrastructure errors retry, a bounded number of times. `pdf` appears in `exportFormats` only where `OPENGENI_ARTIFACT_PDF_CONVERSION_DEPLOYED` is set (Helm sets it with the materializer and workers), so older servers and deployments without the step are unchanged.

  `exportEditableArtifact` accepts `format: "pdf"` (with a seven-minute default deadline, `EDITABLE_ARTIFACT_PDF_EXPORT_DEADLINE_MS`). `EditableArtifactView` accepts `exportArtifact(opened, format, signal)`; with it, Download in a document or presentation opens a small menu with the Office format and PDF whenever the server lists PDF, and stays one click otherwise. `downloadArtifact` keeps working and offers only the Office format. The worker image now runs `tini` as PID 1, so exited LibreOffice helper processes are reaped.

- b88d6a7: A denied organization (its own promotion decision is `denied` while enforcement is on) runs no agent work: API turn admission, worker turn claims, scheduled and event-triggered runs, goal continuations, meeting summaries, direct model calls (`chat/completions`, `embeddings`) and live voice refuse it with the non-retryable code `account_denied` (403 over HTTP). Scheduled runs are recorded as skipped and keep the schedule's status. Nothing is revoked, so reversing the decision restores everything. Held and eligible organizations are unaffected. New `isAccountDenied`, `ACCOUNT_DENIED_CODE` and `ACCOUNT_DENIED_MESSAGE` exports in `@opengeni/db`.

### Patch Changes

- 86538af: A turn reaches the model sooner. When a turn is claimed, the provider catalog's database reads now run together on their one connection instead of one after another, start alongside the capability settings instead of after them, and run admission (usage limits, funding, allowance) starts as soon as the frozen policy and provider settings are read instead of after the session read. Every read and check is the same, and each failure still surfaces where it did before. `settingsWithModelProviderCredentials` accepts optional `preparedInputs`, used only when they were read with the same subscription and credential flags it derives.
- bff72c2: Operators can tell their own tool (MCP) server outages from customers'. The MCP lifecycle and tool-call metrics gain an `origin` label (`platform` or `customer`; servers a customer attached are `customer`), and a turn a customer's required tool server failed counts as `failure_origin="customer_tool_server"`, not as a platform failure. The critical `OpenGeniMcpStrictConnectFailed` alert and the MCP failure-ratio alerts now cover only servers Opengeni runs (series without the label still count), and the new warning `OpenGeniCustomerMcpStrictConnectFailed` tracks customers' servers. Existing metric names and labels, API and SDK shapes, and what customers see are unchanged.
- 12bfd00: An organization API key never gets a permission its creator doesn't hold. When an organization admin who isn't the owner, or an agent or personal key acting as such a person, creates an organization key or changes its access, each permission must be one they could give wherever the key reaches. A key for every workspace also reaches workspaces created later, so it gets only what they can give in any workspace: `secrets:read` and `members:manage` need selected workspaces where they hold them, and a chat agent's token, which works in one workspace, can't mint keys for every workspace. Organization powers count only when held in their own organization grant; an agent token's `api_keys:manage` and `usage_allowances:manage` came from a workspace, so they give no key those powers. An agent or personal key acting as such a person stays within its access setting. The 403 names what was withheld and what to do. Renaming or narrowing a key still works, existing keys keep their access, and anything holding the owner's literal `account:admin` (the owner signed in, and agents given the owner's administration) and organization keys are unchanged; the owner's personal key or connected agent without it stays within its own access setting. Starting a chat, changing its tool policy, or creating a schedule with agent permissions that include organization powers (`account:read`, `account:admin`, `workspace:create`, `billing:read`, `billing:manage`) now needs the caller to hold each in their own organization grant (or `account:admin`); a Workspace admin role no longer covers them, since the agent's token carries them to organization routes. A change checked against a stale read of the key's access, or after its service account became an admin, is refused with 409. The Create API key form shows what an admin can't give, and Full member access leaves it out. Recorded as a security exception in docs/design/api-compatibility-policy.md#exception-log.
- 140d90c: When a model provider reports exhausted API credits, the chat now waits on the existing provider-capacity path, tells its owner once, and keeps incoming work queued until credits return or the model changes.
- 8ba3032: Self-hosting fixes from running Claude on Amazon Bedrock on EKS.

  - When `OPENGENI_OPENAI_ALLOWED_MODELS` names any `bedrock/` model, Bedrock discovery no longer adds every model and inference profile in the region: it offers only the allowed and default models (and `OPENGENI_BEDROCK_MODELS`). Without a `bedrock/` entry, discovery behaves as before.
  - The "Use Opengeni credits" switch only applies where credits are billed (Stripe billing or managed usage limits). Deployments without credit billing no longer refuse the deployment's own models, images or video when it is off, and the model access settings hide the switch. `WorkspaceModelAccessPolicy` gains an optional `creditBilling` field.
  - Bedrock calls a person started are signed with the per-person attribution role, including chat titles, compaction without a resolved model and API model calls (including agent calls). Service, API-key and scheduled work with no person keeps the pod role.
  - Managed sign-in reads `sslmode=require` and `prefer` like libpq and the other database pools (encrypt without verifying the CA), so RDS no longer fails Google sign-in with a self-signed certificate error. `verify-ca` and `verify-full` still verify.
  - The Helm chart's API NetworkPolicy admits the release's worker pods, which call the API's built-in tool server on every turn. The platform NetworkPolicies select `worker-control`/`worker-turns` pods for NATS and Temporal and let Temporal's own services reach the frontend.
  - Packaged release and canary charts set `config.OPENGENI_DEPLOYMENT_REVISION` to their source commit, so the web bundle no longer reloads once per tab after a deploy. Generated deployment plans install every new release first without the application, so the first `--wait` no longer waits on pods that need the post-install migration; they do so only when a successful `helm list` shows no release, so a failed lookup stops the plan instead of draining a live install.
  - The OpenSandbox chart preparation verifies the assembled chart's file contents instead of tar/gzip bytes, so it reproduces on any machine.

- a4cfed2: Two self-hosted fixes.

  - A `helm upgrade` that would delete the release's running in-cluster Postgres, Temporal, NATS, Garage or MinIO (for example because the profile values file used at install was left out) now fails with the workloads it would delete. `upgradeGuard.allowRemoval` removes one on purpose. Fresh installs and offline renders (`helm template`, Argo CD) are unchanged.
  - Installs with local access (`OPENGENI_PRODUCT_ACCESS_MODE=local`, the chart default) can start Only me chats. Hosted and managed access are unchanged.

- df619e3: A turn no longer fails when its workspace machine's agent is replaced while the turn's setup runs. After a compute box is restarted because its agent stopped answering, the restart ends the old connection's record and no command is sent to it any more: the next command waits for the box's new agent, and a command sent while that recovery is still under way waits for it or for an agent that answers a ping. Before restarting such a box, the worker asks the control service once, with a time limit, to wake it; when compute-control supports moving a box (ADR 38) and another host has room, this moves a box asleep on a full host there. A box whose agent hangs while it is running is restarted after a short answer window. The restart call itself is never retried. A command stopped while it is still being admitted, or while its start is in flight to an agent that is then replaced, is never started afterwards, on compute and Connected Machines alike; Stop also ends its wait for a recovery at once. A command whose admission fails before its start was sent anywhere (for example it timed out waiting for the restarted box's agent) now says it was never sent, so a never-started setup script can be retried safely. If the agent is replaced while setup only checks whether the Sandbox Environment is already set up (or stages its script), the same turn retries setup. The setup script itself is still never run twice after its command was sent, now also when no shared setup coordinator is in use; a script command the machine provably never received or could not start is replayed after a restart, on compute and Modal alike. `runOwnedSandboxSetup` and `SandboxLifecycleHookContext` gain an optional `runRigSetupScript` wrapper around that one command; `UnresponsiveComputeMachine` gains an optional `wakeAgent`; `ComputeAgentPlane` gains an optional `releaseConnection`.
- Updated dependencies [6e8b232]
- Updated dependencies [fe2f816]
- Updated dependencies [9b610ba]
- Updated dependencies [3b5a4e9]
- Updated dependencies [aa863a7]
- Updated dependencies [0d7ccc9]
- Updated dependencies [86538af]
- Updated dependencies [d303f4a]
- Updated dependencies [afc0654]
- Updated dependencies [e512907]
- Updated dependencies [a7bab35]
- Updated dependencies [e512907]
- Updated dependencies [ee74e44]
- Updated dependencies [bff72c2]
- Updated dependencies [b88d6a7]
- Updated dependencies [6bd83aa]
- Updated dependencies [de1f115]
- Updated dependencies [9c959f6]
- Updated dependencies [fef25c2]
- Updated dependencies [7b4cc45]
- Updated dependencies [d3122ae]
- Updated dependencies [239e9ea]
- Updated dependencies [b88d6a7]
- Updated dependencies [163a701]
- Updated dependencies [738ece6]
- Updated dependencies [6429a6e]
- Updated dependencies [d8ffc27]
- Updated dependencies [06336cd]
- Updated dependencies [03f8484]
- Updated dependencies [8e9173a]
- Updated dependencies [de638bb]
- Updated dependencies [b4865b5]
- Updated dependencies [1ebd49e]
- Updated dependencies [0e6be14]
- Updated dependencies [ab466be]
- Updated dependencies [b47ff02]
- Updated dependencies [9265b7c]
- Updated dependencies [12bfd00]
- Updated dependencies [bf249dd]
- Updated dependencies [641c896]
- Updated dependencies [8c7904f]
- Updated dependencies [8493e60]
- Updated dependencies [8f56247]
- Updated dependencies [92a123a]
- Updated dependencies [133c183]
- Updated dependencies [92118df]
- Updated dependencies [61ee612]
- Updated dependencies [fe60567]
- Updated dependencies [140d90c]
- Updated dependencies [8d971d0]
- Updated dependencies [1cb7489]
- Updated dependencies [0d50654]
- Updated dependencies [d6727ef]
- Updated dependencies [8ba3032]
- Updated dependencies [a4cfed2]
- Updated dependencies [ff2aa51]
- Updated dependencies [1091e7b]
- Updated dependencies [df619e3]
- Updated dependencies [fdbcdb4]
- Updated dependencies [11788d3]
- Updated dependencies [2f3e3c3]
- Updated dependencies [e18c080]
- Updated dependencies [0d5ea1f]
- Updated dependencies [94bba5b]
- Updated dependencies [9b610ba]
- Updated dependencies [9c77979]
  - @opengeni/contracts@6.46.0
  - @opengeni/db@6.46.0
  - @opengeni/runtime@6.46.0
  - @opengeni/config@6.46.0
  - @opengeni/events@6.46.0
  - @opengeni/observability@6.46.0
  - @opengeni/capabilities@6.46.0
  - @opengeni/codex@6.46.0
  - @opengeni/documents@6.46.0
  - @opengeni/storage@6.46.0
  - @opengeni/tool-gateway@6.46.0
  - @opengeni/vaults@6.46.0
  - @opengeni/network@6.46.0
  - @opengeni/xai-subscription@6.46.0

## 6.45.1

### Patch Changes

- a4005ea: Turns in Rig sessions with a ready Modal image start faster. Choosing that image needs the Modal workspace behind the configured credential, which every such turn looked up again with a new Modal client before its session settings could load. Each worker and API process now looks it up once per credential and environment, within 3 seconds, and remembers a failed or timed-out lookup for 30 seconds (turns then use the plain image and setup, as before), as the compute backend already does. Snapshot deletion, adoption and lease checks still ask Modal every time.
- Updated dependencies [a4005ea]
- Updated dependencies [56810e5]
- Updated dependencies [33058b9]
  - @opengeni/runtime@6.45.1
  - @opengeni/contracts@6.45.1
  - @opengeni/config@6.45.1
  - @opengeni/capabilities@6.45.1
  - @opengeni/codex@6.45.1
  - @opengeni/db@6.45.1
  - @opengeni/documents@6.45.1
  - @opengeni/events@6.45.1
  - @opengeni/observability@6.45.1
  - @opengeni/storage@6.45.1
  - @opengeni/tool-gateway@6.45.1
  - @opengeni/vaults@6.45.1
  - @opengeni/network@6.45.1
  - @opengeni/xai-subscription@6.45.1

## 6.45.0

### Patch Changes

- 19ffd5f: Models that use the deployment's own identity, Amazon Bedrock (AWS IAM) and Azure OpenAI with an AD token, workload identity or managed identity, are now ready and selectable in the workspace model catalog and the model picker. Before, nothing ever marked their credential ready, so the catalog reported `credential_not_ready` and the composer showed "Connect a model". The credential is still acquired for each request, so a broken identity fails the turn with the provider's error instead of hiding the models.

  A deployment whose only models are on Amazon Bedrock can now run turns: the worker no longer needs an `OPENAI_API_KEY` to set up a Bedrock model, and the Bedrock provider's SDK client never sends a credential of its own. When Opengeni cannot get AWS credentials, the turn fails with "Amazon Bedrock could not get AWS credentials for this deployment (<AWS error name>)" instead of the AWS SDK's raw message; the full error stays in the logs.

  `@opengeni/core` and `@opengeni/api-router` no longer export `ModelCredentialReadinessObservation`, and `MODEL_CREDENTIAL_READINESS_OBSERVATION_MAX_AGE_MS` is renamed `MODEL_AVAILABILITY_OBSERVATION_MAX_AGE_MS`. The workspace model selection input drops `credentialReadinessObservations` (nothing supplied it) and renames `credentialReadinessMaxAgeMs` to `observationMaxAgeMs`, which governs provider-health observations. These are server-internal; the public API and SDK are unchanged.

- 1809c7c: A model server on the same computer works with locally run Opengeni without other setup. The single-machine and local Kubernetes profiles accept `http` and private, LAN and localhost OpenAI-compatible model endpoints, through the new `OPENGENI_MODEL_ENDPOINTS_ALLOW_PRIVATE_NETWORK_TARGETS`, which covers model endpoints only (other integrations keep their own setting) and keeps link-local and cloud metadata addresses refused. When Opengeni runs in a container, a loopback model URL (`localhost`, `127.0.0.1`, `::1`) is tried in the container first and, when nothing answers there, dialed at the computer it runs on, keeping its URL and `Host` header: at `OPENGENI_MODEL_ENDPOINTS_LOCALHOST_ADDRESS` (a hostname or IP; the single-machine profile sets the node's IP), or at `host.docker.internal` (Podman: `host.containers.internal`) where it resolves. Opengeni's own ports go straight to the computer, so a model server on 8000 is not shadowed by the API. A model server inside the container or sharing its network keeps working as before. If nothing answers on the computer either, connecting says to check the server runs and listens on more than the computer's own localhost. `@opengeni/network` adds `modelEndpointFetch`, `modelEndpointPrivateNetworkAllowed`, `modelEndpointLocalhostReroute` and `LocalhostRerouteUnreachableError`. Hosted deployments are unchanged and stay public-HTTPS-only.
- 46ff2f1: The **PR reviewer** template lays its review summary out in short, spaced parts instead of a block of prose: a verdict heading with the counts that are above zero, at most two sentences on the change, a **Before merge** checklist of what only a person can do, a table of open findings, and a collapsed **What I checked** block. A clean diff that waits on a person now reads "Needs a decision" rather than "Changes needed" with zero findings. Agents already created from the template keep their instructions.
- Updated dependencies [e98213e]
- Updated dependencies [d0a2a24]
- Updated dependencies [d57265a]
- Updated dependencies [9995fdc]
- Updated dependencies [b507368]
- Updated dependencies [19ffd5f]
- Updated dependencies [031606f]
- Updated dependencies [88756d7]
- Updated dependencies [1aa2a72]
- Updated dependencies [1809c7c]
- Updated dependencies [f62bc67]
- Updated dependencies [465f69d]
- Updated dependencies [462f8fb]
- Updated dependencies [37cfd0b]
  - @opengeni/config@6.45.0
  - @opengeni/runtime@6.45.0
  - @opengeni/db@6.45.0
  - @opengeni/network@6.45.0
  - @opengeni/contracts@6.45.0
  - @opengeni/documents@6.45.0
  - @opengeni/storage@6.45.0
  - @opengeni/events@6.45.0
  - @opengeni/capabilities@6.45.0
  - @opengeni/codex@6.45.0
  - @opengeni/xai-subscription@6.45.0
  - @opengeni/observability@6.45.0
  - @opengeni/tool-gateway@6.45.0
  - @opengeni/vaults@6.45.0

## 6.44.0

### Minor Changes

- b2df3ed: OpenAI-compatible model endpoints can be connected without an API key, for servers such as Ollama, LM Studio, vLLM and llama.cpp that need none: `apiKey` is optional on `createOrganizationCompatibleEndpoint`, a workspace endpoint accepts an empty key, and such an endpoint's setup check, model listing reads and model calls carry no `Authorization` header. A key can be added later, or removed with an empty key, through `replaceOrganizationCompatibleEndpointKey`. Deployments that allow private network targets (`OPENGENI_INTEGRATIONS_ALLOW_PRIVATE_NETWORK_TARGETS`, usually self-hosted) also accept `http` and private, LAN and localhost base URLs, through the same DNS-pinned transport (new `requireHttpsUnlessPrivateNetworkAllowed` option and `allowsPrivateNetworkTargets` in `@opengeni/network`). Hosted deployments stay public-HTTPS-only and now explain that Opengeni's servers call the URL, so `localhost` and private addresses mean Opengeni's network, not the person's. The server decides which addresses it accepts (`compatibleModelBaseUrlRefusal` in `@opengeni/core`); `CompatibleModelBaseUrl` checks only the URL's shape.

### Patch Changes

- 65a7088: API refusals that used to be logged and counted as `rejectionReason=unclassified` now name the rule that refused them, without changing any response a client receives. Workspace-access refusals carry a typed reason (`workspace_grant_missing`, `organization_key_workspace_out_of_scope`, `external_workspace_grant_missing` and others), a non-member archiving or pinning a session reads `workspace_membership_required`, and routes that rethrow a domain refusal as an `HTTPException` pass it as `cause` so the domain error names the reason. Bodies without a reason fall back to the error the route threw, its class name for a 4xx, a status that explains itself (405, 413, 415, 429), and only then `unclassified`. The `HTTP request completed` log line for a refusal also carries `rejectionTargetKey` and `rejectionWorkspaceKey`, one-way keys of the request path and workspace, so a bulk script can be told from a retry loop; `bun run scripts/rejection-target-key.ts` computes them for a known target.

  Archiving and restoring a chat now needs only session control. A workspace or organization API key with `sessions:control` can archive and unarchive any chat in its workspace, as it can already message, pause or cancel one; before, archive also required a workspace membership, so service keys were always refused with 403 and service-only workspaces could not archive anything before the idle archive. A Personal workspace still takes its owner's verified proof, and pins and read state keep their membership check.

- c17019a: Removed unused code and dependencies. `@opengeni/core` no longer depends on `@modelcontextprotocol/sdk`, which it never imported, and the repository drops the unused `streamdown` and `@pierre/trees` packages: 116 fewer packages in the lockfile (including mermaid, cytoscape and d3) and about 150 MB less on install. The web server's `/demo-api` proxy, which only served the React demo that the web image no longer ships, is gone with its Helm values `web.demoApiBaseUrl` and `web.demoApiCredentialsSecret`; `/demo-api` now answers 404 to GET and HEAD (and 405 to other methods, like every console path), and the chart ignores those values if set. If you created a Secret for `web.demoApiCredentialsSecret`, it is no longer mounted: delete it and revoke the key it held. The React demo's own dev server still provides `/demo-api` locally. Agent bakes also remove standalone helper binaries left in the bake directory by older bakes.

  The meeting word aligner no longer competes with the control worker's own work: it uses every CPU the worker may use but one (3 of the chart's 4), and it and speaker detection run at a lower CPU priority, so workflow tasks and heartbeats get the CPU first. The chart's control worker memory limit rises from 1Gi to 2Gi (requests unchanged, in both the default and small profiles), since the loaded aligner peaks near 900 MiB beside the worker's own ~640 MiB.

- 67df924: Long meetings finish transcribing. A meeting track whose speakers don't come from the model is now sent in pieces of at most 20 minutes, cut in the middle of a pause near each limit, so a two-hour microphone track is no longer one request near the model's two-hour maximum. Speech provider requests (meetings and voice input) pass Bun's `timeout: false`, so Bun's own five-minute idle timeout no longer cuts a slow answer off and reports it as a network failure; the request's own timeout decides and reports `timeout`. A piece that still times out after its provider's retries fails the version as `provider_timeout` at once instead of being retried by the job for hours.
- 0a255a8: Event triggers read as what happened instead of raw event types: "Meeting transcript ready" for `recording.transcript.ready`, "Pull request opened", "Email received", "Device key expired". The automation event picker, its picked events, automation rows and summaries, a chat's "waiting on" words, template and agent trigger hints, and an event source's event and delivery logs all use the names, and the picker finds events by their names, so searching "meeting" finds the transcript. The raw type stays on hover and in an event's details, and the picker shows it beside each name where a source has no names (MCP, hand-written webhooks). A chat's wait quotes the names ("Waiting for “Check finished” from GitHub"), acronyms keep their case mid-sentence, `recording.*` reads "Every meeting event", and This workspace's event summaries open with the same names ("Meeting transcript ready: Weekly sync"). Names come per source, so a hand-written webhook's `push` doesn't read as GitHub's; types no source names read as their words ("deployment_status.created" is "Deployment status created").

  `@opengeni/contracts/event-triggers` exports `EVENT_TYPE_NAMES`, `eventTypeName`, `eventTypePrefixName`, `eventTypeFamily` and `humanizeEventType`. `eventTypeLabel`, `eventTypesLabel` and `deliveryTitle` take an optional source, and `InboundEventRow` and `EventDeliveryRow` an optional `source` prop, whose kind picks the names. `eventTypesLabel` takes `{ quoted }`. `automationEventsPatch` gives the change a new event list makes, and `AutomationForm` takes `startsBlank`: in a blank new automation, picking the first event replaces the default schedule nobody touched, so "when a transcript is ready" doesn't also run every weekday, and removing it brings the schedule back; saved, duplicated and template automations keep theirs. An automation with events that keeps failing says when it runs again: at its next event, or its next scheduled time or event.

  This workspace's event source is described as chats, meetings, apps and usage, its meeting events say "meeting", and the picker offers a typed type for This workspace or Gmail, which send only what they list, only as a wildcard that covers a listed type. The event-triggers skill now says it covers events in this workspace (meetings, chats).

  An event source no longer shows "active" while every automation on it is blocked by a problem with the source (needs reconnecting, not answering, permission missing): reads, updates and agent tools show it blocked with that reason, and mark it `triggersBlocked: true` (a new optional field on `EventSource`), so pickers and templates still offer it, since fixing the source brings its automations back ("Send test event" stays hidden until it is active again). While an app isn't answering, its blocked source is checked less often the longer that lasts (up to 6 hours apart) instead of every 15 minutes forever; a block a person fixes, such as reconnecting, is still checked every 15 minutes, and saving the automation checks at once. This workspace's event summaries now open with the same plain names; an automation condition on `summary` that matched the older words ("Transcript ready") would need the new ones (none exist on staging or production).

  `event_sources_list` and `event_source_get` give an agent each shared payload field description once instead of repeating it on every event type, so This workspace's event types go from 18,594 to 9,411 characters with nothing lost.

- e2ede0b: The meeting's owner, or whoever asked for the transcript in progress, can transcribe it again with another model, for example a faster one. The version in progress fails as "superseded" (a `recording.transcript.failed` event with that code), its worker stops within seconds, aborting its provider requests and word alignment, and it can no longer save or be charged. Other members still get `transcript_pending`, as does a replace once the version is being charged and saved (marked in the new `finishing_at` column, migration 1705), so a charged transcript is always kept. When nobody chose a meeting model and the deployment's default can't run, a usable model that times its own words now comes before a text-only one such as a ChatGPT subscription when both are paid the same way (by the deployment, or by the workspace), so nobody moves onto credits; a workspace with both a ChatGPT subscription and its own ElevenLabs key now uses the key, billed by ElevenLabs. Opengeni places a text-only model's words on the worker's CPU, at about half the audio's length.
- 7b12b21: Retire thirteen runtime settings whose feature is fully rolled out or whose code is gone. Default behaviour does not change. A deployment that still sets one keeps booting: the value is ignored and a one-time warning asks the operator to remove it.

  - Always on now: `OPENGENI_AGENT_OP_STREAM_ENABLED` (Connected Machine exec already required op-stream), `OPENGENI_VOICE_INPUT_RESUMABLE_ENABLED` (still offered only when object storage and ffmpeg are available), `OPENGENI_WORK_DISCOVERY_ENABLED`, `OPENGENI_WORK_CLAIM_MUTATIONS_ENABLED` and `OPENGENI_WORK_DISCOVERY_HUMAN_ADVISORIES_ENABLED`.
  - Former experiments, now always on: `OPENGENI_EXPERIMENT_SYSTEM_PROMPT_CACHE_SPLIT`, `OPENGENI_EXPERIMENT_CUT_POLLING` and `OPENGENI_EXPERIMENT_OUTPUT_COST` (the lean `exec_command` schema).
  - Read by nothing: `OPENGENI_WORK_DISCOVERY_AUTOMATIC_NUDGES_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_ENABLED`, `OPENGENI_SUBSCRIPTION_CORE_SHADOW_TIMEOUT_MS`, `OPENGENI_CODEX_FLEET_POLICY_SHADOW_ENABLED` and `OPENGENI_VOICE_INPUT_CODEX_EXPERIMENTAL`.

  The matching `Settings` fields are gone from `@opengeni/config`, and `createComputeAgentPlane` and `installComputeAgentPlane` in `@opengeni/core` no longer take `settings`.

- e2ede0b: Starting a voice conversation from the new-chat composer works again when a Your GitHub repository is selected. A realtime session create now accepts the person's connection-account picks instead of failing with "connectionAccounts failed schema validation". They are checked exactly as on a typed create, kept on the session, and used by the creator's first voice call before the chat's first turn, so the repository mounts with that person's GitHub identity. A pick that can no longer be used is left out with its connector, as on a follow-up turn, and never stops the call. A personal-resource attachment still needs a typed first turn.
- d76584c: "This workspace" automations start right after a meeting transcript, chat or app fact is written instead of waiting for the next 15-second read. Migration 1706 sends a commit-time hint (`opengeni_workspace_facts`) per workspace when recording events or activity facts are inserted; the API hears it on its existing session-list LISTEN connection, wakes that workspace's listening feeds and reads them at once. While the hints are heard, feeds read on a 5-minute safety timer instead of every 15 seconds; without a LISTEN connection they keep the 15-second timer. A claimed feed's next read is its lease's end, so a fact written while the feed is being read moves it earlier and the feed is read again at once; a failing feed keeps its retry wait. `SessionListChangeSource` gains an optional `subscribeWorkspaceFacts`.
- Updated dependencies [639ec54]
- Updated dependencies [32b770d]
- Updated dependencies [65a7088]
- Updated dependencies [eb6c41f]
- Updated dependencies [c0355db]
- Updated dependencies [14ae944]
- Updated dependencies [c033fa6]
- Updated dependencies [bf58405]
- Updated dependencies [b2df3ed]
- Updated dependencies [72cb5cf]
- Updated dependencies [16258de]
- Updated dependencies [da4e39d]
- Updated dependencies [939617c]
- Updated dependencies [e4ddb8a]
- Updated dependencies [0a255a8]
- Updated dependencies [e2ede0b]
- Updated dependencies [e54635a]
- Updated dependencies [7b12b21]
- Updated dependencies [8d995e6]
- Updated dependencies [8cefd06]
- Updated dependencies [09f96c5]
- Updated dependencies [5fb2505]
- Updated dependencies [ec3a005]
- Updated dependencies [93ab3bf]
- Updated dependencies [e2ede0b]
- Updated dependencies [d76584c]
- Updated dependencies [a390ce0]
  - @opengeni/contracts@6.44.0
  - @opengeni/runtime@6.44.0
  - @opengeni/db@6.44.0
  - @opengeni/observability@6.44.0
  - @opengeni/capabilities@6.44.0
  - @opengeni/network@6.44.0
  - @opengeni/config@6.44.0
  - @opengeni/xai-subscription@6.44.0
  - @opengeni/codex@6.44.0
  - @opengeni/documents@6.44.0
  - @opengeni/events@6.44.0
  - @opengeni/storage@6.44.0
  - @opengeni/tool-gateway@6.44.0
  - @opengeni/vaults@6.44.0

## 6.43.0

### Minor Changes

- 1450728: Embeddings. `POST /v1/workspaces/:workspaceId/embeddings` and `client.embed` take the OpenAI embeddings request (`model`, `input` as a string or up to 2,048 strings, optional `dimensions` and `encoding_format`, and a reporting-only `tenantLabel`) on an organization OpenAI model or Azure OpenAI embeddings deployment, and answer with the provider's response byte for byte, so vectors are never rounded or re-encoded. Organization custom models take `kind: "embedding"` (OpenAI and Azure OpenAI only), checked with an embeddings request and kept out of chat catalogs. Calls are admitted and settled like chat completions on the same model, with `tenantLabel` recorded on the usage; a chat model answers 400 `model_not_embedding`, provider rate limits answer 429 with the provider's `retry-after-ms` and `retry-after` passed on, provider refusals 400 and other failures 502. `text-embedding-3-large` and `text-embedding-3-small` get reviewed list rates.

### Patch Changes

- 240a57e: Artifact cards show what each artifact looks like. An app's card renders the page with its own scripts at a desktop width, scaled down, in an opaque-origin frame that can run scripts and load public scripts, styles, fonts and images, but can't call for data or reach workspace tools or credentials; a page that draws nothing keeps its type glyph instead of a blank tile, and a frame runs only while its card is near the viewport. Documents, spreadsheets and presentations show a picture of their first page, sheet or slide, from the new `GET /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/preview` (`client.getEditableArtifactPreview`). `@opengeni/sdk/site-preview` builds the app preview document.
- ed6678e: `GET /v1/workspaces/:workspaceId/models` now gives each model its `capabilities`: `input_modalities` and whether `structured_output` (JSON-schema response format) is accepted, so a client can check at startup what a model takes.
- b72bfbe: Ready-made apps now offer only Work summary: Issue tracker, Incident log, Feedback board and Decision log were removed (copies already added keep working, and saved links to their setup page open that copy or say the app is no longer offered). The Ready-made row's tiles fill the row when only one or two are offered.
- 9224269: Creating or editing a scheduled task no longer fails and undoes the saved task when Temporal is briefly unreachable (for example while its frontend restarts). The saved task stands, a durable reconciliation is queued, and the lifecycle pump installs the Temporal schedule as soon as Temporal answers again. Temporal errors that are not about reachability still undo the write as before, and every sync failure now carries a reason (`scheduler_unavailable`, `scheduler_error` or `storage_error`).
- Updated dependencies [3e4f98b]
- Updated dependencies [bc56bf0]
- Updated dependencies [73be2cb]
- Updated dependencies [240a57e]
- Updated dependencies [e4b5533]
- Updated dependencies [2d054b6]
- Updated dependencies [70c6343]
- Updated dependencies [f4898c1]
- Updated dependencies [8ba958c]
- Updated dependencies [982f99b]
- Updated dependencies [6111731]
- Updated dependencies [b9a1fd6]
- Updated dependencies [aae7447]
- Updated dependencies [5a33515]
- Updated dependencies [78df5ae]
- Updated dependencies [8765f03]
- Updated dependencies [3499020]
- Updated dependencies [1450728]
- Updated dependencies [214dec3]
- Updated dependencies [31d82e7]
- Updated dependencies [9224269]
- Updated dependencies [62bc6f0]
- Updated dependencies [3b59865]
- Updated dependencies [5932b7c]
- Updated dependencies [bbb0e01]
- Updated dependencies [047fd2a]
- Updated dependencies [8382613]
- Updated dependencies [6d8357d]
  - @opengeni/observability@6.43.0
  - @opengeni/contracts@6.43.0
  - @opengeni/db@6.43.0
  - @opengeni/codex@6.43.0
  - @opengeni/network@6.43.0
  - @opengeni/runtime@6.43.0
  - @opengeni/config@6.43.0
  - @opengeni/xai-subscription@6.43.0
  - @opengeni/tool-gateway@6.43.0
  - @opengeni/capabilities@6.43.0
  - @opengeni/documents@6.43.0
  - @opengeni/events@6.43.0
  - @opengeni/storage@6.43.0
  - @opengeni/vaults@6.43.0

## 6.42.1

### Patch Changes

- Updated dependencies [a28280a]
- Updated dependencies [7508c74]
- Updated dependencies [d13b53d]
- Updated dependencies [335184d]
  - @opengeni/db@6.42.1
  - @opengeni/documents@6.42.1
  - @opengeni/events@6.42.1
  - @opengeni/capabilities@6.42.1
  - @opengeni/codex@6.42.1
  - @opengeni/config@6.42.1
  - @opengeni/contracts@6.42.1
  - @opengeni/network@6.42.1
  - @opengeni/observability@6.42.1
  - @opengeni/runtime@6.42.1
  - @opengeni/storage@6.42.1
  - @opengeni/tool-gateway@6.42.1
  - @opengeni/vaults@6.42.1
  - @opengeni/xai-subscription@6.42.1

## 6.42.0

### Minor Changes

- cd461f0: Add versioned AI provider disclosure and consent for native app requests, with authenticated self-service API and SDK methods to review, grant and withdraw permission.
- ebca2a8: Add the self-service account deletion API, its SDK methods, and the managed membership and erasure lifecycle behind it.

### Patch Changes

- 82de8aa: Billing credit emails name the organization in the subject and body, label deployments other than production with their app host, and list the top workspaces by spend (last hour for unusual spending, last day for low or exhausted credits) with links to each shared workspace in organization Billing. Personal workspaces are grouped without names.
- c00db19: Faster reads for long-running chats, schedule lists and Insights calls. A chat's effective model after a settings change no longer reads every automated run a schedule made in it; listing schedules reads their target chats in one batch instead of once per schedule; and pricing a page of Insights calls looks up each call's ledger debits by source instead of scanning the account's ledger per row. Two indexes are added concurrently.
- e042760: The **PR reviewer** template posts one scannable review: a one-line verdict and short summary, each Critical and Bug finding as an inline comment on its lines with a concrete fix (a GitHub suggestion when it is small), nits left out or folded into a collapsed block, re-reviews that resolve fixed threads instead of repeating findings, and answers to questions in their own thread. Agents already created from the template keep their instructions.
- 3ace70b: Removing a repository from a chat with many sub-sessions answers quickly: the sub-sessions that hold the repository are changed a few at a time, and the rest get their removal record in batches. The Remove button in the confirmation works right away instead of waiting for the unsaved-changes check.

  The settings rail has a fixed, collapsed Advanced section at the end for everyone, holding the rarely used pages (Agent learning, API keys, Developer, Shared, Organization identity, Security & data). It replaces the personal More: pages someone had moved under More show at the top again unless they are now under Advanced. The sidebar layout option `settingsMore` is still accepted and returned for older clients, but ignored.

- Updated dependencies [81c930e]
- Updated dependencies [531532b]
- Updated dependencies [1b8fd9c]
- Updated dependencies [82de8aa]
- Updated dependencies [c79fae8]
- Updated dependencies [52c2fea]
- Updated dependencies [9d0896d]
- Updated dependencies [c00db19]
- Updated dependencies [2f8dd47]
- Updated dependencies [a55b31b]
- Updated dependencies [bf87544]
- Updated dependencies [dda9e3b]
- Updated dependencies [cd461f0]
- Updated dependencies [bf91461]
- Updated dependencies [f88a948]
- Updated dependencies [27ba8d2]
- Updated dependencies [42dc05c]
- Updated dependencies [826dcce]
- Updated dependencies [b731e71]
- Updated dependencies [3ace70b]
- Updated dependencies [b70dfb9]
- Updated dependencies [ae08e32]
- Updated dependencies [b7064b0]
- Updated dependencies [d8d2b46]
- Updated dependencies [024d5ee]
- Updated dependencies [962c6d7]
- Updated dependencies [ebca2a8]
- Updated dependencies [df9d061]
  - @opengeni/db@6.42.0
  - @opengeni/observability@6.42.0
  - @opengeni/runtime@6.42.0
  - @opengeni/config@6.42.0
  - @opengeni/contracts@6.42.0
  - @opengeni/documents@6.42.0
  - @opengeni/events@6.42.0
  - @opengeni/tool-gateway@6.42.0
  - @opengeni/storage@6.42.0
  - @opengeni/capabilities@6.42.0
  - @opengeni/codex@6.42.0
  - @opengeni/vaults@6.42.0
  - @opengeni/network@6.42.0
  - @opengeni/xai-subscription@6.42.0

## 6.41.0

### Patch Changes

- ca5b614: A workspace admin who can turn off someone else's Workspace schedule or agent trigger can now turn it back on. Before, pausing worked but resuming was refused as owner-only. Resuming changes nothing else, so it runs as its owner again; changing or running it still belongs to its owner.
- Updated dependencies [bbbeecf]
- Updated dependencies [dd6dd0b]
  - @opengeni/config@6.41.0
  - @opengeni/contracts@6.41.0
  - @opengeni/db@6.41.0
  - @opengeni/documents@6.41.0
  - @opengeni/runtime@6.41.0
  - @opengeni/storage@6.41.0
  - @opengeni/capabilities@6.41.0
  - @opengeni/codex@6.41.0
  - @opengeni/events@6.41.0
  - @opengeni/observability@6.41.0
  - @opengeni/tool-gateway@6.41.0
  - @opengeni/vaults@6.41.0
  - @opengeni/network@6.41.0
  - @opengeni/xai-subscription@6.41.0

## 6.40.0

### Patch Changes

- 2a4f625: The **PR reviewer** template labels each finding Critical, Bug or Nit with the concrete case that triggers it, posts only Critical and Bug findings, and comments on conventions only where the repo has written rules. It replaces the template's Blocker/Bug/Nit labels and review levels. Agents already created from the template keep their instructions.
- 8a8579a: Add `setSessionModelSettings` and its HTTP endpoint so integration servers can change future session model defaults without sending a message. An optional comparison protects against overwriting a concurrent change, and retrying with the same key does not apply the update twice.
- Updated dependencies [928df9f]
- Updated dependencies [8a8579a]
- Updated dependencies [2a4f625]
- Updated dependencies [2a4f625]
  - @opengeni/runtime@6.40.0
  - @opengeni/contracts@6.40.0
  - @opengeni/db@6.40.0
  - @opengeni/capabilities@6.40.0
  - @opengeni/codex@6.40.0
  - @opengeni/config@6.40.0
  - @opengeni/documents@6.40.0
  - @opengeni/events@6.40.0
  - @opengeni/observability@6.40.0
  - @opengeni/storage@6.40.0
  - @opengeni/tool-gateway@6.40.0
  - @opengeni/vaults@6.40.0
  - @opengeni/network@6.40.0
  - @opengeni/xai-subscription@6.40.0

## 6.39.0

### Patch Changes

- fb71d94: Onboarding asks one question with two answers: **Software engineer** ends on a new Get started page with guided setups (review pull requests, triage Linear issues, weekly PostHog report), and **Not an engineer** turns on the simplified interface, which the account menu can switch back. Adding agents to your own product is a small link. The rail keeps Agents and a new Apps entry up front and groups Get started, Capabilities, Automations, Knowledge, Artifacts and Meetings under **Setup**; saved sidebar layouts still apply, and `apps` and `get_started` join the hideable entries. New ready-made agent: Product analyst.
- Updated dependencies [e4598af]
- Updated dependencies [e4598af]
- Updated dependencies [9012657]
- Updated dependencies [58b1b0e]
- Updated dependencies [1f28f11]
- Updated dependencies [fb71d94]
- Updated dependencies [b8a49e1]
  - @opengeni/contracts@6.39.0
  - @opengeni/runtime@6.39.0
  - @opengeni/capabilities@6.39.0
  - @opengeni/codex@6.39.0
  - @opengeni/config@6.39.0
  - @opengeni/db@6.39.0
  - @opengeni/documents@6.39.0
  - @opengeni/events@6.39.0
  - @opengeni/observability@6.39.0
  - @opengeni/storage@6.39.0
  - @opengeni/tool-gateway@6.39.0
  - @opengeni/vaults@6.39.0
  - @opengeni/network@6.39.0
  - @opengeni/xai-subscription@6.39.0

## 6.38.0

### Patch Changes

- c05ba68: Automations that run an agent with Memory are no longer refused when they start. Microsoft Teams chats with an agent now get its Memory, as Slack and app chats do.
  An automation whose agent was deleted or is no longer shared now stops with a clear reason instead of retrying.
- b76dd79: A message is no longer refused when one of its connector accounts stopped working after the chat was opened (for example its sign-in expired). It is sent without that account: the connector keeps your other picks that still work, or runs without an account for that turn, and no other account is used in its place. The left-out account is recorded on the turn, logged, and an expired sign-in posts its reconnect notice in the chat, addressed to the person who sent the message (not the chat's owner in a shared chat) and posted once per break, so a dismissed notice stays dismissed while the account stays broken. The notice names the account only in a private chat or in its owner's own Personal workspace; anywhere else it names only the service. Work that continues the message narrows the same way, keeping your working picks rather than dropping the connector. An account id you can't see, or one that belongs to another connector, is still refused, and personal GitHub and social account picks stay strict because a repository or post can't be attached without that account. A chat left open re-reads its accounts when you return to it, and reconnect notices name the service (Atlassian, not "Mcp").

  In the composer, a picked account that stopped working stays picked and shows "Reconnect required" on the connector and on the account, with a Reconnect action for that account. Send stays enabled.

  If a server still refuses such a message, the chat re-reads its accounts and sends it again once on its own, leaving out a pick that stopped working only where the connector keeps another pick, with no failed message to resend. Only that resend is narrowed: your picks stay as you made them, so the account is used again once you reconnect it. It never adds, swaps or widens accounts: when no such resend exists, or the second send is refused too, the message shows as failed as before.

  "Reconnect required" on a connector in + → Connectors now stays until you reconnect it, including after a reload and on other devices. In a Personal workspace, a connector carried from another workspace used to disappear from the connector list once its account stopped working; the list now keeps it as not runnable, marked as needing reconnecting, so it is never a default tool and chats never run it with that account. A new chat or tool selection that still names it is accepted instead of being refused, and keeps it chosen, with your account picks for it, so the chat gets it back once you reconnect and uses only the accounts you picked. The Open PR button no longer has a glow, matching the other primary buttons.

- Updated dependencies [f1289fa]
- Updated dependencies [969cb9b]
- Updated dependencies [f9b646c]
- Updated dependencies [14d9e24]
- Updated dependencies [020a5df]
- Updated dependencies [3e41dc8]
- Updated dependencies [5b2cd0d]
- Updated dependencies [bd4550b]
- Updated dependencies [b193d0c]
- Updated dependencies [66afd96]
- Updated dependencies [279ae6e]
- Updated dependencies [bfe5398]
- Updated dependencies [b76dd79]
- Updated dependencies [47f4951]
- Updated dependencies [d1ecb10]
- Updated dependencies [b902e4e]
- Updated dependencies [262c8b2]
  - @opengeni/contracts@6.38.0
  - @opengeni/capabilities@6.38.0
  - @opengeni/runtime@6.38.0
  - @opengeni/db@6.38.0
  - @opengeni/config@6.38.0
  - @opengeni/codex@6.38.0
  - @opengeni/documents@6.38.0
  - @opengeni/events@6.38.0
  - @opengeni/observability@6.38.0
  - @opengeni/storage@6.38.0
  - @opengeni/tool-gateway@6.38.0
  - @opengeni/vaults@6.38.0
  - @opengeni/network@6.38.0
  - @opengeni/xai-subscription@6.38.0

## 6.37.3

### Patch Changes

- Updated dependencies [e93d6d4]
- Updated dependencies [556abe5]
- Updated dependencies [556abe5]
  - @opengeni/observability@6.37.3
  - @opengeni/runtime@6.37.3
  - @opengeni/contracts@6.37.3
  - @opengeni/db@6.37.3
  - @opengeni/tool-gateway@6.37.3
  - @opengeni/capabilities@6.37.3
  - @opengeni/codex@6.37.3
  - @opengeni/config@6.37.3
  - @opengeni/documents@6.37.3
  - @opengeni/events@6.37.3
  - @opengeni/storage@6.37.3
  - @opengeni/vaults@6.37.3
  - @opengeni/network@6.37.3
  - @opengeni/xai-subscription@6.37.3

## 6.37.2

### Patch Changes

- Updated dependencies [3fc742f]
- Updated dependencies [9b5daaa]
- Updated dependencies [c78d62c]
- Updated dependencies [8ee5e81]
  - @opengeni/runtime@6.37.2
  - @opengeni/contracts@6.37.2
  - @opengeni/db@6.37.2
  - @opengeni/capabilities@6.37.2
  - @opengeni/codex@6.37.2
  - @opengeni/config@6.37.2
  - @opengeni/documents@6.37.2
  - @opengeni/events@6.37.2
  - @opengeni/observability@6.37.2
  - @opengeni/storage@6.37.2
  - @opengeni/tool-gateway@6.37.2
  - @opengeni/vaults@6.37.2
  - @opengeni/network@6.37.2
  - @opengeni/xai-subscription@6.37.2

## 6.37.1

### Patch Changes

- ae9c227: Require Node.js 22.15 or later (`engines.node`) for the packages that load `@opengeni/storage`, which uses zlib's zstd streams; on older Node versions the import fails.
- e71502d: Require Node.js 22.19 or later (`engines.node`) for the packages that load `@opengeni/runtime`, whose `e2b` dependency requires it; installers that enforce engines refused them on 22.15.
- 17783d3: Skill preview and install can read GitHub with a deployment token, so they no longer share GitHub's anonymous 60 requests/hour limit. Set the optional `OPENGENI_SKILL_IMPORT_GITHUB_TOKEN` to a fine-grained token with public-repository read access only; reads with it still refuse any repository that isn't public, and an invalid token now says so. Generated runtime artifacts carry the setting when it is set. Thanks to @hadialjurdi7-dot.
- Updated dependencies [ae9c227]
- Updated dependencies [3595193]
- Updated dependencies [e71502d]
- Updated dependencies [ae9c227]
- Updated dependencies [e71502d]
- Updated dependencies [bc538e2]
- Updated dependencies [1d7c08a]
- Updated dependencies [17783d3]
- Updated dependencies [e71502d]
  - @opengeni/runtime@6.37.1
  - @opengeni/db@6.37.1
  - @opengeni/storage@6.37.1
  - @opengeni/documents@6.37.1
  - @opengeni/config@6.37.1
  - @opengeni/events@6.37.1
  - @opengeni/capabilities@6.37.1
  - @opengeni/codex@6.37.1
  - @opengeni/contracts@6.37.1
  - @opengeni/network@6.37.1
  - @opengeni/observability@6.37.1
  - @opengeni/tool-gateway@6.37.1
  - @opengeni/vaults@6.37.1
  - @opengeni/xai-subscription@6.37.1

## 6.37.0

### Patch Changes

- ee17f5d: The Agents page lists the ready-made agents not added yet under the workspace's own, each added in one click. The Artifacts page's Apps tab, and its empty state, offer ready-made apps the same way, opening the app once it's added (Capabilities' **Ready-made** tab now opens it too). Three new ready-made apps keep their own data: **Issue tracker**, **Incident log** and **Feedback board** (with votes), next to **Decision log**.

  An agent's GitHub trigger now covers every repository the GitHub connection reaches, or only the repositories you choose, and each run checks out the repository its event is about. Before, the one repository picked in **Add trigger** was only checked out, so the trigger fired for every repository; existing agent triggers now fire only for that repository. An agent's GitHub trigger saved with no repository, which already fired for every repository, now also checks out each event's repository (from the workspace's GitHub allowlist) in its new chat. A trigger that continues a chat keeps the chosen repositories open there. Other automations are unchanged.

  The pasted webhook secret steps are one component shared by Add a source, a source's page and Add trigger, and the Skills section on an agent's page has more room above **Add a Skill**.

  New apps take the Opengeni look by default (`/__opengeni/ui.css`), single-file apps included, unless the person's design, the workspace's design system or the product the app is about comes first; the ready-made apps use it too. `ui.css` now sizes text in `rem`, so the reader's browser text size applies, and uses 16px inputs on touch screens so phones don't zoom when a field is tapped.

- Updated dependencies [cc649c3]
- Updated dependencies [c778f4a]
- Updated dependencies [9eee30c]
- Updated dependencies [a2ad192]
- Updated dependencies [19fe301]
- Updated dependencies [36f5f96]
- Updated dependencies [cf218c3]
- Updated dependencies [ee17f5d]
- Updated dependencies [9f7efdb]
- Updated dependencies [20daa38]
- Updated dependencies [a0b9135]
  - @opengeni/db@6.37.0
  - @opengeni/contracts@6.37.0
  - @opengeni/runtime@6.37.0
  - @opengeni/capabilities@6.37.0
  - @opengeni/network@6.37.0
  - @opengeni/documents@6.37.0
  - @opengeni/events@6.37.0
  - @opengeni/codex@6.37.0
  - @opengeni/config@6.37.0
  - @opengeni/observability@6.37.0
  - @opengeni/storage@6.37.0
  - @opengeni/tool-gateway@6.37.0
  - @opengeni/vaults@6.37.0
  - @opengeni/xai-subscription@6.37.0

## 6.36.0

### Minor Changes

- f2c07c2: An agent's automation can now keep one chat (`reusable_session`) or post into an existing chat (`existing_session`), not only start a new chat each run. Its own chat is started with the agent; when the automation's agent changes, the chat is cleared so the next run starts a new one with the new agent, the task records the previous chat under `SCHEDULED_TASK_AGENT_CHAT_CHANGE_METADATA_KEY` with the audit event `scheduled_task.agent_chat_changed`, and the automation form says so. An existing chat must be bound to the same agent and usable by the owner; otherwise saving returns 422 "That chat isn't with this agent", and the form marks other chats "Not a chat with this agent". Agent access checks and event limits are unchanged.
- b1abd39: Ready-made content names the team it is for: `AgentTemplate` has an optional `team`, and new `AppTemplate` content (an app package with a name, a line and a team) is listed by `GET /v1/workspaces/:workspaceId/app-templates` (SDK `listAppTemplates`); add one with `installAppPackage` and its `package`. `GET /v1/workspaces/:workspaceId/skills/library` (SDK `listLibrarySkills`) lists every reviewed library skill to add, `enabled` once added.

  `ConnectionInstalled` lists what you have in the same rows as the catalog: logo, name and one status line ("Installed · Workspace"), two columns where there is room. `CapabilityCatalogRow` takes an optional `statusLine` that replaces the description and drops the glyph unless the row needs attention. `ConnectionInstalledItem.showStatus` is deprecated: the status line always shows. The `.og-connection-installed-status` and `.capability-search-section` classes are removed. Embedding products that style these rows see a visible change; the row buttons no longer carry an `aria-label`, so their visible text is their name. Catalog rows carry `data-row-status` for styling; `data-status` is on the row only when it shows no indicator.

- b1abd39: The sidebar is edited in place: drag rows to reorder (or drop an app from the Sessions list), **+** on a group adds an app, and row menus rename, set an icon, set how many apps a list shows, and remove. A project app's menu has **Add to sidebar**. Apps, links and groups take an optional `icon` from a curated set of lucide names (`SIDEBAR_ITEM_ICONS`); outside links without one show the site's icon through `GET /v1/workspaces/:workspaceId/sidebar-layout/link-icon` (`client.getSidebarLinkIcon`). The phone app shows item icons and site icons, and leaves out hidden built-in entries (Automations in the side menu; Artifacts, Meetings or Inbox in the tab bar). Layouts gain `options` (the `options` change): `sessionsShowApps`, `hiddenNavEntries` and `settingsMore`, set as the workspace default or per person; unset keeps today's behaviour. While a deploy rolls out, a write from an older API replica can drop saved `options`; set them again afterwards. Recent apps now count opens and the last 90 days of edits (read through a new index on app versions by author), and no longer come back empty: the read ran without the person's identity, so row-level security hid every open.

### Patch Changes

- f2c07c2: **Add an agent** now also offers three ready-made agents: **CVE scanner** (checks dependencies and container images for known vulnerabilities, fixes safe upgrades in one pull request for PR reviewer and reports the rest; suggested weekly and on new pull requests), **Incident responder** (investigates an alert or a Slack report, posts the likely cause and hands a fix to Bug fixer) and **Dependency updater** (one pull request of routine upgrades a week for PR reviewer). The Agents list no longer shows a Slack badge on every shared agent, since every shared agent is in Slack; only Only me agents are marked.
- 837e58f: Connecting a coding agent starts in the organization you last worked in, with everyday work selected (chats, files, knowledge, apps and their data, automations, and using secrets, GitHub and sandbox environments; it never manages people, keys, billing, connections, capabilities, machines or terminals, controls live screens, and never reads secret values), shown as Custom so every permission stays visible. The permission list has an Apps and artifacts group, and read only connections can query app data. App data a connected agent writes is recorded as that connected agent (`agent:connection:<id>`) instead of as the person; the records still belong to the person, and app change events for those writes now show writer `agent` instead of `user`.
- 53320fa: The **PR reviewer** template labels each finding Blocker, Bug or Nit and posts them at a review level set in its Instructions (`Review level: Bugs` by default; also `Blockers only` or `Everything`). At Bugs, nits come last in one collapsed section.
- 55539f1: Show where recordings spend time between Stop and the transcript. The SDK measures storage uploads and finalize, React measures transcript delivery and composer insertion, and the API and worker emit recording stage timings with a shared recording key. Transcript long polling reports its intentional wait separately from active API work.
- f2c07c2: The ready-made Triage agent suggests a Slack trigger (a new message in a channel), and Triage and Bug fixer start with what they can reach and hand off by name instead of asking for setup first. `scheduled_tasks_create` takes `agentConfig.agentName` (an agent's name or id), and the apps Skill tells agents to start work on new app records with an automation on app change events, not page code. Adding a GitHub event source without a GitHub connection offers Connect GitHub. The coding-agent setup guide shows how to add the Opengeni MCP server by hand when the `opengeni` npm package isn't available.
- f2c07c2: A workspace that its organization shares an Opengeni Slack bot with can now add Slack as an automation event source, and the bot's channel events reach that workspace's automations as well as the home workspace's. Delivery follows the live sharing setting: turning sharing off or leaving the workspace out stops new events there. Migration 1538 adds the one lookup each Slack callback makes for this; the shared workspaces' deliveries never delay Slack's acknowledgement. A workspace's Slack source whose bot is no longer shared with it reads as blocked with "The Slack bot isn't shared with this workspace anymore" until the bot is shared again.
- Updated dependencies [f2c07c2]
- Updated dependencies [8ace4d4]
- Updated dependencies [27832fd]
- Updated dependencies [23e52db]
- Updated dependencies [27832fd]
- Updated dependencies [bede91b]
- Updated dependencies [59235cb]
- Updated dependencies [b1abd39]
- Updated dependencies [9cfc4b7]
- Updated dependencies [837e58f]
- Updated dependencies [26b0190]
- Updated dependencies [e765d11]
- Updated dependencies [7b6eb1d]
- Updated dependencies [b419673]
- Updated dependencies [4e1a07f]
- Updated dependencies [23e52db]
- Updated dependencies [55539f1]
- Updated dependencies [66fc51d]
- Updated dependencies [db606a9]
- Updated dependencies [f2c07c2]
- Updated dependencies [27832fd]
- Updated dependencies [f2c07c2]
- Updated dependencies [53320fa]
- Updated dependencies [f2c07c2]
- Updated dependencies [b1abd39]
- Updated dependencies [837e58f]
- Updated dependencies [188cef1]
- Updated dependencies [267e190]
- Updated dependencies [b7b28cf]
- Updated dependencies [0b36a4b]
- Updated dependencies [684587a]
  - @opengeni/contracts@6.36.0
  - @opengeni/config@6.36.0
  - @opengeni/runtime@6.36.0
  - @opengeni/db@6.36.0
  - @opengeni/observability@6.36.0
  - @opengeni/capabilities@6.36.0
  - @opengeni/codex@6.36.0
  - @opengeni/documents@6.36.0
  - @opengeni/events@6.36.0
  - @opengeni/storage@6.36.0
  - @opengeni/tool-gateway@6.36.0
  - @opengeni/vaults@6.36.0
  - @opengeni/network@6.36.0
  - @opengeni/xai-subscription@6.36.0

## 6.35.0

### Minor Changes

- 7eda7f0: App data changes start automations and reach workspace webhooks: the `app.record.added`, `app.record.changed`, `app.record.removed` and `app.sql.changed` event types join the "This workspace" trigger source and the workspace webhook types, and `verifyWebhookEvent` accepts them. See docs/site-data.md.
- fa938cd: `npx opengeni connect` adds the Opengeni MCP server and a short `opengeni` skill to Claude Code, Codex, Cursor and VS Code with Copilot. The organization MCP server lists named tools for connected agents (`delegate`, `wait_for`, session, app, tool, Skill and Knowledge tools). `updateOrganizationMcpConnection` accepts `appDataAccess` and `defaultWorkspaceId`, and `access` is now optional.

### Patch Changes

- Updated dependencies [5fe41ba]
- Updated dependencies [7eda7f0]
- Updated dependencies [7eda7f0]
- Updated dependencies [fa938cd]
- Updated dependencies [74f4771]
- Updated dependencies [8bf1ec2]
- Updated dependencies [c36504f]
- Updated dependencies [227502b]
  - @opengeni/contracts@6.35.0
  - @opengeni/db@6.35.0
  - @opengeni/runtime@6.35.0
  - @opengeni/xai-subscription@6.35.0
  - @opengeni/capabilities@6.35.0
  - @opengeni/codex@6.35.0
  - @opengeni/config@6.35.0
  - @opengeni/documents@6.35.0
  - @opengeni/events@6.35.0
  - @opengeni/observability@6.35.0
  - @opengeni/storage@6.35.0
  - @opengeni/tool-gateway@6.35.0
  - @opengeni/vaults@6.35.0
  - @opengeni/network@6.35.0

## 6.34.0

### Patch Changes

- e292b4a: Add SuperOffice CRM to the catalog: SuperOffice's hosted MCP server, with its six update tools asking for approval by default. When a service refuses a connection's sign-in setup, the connect dialog now says why, for example that the service only accepts apps it has approved, instead of a generic failure; the API passes the provider's OAuth error in the error details, and a provider outage during registration is now a retryable `upstream_unavailable` error. A refused sign-in that returns a standard OAuth code with a plain meaning (`invalid_redirect_uri`, `unauthorized_client`, `unapproved_software_statement`, `invalid_scope`, `server_error`, `temporarily_unavailable`) now keeps that code as the attempt's `error.code` instead of `provider_denied`. Admins can remove a custom MCP server that never connected, through the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId` route and `deleteCustomMcpServer` on the SDK.
- Updated dependencies [393f876]
- Updated dependencies [71c05a3]
- Updated dependencies [9a84b63]
- Updated dependencies [17ae971]
- Updated dependencies [e292b4a]
- Updated dependencies [8f1d49b]
  - @opengeni/db@6.34.0
  - @opengeni/config@6.34.0
  - @opengeni/contracts@6.34.0
  - @opengeni/runtime@6.34.0
  - @opengeni/documents@6.34.0
  - @opengeni/events@6.34.0
  - @opengeni/storage@6.34.0
  - @opengeni/capabilities@6.34.0
  - @opengeni/codex@6.34.0
  - @opengeni/observability@6.34.0
  - @opengeni/tool-gateway@6.34.0
  - @opengeni/vaults@6.34.0
  - @opengeni/network@6.34.0
  - @opengeni/xai-subscription@6.34.0

## 6.33.0

### Patch Changes

- 3091618: New sessions find `list_models` and `privacy_facts` through tool search instead of carrying them in every model request, saving about 1.2 KB (roughly 240 tokens) per request whenever the turn has the search router. Each session records which tools its requests carry in `sessions.first_request_tools_revision` (migration 1513) once, before its first model request, so existing sessions keep exactly the tools they already send. `BuildAgentOptions.firstRequestToolsRevision` selects the behaviour; omitting it keeps both tools in every request.
- 0d394ec: Web-search citation handles no longer show on any surface that displays an answer. OpenAI models that search the web through a Codex or ChatGPT subscription write citations as private-use handles (U+E200 `cite` U+E202 `turn0search3` U+E201). The responses carry nothing that maps a handle to a page, so people saw `citeturn0search3` in the text. The chat timeline and Slack already removed them. Now the notification inbox (web, desktop banners and mobile, through the inbox API), phone push text, Teams replies, shared chat links and a worker's report in its manager's chat remove them too. Stored history and anything sent to a model keep the exact text. `@opengeni/contracts/provider-citation-handles` exports `withoutProviderCitationHandles` for other surfaces, such as products that render the raw chat stream.
- Updated dependencies [176ccd5]
- Updated dependencies [03d58fd]
- Updated dependencies [3091618]
- Updated dependencies [0d394ec]
- Updated dependencies [eb58354]
- Updated dependencies [a204fd7]
- Updated dependencies [617fa38]
- Updated dependencies [316a815]
- Updated dependencies [d6b29a4]
  - @opengeni/runtime@6.33.0
  - @opengeni/config@6.33.0
  - @opengeni/contracts@6.33.0
  - @opengeni/db@6.33.0
  - @opengeni/codex@6.33.0
  - @opengeni/tool-gateway@6.33.0
  - @opengeni/network@6.33.0
  - @opengeni/documents@6.33.0
  - @opengeni/storage@6.33.0
  - @opengeni/capabilities@6.33.0
  - @opengeni/events@6.33.0
  - @opengeni/observability@6.33.0
  - @opengeni/vaults@6.33.0
  - @opengeni/xai-subscription@6.33.0

## 6.32.0

### Minor Changes

- afb7be7: Console agents API, for organizations with Console agents turned on (`OPENGENI_ORG_AGENTS_ACCOUNT_IDS`): `/v1/organizations/:id/agents/*` manages organization agents, their versions, publishes and rollbacks, code deploys by key (`PUT /by-key/:key/apply`, idempotent by config hash, with `dryRun`), organization tool servers (shared keys stored encrypted and never returned) and the Console test workspace; `/v1/workspaces/:id/end-users/:externalUserId/tool-credentials/:toolServerKey` stores an end user's tool login write-only; `GET /v1/workspaces/:id/organization-agents` lists the published ones a workspace can use. New API key permissions `agents:read`, `agents:manage` and `tool_credentials:write` are held by full organization keys. Every write is in the Console audit log.
- afb7be7: Organization agent Runs on is checked where a chat finally lands: a Personal (Only me) machine is refused whether the request names it, a default would pick it or a worker would join its parent's box on it, a person's own default machine is not used for organization agent chats, and a machine the caller can't read is refused as unavailable. A version now keeps the id of the machine or Sandbox Environment its `runsOn` named when it was saved (migration 1512 adds `agent_revisions.runs_on_target`), so renaming one, or adding another with the same name, no longer moves or breaks the agent; the written name stays for display and YAML. The reach dialog's "All product-managed workspaces" option says that every end customer's chats share the machine. Clients that predate `allowManagedWorkspaces` keep it unchanged when they narrow a machine's or environment's workspaces, so turn it off in Console or with a current SDK.
- afb7be7: Console agents can say where their chats run with `runsOn`: no computer (`none`), each chat in its own cloud sandbox, optionally from an organization Sandbox Environment (`sandbox`), or one organization machine shared by every chat (`machine`). Omitted keeps today's placement. Saving or deploying refuses machines and environments that are not the organization's (Personal machines included), chat creation checks that the machine or environment is available in the chat's workspace, and a request's own `sandboxBackend`, `targetSandboxId` or `rigId` still wins within the usual checks and is recorded as the `runsOn` override; a Personal machine is never used for an organization agent chat. Organization machines and Sandbox Environments get an "All product-managed workspaces" reach option (`allowManagedWorkspaces`) that covers every workspace the organization's product manages, including ones created later. Console's agent editor has a "Runs on" setting and the reach picker the new option; `GET /v1/organizations/:organizationId/agents/compute` and the SDK's `listOrganizationAgentCompute` list the choices. The agent file JSON Schema includes `runsOn`.
- afb7be7: Chats can run an organization (Console) agent. When Console agents are on for the organization, session create accepts `agent: "<key or id>"` or `agent: { ref, ... }`: the chat runs the agent's published version (a draft or `version` only in the organization's Console test workspace), its tool servers are attached as session MCP servers, and settings the request changes are recorded as `Session.orgAgent.overrides`; `agentOverrides: "reject"` refuses them with 422 `agent_override_rejected`. Inline `config` saves a version of a code-managed agent by config hash. Worker chats inherit the agent version, and its Instructions only when the version shares them. Turns resolve tool server logins from the credential provider, the end user's stored login (refreshed when it is about to expire) or the chat's own headers, never a shared key for per-user servers; a server without a login is attached as unavailable and the chat records `session.tool_server.unavailable`. A publish that moves running chats re-materializes each chat's tool servers on the new version and delivers its Instructions on the next turn. Chats that name no organization agent are unchanged.
- afb7be7: Console roles for organization members: an owner or admin gives a member Console Viewer (sessions at the review level, cost, agents read-only) or Editor (also creates, tests and publishes Console-managed agents), on Console's Members page or when inviting (`consoleRole`). Owners and admins stay full. `GET /v1/organizations/:id/console/access` returns the caller's level and `GET|PUT .../console/member-roles` lists and sets roles; role changes are audited (`member.console_role_changed`). A Console role never grants app workspace access. `RoleSelect` takes an optional `noAccessDescription`.

### Patch Changes

- afb7be7: Console shows who your end users are: send `displayName` and `email` with the user (`asUser(id, { displayName, email })`, the session proxy's `resolve`, the chat facade's `userProfile`, or `identity` on `addExternalWorkspaceMember`). They are display details, never the identity; the latest sent wins and an omitted one keeps its value. Console lists name, email and the product's id (on hover, copyable), shows workspace names in full, and searches people and workspace names at every review level.
- afb7be7: Console test chats are isolated from each other: they are created with `agentAccess: "session"` and Memory off, so one tester's agent can't read or message another tester's test chats; a test chat's own login headers run only for turns its tester's principal started; and `x-opengeni-service-initiator` refuses the server-reserved `console-test:` prefix (422).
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
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [afb7be7]
- Updated dependencies [01663b4]
  - @opengeni/contracts@6.32.0
  - @opengeni/db@6.32.0
  - @opengeni/observability@6.32.0
  - @opengeni/capabilities@6.32.0
  - @opengeni/codex@6.32.0
  - @opengeni/config@6.32.0
  - @opengeni/documents@6.32.0
  - @opengeni/events@6.32.0
  - @opengeni/runtime@6.32.0
  - @opengeni/storage@6.32.0
  - @opengeni/tool-gateway@6.32.0
  - @opengeni/vaults@6.32.0
  - @opengeni/network@6.32.0
  - @opengeni/xai-subscription@6.32.0

## 6.31.1

### Patch Changes

- Updated dependencies [23f4d6c]
  - @opengeni/db@6.31.1
  - @opengeni/documents@6.31.1
  - @opengeni/events@6.31.1
  - @opengeni/capabilities@6.31.1
  - @opengeni/codex@6.31.1
  - @opengeni/config@6.31.1
  - @opengeni/contracts@6.31.1
  - @opengeni/network@6.31.1
  - @opengeni/observability@6.31.1
  - @opengeni/runtime@6.31.1
  - @opengeni/storage@6.31.1
  - @opengeni/tool-gateway@6.31.1
  - @opengeni/vaults@6.31.1
  - @opengeni/xai-subscription@6.31.1

## 6.31.0

### Patch Changes

- 047b487: A configured agent now always gets `goal_resume` and the goals sentence that names it. Before, both appeared only once the session had a goal, so a session's first goal changed the tool list and system prompt under every earlier request and the next turn re-read the whole history uncached.
- cafa73f: Your own connector login now has one switch per workspace. Turning it on in "Where it works" for a workspace that hasn't turned that connector on also turns the connector on there, for each person's own account. This happens in the same request, as the connect card's "Use it here" does it. Where only an admin may turn the connector on, nothing changes: the request is refused with `details.code` `own_login_connector_needs_admin`, and the row says an admin has to turn it on. Turning a login off never turns its connector off.

  Each reach row carries an optional `connectorOff` flag. A login that is on where its connector isn't (for example a standing grant) reads as off, with a line saying the switch turns the connector on too. My things doesn't count such a workspace as one where the login works.

  The OAuth connect card now offers your one own login first, as "Use my <service> here", without asking "Who can use this connection?". Connecting a new account for everyone stays a secondary choice.

- 890c910: Moving a session to another machine no longer rewrites the system prompt. The workspace root and filesystem layout reach the model as a `<opengeni_workspace_filesystem>` history item written before the turn that first sees a new layout, and `sandbox_swap` returns the new `workspaceRoot`, so the provider's prompt cache survives a swap.
- ea21b19: A session create that the server refuses while starting its first turn (for example a personal-resource attachment that selects no personal Rig or Connected Machine) no longer leaves an idle, usable session behind when it carried an `idempotencyKey`. The refused session and its key are released, so retrying the same request gets the same refusal and a corrected request can reuse both the key and its `requestedSessionId`. Migration 1501 adds the database function this needs without granting it to the runtime yet; until a later release grants it, a refused keyed create keeps its session as before.
- Updated dependencies [e75ea20]
- Updated dependencies [c2fe398]
- Updated dependencies [a0fb1c6]
- Updated dependencies [5fb457f]
- Updated dependencies [d07d727]
- Updated dependencies [9ecc26c]
- Updated dependencies [047b487]
- Updated dependencies [cafa73f]
- Updated dependencies [890c910]
- Updated dependencies [1f5ea5b]
- Updated dependencies [ea21b19]
- Updated dependencies [993bd7b]
- Updated dependencies [443b97b]
- Updated dependencies [4fdd778]
- Updated dependencies [46d677b]
- Updated dependencies [0531626]
- Updated dependencies [9ca567a]
- Updated dependencies [8e1f06d]
  - @opengeni/db@6.31.0
  - @opengeni/contracts@6.31.0
  - @opengeni/runtime@6.31.0
  - @opengeni/config@6.31.0
  - @opengeni/network@6.31.0
  - @opengeni/codex@6.31.0
  - @opengeni/documents@6.31.0
  - @opengeni/events@6.31.0
  - @opengeni/capabilities@6.31.0
  - @opengeni/observability@6.31.0
  - @opengeni/storage@6.31.0
  - @opengeni/tool-gateway@6.31.0
  - @opengeni/vaults@6.31.0
  - @opengeni/xai-subscription@6.31.0

## 6.30.1

### Patch Changes

- Updated dependencies [24939b2]
- Updated dependencies [c3d6b66]
- Updated dependencies [9cd3256]
  - @opengeni/db@6.30.1
  - @opengeni/documents@6.30.1
  - @opengeni/events@6.30.1
  - @opengeni/capabilities@6.30.1
  - @opengeni/codex@6.30.1
  - @opengeni/config@6.30.1
  - @opengeni/contracts@6.30.1
  - @opengeni/network@6.30.1
  - @opengeni/observability@6.30.1
  - @opengeni/runtime@6.30.1
  - @opengeni/storage@6.30.1
  - @opengeni/tool-gateway@6.30.1
  - @opengeni/vaults@6.30.1
  - @opengeni/xai-subscription@6.30.1

## 6.30.0

### Minor Changes

- df0c5ac: Each turn reports the Opengeni credits it charged. `turn.completed`, `turn.failed`, `turn.cancelled` and `turn.superseded` carry `usage` (`{ creditsMicros, tokens: { input, output }, breakdown: { model, webSearch, imageGeneration, other } }`, USD micros) in the event payload, in the turn webhooks' `data`, and on each turn from the turns API (`TurnUsage` in `@opengeni/contracts` and `@opengeni/sdk`). It is computed from durable usage and ledger records when the terminal event is written (migrations 1496 and 1497), so it holds after worker recovery or a new attempt; `creditsMicros` is `null` when a charge has no known price, and turns from before this release return `usage: null`. Chat completions add OpenRouter's `usage.cost` (USD) to non-streamed responses and the final usage chunk. Opengeni leaves both out of reads a session proxy relays and of published Sites, and `sessionEventsToSseStream` drops turn `usage` unless `includeCreditUsage: true` is passed, and the Console shows each answer's cost beside the reply.

### Patch Changes

- Updated dependencies [133db2c]
- Updated dependencies [df0c5ac]
  - @opengeni/db@6.30.0
  - @opengeni/contracts@6.30.0
  - @opengeni/documents@6.30.0
  - @opengeni/events@6.30.0
  - @opengeni/capabilities@6.30.0
  - @opengeni/codex@6.30.0
  - @opengeni/config@6.30.0
  - @opengeni/observability@6.30.0
  - @opengeni/runtime@6.30.0
  - @opengeni/storage@6.30.0
  - @opengeni/tool-gateway@6.30.0
  - @opengeni/vaults@6.30.0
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

- Updated dependencies [2c58048]
  - @opengeni/db@6.29.2
  - @opengeni/runtime@6.29.2
  - @opengeni/documents@6.29.2
  - @opengeni/events@6.29.2
  - @opengeni/capabilities@6.29.2
  - @opengeni/codex@6.29.2
  - @opengeni/config@6.29.2
  - @opengeni/contracts@6.29.2
  - @opengeni/network@6.29.2
  - @opengeni/observability@6.29.2
  - @opengeni/storage@6.29.2
  - @opengeni/tool-gateway@6.29.2
  - @opengeni/vaults@6.29.2
  - @opengeni/xai-subscription@6.29.2

## 6.29.1

### Patch Changes

- 5b05b73: Connecting an integration from the catalog now finishes on the server. `OAuthStartRequest` takes an optional `capabilityId`; when the provider sign-in (MCP OAuth or Nango connect) completes, the callback turns that capability on with the new account as the person who started it, with the same permission rules as enabling it, and reports `capability=enabled|on` on the return. Closing the browser tab, or a desktop hand-back the browser blocks, no longer leaves the connection saved but unused. The console's return handling only shows the result and never re-enables something already on, so members are no longer refused when the capability was turned on meanwhile.
- 825e714: Chats started for a person from Slack, Teams, a schedule or the API now freeze that person's name like chats started in the app, and the sidebar resolves older unlabeled chats to the person's name instead of showing an id fragment. Session list entries carry `agentId`, so agent chats show the agent's icon in the sidebar and chat switcher. Agents' Slack installs report `postsAsAgent`; when the Slack app lacks `chat:write.customize`, the Slack integration page and the agent's Slack row say replies show as Opengeni, with one Update action.
- Updated dependencies [5b05b73]
- Updated dependencies [b23ec3f]
- Updated dependencies [a641523]
- Updated dependencies [4884618]
- Updated dependencies [825e714]
  - @opengeni/contracts@6.29.1
  - @opengeni/db@6.29.1
  - @opengeni/config@6.29.1
  - @opengeni/capabilities@6.29.1
  - @opengeni/codex@6.29.1
  - @opengeni/documents@6.29.1
  - @opengeni/events@6.29.1
  - @opengeni/observability@6.29.1
  - @opengeni/runtime@6.29.1
  - @opengeni/storage@6.29.1
  - @opengeni/tool-gateway@6.29.1
  - @opengeni/vaults@6.29.1
  - @opengeni/network@6.29.1
  - @opengeni/xai-subscription@6.29.1

## 6.29.0

### Patch Changes

- c64d1e4: Follow-ups to one Nango connection per account.

  - **Missing connections:** the Nango sweep now asks an active row to reconnect (`nango_connection_missing`) when Nango confirms its connection is gone (a 404 for that connection), for example after an older release deleted a shared connection during a rollout or rollback. A row whose account has another healthy connection that covers its scopes is moved onto that one instead. People whose only connection is gone are found through a new deployment-wide listing (migration 1487) once a later migration grants it; until then only people with a connection Nango lists for this deployment are visited. Too many missing connections at once (as with a wrong Nango environment), or a pass that could not plan everyone, marks none; the worker reports the former as `missingBreakerTripped`. When nothing listed carries this deployment's tag, the deployment-wide listing is not used.
  - **Legacy duplicates keep running turns:** a legacy duplicate row moved onto the shared connection without its account key keeps its `authority_generation`, so turns already running on it keep working.
  - **Scopes count as a grant only when confirmed:** a row's scopes count as a grant for sharing only when it carries `nangoScopesConfirmed` naming its own Nango connection (Nango reported them for that connection). Rows without reported scopes still carry the older `nangoScopesUnconfirmed` for the previous release during a rollout or rollback. Rows saved before the marker no longer move another organization's row onto their connection on their stored scopes; for such connections the scopes Nango reports count instead, so older duplicates still merge.
  - **Deletes after commit:** the sweep deletes connections Nango can no longer refresh only after the rows' writes commit, under the person lock in a transaction that writes no connection rows.
  - **Deployment tag mismatch:** a worker whose deployment tag matches none of the listed connections logs once that its tag is possibly mismatched.
  - **Reconnect attempts:** reconnecting a Nango-backed account through `POST /v1/workspaces/:workspaceId/connect/attempts` with `reconnectAccountId` no longer answers 404 while the integration is served through Nango; the attempt starts Nango Connect. A reconnect must name the person's own account of that same integration.

- 41414cf: Rig verification now takes a sandbox only within the organization's plan and fleet compute limits: an organization whose tier allows no running box (held or denied) is refused before a verification sandbox starts, and the verification records a failed outcome instead of retrying. Creating a sandbox environment, change or version is refused with 403 for a suspended organization. `acquireLease` now requires `sandboxPlanLimits`; a caller that must bypass the limits passes the named opt-out `"unbounded_test_fixture"`.
- Updated dependencies [7b590d3]
- Updated dependencies [59e5248]
- Updated dependencies [c5a628c]
- Updated dependencies [30bd11c]
- Updated dependencies [6581a0f]
- Updated dependencies [b34167e]
- Updated dependencies [c64d1e4]
- Updated dependencies [088561b]
- Updated dependencies [60f6dea]
- Updated dependencies [bdecc33]
- Updated dependencies [41414cf]
- Updated dependencies [7b590d3]
- Updated dependencies [7b590d3]
- Updated dependencies [ea75565]
  - @opengeni/db@6.29.0
  - @opengeni/config@6.29.0
  - @opengeni/runtime@6.29.0
  - @opengeni/codex@6.29.0
  - @opengeni/capabilities@6.29.0
  - @opengeni/xai-subscription@6.29.0
  - @opengeni/documents@6.29.0
  - @opengeni/events@6.29.0
  - @opengeni/storage@6.29.0
  - @opengeni/contracts@6.29.0
  - @opengeni/network@6.29.0
  - @opengeni/observability@6.29.0
  - @opengeni/tool-gateway@6.29.0
  - @opengeni/vaults@6.29.0

## 6.28.0

### Patch Changes

- Updated dependencies [d5cadac]
- Updated dependencies [515bc72]
- Updated dependencies [4ef5ef6]
- Updated dependencies [e09a38b]
  - @opengeni/contracts@6.28.0
  - @opengeni/runtime@6.28.0
  - @opengeni/tool-gateway@6.28.0
  - @opengeni/db@6.28.0
  - @opengeni/config@6.28.0
  - @opengeni/capabilities@6.28.0
  - @opengeni/codex@6.28.0
  - @opengeni/documents@6.28.0
  - @opengeni/events@6.28.0
  - @opengeni/observability@6.28.0
  - @opengeni/storage@6.28.0
  - @opengeni/vaults@6.28.0
  - @opengeni/network@6.28.0
  - @opengeni/xai-subscription@6.28.0

## 6.27.1

### Patch Changes

- 02804ec: Creating or updating a session with a first-party tool's old name from before a one-to-one rename (for example `session_send_message`, now `session_queue_message`) selects the new name again instead of failing with "disabled by deployment policy". Clients built against an older contract kept sending the old name and every such session was refused at creation. The old name is still never offered to models.
- Updated dependencies [afcb2d6]
- Updated dependencies [02804ec]
  - @opengeni/db@6.27.1
  - @opengeni/contracts@6.27.1
  - @opengeni/documents@6.27.1
  - @opengeni/events@6.27.1
  - @opengeni/capabilities@6.27.1
  - @opengeni/codex@6.27.1
  - @opengeni/config@6.27.1
  - @opengeni/observability@6.27.1
  - @opengeni/runtime@6.27.1
  - @opengeni/storage@6.27.1
  - @opengeni/tool-gateway@6.27.1
  - @opengeni/vaults@6.27.1
  - @opengeni/network@6.27.1
  - @opengeni/xai-subscription@6.27.1

## 6.27.0

### Patch Changes

- 5d63995: When a tool needs access that a fixed-access account (for example one managed through Nango) cannot be given, the chat now shows "{provider} can't do this with the connected account" with no step-up. The `tool.auth_needed` notice keeps the legacy-safe reason `unsupported_auth`, so older clients show the tools as unavailable, and adds `accountReason: "account_scope_fixed"` with the scopes the tool needs.
- 8f1f5e2: Free compute is bounded for every kind of sandbox use, not only viewers. A held or denied Free or plan-less organization that has not bought credit or paid for a plan gets no sandbox at all: terminals, commands, background processes, browser and desktop sessions, viewers and new boxes for agent turns are refused, a turn that needs a box fails with a clear message instead of waiting forever, an already running box stays usable only while a turn holds it, and the reaper drains boxes no turn holds. A person who owns or administers such an organization carries the restriction into their other unpaid organizations.

  Free, young Free and plan-less organizations share one running-box budget of 2 across every holder kind, plus 2 running boxes and 12 box-hours per UTC day per organization and per person across their organizations. Past the daily budget no box starts and the reaper drains boxes no turn holds, while an in-flight turn finishes. Boxes that nothing uses drain after the viewer idle window, whatever holds them. All values are plan-limit settings (`OPENGENI_SANDBOX_PLAN_LIMITS_JSON`).

  Every new Modal box carries hard CPU and memory ceilings (2 cores / 4096 MiB for unpaid organizations, 16 cores / 32768 MiB for paid, Enterprise, host-provisioned and credit-buying organizations), and a create without them is refused. Unpaid boxes can be limited to an outbound CIDR/domain allowlist; Modal has no per-port egress rule, so SMTP cannot be blocked by port alone.

  A denied Free organization with no paid history is suspended from sandboxes, Site publishing, invitations, uploads and API keys until the decision is reversed or it buys credit; sign-in keeps working. Creating an additional organization now goes through the signup network checks and rate limit, and inherits its owner's review hold.

  An unpaid organization that bought credit is treated as paying: no per-person, daily or all-holder idle bounds. Paid, Enterprise and host-provisioned organizations are unaffected.

  Rollout: set the new plan-limit fields in `OPENGENI_SANDBOX_PLAN_LIMITS_JSON` only after this release runs everywhere, because older pods reject unknown fields. Defaults for `free`, `new` and `none`: `runningBoxesPerOrganization` 2, `runningBoxesPerPerson` 2, `boxSecondsPerOrganizationPerDay` 43200, `boxSecondsPerPersonPerDay` 43200, `idleDrainAllHolders` true; `restricted` is 0 for every count.

- Updated dependencies [5d63995]
- Updated dependencies [c3ca657]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [8f1f5e2]
- Updated dependencies [5d63995]
- Updated dependencies [d85f57f]
- Updated dependencies [5d63995]
- Updated dependencies [5d63995]
- Updated dependencies [d51e6e5]
  - @opengeni/runtime@6.27.0
  - @opengeni/capabilities@6.27.0
  - @opengeni/contracts@6.27.0
  - @opengeni/db@6.27.0
  - @opengeni/config@6.27.0
  - @opengeni/codex@6.27.0
  - @opengeni/documents@6.27.0
  - @opengeni/events@6.27.0
  - @opengeni/observability@6.27.0
  - @opengeni/storage@6.27.0
  - @opengeni/tool-gateway@6.27.0
  - @opengeni/vaults@6.27.0
  - @opengeni/network@6.27.0
  - @opengeni/xai-subscription@6.27.0

## 6.26.0

### Patch Changes

- 8fae328: Connected tools that can do a task now win over a Connect card for an unconnected alternative. Tool search no longer shows an integration's Connect card by itself when the chat already has a connected account of the same kind (Outlook Mail beside an unconnected Gmail); the search result still names the integration, and the agent can show its card when the person asked for it. In the agent's integration catalog search, a service the person can already use in the chat comes before a same-category service they would still have to connect, unless the request names the unconnected service. The per-turn connector availability notice now says that a configured but unavailable connector is needed only when the person named it or no loaded tool can do the task.
- 8fae328: When a chat can use several accounts of one connector or integration, the person's own account is now the default for writes. When several accounts' copies of a tool match a search equally, the default's copy loads, every account's tools say which account is the default and why, and the agent asks only when no account is a clear default (several of the person's own, or only shared ones).
- 47eb375: One verified account is now one connection, on every backend. Connections record a server-owned `account_identity_key` (the integration and the verified provider account), and the database allows one live connection per organization, owner and key, so a racing or legacy writer can no longer save a second connection to the same account; it fails as "already connected" instead. OAuth MCP logins, Nango connections and provider OAuth connections (personal GitHub and others) set it.

  Opengeni also no longer pays for two Nango connections for the same account. When a person connects the same verified account to the same Nango integration in several organizations, every organization's row now points at one shared Nango connection, and that connection is deleted in Nango only when the last row referencing it is gone. Reconnects, refused or failed connect attempts and disconnects release the replaced connection through the same reference check, and the worker now sweeps Nango every 15 minutes: for connections this release made (tagged with the deployment), it merges leftover duplicates, deletes abandoned and cascade-orphaned connections, and deletes connections whose refresh has failed for 24 hours. Older, untagged connections are left to `integrations:nango orphans`. Disconnecting a Nango-managed Google app still does not revoke the grant at Google, because Nango's OAuth client is shared across the person's connections.

  Email accounts are matched case-insensitively, and scopes Nango could not report never move another organization's connection onto a narrower one.

  Reconnecting the same verified account no longer breaks running turns: the connection keeps its authority generation when the new grant includes every scope it had, so tool calls in a turn accepted before the reconnect no longer fail with "Authentication required". A different account, fewer scopes, a revoke or a status change still end that authority.

  While a release rolls out, or after a rollback to an older release, pods of the older release still delete a replaced Nango connection directly; a connection shared by this release can then be revoked in another organization and must be reconnected there.

- Updated dependencies [6d7ea1e]
- Updated dependencies [b6b3579]
- Updated dependencies [8fae328]
- Updated dependencies [8fae328]
- Updated dependencies [47eb375]
- Updated dependencies [c8efcb0]
- Updated dependencies [33dd6da]
- Updated dependencies [5e3441a]
- Updated dependencies [c8efcb0]
- Updated dependencies [e1199c0]
  - @opengeni/contracts@6.26.0
  - @opengeni/db@6.26.0
  - @opengeni/runtime@6.26.0
  - @opengeni/tool-gateway@6.26.0
  - @opengeni/xai-subscription@6.26.0
  - @opengeni/capabilities@6.26.0
  - @opengeni/codex@6.26.0
  - @opengeni/config@6.26.0
  - @opengeni/documents@6.26.0
  - @opengeni/events@6.26.0
  - @opengeni/observability@6.26.0
  - @opengeni/storage@6.26.0
  - @opengeni/vaults@6.26.0
  - @opengeni/network@6.26.0

## 6.25.0

### Patch Changes

- e126cb5: Documents, spreadsheets and presentations can now be deleted from the Artifacts list. Their ⋯ menu has **Delete…**, which asks first. Deleting archives the artifact: it leaves the Artifacts list and the chat's artifact panel and no longer opens. The new `POST /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/archive` route and `client.archiveEditableArtifact` do the same and need `artifacts:publish`.
- f99f940: The agent offers each service's Connect card once. When the deployment has its own integration for a service (Gmail, Google Calendar, Google Drive, Slack, X, Reddit, or one served through Nango), a public-registry entry for the same service is no longer listed beside it, and a card requested for that entry is the built-in's card. When the organization's integration policy turns a built-in integration off, the agent gets no card for it or its registry duplicate and is told the integration is turned off for the organization. The same applies to a marketplace plugin that adds nothing but such an integration's own MCP endpoint (for example the Gmail plugin). Signing in to Gmail's, Google Calendar's, Google Drive's or Slack's own MCP endpoint as a custom MCP server is refused the same way while the organization has that integration turned off. Google connectors served through Nango can be connected even when this deployment's own Google sign-in setup is unavailable. Registry entries for other services, entries already turned on in a workspace, and deployments without the built-in integration are unchanged.
- 81570f9: Several connections to the same tool server can now be told apart by people and agents. A connection has an optional `label`, a name its owner sets when connecting (`label` on create, an optional Name field in the key form and Connect's credential step) and changes or clears later (`PATCH .../connections/{id}` with `{ "label": … }`, or Rename on the connector page). Labels follow one rule everywhere: the provider's verified identity, else the person's name, else `<domain> account`; when two accounts with the same scope would still read the same, agents and account lists add when each was connected (then the time, then a short ID). A rename is display only: it changes neither the connection's version nor its authority, and reaches agents from the next turn.
- f99f940: Connecting an integration no longer gets stuck on a sign-in client the provider has forgotten. Opengeni reuses the OAuth client it registered with a provider such as Supabase, and when that provider has since deleted it, Connect ended on the provider's "Unrecognized client_id" page every time. Opengeni now checks that the provider still knows the client before reusing it, and registers a new one when the provider says it doesn't.

  A connection this deployment can't connect, because the provider only accepts apps it has approved (Dropbox, for one) and no client is registered with it here, now shows up when you search Capabilities for it. It's marked Unavailable and its page says why, instead of the search saying nothing matches. Other listings of the same provider, such as a server a plugin brings, are marked the same way and no longer offer a Connect that can't finish, and a provider that refuses to let apps register now gets a plain explanation instead of "dynamic client registration failed with HTTP 403".

- 43435d5: A tool call the model asks for is saved before its tool starts, so a worker that stops mid-step can always recover it: the call is closed as interrupted instead of being lost and run again. The response's usage is saved in the same write as its tool calls, before any of them runs; its billing runs alongside the tools, and the next model request still waits for it. If the worker stops, is replaced or its billing fails before billing finishes, recovery, the attempt's failure handling or the session's next idle point finishes it exactly once, at the price recorded with the usage. Recovery only looks at responses whose billing is still unfinished.
- Updated dependencies [e126cb5]
- Updated dependencies [43435d5]
- Updated dependencies [61abc98]
- Updated dependencies [81570f9]
- Updated dependencies [f99f940]
- Updated dependencies [bb55e5d]
- Updated dependencies [43435d5]
- Updated dependencies [7f09ad6]
- Updated dependencies [f99f940]
- Updated dependencies [f99f940]
- Updated dependencies [43435d5]
- Updated dependencies [bfd2970]
  - @opengeni/contracts@6.25.0
  - @opengeni/db@6.25.0
  - @opengeni/capabilities@6.25.0
  - @opengeni/config@6.25.0
  - @opengeni/runtime@6.25.0
  - @opengeni/codex@6.25.0
  - @opengeni/documents@6.25.0
  - @opengeni/events@6.25.0
  - @opengeni/observability@6.25.0
  - @opengeni/storage@6.25.0
  - @opengeni/tool-gateway@6.25.0
  - @opengeni/vaults@6.25.0
  - @opengeni/network@6.25.0
  - @opengeni/xai-subscription@6.25.0

## 6.24.1

### Patch Changes

- Updated dependencies [f041392]
- Updated dependencies [5fd2c21]
- Updated dependencies [e4c5c29]
  - @opengeni/db@6.24.1
  - @opengeni/config@6.24.1
  - @opengeni/contracts@6.24.1
  - @opengeni/documents@6.24.1
  - @opengeni/events@6.24.1
  - @opengeni/runtime@6.24.1
  - @opengeni/storage@6.24.1
  - @opengeni/capabilities@6.24.1
  - @opengeni/codex@6.24.1
  - @opengeni/observability@6.24.1
  - @opengeni/tool-gateway@6.24.1
  - @opengeni/vaults@6.24.1
  - @opengeni/network@6.24.1
  - @opengeni/xai-subscription@6.24.1

## 6.24.0

### Patch Changes

- 8924854: Separate installs of one API integration definition (a second account added as its own install) are now labelled as accounts of one connector: they share the definition's name and each names its account, so the model can tell them apart and a tool search reaching one names the others.
- 8924854: Connecting an API integration (OpenAPI, GraphQL or built-in definition) no longer fails with a 500 when another person in the workspace already has a personal instance of it at an older revision. A new revision moves every instance to it, and the facet binding check looked up the other person's personal Connection as the caller, who cannot see it; an update that keeps a binding's Connection and tenant is no longer checked again (migration 1453). Inserts and Connection changes are checked as before.

  A failed preview or install in Connect now frees the attempt, so "Add selected tools" can be tried again instead of answering 409 "in flight or uncertain". Only operations that read their source and write in one transaction opt in (`releaseClaimOnFailure`); operations with provider effects keep their claim.

- e6c9e45: A Connected Machine background command no longer reads as running for minutes after it finished when its session switched to another machine and back, and its output keeps flowing to the session after such a switch. When a reader attached to a command that had produced a large backlog (thousands of output frames, for example a test run that finished while the session was elsewhere), the agent sent the whole backlog into its 1,024-frame output queue at once and dropped every frame past the queue's depth, including the exit frame. Nothing re-sent them until the reader's 30-second silence check, which recovered about one queue's worth per check, so collecting a 6,600-frame command took more than three minutes, and a large enough backlog could never be collected within one collector's claim. The agent now holds its next frame while the queue is full and sends it as soon as the queue drains, so nothing is dropped for want of room. Collectors store replayed output a batch per transaction instead of one transaction per frame, so a retry that replays frames an earlier collector already stored gets further each time. A look at a running command now follows its attachment until it holds everything the machine had retained when it attached, instead of stopping after a quarter of a second with the same prefix every time, and `command_read`/`command_wait` in a later attempt read a running command from the machine its ledger names (not the session's current machine). `readExisting` takes an `untilCaughtUp` option, `appendSessionCommandOutputs` stores several chunks of one command in one transaction, and `connectedCommandOutputLook` reads a session's running command from its ledger locator.
- c0248a5: A `git commit` or `git push` run through `exec_command` or `run_on` that would carry a secret value Opengeni filled in for a reference earlier in that sandbox is no longer run. The result names the file and line (and commit) and says how to write the reference literally instead. Matching is exact against a keyed ledger of resolved values kept in the sandbox; files that are not committed never block, and the command runs if the check itself fails. See "Keeping values out of commits" in `docs/secrets.md`.

  The prompt, the `secrets` Skill and secret-resolution hints now say the backslash escape keeps a reference as literal text in files as well as commands. `apply_patch` resolves references only in added lines, so context and removed lines match files that hold a literal reference.

- 477f1db: Agent turns spend less time before each model request. The checks run before every model request (task usage limit, funding, workspace allowance and monthly limits) now read in parallel and still report the same refusal as before. Packaged Skills and interaction tool schemas are prepared once per process instead of on every turn.

  New latency metrics: `opengeni_model_response_to_next_dispatch_seconds` (the gap from one model response to the next request, by phase) and the parts of response metering (`response_usage_lease`, `_billing`, `_cache`, `_checkpoint` on `opengeni_model_step_phase_duration_seconds`). A small sample of agent turns also exports its database statement spans when OTLP tracing is configured.

  Prebuilt Sandbox Environment images on Modal are rebuilt again after a build stops for more than 20 minutes or fails with a retryable error, and the image snapshot has its own timeout (`OPENGENI_RIG_PROVIDER_IMAGE_SNAPSHOT_TIMEOUT_MS`, default 5 minutes) instead of the 60-second workspace snapshot timeout.

- Updated dependencies [0ad29b9]
- Updated dependencies [24104b1]
- Updated dependencies [8924854]
- Updated dependencies [e6c9e45]
- Updated dependencies [b9baad4]
- Updated dependencies [8924854]
- Updated dependencies [c0248a5]
- Updated dependencies [1b544b0]
- Updated dependencies [477f1db]
  - @opengeni/db@6.24.0
  - @opengeni/codex@6.24.0
  - @opengeni/runtime@6.24.0
  - @opengeni/capabilities@6.24.0
  - @opengeni/contracts@6.24.0
  - @opengeni/config@6.24.0
  - @opengeni/documents@6.24.0
  - @opengeni/events@6.24.0
  - @opengeni/observability@6.24.0
  - @opengeni/storage@6.24.0
  - @opengeni/tool-gateway@6.24.0
  - @opengeni/vaults@6.24.0
  - @opengeni/network@6.24.0
  - @opengeni/xai-subscription@6.24.0

## 6.23.0

### Patch Changes

- 9dd96b0: Restoring a large workspace archive no longer multiplies worker memory. Byte copies used `Uint8Array.from(buffer)`, which Bun runs element by element through its generic iterator path when the source is a Node Buffer (the result of base64 decoding, file reads, object storage and Postgres bytea). That used about 16 times the archive size in transient memory and was about 100 times slower. A cold restore did it at least twice, so restoring a workspace archive of a few hundred MB could take a worker past 15 GB and kill it. Byte copies now use `new Uint8Array(buffer)`, which makes the same copy at native speed. Archive base64 is decoded once into a view of the decoded bytes. Canonical form is now checked from the decoded length and the final four characters instead of re-encoding the whole archive. Object-storage restores verify the fetched bytes directly instead of decoding the base64 copy again. Native snapshot receipts are recognised from their ASCII prefix without decoding a whole tar archive as text. Restoring a 48 MB archive now raises peak memory by about 2 times the archive size instead of 37 times, and takes 0.2 seconds instead of 3.4 seconds.
- adc2409: A Business Central address is never read by dropping part of its path. An address such as `businesscentral.dynamics.com/opengenitest2026/Production`, whose first segment is neither a tenant ID nor a domain, used to connect an environment named `opengenitest2026` and ignore `Production`, so every query failed with "Environment does not exist". Such addresses, and addresses with more after the environment than a web client page, are now refused with what to paste instead: the address bar while Business Central is open, or `businesscentral.dynamics.com/<tenant>.onmicrosoft.com/<environment>`. Tenant ID or domain with environment, environment only, and `?company=` addresses work as before. `microsoftDynamicsAddressProblem` returns that explanation; `custom_mcp_setup_request` answers with it and adding such an address as an MCP server is refused with 422.

  When an agent publishes a Site and its turn's account bindings can't be read, the publication is now refused with a clear error instead of declaring only the publisher's own account routes (which left the Site's tools working only for the publisher).

- f6a7c28: Connect cards can ask for connect-time inputs. An integration whose connections each need a value first (Microsoft Dynamics: the environment's address) declares those inputs in `@opengeni/contracts/capability-connect-inputs`. `capability_authorization_request` and tool discovery now post its Connect card, which asks the person for the value in one field with one Connect action, instead of answering `input_required` with no card. The agent can prefill a value with the tool's new `inputs` argument; it is used only when it follows the entry's rule. Catalog matches list the inputs as `setup.connectInputs`, the card payload carries them as `capability.inputs`, and capability creation takes `connectFor` with `connectInputs`, so the API applies the same rule to what the person entered and returns the connection already in the workspace for the same endpoint.

  A runtime guard stops repeated identical tool calls. Once one exact call has returned the same result 8 times in a row in a turn, an identical call started within 30 seconds of the last one returns a short notice instead of running, and the run continues. Calls whose results change, and polling slower than 30 seconds, are unaffected.

- 892b27b: An agent attempt's request no longer fails with HTTP 500 when the attempt's turn moves on while the request is in flight. This covers the first-party MCP routes (`/mcp`, `/mcp/docs`, `/mcp/files`), the `/files/*` and artifact routes, and every other workspace route that enters the agent's request context. The live-attempt check passed, but the attempt's learning-policy read then went through the database's own attempt fence, which refused ("Knowledge turn attempt is stale"), and that refusal escaped as an internal error. The same happened when a route's own file-owner check found the attempt stale after the request context was entered. These cases now get the same 403 `agent_attempt_caller_stale` answer as any other stale attempt.
- Updated dependencies [c0089e1]
- Updated dependencies [c0089e1]
- Updated dependencies [982cce9]
- Updated dependencies [9dd96b0]
- Updated dependencies [adc2409]
- Updated dependencies [f6a7c28]
- Updated dependencies [1d7e007]
- Updated dependencies [892b27b]
- Updated dependencies [5ba261b]
- Updated dependencies [cfde5ba]
- Updated dependencies [37c35ed]
- Updated dependencies [32a19a3]
- Updated dependencies [621f4d2]
- Updated dependencies [92a5650]
- Updated dependencies [f0cc559]
  - @opengeni/contracts@6.23.0
  - @opengeni/db@6.23.0
  - @opengeni/runtime@6.23.0
  - @opengeni/capabilities@6.23.0
  - @opengeni/codex@6.23.0
  - @opengeni/config@6.23.0
  - @opengeni/documents@6.23.0
  - @opengeni/events@6.23.0
  - @opengeni/observability@6.23.0
  - @opengeni/storage@6.23.0
  - @opengeni/tool-gateway@6.23.0
  - @opengeni/vaults@6.23.0
  - @opengeni/network@6.23.0
  - @opengeni/xai-subscription@6.23.0

## 6.22.0

### Patch Changes

- Updated dependencies [1f25da5]
- Updated dependencies [3bf1c71]
- Updated dependencies [6597d38]
- Updated dependencies [d50092b]
- Updated dependencies [3604f11]
- Updated dependencies [c36183c]
- Updated dependencies [0d72a8b]
- Updated dependencies [07ecbcc]
- Updated dependencies [c105ed2]
  - @opengeni/db@6.22.0
  - @opengeni/runtime@6.22.0
  - @opengeni/contracts@6.22.0
  - @opengeni/observability@6.22.0
  - @opengeni/documents@6.22.0
  - @opengeni/events@6.22.0
  - @opengeni/capabilities@6.22.0
  - @opengeni/codex@6.22.0
  - @opengeni/config@6.22.0
  - @opengeni/storage@6.22.0
  - @opengeni/tool-gateway@6.22.0
  - @opengeni/vaults@6.22.0
  - @opengeni/network@6.22.0
  - @opengeni/xai-subscription@6.22.0

## 6.21.0

### Patch Changes

- 7d0d52b: Dynamics 365 Finance and Operations now works in every Microsoft Dynamics connection without a flag. Its tools run on the environment's OData data entities with the person's own sign-in, so customers no longer add Opengeni to **Allowed MCP clients** and calls don't use Copilot Credits. Agents list and describe data entities, query one company or all of them (with counts), and create, update and delete records; changes ask first. `OPENGENI_MICROSOFT_DYNAMICS_FINANCE_OPERATIONS_ENABLED` is removed and ignored if still set.

  Existing Finance and Operations connections switch from the ERP MCP server's tools to the `fno_*` tools, so tool permissions saved under the old tool names no longer apply; set them again on the new tools. Tenants that consented before the app requested **Access Dynamics AX data** (`Odata.FullAccess`) need an administrator to consent again.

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

- Updated dependencies [92396d0]
- Updated dependencies [7d0d52b]
- Updated dependencies [2349f2d]
- Updated dependencies [ef4c334]
- Updated dependencies [ce864c0]
- Updated dependencies [ff6dd8d]
- Updated dependencies [3a1bc06]
- Updated dependencies [6ac2cd4]
- Updated dependencies [6acbb24]
  - @opengeni/db@6.21.0
  - @opengeni/runtime@6.21.0
  - @opengeni/config@6.21.0
  - @opengeni/contracts@6.21.0
  - @opengeni/documents@6.21.0
  - @opengeni/events@6.21.0
  - @opengeni/storage@6.21.0
  - @opengeni/capabilities@6.21.0
  - @opengeni/codex@6.21.0
  - @opengeni/observability@6.21.0
  - @opengeni/tool-gateway@6.21.0
  - @opengeni/vaults@6.21.0
  - @opengeni/network@6.21.0
  - @opengeni/xai-subscription@6.21.0

## 6.20.1

### Patch Changes

- @opengeni/capabilities@6.20.1
- @opengeni/codex@6.20.1
- @opengeni/config@6.20.1
- @opengeni/contracts@6.20.1
- @opengeni/db@6.20.1
- @opengeni/documents@6.20.1
- @opengeni/events@6.20.1
- @opengeni/network@6.20.1
- @opengeni/observability@6.20.1
- @opengeni/runtime@6.20.1
- @opengeni/storage@6.20.1
- @opengeni/tool-gateway@6.20.1
- @opengeni/vaults@6.20.1
- @opengeni/xai-subscription@6.20.1

## 6.20.0

### Minor Changes

- e37485b: An organization's Anthropic API connection can hold several API keys, for example one per Anthropic organization whose credits it uses. The connection's own key stays the first, so an organization with one key works exactly as before, and model ids stay `organization-anthropic/…`. Admins add, rename and remove keys under Models on the Anthropic API page; each new key is checked with Anthropic's free model listing first, stored encrypted and never shown again.

  Each chat keeps one key, so its prompt cache stays warm, and moves to another key only when Anthropic refuses its key for lack of credits. A refused key is marked **Out of credits** and left out until an admin chooses **Serve again**; when every key is out of credits, the request fails without being sent. Rate limits keep their usual handling. Claude subscription models never use these keys, and nothing buys credits or enables top-ups.

  New routes under `/v1/organizations/:organizationId/model-providers/anthropic/api-keys`; the SDK calls them with `listOrganizationAnthropicApiKeys`, `addOrganizationAnthropicApiKey`, `updateOrganizationAnthropicApiKey`, `removeOrganizationAnthropicApiKey` and `serveOrganizationAnthropicApiKeyAgain`.

- 2a207b4: Microsoft Teams (with workspace routing) now serves agents whose Who can use it is `Anyone in <organization>` to full members of the connected Teams tenant who aren't in the agent's workspace, with Slack's open-agent rules: 1:1 chats only, never guests (Teams' `getMemberById` must say `userRole` "user" in the connected tenant), live organization membership at enqueue, admission and delivery, and a one-time notice that the workspace's members can see the chat, which runs as the agent's read-only service principal `teams-agent:<agentId>`. A one-off `in <Workspace>: …` message continues the person's chat there and its replies start with a `**Workspace**` header.

  - Stored Teams chat choices and switch-card options must name a shared agent of the named workspace (`teams_route_target_invalid`); a card needs the person's live link (`teams_link_missing`) and holds at most 100 options (`TEAMS_ROUTE_PROMPT_MAX_OPTIONS`); a reach change committed during an enqueue's access check refuses it (`teams_reach_changed`).
  - Breaking for direct `@opengeni/db` users: `clearTeamsChatChoice` takes `{ actorId, subjectId }` and clears only that person's choice. `listTeamsAgentDirectory` accepts `preferWorkspaceIds`, returns `organizationAccess` and reads up to 1,000 agents. New: `getTeamsAgentInWorkspace`, `getTeamsTurnRouting`, `teamsOrganizationAgentSubjectId`, `teamsOrganizationAgentIdFromSubject`, `TEAMS_ORGANIZATION_AGENT_ROUTE_PREFIX`, `AGENT_ORGANIZATION_ACCESS_SQL`.

### Patch Changes

- ae3972e: The Microsoft Dynamics connection now supports Dynamics 365 Business Central. Paste the Business Central web client address (`https://businesscentral.dynamics.com/<tenant>/<environment>?company=…`) and sign in; one connection covers every company in the environment. Agents list companies and entities, query with OData, create, update and delete records and run actions such as posting, through the Business Central API (v2.0) as the signed-in user. Changes ask first by default.
- cf65a72: Fix several failures seen in production:

  - An attached file whose name merely contains two dots (such as `notes..txt`) no longer fails the turn. Sandbox file names still refuse empty, `.`, `..`, path separators and NUL, and uploads name a bare `.` or `..` `file`.
  - A completed video from an Only-me chat is delivered to the chat. The reconciliation service read the result as a service actor that could not see the private chat, so the operation retried forever with "Completed video generation lost its retained artifact".
  - Checking a session's work while the session is being deleted reports it idle instead of failing the activity with `SessionControlInvariantError`.
  - A chat deleted while its title is generated ends the title operation quietly instead of warning "Independent session title failed".
  - A caller that disconnects from `POST /v1/workspaces/:workspaceId/tools/{resolve,invoke,target-approvals,manifest}` gets the client-gone 499 (empty body) instead of a 500, counted as `aborted` in `opengeni_tool_target_operations_total`.
  - A request that reads a session deleted while it runs no longer fails with a 500 "Session … does not exist in its workspace". A request that names that session (for example `GET /v1/workspaces/:workspaceId/machines?sessionId=…`) answers 404 "session not found"; any other request, such as a list whose page included it, answers 409 (retryable only for reads). The missing-session case of `SessionControlInvariantError` is now the `SessionMissingFromWorkspaceError` subclass.
  - The web app picks its root providers from the rendered route rather than the pending location, so navigating to Security settings or phone sign-in no longer shows "Opengeni app context is not ready".
  - Temporal "Activity failed" / "Workflow failed" logs add `failureMessageHash` (a hash of the explaining cause's message with identifiers, numbers and quoted values removed) and, for code-authored invariant errors, that template as `failureMessage`.

- Updated dependencies [08953be]
- Updated dependencies [ae3972e]
- Updated dependencies [0e273b0]
- Updated dependencies [52ef65b]
- Updated dependencies [e37485b]
- Updated dependencies [cf65a72]
- Updated dependencies [6c10a4d]
- Updated dependencies [2a207b4]
- Updated dependencies [9c17a87]
  - @opengeni/runtime@6.20.0
  - @opengeni/contracts@6.20.0
  - @opengeni/db@6.20.0
  - @opengeni/config@6.20.0
  - @opengeni/observability@6.20.0
  - @opengeni/codex@6.20.0
  - @opengeni/capabilities@6.20.0
  - @opengeni/documents@6.20.0
  - @opengeni/events@6.20.0
  - @opengeni/storage@6.20.0
  - @opengeni/tool-gateway@6.20.0
  - @opengeni/vaults@6.20.0
  - @opengeni/network@6.20.0
  - @opengeni/xai-subscription@6.20.0

## 6.19.0

### Patch Changes

- 973329a: Chats that share one sandbox (a parent and its workers) now each keep their own personal GitHub pass, broker routes and `gh` setup, so Git and `gh` in one chat no longer fail with "authorization is no longer current" after another chat on the box ran. The repository remote stays `https://github.com/<owner>/<repo>`, no token enters the sandbox, renewal updates only its own chat, and chat directories unused for a day are removed.

  A personal repository resource that also carries stray GitHub App fields is accepted with those fields ignored (access is still checked as the person), and a request without a running agent attempt now says so instead of asking to reconnect GitHub.

  Repairing an uninstalled GitHub App installation while GitHub can't be reached now says "GitHub couldn't be reached" with **Check again** (the API answers 503 `provider_unreachable`) instead of opening the account chooser. When a reinstall replaces the old installation, its approval choices move to the new one with their original setter, and the old installation's rows are removed.

- Updated dependencies [227650c]
- Updated dependencies [a85adef]
- Updated dependencies [973329a]
- Updated dependencies [7c378ac]
- Updated dependencies [1b6b22f]
- Updated dependencies [226fe73]
  - @opengeni/db@6.19.0
  - @opengeni/contracts@6.19.0
  - @opengeni/runtime@6.19.0
  - @opengeni/documents@6.19.0
  - @opengeni/events@6.19.0
  - @opengeni/capabilities@6.19.0
  - @opengeni/codex@6.19.0
  - @opengeni/config@6.19.0
  - @opengeni/observability@6.19.0
  - @opengeni/storage@6.19.0
  - @opengeni/tool-gateway@6.19.0
  - @opengeni/vaults@6.19.0
  - @opengeni/network@6.19.0
  - @opengeni/xai-subscription@6.19.0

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

### Patch Changes

- d83e5f2: Two workspaces can now add the same Microsoft Dynamics environment. A workspace's Dynamics entry no longer stores its address in the catalog's `mcp_url` column, which is unique across workspaces, so adding an environment another workspace already uses no longer fails with an internal error. Reads still return the address as `mcpUrl`.
- Updated dependencies [f313a0e]
- Updated dependencies [6813960]
- Updated dependencies [9188c1d]
- Updated dependencies [3bc721a]
- Updated dependencies [d83e5f2]
- Updated dependencies [3105a8b]
- Updated dependencies [d83e5f2]
- Updated dependencies [ea2f259]
- Updated dependencies [07a9375]
- Updated dependencies [3d2f6ed]
- Updated dependencies [35a2a06]
- Updated dependencies [d83e5f2]
- Updated dependencies [3c366a7]
- Updated dependencies [f318955]
- Updated dependencies [a16189c]
- Updated dependencies [89cf4ba]
- Updated dependencies [4c6c0a4]
- Updated dependencies [c1b19a8]
- Updated dependencies [917393e]
  - @opengeni/contracts@6.18.0
  - @opengeni/db@6.18.0
  - @opengeni/config@6.18.0
  - @opengeni/observability@6.18.0
  - @opengeni/runtime@6.18.0
  - @opengeni/network@6.18.0
  - @opengeni/capabilities@6.18.0
  - @opengeni/codex@6.18.0
  - @opengeni/documents@6.18.0
  - @opengeni/events@6.18.0
  - @opengeni/storage@6.18.0
  - @opengeni/tool-gateway@6.18.0
  - @opengeni/vaults@6.18.0
  - @opengeni/xai-subscription@6.18.0

## 6.17.0

### Patch Changes

- 8073ab6: Owners and admins can be asked to confirm admin changes with a passkey. With `OPENGENI_ADMIN_PASSKEY_STEP_UP=required`, changes to members, invitations, billing, API keys, shared integrations and settings from a browser need a session confirmed with a passkey: signed in with one, or confirmed once in that session. Creating a personal API key needs it too for an owner or admin. Otherwise the API refuses with `ADMIN_PASSKEY_STEP_UP_REQUIRED` and the console asks for the passkey, then sends the change again; the session stays confirmed until it ends. The phone app, and agents and personal API keys acting for a person, are not asked. Migration 1365 adds `auth_sessions.mfa_verified_at`.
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

- d189da5: Integration OAuth (MCP connectors such as Gmail, and built-in provider integrations) now finishes only in the browser that started it. A start from a signed-in browser sets a short-lived HttpOnly binding cookie (host-only `__Host-` on https) whose hash is signed into the state. A desktop-app or native-app start finishes only where the same person is signed in. Any other callback is refused as `browser_mismatch` before anything is exchanged or saved, so a consent link sent to someone else can no longer connect their account to the sender's workspace. Connect attempts started by a signed-in person may return only to this deployment's own origins (published Sites are not trusted). Host products using their own keys or delegated tokens are unchanged.
- deccb54: Your GitHub's action approvals have a fourth choice, **Settings and deletions** (group `sensitive` in `GET`/`PATCH /v1/workspaces/:workspaceId/github/action-policies` and the `updateGitHubActionPolicy` app action), next to Create and update work, Submit reviews and Merge pull requests. It covers what agents do as the person with `gh` and Git that is hard to undo: repository settings, secrets, variables and environments, deletions, tag and default-branch rewrites, and requests the gateway doesn't recognise. These used to ask every time with no way to change it; they now follow this choice. It defaults to Ask, so nothing changes until the person picks Allow (or Block). A connection-wide Allow for every GitHub tool doesn't cover it, and a connection-wide Block covers it only while it has no choice of its own. Writes whose repositories the gateway can't confirm (account and organization writes, unreadable requests, unresolvable GraphQL nodes, judged per GraphQL mutation so a bundled write on an allowed repository can't vouch for another) still always ask while the person allows only chosen repositories (or removed one from the chat), because the repository allowlist can't apply to them; with All my repositories at write access they follow the policy too. An approved request that is sent again keeps the policy action it was recorded under, so it still runs if the gateway classifies it differently the second time. The workspace app has no such group: a personal actor's `groups` carries `sensitive` (`PersonalGitHubActionPolicyGroup`, also the type of the update request's `group`), and setting it for the app answers 400.

  Deleting or force-updating an agent's own branch now follows Create and update work when `gh` encodes the branch's slashes (`git/refs/heads%2Fmy%2Fbranch`, as `gh pr merge --delete-branch` sends), instead of always asking.

- e3cb3c1: Your GitHub accepts repository owners whose logins contain an underscore, as enterprise managed users' do (`octocat_acme`). Choosing, searching, attaching and using such repositories now works everywhere personal GitHub checks an owner: the repository chooser and its stored selection (migration 1370 widens the database check, 1371 validates it), a typed repository URL in the chat's repository picker, agent-created workers and schedules, the `gh` gateway, the account repository tools and the repository identity shown to the agent. Owners still need 1 to 39 letters, digits, `-` or `_`, starting with a letter or digit. The documentation also states that a schedule an agent saves with Your GitHub repositories runs as the person only while those repositories stay in their chosen list (or All my repositories) and the account stays connected, and never falls back to the workspace's GitHub app.
- f2b4d85: A dictation or recording whose speech-to-text request hangs no longer sits in "Transcribing" until the connection ends and Temporal's 30-second retry comes round. A provider can now declare the request timing it documents (`requestTiming` on a speech-to-text provider): Azure Speech's fast transcription answers faster than real time and recommends retrying transient failures after 2, 4, 8, 16 and 32 seconds. A request unanswered after its audio's length, or one that fails with a transient error, is sent again on that schedule; a late request keeps running beside its retry and whichever answers first is used, and the others are stopped. Rate limits and permanent failures still end the request at once, and after the provider's recommended retries the activity's own retry takes over as before. Providers that declare nothing are sent once, as before.

  Each failed provider request is now logged ("Transcription provider request failed") with the provider, which request it was, how long it ran, our error code and what the provider said: its HTTP status, error code, scrubbed message and request id (Azure's `apim-request-id`), or the transport's code and message when the connection dropped. The observability boundary admits `providerRequestId`, `providerErrorMessage` (scrubbed and bounded like a client error message) and `recordingPurpose` under their own grammars. "recording processed" and "recording transcript failed" now give their code as `reason` instead of `errorCode`, which the boundary read as an operational error and reduced to a bare `OperationError`.

- 7797a90: Creating a session no longer waits for Temporal. The create commits the session, its first turn and its workflow-wake outbox row in one transaction, then answers; the immediate workflow wake and live event fanout still start right after that commit, but in the background. A slow or stalled Temporal now delays only when the run starts, not the create request. If that immediate wake fails or the process stops before it is sent, the owed outbox revision is delivered by the control worker's existing wake dispatcher, as for other wakes. A wake failure therefore no longer turns an already-accepted create into an error response. Idempotent create replays re-send their wake the same way.
- bd3671d: A subscription that is out of credit no longer stops dictation: with the workspace's "try another provider" setting on, the audio goes to the next provider, and the spent one is tried last for that workspace for 15 minutes.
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

- Updated dependencies [8073ab6]
- Updated dependencies [43aa19d]
- Updated dependencies [65809d3]
- Updated dependencies [c72631f]
- Updated dependencies [b1b69fc]
- Updated dependencies [10c2cce]
- Updated dependencies [deccb54]
- Updated dependencies [849c7f8]
- Updated dependencies [668c5ed]
- Updated dependencies [abd1271]
- Updated dependencies [e3cb3c1]
- Updated dependencies [1fcdfaa]
- Updated dependencies [f2b4d85]
- Updated dependencies [2a1d906]
- Updated dependencies [8f94b2c]
- Updated dependencies [241ce71]
- Updated dependencies [b2372f2]
  - @opengeni/config@6.17.0
  - @opengeni/contracts@6.17.0
  - @opengeni/db@6.17.0
  - @opengeni/runtime@6.17.0
  - @opengeni/observability@6.17.0
  - @opengeni/documents@6.17.0
  - @opengeni/storage@6.17.0
  - @opengeni/capabilities@6.17.0
  - @opengeni/codex@6.17.0
  - @opengeni/events@6.17.0
  - @opengeni/tool-gateway@6.17.0
  - @opengeni/vaults@6.17.0
  - @opengeni/network@6.17.0
  - @opengeni/xai-subscription@6.17.0

## 6.16.0

### Patch Changes

- Updated dependencies [fb19875]
- Updated dependencies [7c610c5]
- Updated dependencies [54dc5da]
- Updated dependencies [4c84667]
- Updated dependencies [01feadc]
  - @opengeni/contracts@6.16.0
  - @opengeni/db@6.16.0
  - @opengeni/runtime@6.16.0
  - @opengeni/xai-subscription@6.16.0
  - @opengeni/capabilities@6.16.0
  - @opengeni/codex@6.16.0
  - @opengeni/config@6.16.0
  - @opengeni/documents@6.16.0
  - @opengeni/events@6.16.0
  - @opengeni/observability@6.16.0
  - @opengeni/storage@6.16.0
  - @opengeni/tool-gateway@6.16.0
  - @opengeni/vaults@6.16.0
  - @opengeni/network@6.16.0

## 6.15.0

### Patch Changes

- e6eeb48: Agents can start workers that act as the person on GitHub. A session or scheduled task an agent creates from its own turn may name a personal repository with just `uri`, `ref` and `connectionType: "github_personal"`; the server fills in the provider, credential binding, repository ID and access from the calling turn's Your GitHub delegation, capped at what that turn holds, in both chosen-list and All my repositories mode. A partly specified resource (for example one copied without `access`) is completed the same way, and any binding or repository ID it carries must match. A repository outside the delegation, more access than the turn holds, a repository removed from the chat, or a turn without Your GitHub access is refused with a message saying why and what fixes it. A child may also check out another ref of a repository its parent holds as the person.

  `github_connect_link` reports `personal.allRepositories` (`{ enabled, access }`) next to `repositoryCount`, so agents know the person allowed all their repositories and no longer ask them to pick repositories. Its description and the Your GitHub identity guidance mention the mode only where the deployment offers it.

- a5e190e: Agents can change who can see an existing Site, for the person they act for, with the same rules as the Site page: `sandbox_file_publish` with the Site's `artifactId` and `visibility` shares it with the workspace or makes it Only me at the same link, instead of publishing a copy. Only the Site's owner (or their agent) can change it, sharing needs permission to publish Sites, and Only me must be allowed for the owner. The result says who can now open the Site.
- 1050d28: X and Reddit no longer offer a Connect that can only fail. When the deployment has no OAuth client for the provider in `OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON`, their catalog entries now carry `runtime.operatorOAuthClient.configured: false` and the usual setup note, so `capability_catalog_search` reports them as unavailable, `capability_authorization_request` posts no card, and the Capabilities page treats them like other integrations missing an operator OAuth client. Before this, the chat's Connect card for X went straight to a 503 from the OAuth start, shown only as "Opengeni couldn't finish the request". Existing accounts stay listed and manageable.
- 8e15b0b: Return one `artifact:<id>` Markdown link form in new native-artifact, Site, file-publication, and report-delivery tool receipts, and teach the same form in artifact Skills. Static prompts, existing stored messages and tool receipts are not rewritten; older console-path links remain readable by the renderers.
- Updated dependencies [708848c]
- Updated dependencies [a5e190e]
- Updated dependencies [b110015]
- Updated dependencies [20e9d79]
- Updated dependencies [5164413]
- Updated dependencies [5525e63]
- Updated dependencies [e5c3dcd]
- Updated dependencies [60d067d]
- Updated dependencies [bf236a6]
- Updated dependencies [da60317]
- Updated dependencies [c867798]
- Updated dependencies [19ab8c3]
- Updated dependencies [cd033ae]
- Updated dependencies [464e61f]
- Updated dependencies [a8137d2]
- Updated dependencies [3bab763]
- Updated dependencies [b81b7be]
- Updated dependencies [98fb3c7]
- Updated dependencies [1a1de47]
- Updated dependencies [f92ff08]
- Updated dependencies [2107e6f]
- Updated dependencies [060c983]
- Updated dependencies [bf804ef]
- Updated dependencies [dfeab20]
- Updated dependencies [ab4941f]
- Updated dependencies [e3df016]
- Updated dependencies [dea4920]
- Updated dependencies [b0fce89]
- Updated dependencies [05ac4a2]
- Updated dependencies [9885d37]
- Updated dependencies [6c6eac9]
- Updated dependencies [c71c1d1]
- Updated dependencies [329ad8f]
- Updated dependencies [f22647a]
- Updated dependencies [3721c96]
- Updated dependencies [8e15b0b]
- Updated dependencies [850b4d5]
- Updated dependencies [4459bd7]
- Updated dependencies [ee44e4b]
  - @opengeni/contracts@6.15.0
  - @opengeni/runtime@6.15.0
  - @opengeni/config@6.15.0
  - @opengeni/db@6.15.0
  - @opengeni/codex@6.15.0
  - @opengeni/observability@6.15.0
  - @opengeni/capabilities@6.15.0
  - @opengeni/documents@6.15.0
  - @opengeni/events@6.15.0
  - @opengeni/storage@6.15.0
  - @opengeni/tool-gateway@6.15.0
  - @opengeni/vaults@6.15.0
  - @opengeni/network@6.15.0
  - @opengeni/xai-subscription@6.15.0

## 6.14.0

### Patch Changes

- 23964f7: More access fixes now start a blocked chat's saved message by themselves. These are a reactivated organization member (by an admin or through external identity reactivation), an accepted invitation, an organization admin's workspace access grant, external first-use and stated memberships, explicit external member onboarding, and Slack access approval. A restored organization membership releases saved messages in every workspace of that organization (`releaseMembershipBlocksInOrganization` in `@opengeni/core`, `listOrganizationWorkspaceIds` in `@opengeni/db`). As before, each message starts exactly once, and a paused chat waits until it is resumed.
- c976c87: Agents have one text, their Instructions: First message is gone from the agent editor, the agent page, export, `bot_template_save` and the docs. The editor is icon, name, what it helps with, Instructions, Remember across chats and who can use it. Starting a chat with an agent (`?agent=`, or an older `?botTemplateId=` link) selects it and leaves the composer as it is.

  Nothing is dropped or migrated. Every read joins an existing First message after the Instructions as its own paragraph, led by "When a chat starts:" so one-time setup stays for the start of a chat (`agentInstructionsWithFirstMessage` in `@opengeni/contracts`, `agentInstructionsSql` in `@opengeni/db`), so the editor, the API, Slack and a chat's agent layer all see the same text, and a chat with such an agent now follows it as part of its Instructions. The next change to the agent stores the joined text with an empty First message, unless the two together pass the 20,000-character limit, when both are kept as they were; the editor then saves other changes and asks to shorten the Instructions only when they are edited. The legacy `bot_templates` and `slack_agents` rows copy what is stored, never a cut text, so an older server writing them back during a rollout loses nothing. `Agent.firstMessage` is always empty and `hasFirstMessage` false; the fields stay for older clients. `firstMessage` on create and update, `bot_template_save`'s `firstMessage` and `setupInstructions`, and `/bot-templates` `setupInstructions` are still accepted and become Instructions. `/bot-templates` lists only agents made as templates, with their Instructions as `setupInstructions`. The `first_message` column stays.

  The agent icon picker opens on the emoji choices and colours, also for a new agent with no icon yet. Browsing the tabs or a colour chooses nothing; picking an emoji, icon or letters makes it the icon, in the colour browsed. Before, it showed only the Emoji, Icon and Letters tabs until one was clicked.

  "Remember across chats" is a switch in the agent form, and new agents start with it on: from the app form (including Make this an agent) and from a chat's `bot_template_save`, which now also creates the agent's Memory collection and reports in its result's `memory.status` whether that collection is `ready`, `pending_review`, `learning_off` or `not_saved`, with a note for the person. Saving the agent in the app sets up a missing collection. Agents made from a Slack proposal already started with Memory on. Existing agents keep their setting, and `CreateAgentRequest.memoryEnabled` still defaults to off when the API caller omits it.

- 4664732: Dependencies with known vulnerabilities are upgraded to fixed releases: `hono` 4.13.17 (`@opengeni/core`), `zod` 4.6.7 (`@opengeni/runtime`) and `katex` 0.18.11 (`@opengeni/react`). Behavior is unchanged.
- 91320a4: A page whose sign-in is gone now stops instead of polling on. A request refused because its sign-in expired, was revoked or its cookie lapsed answers HTTP 401 `unauthenticated` with `details.code` `session_missing` (no sign-in sent) or `session_expired` (a sign-in cookie or app credential that no longer signs anyone in); another credential that is not accepted, such as an API key, is `credential_invalid`. Route-rejection metrics and logs carry the same reason instead of `unclassified`. The web app hears the first such refusal, confirms with the session read, and leaves the signed-in app at once, so its polling and streams stop and the sign-in page shows; inside the desktop app the window's sign-in is renewed and the page reloads.

  The desktop app also stops its window being signed out while the app stays signed in. Its window shares the device's session, which is renewed at most once a day by whichever request comes first. When that was one of the app's own requests (it polls the inbox, also right after the computer wakes), the renewal never reached the window's cookie, so the cookie lapsed a week after it was last set. The app now sends its own requests with the window's cookies, and a request that renews the session returns the renewed window cookie with it.

  `@opengeni/contracts` adds `AUTHENTICATION_REQUIRED_REASONS`, `AuthenticationRequiredReason` and `isSignInLostRejection`. `@opengeni/core` adds `AuthenticationRequiredRefusal`. The app state's host can pass `subscribeSignInLost`.

- Updated dependencies [23964f7]
- Updated dependencies [c976c87]
- Updated dependencies [cb3cf2c]
- Updated dependencies [936423e]
- Updated dependencies [6ae0528]
- Updated dependencies [4664732]
- Updated dependencies [e33947d]
- Updated dependencies [537656b]
- Updated dependencies [3b853ca]
- Updated dependencies [dd11dad]
- Updated dependencies [ec9cfe4]
- Updated dependencies [68b9dc4]
- Updated dependencies [c243348]
- Updated dependencies [91320a4]
- Updated dependencies [c7ba98b]
- Updated dependencies [cbb6761]
- Updated dependencies [f80cd7a]
- Updated dependencies [5628a56]
- Updated dependencies [c472500]
- Updated dependencies [0b65ea4]
  - @opengeni/db@6.14.0
  - @opengeni/contracts@6.14.0
  - @opengeni/storage@6.14.0
  - @opengeni/config@6.14.0
  - @opengeni/runtime@6.14.0
  - @opengeni/observability@6.14.0
  - @opengeni/documents@6.14.0
  - @opengeni/events@6.14.0
  - @opengeni/capabilities@6.14.0
  - @opengeni/codex@6.14.0
  - @opengeni/tool-gateway@6.14.0
  - @opengeni/vaults@6.14.0
  - @opengeni/network@6.14.0
  - @opengeni/xai-subscription@6.14.0

## 6.13.0

### Patch Changes

- b15212e: A message that couldn't start because of access now starts by itself once that is fixed. When its machine is allowed for the chat, the sender's workspace access is restored, or the chat moves to a machine it may use, the saved message is released and started exactly once. A paused, cancelled or edited chat is left alone, and a claim that raced the change is re-read instead of parked. The "Recheck access" button is gone. The notice says what is blocking the message and offers the one action that fixes it: the machine's owner gets "Allow for this chat", others learn who can allow it, and lost membership names a workspace admin. Only an unknown failure offers "Try again". A claim refused because a personal machine isn't approved now reads as "Machine access needed", not as a generic permission check. `useSessionStart` adds `allowMachine`, `needsMachineAccess` and `refresh`, and `@opengeni/react` exports `allowMachineForChat`, `sessionAdmissionNeedsMachineAccess` and `sessionAdmissionMachineAccessCopy`.
- 67905a7: Workspace budgets and the per-person Personal workspace limit can now be set without extra configuration: `OPENGENI_USAGE_ALLOWANCES_ENABLED` defaults to `true`. It was a rollout gate whose precondition (every API and worker enforcing allowances) always holds now that a release only runs past the 0977 migration baseline, yet it stayed off unless an operator found and set it. `false` still refuses new budgets and limits; existing ones stay enforced and can be removed. Organization settings → Billing → Personal workspaces also shows a plain sentence when a limit can't be saved instead of the raw API error.
- Updated dependencies [b15212e]
- Updated dependencies [83d6c60]
- Updated dependencies [1c7aa2a]
- Updated dependencies [67905a7]
  - @opengeni/db@6.13.0
  - @opengeni/runtime@6.13.0
  - @opengeni/contracts@6.13.0
  - @opengeni/config@6.13.0
  - @opengeni/documents@6.13.0
  - @opengeni/events@6.13.0
  - @opengeni/capabilities@6.13.0
  - @opengeni/codex@6.13.0
  - @opengeni/observability@6.13.0
  - @opengeni/storage@6.13.0
  - @opengeni/tool-gateway@6.13.0
  - @opengeni/vaults@6.13.0
  - @opengeni/network@6.13.0
  - @opengeni/xai-subscription@6.13.0

## 6.12.0

### Minor Changes

- 64fd53f: An agent can now ask to attach a repository the workspace GitHub App offers to its own chat with the new first-party `github_repository_attach` tool. Every call waits for a person's approval through the ordinary tool approval card, in the app and in the Slack thread of a chat started from Slack. The card names the repository, the branch and the access, and says when a person removed the repository from the chat earlier. Where nobody can answer, such as a scheduled or unattended run, the call is refused.

  The API attaches only a call a person approved for exactly that repository and branch, from the same workspace GitHub App catalog and `github:use` permission as the repository picker, and never an archived or empty repository. The repository joins the chat's repositories as best effort (`optional`), ends any earlier removal record, and is one of the chat's repositories from the next turn. Asking for a repository the chat already has reports the branch it has, and a repository the App has since stopped offering no longer blocks attaching another. A new `session.resources.added` event records it.

  `@opengeni/core` adds `attachSessionRepositoryResource`, `@opengeni/db` adds `listPersonApprovedFirstPartyToolCalls`, and the timeline shows the call as "Attaching a code repository".

  An approval card for a first-party call whose review states its target facts now lists those facts, in the app and in Slack, as app action cards do; the call's raw arguments stay in Details. The Slack bot message card shows its channel and message this way too.

- bd4f53a: A new Slack task now starts with the repositories in the person's new-chat form, the same ones a new chat in the app would start with, instead of up to five repositories gathered from every session the person used in the last 30 days. It keeps the existing limits: at most five, in form order, only through the workspace GitHub App catalog on each repository's default branch, archived and empty repositories skipped, and every one best effort. A form with no repositories starts the task with none. Connectors, Opengeni tools, Sandbox Environment and compute still follow the workspace defaults, and an explicitly chosen model still carries over.

  `@opengeni/core` adds `getActorNewSessionStartChoices`, which reads the form once and returns the explicitly chosen model policy and the form's repositories. `getActorNewSessionModelChoice` is unchanged.

  Breaking: `@opengeni/db` removes `listRecentSessionRepositoryResources`, which only served the old Slack selection.

- c0b9f88: Add workspace-scoped stateless typed decisions with SDK `decide`. Reuse the
  deployment's configured decision model, chat-completions authority, usage settlement
  and residency checks. Calls are deployment-funded, independent of customer agent
  allowances, with optional tenant-label attribution and off-path usage receipts.
  Preserve typed refusals and reported, estimated and unknown provider costs.

### Patch Changes

- 6c69279: Connections that need attention now lead every connection list, including the short preview before "View all connections", so a problem is never hidden further down. Google Calendar, Google Drive, 1Password, Codex Apps and Mobbin show their brand marks instead of a letter, Jira & Confluence uses the Atlassian mark instead of an unreadable wordmark, and a test fails when a reviewed or built-in connector has no logo.
- 4eb53af: Reduce chat-open database work by reusing bounded request authorization and catalog inputs, activating read-only external identity lookup, and avoiding redundant session and voice projections. Fresh stream authorization and write-path fences remain live.
- 85622d5: A continued turn (a goal continuation, a wake-up, a command or child result) now resolves its connector accounts inside the turn claim with far fewer database round trips. Each fact the resolution needs is read once: workspace membership, the Personal-workspace check, the person's own accounts and the logins turned on in the workspace (now in one scope), and connection metadata (now one read per origin workspace instead of one per connection). The number of scopes and round trips no longer grows with the number of connectors. The checks, transaction, session lock and resulting accounts, delegations and gaps are unchanged.
- e9222e0: A chat whose automatically attached GitHub repository later loses access (the GitHub App is uninstalled, or the repository is taken out of it) no longer refuses every follow-up. Follow-ups used to re-check all of the chat's repositories and answer 422 "The request could not be accepted. Check your input and try again." for good, so Retry could never succeed. Now those optional repositories are left to the worker, which drops them for the turn and reports them as skipped. Repositories a message adds, and ones attached explicitly, are still checked. That refusal now carries `details.code: "github_repository_unavailable"` and the repository names, and the composer says which repository to remove or restore. Any other 400/422 Send refusal that has a server reason shows that reason instead of the generic "check your input". The SDK keeps short string lists in error `details`, for example `repositories` and `allowedLatencyModes`.
- 8cc1ddd: An agent moving its turn onto a personal (Only me) Connected Machine whose approval for the turn was used up, revoked or expired now gets a typed refusal instead of a raw database error. `sandbox_swap`, `sandbox_attach` and `run_on` return the new code `machine_access_required`, whose reason starts with "Machine access needed: this chat isn’t allowed to use “<machine>” right now.", and the chat stays on its current machine. That sentence now comes from one shared helper, `machineAccessNeededMessage` in `@opengeni/contracts`, used by the failed-turn banner, the worker's turn failure and the refusal.
- c63eeb2: A new chat whose draft has an Agent learning setting can be sent again. The composer saved Agent learning in the new-chat draft, but the server's check that Send matches the saved draft left it out, so every such Send was refused as a draft conflict and the person was told the draft kept changing in another tab. The check now compares every option a new-chat draft can hold, taken from the draft contract itself, and treats an Agent learning setting with nothing overridden as unset. The composer names another tab or window only when the draft really changed since its Send saved it; otherwise it stops retrying and says the message couldn't be sent.
- 2e1e9c6: Send always wins over the saved draft. Starting a new chat or sending in an existing chat now carries exactly what is in the box and is never refused because the draft changed, on web, the Mac app and mobile; retries stay safe through the message's client event ID.

  API change: `expectedNewSessionDraftRevision` on create and `expectedDraftRevision` on composer submit no longer make the server refuse a Send with `NEW_SESSION_DRAFT_CONFLICT` or `DRAFT_CHANGED`. They are now the revision the sender last saw, the basis for clearing the draft: after an accepted Send the server clears the draft only while it is still at that revision or holds exactly what was sent. Otherwise a newer draft typed on another device stays (composer submit returns it as `draft`) and the composer shows it. Composer submit now also accepts `expectedDraftRevision: 0`, meaning the sender saw no saved draft. Draft saves keep their revision checks.

  A person's other devices now follow their latest draft live through a private, content-free hint on the workspace live stream (`workspace.drafts.changed`), and typing over another device's edit saves on top of it instead of asking which draft to keep. Mobile new chats now clear the saved draft they were sent from. Against a server from before this change, a mobile new chat that the server refuses over its draft is retried once without the draft, as such servers always accepted.

- 8099970: A subscription speech service that is out of credit now says so. Subscription transcription reads the provider's refusal instead of discarding it, so xAI's "run out of credits" answer becomes an out-of-credit error rather than a generic failure; a failed dictation keeps that reason, and the composer and phone dictation tell you the speech-to-text service is out of credit. Phone dictation no longer says to retry when you're back online after the speech service itself failed.
- bee1e4c: With `busySend: "steer"`, a message sent while a turn runs now always reaches that turn, even when the client's copy of the session is a few seconds behind. The composer used to pick Steer or Send from its own view of the session, so a Send right after a turn started could be queued and answered only after the turn finished. It now submits the new `delivery: "steer_or_send"` (accepted by `steerMessage` and draft submits), and the server resolves it under the same locks that start and settle turns: it steers a running or just-starting turn, starts a turn when the session is idle, and queues without resuming when it is paused. Only the resolved `steer` or `send` is recorded, so nothing the model sees changes. Exact retries replay the first decision. Plain `send` and explicit Queue are unchanged, and the composer falls back to its own choice against a server without `steer_or_send`.
- 1445841: Pausing the whole workspace now stops turns waiting for subscription capacity, as a chat's Pause already did: the wait is released, the "continues by itself" notification is withdrawn, and Resume continues the turn, announcing the wait again if capacity is still missing.
- Updated dependencies [64fd53f]
- Updated dependencies [2aa8ba4]
- Updated dependencies [7332869]
- Updated dependencies [34ff418]
- Updated dependencies [d29c500]
- Updated dependencies [43d3a37]
- Updated dependencies [831f2ef]
- Updated dependencies [4eb53af]
- Updated dependencies [281af3a]
- Updated dependencies [af5b686]
- Updated dependencies [2117a2d]
- Updated dependencies [a898141]
- Updated dependencies [26c2fbd]
- Updated dependencies [85622d5]
- Updated dependencies [e9222e0]
- Updated dependencies [f8b792f]
- Updated dependencies [f817cf5]
- Updated dependencies [8cc1ddd]
- Updated dependencies [a43ce53]
- Updated dependencies [c63eeb2]
- Updated dependencies [33a26d7]
- Updated dependencies [a64e6e4]
- Updated dependencies [98938f0]
- Updated dependencies [3929153]
- Updated dependencies [ccb5188]
- Updated dependencies [752da12]
- Updated dependencies [a17033b]
- Updated dependencies [2e1e9c6]
- Updated dependencies [2e749ad]
- Updated dependencies [bd4f53a]
- Updated dependencies [fcdf7de]
- Updated dependencies [76da55e]
- Updated dependencies [bee1e4c]
- Updated dependencies [94360cf]
- Updated dependencies [913e2b4]
- Updated dependencies [f1999bf]
- Updated dependencies [c0b9f88]
- Updated dependencies [00dd24b]
- Updated dependencies [1445841]
  - @opengeni/config@6.12.0
  - @opengeni/contracts@6.12.0
  - @opengeni/db@6.12.0
  - @opengeni/runtime@6.12.0
  - @opengeni/observability@6.12.0
  - @opengeni/events@6.12.0
  - @opengeni/network@6.12.0
  - @opengeni/documents@6.12.0
  - @opengeni/storage@6.12.0
  - @opengeni/capabilities@6.12.0
  - @opengeni/codex@6.12.0
  - @opengeni/tool-gateway@6.12.0
  - @opengeni/vaults@6.12.0
  - @opengeni/xai-subscription@6.12.0

## 6.11.0

### Minor Changes

- 7e92bda: Agents API: `/v1/workspaces/:workspaceId/agents` lists, reads, creates, changes (with `expectedVersion`) and deletes agents, with revisions, an agent's chats (yours or everyone's; Only me chats and Slack DMs only for their owner) and Slack availability per installation (turn on or off, open, channels, intro). Every Instructions or First message change is a new revision recording who made it. Writes keep the legacy `bot_templates` and `slack_agents` rows in sync for older releases. `CreateSessionRequest.agentId` starts a chat bound to the agent and its current revision (`Session.agentId`; an Only me agent's chat is Only me and cannot be shared later; a shared chat never reads an Only me agent's Instructions); Slack agent chats are bound the same way and no longer copy the agent's Instructions into the chat's instructions. Bot templates (listing agents with a First message), the Slack agent routes and their MCP tools keep working on top of agents; editing a bot template now needs whoever saved it or a workspace admin. New exports: the agent contracts (`Agent`, `AgentSummary`, `AgentRevision`, `AgentChat`, `AgentSlackAvailability`, request and response schemas, `AGENT_ERROR_CODES`, `agentInitialsAvatar`), the SDK client methods `listAgents`, `getAgent`, `createAgent`, `updateAgent`, `deleteAgent`, `listAgentRevisions`, `listAgentChats`, `listAgentSlackInstalls`, `putAgentSlackAvailability`, `deleteAgentSlackAvailability`, `listAgentSlackChannels` and `postAgentSlackIntro`, and the agents data layer in db.
- ee15e95: Agent Memory rules: one switch. With Memory on, an agent's chats read its collection (including unreviewed entries, labelled as such) and its other shared chats; only chats whose audience matches the collection save to it, so private chats of a shared agent only read, and the Knowledge write tools refuse otherwise (`agent_memory_read_only`), also for collections inside it. An agent's Slack DMs save no Knowledge at all: their session rows are shared, so a save would reach workspace Knowledge (the old DM leak). A chat with an Only me agent other than its owner's Only me chat (one shared later) neither reads nor writes its Memory and lists no other chats. With Memory off, the collection is not read (`agent_memory_off`), nothing is saved into it and `slack_agent_chats` lists nothing. App chats started with an agent get the same Memory guidance and `slack_agent_chats`. `bot_template_save` now makes an agent with standing `instructions` and an optional `firstMessage` (`setupInstructions` still works as the First message) and returns `{ ok, agent }` instead of `{ template }`. New exports: `agentMemoryAccess`, `agentMemoryGuidance`, `agentMemoryReadOnlyMessage`, `agentMemoryUnreadableMessage`, `AGENT_MEMORY_UNREADABLE_MESSAGE` and `AGENT_MEMORY_NOT_THIS_CHAT_MESSAGE` (core) and `getSessionAgentMemoryState` (db).
- e10e748: Add configurable organization credit alerts, durable recipient/email receipts,
  unusual-spend detection and billing-authorized notification APIs. Expose settings
  and notices in the SDK without charging money or leaking organization billing
  events into workspace feeds.
- 3f64150: Your GitHub can use **All my repositories** (offered once `OPENGENI_GITHUB_PERSONAL_ALL_REPOSITORIES_ENABLED` is on, after every API and worker runs this release; `allRepositoriesAvailable` on the connection status), read only or read and write, instead of a chosen list: any repository the person can currently reach on GitHub works in chats, the git broker and the `github_personal__*` tools, checked live with GitHub (cached for a minute; renamed repositories are followed). A repository a person removed from a chat stays refused in that chat. The chosen list is kept, so switching back restores it; turning the mode off, or narrowing it, ends work accepted before, even if it is turned back on. Catalog items keep `selectedAccess` as the saved choice and add `effectiveAccess`, the access usable now. Repository search in the chooser and the session picker now asks GitHub, so it finds repositories beyond the first 100 (`query` on the personal repositories list; `allRepositoriesAccess` on the selection state and the replace request). New read tools work without a sandbox: `organizations_list`, `owner_repositories_list`, `workflow_runs_list`, `workflow_run_get` and `workflow_job_logs_get` (bounded, tail first, paged, read with HTTP ranges from the log storage). `organizations_list` comes from the person's repository access, which the connection's `repo` scope allows. One shared check, `checkPersonalGitHubRepositoryAccess` in `@opengeni/core`, decides repository access for every caller, including the `gh` gateway. GitHub REST bridge bodies and commit messages (issues, pull requests, comments, reviews, merges) keep their line breaks and tabs instead of being rejected as invalid.
- 6abf872: Integration Knowledge sync is fully removed. A migration deletes the leftover Knowledge source sync tasks with their runs, sync state and wakes, and any saved `knowledge_source` facets; Automations no longer show "Sync retired" and the integration facets panel no longer shows "Retired" sources. Native Google Drive and Atlassian source connections left from the old sync stay hidden and inert; the generic connection DELETE still revokes them. Schedules only run agent turns. The native Google Drive and Atlassian source OAuth, callbacks, lifecycle and source routes are gone; Google Drive, OneDrive and Atlassian keep working through their agent-tool connections.

  - Removed internal entry points: `@opengeni/documents/google-drive`, `@opengeni/documents/atlassian` and `@opengeni/contracts/google-drive-native-retirement`. `@opengeni/contracts/knowledge-source-sync-retirement` now exports only `KNOWLEDGE_SOURCE_SYNC_RETIRED_MESSAGE`, and `@opengeni/contracts/atlassian-native-retirement` only the historical tool names.
  - Removed internal `@opengeni/contracts` root exports: `KnowledgeSourceSyncScheduleControl`, `scheduledTaskKnowledgeSource`, `requireScheduledTaskKnowledgeSource` and `knowledgeSourceAgentConfig`.
  - The `OPENGENI_GOOGLE_DRIVE_CLIENT_ID`, `OPENGENI_GOOGLE_DRIVE_CLIENT_SECRET`, `OPENGENI_GOOGLE_DRIVE_SYNC_*`, `OPENGENI_GOOGLE_DRIVE_PROVIDER_*`, `OPENGENI_ATLASSIAN_CLIENT_ID` and `OPENGENI_ATLASSIAN_CLIENT_SECRET` settings are no longer read.
  - Public SDK surface is unchanged until the next major: `browseAtlassianSources`, `saveAtlassianSources`, `setAtlassianLifecycle`, `transitionGoogleDriveLifecycle`, `browseGoogleDriveFacetSource`, `saveGoogleDriveFacetSource`, `disconnectGoogleDriveConnection`, `CreateKnowledgeSourceSyncScheduledTaskRequest`, `agentConfig.knowledgeSource` and `KnowledgeSourceSyncRunSummary` are deprecated. Their routes answer 410, except `disconnectGoogleDriveConnection`, which now revokes through the generic connection DELETE.

### Patch Changes

- 8d1edfc: Self-hosted operators can let API-origin work (organization access keys, embedded products) use the organization's own connected subscriptions with `OPENGENI_API_CONNECTED_SUBSCRIPTIONS_ENABLED=true` (`apiConnectedSubscriptionsEnabled`, default `false`). It is deployment configuration on the API and worker processes, never a request or tenant setting. With it on, agent turns, goals, schedules, stateless model calls, transcription, realtime voice, titles, model lists and defaults no longer refuse or skip connected subscriptions for API work; paid-plan requirements still apply where credit billing is active. Off, API selections of a subscription still return `403 subscription_api_unavailable`, as before. The operator is responsible for its provider's terms.
- 5dabaa2: Archived chats now read as Archived everywhere, never as "Cancelled". Archiving a chat stops its running work, which leaves the session's internal status `cancelled`; the chat header, sidebar row and hover card, session tiles, sub-agent list, inspector, conversation divider, empty state and composer placeholder (web and native) now show the archive instead, with the existing read-only notice and Continue in a new chat. `sessionDisplayStatus` returns the new `archived` display status for archived sessions, and `sessionArchived` and `sessionStatusItemDisplayStatus` are exported. The packaged conversation is read-only for archived chats too, and `session_get` reports the archive as soon as a chat is archived, before its content is stored.
- d8e2bbc: Normalize automatic top-up journal grants for legacy/custom migration owners in
  an additive migration, preserving append-only intent before role reprovisioning.

  Run automatic top-up reconciliation through the API lifecycle and atomically enqueue owner notifications in the shared billing outbox, preserving replay snapshots and disabled-mode recovery.

- f12070a: A turn that waits a long time for subscription capacity is no longer silent, and switching the chat's model or pausing it now releases the waiting turn.

  A wait is long when its reset is at least 15 minutes away, unknown, or needs a person. When one starts, a worker's parent gets a `child_waiting_capacity` notice right away: it now carries `resetsAt`, names the provider correctly, says how to continue sooner (switch the worker's model with `session_set_model`), wakes the parent instead of waiting for its next turn, and the worker delivers it as soon as the wait is armed. A top-level chat's person gets an inbox notification with the reset time, withdrawn when the wait ends. Short waits stay quiet. `OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED` now defaults to on; every image since August 2026 understands these notices.

  Switching a chat's model moves a turn that is waiting for capacity onto the new model in the same commit, and the turn continues there now (the `session_set_model` receipt reports `capacityWaitingTurnContinuesNow`). Pausing a chat stops its capacity-waiting turn: the wait is removed and the turn waits for Resume, or for a model switch, like a paused running turn. A workspace pause still keeps the wait for Resume.

- a505ce8: OpenAI-compatible endpoint models can now reason at the levels they support. When a model is connected, Opengeni reads its levels and default from the endpoint's own `/models` listing (`supported_reasoning_efforts`, with the default in `default_reasoning_effort` or `reasoning_effort`), and an organization administrator can set or re-read them from each model's **Reasoning levels** button. The model picker then offers exactly those levels, and each request sends the chosen one as `reasoning_effort` (a level the model doesn't declare is sent as the nearest declared one below it); a model without levels gets no reasoning parameter, where before compatible requests carried whatever level the turn had, without any way to choose it. The reasoning text and cached input tokens these endpoints return are read back as on other Chat Completions routes. Organization endpoint models carry `reasoning` (`OrganizationCompatibleEndpointModel`); connecting an endpoint or adding a model accepts an optional `reasoning`; a new `PUT …/endpoints/:connectionId/models/:customModelId/reasoning` route and the SDK's `setOrganizationCompatibleEndpointModelReasoning` change them; and a workspace compatible connection's `directModelProvider` accepts an optional `reasoning`.
- 9b96f0e: Fresh compute sandboxes can now start with a Sandbox Environment's setup already done. Verification captures the set-up sandbox as a compute template, proves it with a separate cold boot, and new sandboxes start from it. Previously, every fresh compute sandbox ran the whole setup script again. Only environments with a setup script get a template. A template is tied to the compute image name and the deployment revision, so each release builds a new one. On compute, a version with setup that has no template, a failed or stopped build from an earlier release, and a build abandoned mid-way each ask once for a background build; a failed build of the current content waits for the next release. A build deletes only a template it created and no other build now owns. A capture is requested once and, if its answer is lost, found by name. A turn looks up the compute team once with a short timeout and remembers a failure briefly; a build never reuses a turn's failed lookup. A template deleted after it was chosen falls back to the plain image and the ordinary setup.
- 1ee6ee2: A compute sandbox whose guest agent stops answering is restarted where it is: its host ends its VM, forgets any saved memory image and boots it again from its files on the same host, without first archiving it (memory included) to object storage. Before, a restart was a hand-off of the whole sandbox, and on a slow store that archive could take hours while the host refused every wake, so every command failed with "sandbox was not ready". A hand-off that is still storing after two minutes now gives way to a wake: the wake cancels it and the sandbox runs on from its local copy, which stays the newest copy. Hosts also tell the server through the agent link while they hand a sandbox off; the server then no longer restarts that sandbox as unresponsive (the agent sees a plain "being moved or saved by its host" status instead of a restart loop) and `sandboxes_list` shows it as recovering, with `hostBusy: "handing_off"`, instead of ready. An older host without in-place restarts still gets the hand-off restart.
- b271f6d: An MCP event source whose provider's sign-in service is temporarily down no longer tells people to reconnect. The token resolver now reports a refresh that failed for a passing reason (token endpoint unreachable, 5xx, 408 or 429) through a new `onTransientRefreshFailure` option, and such a failure is retried like any outage and, if it lasts, reported as the service not answering. A rejected grant, or an access token the provider refuses when there is nothing to refresh it with, still asks to reconnect.
- b631728: An expired connector account is no longer invisible. When a refresh token is rejected and a connection moves to `needs_reauth`, the turn that hit it posts one inbox notice to the person who started that turn ("Gmail needs reconnecting", naming the account), deduplicated per connection. The turn notice for unavailable connectors now lists the accounts that need reconnecting with the day they stopped working, and `capability_catalog_search` says the same in the item's setup text and a new `setup.reconnect` list. `capability_authorization_request` takes an optional `connectionId` (picked automatically when exactly one account can be reconnected) and posts a card that reconnects that same account, instead of a fresh Connect card that could not finish because the account was already connected. The web and native cards show "Reconnect <service>" and skip the ownership choice.
- b05587f: A workspace's GitHub App repositories now follow GitHub. A repository added to a bound installation, including a new repository of an "All repositories" installation, appears for the whole workspace without reconnecting, and one removed from it stops being usable at once. The App's `installation_repositories`, `installation` and `repository` webhooks update every bound workspace (even with event triggers off), and every repository listing applies the list GitHub just returned, so a missed webhook repairs itself. Opening the new-chat repository menu re-reads the list. Bindings still need the original owner proof; following GitHub's later selection is the delegated behaviour, documented in `docs/github-app.md`. New Apps also subscribe to `repository` events.
- f9f18f9: Externally metered models priced only by a reviewed list rate (newer Codex catalog models such as GPT-6.1 Sol and GPT-6.1 Terra, SuperGrok and Claude subscription models) now record their equivalent credit cost on model usage. Previously the equivalent cost came only from debit prices, so these calls carried a list-price provider estimate but no equivalent cost, and usage and cost views showed 0 for them. The list rate still never becomes debit authority.
- f45c58f: MCP event subscriptions that poll a server now keep their MCP session between polls. Before, every poll opened a new session, so each `events/poll` came with a `server/discover` probe, `initialize` and `notifications/initialized` (and, after the type cache expired, `events/list`): about four requests where one was needed. The subscription pump now keeps one session per event source (one server with one sign-in), shared by all subscriptions on it, and reads the server's event types once per session. A session the server no longer knows (HTTP 404, or 400 for an unknown session) is replaced by a new one and the poll is sent again, once; a session that fails below the protocol is dropped so the next step starts afresh; one unused for 15 minutes is ended with an HTTP DELETE, as is every kept session when the pump stops. A server that refuses the `server/discover` probe is remembered as a 2025-era server, so its later sessions start with `initialize` directly. Each request still carries the source's current credential, so a refreshed token keeps the session. Kept sessions never hold a server-sent event stream open. Sessions are per process, so a restart or another replica opens its own on its first step. A subscription whose event type is missing from the types a session already read looks again once before it is blocked, so a newly offered type is found.
- ca69414: An MCP event subscription that polls now moves to webhook delivery once it can. Before, a subscription stayed on polling forever once it polled, so one created while its server offered only polling never moved to webhook after the server added it. Each subscription now records why it polls: `not_offered` (no webhook delivery on offer when last checked) or `callback_failed` (a webhook subscription failed), with the time (migration 1296 adds `poll_reason` and `poll_reason_at`). A polling subscription moves to webhook when its event type offers webhook and the deployment has a webhook address, unless its webhook failed less than a day ago; then it keeps polling and tries again after the day. The move subscribes with the last poll cursor, so the server replays what came after it and events are deduplicated by event id as before: nothing is lost or delivered twice. It stops polling only once the subscribe succeeds; if the attempt fails for any reason other than a sign-in or a refusal a person has to fix, the step polls instead and records `callback_failed`. A kept MCP session now reads the server's event types again at least hourly, so a newly offered delivery mode is noticed. Rows an older release moved to polling have no reason and are treated as `not_offered`.
- 2a02889: A meeting's speakers are told apart while it is still being recorded, so its transcript is ready sooner after it ends. While a meeting records, the worker goes through each audio track's new audio every minute or so (at most five minutes behind in a long meeting) and keeps the voice windows it found beside the audio; when the meeting ends, speaker detection only goes through what came after the last scan. Before, all of it was gone through after the end, which for an hour-long meeting took minutes. Results are the same either way. The kept windows are deleted once the transcript is made, and with the meeting's audio. The workflow client gains an optional `startRecordingSpeakerScan`; without it speakers are told apart only after the meeting ends, as before.

  A meeting's microphone and computer-audio tracks are also prepared and transcribed side by side instead of one after another.

- a31cd5d: Model usage is now charged its full price after use. Agent turns and single model calls used to settle through `applyCreditDebitUpToBalance`, which debited at most the eligible balance left at settlement, so parallel or long calls that cost more than what remained were recorded as usage but never fully charged. They now settle through `applyCreditDebitAfterUse`, like voice input, Knowledge search, web search and Sites: covering promotional and plan credit pays first where it is eligible (with the credit policy revision the call was admitted under), API-origin use is still paid from credits only, and any shortfall takes general credit below zero, which later grants and top-ups net against. Admission is unchanged. A retry never charges a settled response again, including a zero-cost or capped receipt written by an earlier release. `applyCreditDebitAfterUse` accepts `creditPolicyRevision` and returns `grantDebitedMicros`; the unused `applyCreditDebitUpToBalance` and `planCreditDebit` are removed.
- 650e54a: Agents no longer offer a Connect card for an integration this deployment cannot connect: its setup is switched off by the operator (for example Google connectors with `OPENGENI_GOOGLE_CONNECTOR_SETUP_ENABLED=false`), or the provider needs an operator OAuth client that is not configured. `capability_catalog_search` reports such entries as `setup.status: "unavailable"` with no `nextAction` and the catalog's note as the detail, `capability_authorization_request` returns `unavailable` without posting a card, and tool search no longer names them as connectable. A card already in a chat shows that the integration can't be connected here instead of a Connect button. The rule is the one the Capabilities page already used to hide these entries, now shared as `deploymentCannotConnect` in `@opengeni/contracts/personal-integration-setup`. Integrations that are already on keep working and stay manageable. Catalog entries missing their operator OAuth client now carry a note saying so.
- 1b8dc89: Migration 1272 grants the runtime role EXECUTE on the organization vault list (1218) and the organization machine and rig list (1224), which both withheld it for one release. Readiness and provisioning now require them, and `GET .../organization-vaults`, `GET .../organization-machines` and `GET .../organization-rigs` always list every organization one wherever it works. Their `complete` field is always `true`; servers before 1272 could list only the ones that work in the requested workspace and sent `false`.
- 7d86f8b: An organization can connect its own OpenAI-compatible endpoints (a public HTTPS base URL, an API key and model IDs) as organization model accounts, from the same Connect provider list as its OpenAI, Azure OpenAI, OpenRouter, Opper and Vercel accounts, with the same "Available in" step, and it can connect several. Their models reach workspaces like the other organization accounts, billed by the provider with no Opengeni credits, and every request to them stays DNS-pinned to public addresses without redirects. New routes under `/v1/organizations/:id/model-providers/openai_compatible/endpoints` list, connect, re-key and disconnect endpoints and add or remove their models; the SDK adds `listOrganizationCompatibleEndpoints`, `createOrganizationCompatibleEndpoint`, `replaceOrganizationCompatibleEndpointKey`, `revokeOrganizationCompatibleEndpoint`, `createOrganizationCompatibleEndpointModel` and `deleteOrganizationCompatibleEndpointModel`, and model connection access accepts `openai_compatible`. The first sign-in model step offers it too. Workspace-only compatible connections made before keep working and stay listed on their workspace; new ones are connected for the organization.
- ba482ea: Archiving a chat no longer silently stops sub-chats that are still in use, and archived chats can be restored. Archive is refused (409 `session_archive_blocked`, blockers of kind `active_sub_chat`) while a sub-chat is running, waiting for input, working on a goal or was messaged by a person in the last 14 days; the refusal names each one with how many, and repeating the request with `confirmActiveSubChats` listing them archives them too. In the web app a notice names them and offers "Archive all". `{ "archived": false }` now restores a chat at any time: within the undo window it is the exact undo, and later the chat and the sub-chats archived with it come back, with content already in long-term storage put back from the verified bundle in the background (`retention.archive.restoring` until done). A restored chat whose running work the Archive stopped is put back to idle and resumed, so it takes new messages again; the turn the Archive cut off reads as interrupted. Archived chats show a "Restore chat" button.
- 33fa324: Stateless model calls are admitted as before #7241 again: admission reads the spendable balance and never reserves an estimated cost, and requests without `max_tokens` are no longer given a default output limit. Parallel admitted calls may overshoot together, as documented in `docs/usage-allowances.md` and `docs/session-usage-limits.md`. The `model_call_credit_holds` table is left in place, unused, and is dropped in a later contraction migration.
- b1b8f58: A scheduled task created over the API can now choose the Opengeni tools and permissions of the chats it starts, as on session create: `agentConfig.firstPartyMcpTools` and `agentConfig.firstPartyMcpPermissions` (tools within the deployment's allowed set, permissions the creating credential holds). They are stored as the task's creator selection, set once at creation (an update that names them is refused) and never on an existing-chat task. Before, these fields were dropped and every run got the full default tool list. Tasks that don't name them keep following the defaults. The schedule tools agents use are unchanged: an agent's task keeps its own chat's selection. A run of an ownerless task (created by a key or service, not as a person) is no longer offered `notify_user`, `notification_withdraw`, `inbox_tidy` or `call_user`, since nobody could receive them, and its chat keeps that exact tool list. Owned tasks' runs still notify their owner.
- 54e9620: Files from a private Slack session now belong only to the person it belongs to. A bot DM or private handoff session was already visible only to its owner, but the images they attached to it and the files and screenshots its agent produced were ordinary workspace files that other members could list and download. Images imported from a private Slack interaction and files produced by agents in a session whose root a private Slack interaction owns now get that person as their private owner, as in an Only-me session; the Knowledge learning destination is unchanged. The session screenshot routes (`/sessions/:sessionId/artifacts/:artifactId` and its `/content`) now apply session read authorization to every caller, not only agent attempts, and answer a session the caller may not read like a missing artifact. Files created before this change keep their existing audience.
- 04d36ce: A configured agent is sent `goal_resume` and its prompt sentence only once its session has a goal (in any state, so pausing or resuming never changes the tool list); the effective-tools projection follows the same rule. The "Images and video" guidance is left out when no image or video tool is attached, and the blocked-tool sentence mentions a setup card only when the agent has a capability that can show one.
- 3b81d9b: A Microsoft 365 Global Administrator or Teams Administrator can now connect their organization to Opengeni for Teams themselves, without an operator allowlist entry, when `OPENGENI_TEAMS_BOT_SELF_SERVE_SETUP_ENABLED=true` (default off) and the tenant is admitted. People in an organization that hasn't connected Opengeni get a welcome in their 1:1 chat with a Connect your organization link, at most once per ten minutes and a few times a day. Setup needs their Opengeni sign-in, a Microsoft sign-in through the bot's Entra app whose tenant and user match the Teams message and whose roles include one of those administrator roles, and a shared workspace they administer. It never moves or replaces an existing connection. `POST /v1/workspaces/:workspaceId/integrations/teams/bot/microsoft-sign-in` starts the Microsoft sign-in, `PUT .../teams/bot` takes an optional `microsoft: { code, state }`, and `teamsApi` adds `startMicrosoftSignIn` and an optional second argument to `installBot`. Operator-approved installers keep working as before.
- c8f15a3: A connector configured for a chat that runs a turn without its tools now tells the agent which connector it is and why, so the agent can tell the person accurately instead of guessing. Before, a connector whose account was not accepted with the turn (for example a person's own sign-in that was not yet usable in the workspace after a membership change) was dropped without a word: its tools were missing from tool search and tool lists and nothing said so. A workspace default or a scheduled run's connector missing from the turn's registry vanished the same way. The turn's own input now carries one notice that names each such connector with a plain reason (not available in this workspace, no signed-in account for this turn, account setup changed, or an unsupported sign-in) and what the person can do. Tool search and tool listing report the same connectors in `unavailableSources`, and a connector whose setup was refused a credential at run time now says why (for example an expired sign-in, or a personal sign-in not usable in this workspace) instead of a bare HTTP 401. The notice replaces the earlier id-only "disconnected or no longer registered" text, is part of the current turn's input and never changes text an earlier request sent. Connectors the agent configuration excludes are not reported.
- b1e049b: SuperGrok works again after xAI raised its minimum Grok CLI version. Requests now present the current Grok CLI stable release (1.0.70) instead of 1.0.3, which xAI refuses as outdated. When xAI raises its minimum again, the transport adopts the version its refusal names and retries the request once, so Grok turns keep working until the pin catches up; a daily workflow keeps the pin on the stable channel. A refusal that still persists fails the turn with the code `xai_client_outdated` and a plain message, and never marks the connected account as needing sign-in or as broken.
- Updated dependencies [7f1f108]
- Updated dependencies [9bb1b56]
- Updated dependencies [c69598a]
- Updated dependencies [10ee575]
- Updated dependencies [7e92bda]
- Updated dependencies [ee15e95]
- Updated dependencies [71395d6]
- Updated dependencies [8d1edfc]
- Updated dependencies [88de211]
- Updated dependencies [5dabaa2]
- Updated dependencies [80ff42d]
- Updated dependencies [d8e2bbc]
- Updated dependencies [d8e2bbc]
- Updated dependencies [276001c]
- Updated dependencies [336970a]
- Updated dependencies [0e8b3b2]
- Updated dependencies [90b961f]
- Updated dependencies [f12070a]
- Updated dependencies [10b6eb6]
- Updated dependencies [56801f4]
- Updated dependencies [2a02889]
- Updated dependencies [f21e253]
- Updated dependencies [a505ce8]
- Updated dependencies [9b96f0e]
- Updated dependencies [1ee6ee2]
- Updated dependencies [9ca7447]
- Updated dependencies [dd544c7]
- Updated dependencies [a2abf51]
- Updated dependencies [06606ef]
- Updated dependencies [8b01834]
- Updated dependencies [d7252be]
- Updated dependencies [b271f6d]
- Updated dependencies [0921bad]
- Updated dependencies [b631728]
- Updated dependencies [2553094]
- Updated dependencies [217bd09]
- Updated dependencies [8a8864c]
- Updated dependencies [b05587f]
- Updated dependencies [3345899]
- Updated dependencies [b5d8da2]
- Updated dependencies [11550b6]
- Updated dependencies [aa5b122]
- Updated dependencies [5853742]
- Updated dependencies [692d4d8]
- Updated dependencies [c016ff1]
- Updated dependencies [d96bc4d]
- Updated dependencies [ca69414]
- Updated dependencies [9a7e698]
- Updated dependencies [9ea4868]
- Updated dependencies [bb33f35]
- Updated dependencies [a31cd5d]
- Updated dependencies [650e54a]
- Updated dependencies [432bccf]
- Updated dependencies [d48ab91]
- Updated dependencies [7ab60df]
- Updated dependencies [a0b081b]
- Updated dependencies [e10e748]
- Updated dependencies [1b8dc89]
- Updated dependencies [7d86f8b]
- Updated dependencies [3f64150]
- Updated dependencies [486e0bf]
- Updated dependencies [c663db0]
- Updated dependencies [c8c10a8]
- Updated dependencies [386586f]
- Updated dependencies [9420c9b]
- Updated dependencies [99e117e]
- Updated dependencies [ba482ea]
- Updated dependencies [6abf872]
- Updated dependencies [6e9af8a]
- Updated dependencies [23e280b]
- Updated dependencies [b1b8f58]
- Updated dependencies [9c65c34]
- Updated dependencies [52302ae]
- Updated dependencies [5b15f1a]
- Updated dependencies [57748cf]
- Updated dependencies [54e9620]
- Updated dependencies [04d36ce]
- Updated dependencies [1a207de]
- Updated dependencies [3ef0bd4]
- Updated dependencies [84647c6]
- Updated dependencies [0b91aac]
- Updated dependencies [a531446]
- Updated dependencies [3b81d9b]
- Updated dependencies [de1210c]
- Updated dependencies [2495d3e]
- Updated dependencies [2cc86fe]
- Updated dependencies [547c03e]
- Updated dependencies [c8f15a3]
- Updated dependencies [e21c926]
- Updated dependencies [cf9358a]
- Updated dependencies [60a67e6]
- Updated dependencies [b1e049b]
  - @opengeni/runtime@6.11.0
  - @opengeni/contracts@6.11.0
  - @opengeni/db@6.11.0
  - @opengeni/config@6.11.0
  - @opengeni/codex@6.11.0
  - @opengeni/observability@6.11.0
  - @opengeni/capabilities@6.11.0
  - @opengeni/documents@6.11.0
  - @opengeni/tool-gateway@6.11.0
  - @opengeni/xai-subscription@6.11.0
  - @opengeni/events@6.11.0
  - @opengeni/storage@6.11.0
  - @opengeni/vaults@6.11.0
  - @opengeni/network@6.11.0

## 6.10.0

### Patch Changes

- f619179: MCP SDK 1.32.2, which fixes OAuth credentials being sent to an authorization server the resource did not advertise, unbounded request bodies, tasks not bound to their session, and a single-request denial of service. The API's MCP routes keep the API's own request-body limit rather than the SDK's new lower 4 MiB default. When a tool call's arguments fail validation, the error now lists every problem with its path instead of only the first.
- b089060: Opengeni no longer rewrites what an agent sees to hide secrets. Tool results, model input and stored history are no longer masked for known secret values or secret-shaped text, and shaped values are no longer captured into the Task vault. Text already sent to a model is never rewritten later, so the prompt cache stays stable (each active chat takes about one cache miss after the upgrade). Secrets still flow by secret reference and resolve only where a tool runs; `secret_get`, approvals and the explicit operator scrub are unchanged. Browser page reads still leave out the values of fields that standard markup marks private (password, `one-time-code`, `cc-*` autocomplete, `data-private`), but nothing is remembered or guessed, and screenshots, recordings and clipboard copies are never refused. Tool names a provider would reject (a dotted `server.tool` call) are given a valid name once, when the call is received; run `bun run db:repair-invalid-tool-names --apply` once after upgrading to fix names stored by earlier releases.
- 9cf9b58: Refuse connected subscriptions for API-origin work, including scheduled and
  goal continuations, transcription and realtime voice, and skip them when choosing API defaults. Keep app
  subscription use fee-free and own-key billing configuration-driven. Clarify
  paid-plan and API pricing in the billing page, docs and bundled help.
- 3cb57d8: `tool_search` now offers the Connect card for an integration the query names even when an unrelated installed tool matches strongly, such as a Slack bot tool for "posts on Slack" or meeting search for "Linear issues". The integration catalog lookup is skipped only when a strong match is that integration's own tool; ownership by a shared vendor domain also needs agreeing names, so a Microsoft Teams tool does not hide Microsoft Excel. Beside strong matches the catalog is read only when the query has a capitalised word mid-sentence or a word no installed tool uses, the search waits for it at most 1.5 seconds, and only a distinctive mention names an integration, so "close the ticket" or "linear regression" add no card.

  Integration names are also recognised with different spacing or case ("hub spot", "wisprflow"), as near spellings ("whisperflow" for Wispr Flow, "hubsopt" for HubSpot), and by the vendor's word in its registrable domain ("jira" for Atlassian at jira.com) when that domain is one product's ("microsoft" names none of Teams, Excel and OneDrive). Common words close to a name ("email" for Gmail, "conference" for Confluence), plurals ("snowflakes") and compound phrases ("linked in", "the last pass") do not name one. `@opengeni/capabilities` exports the shared matching (`integrationMentionsIn`, `integrationMentionMatcher`, `isDistinctiveIntegrationMention`, `isIntegrationNearSpelling`, `integrationVendorWord`, `integrationQueryWords`, `integrationNamesAgree`, `sharedVendorDomains`, `registrableHostDomain`), and capability catalog search ranks entries a query names distinctively above entries that only share its ordinary words ("send a message" does not promote Send). Entries whose names agree with a named entry share its rank, so naming "GitHub" keeps GitHub App above the GitHub plugin.

- Updated dependencies [2caf31f]
- Updated dependencies [c9e5547]
- Updated dependencies [9f0b440]
- Updated dependencies [1fd358c]
- Updated dependencies [232e713]
- Updated dependencies [2a27f11]
- Updated dependencies [f96cab4]
- Updated dependencies [25a0452]
- Updated dependencies [681bbac]
- Updated dependencies [b032ab0]
- Updated dependencies [2e02796]
- Updated dependencies [b5a7db4]
- Updated dependencies [168d812]
- Updated dependencies [a143aaf]
- Updated dependencies [fb37d99]
- Updated dependencies [4fc9529]
- Updated dependencies [f619179]
- Updated dependencies [b5201d5]
- Updated dependencies [b089060]
- Updated dependencies [8acae3d]
- Updated dependencies [783d955]
- Updated dependencies [c672cf7]
- Updated dependencies [6674146]
- Updated dependencies [116acad]
- Updated dependencies [e551a50]
- Updated dependencies [3b162f4]
- Updated dependencies [f45ab2f]
- Updated dependencies [9cf9b58]
- Updated dependencies [f0d27b2]
- Updated dependencies [d717b72]
- Updated dependencies [3cb57d8]
- Updated dependencies [2c39231]
  - @opengeni/db@6.10.0
  - @opengeni/contracts@6.10.0
  - @opengeni/config@6.10.0
  - @opengeni/runtime@6.10.0
  - @opengeni/codex@6.10.0
  - @opengeni/observability@6.10.0
  - @opengeni/capabilities@6.10.0
  - @opengeni/network@6.10.0
  - @opengeni/documents@6.10.0
  - @opengeni/tool-gateway@6.10.0
  - @opengeni/events@6.10.0
  - @opengeni/storage@6.10.0
  - @opengeni/vaults@6.10.0
  - @opengeni/xai-subscription@6.10.0

## 6.9.0

### Patch Changes

- Updated dependencies [ff8b164]
- Updated dependencies [f1c6437]
- Updated dependencies [8572155]
- Updated dependencies [54bf495]
  - @opengeni/db@6.9.0
  - @opengeni/runtime@6.9.0
  - @opengeni/contracts@6.9.0
  - @opengeni/documents@6.9.0
  - @opengeni/events@6.9.0
  - @opengeni/capabilities@6.9.0
  - @opengeni/codex@6.9.0
  - @opengeni/config@6.9.0
  - @opengeni/observability@6.9.0
  - @opengeni/storage@6.9.0
  - @opengeni/tool-gateway@6.9.0
  - @opengeni/vaults@6.9.0
  - @opengeni/network@6.9.0
  - @opengeni/xai-subscription@6.9.0

## 6.8.0

### Patch Changes

- 58b04d1: Known-value secret masking no longer rewrites unrelated text. A saved value that is weak (one or two dictionary words, a word with a few digits, a camelCase or snake_case name, a host or an email) is replaced only where it is the credential: alone on its line, as a URL's password, as a whole token that a credential name leads into (`password=…`, `"token": "…"`, `--password …`), after a password option of a program that takes one (`mysql -p…`, `docker login -p …`, `redis-cli -a …`, `ldapsearch -w …`, `curl -u user:…`), in a `.pgpass` line, an XML password element or `IDENTIFIED BY '…'`, printed into a command that reads a password, or as the value under a key that names a credential. File names, paths, imports, identifiers, hosts and URL segments that merely contain the word stay as written. Distinctive values (tokens, keys, random passwords, including random letters, which a letter pair and triple test tells apart from words) are masked everywhere and in every form, as before, and browser typed values and the history scrub still search weak values anywhere. New shape detectors catch Google OAuth client secrets, Hugging Face, SendGrid, Shopify, PyPI, Databricks, DigitalOcean, Linear, Doppler and Atlassian tokens, AWS secret access keys next to their name, and Bearer, token and Basic authorization values. Run-credential and MCP header names still match a credential word anywhere (`PRIVATEKEYPEM`, `AUTHHEADER`), but ordinary words that contain one are set aside, so `GIT_AUTHOR_NAME` and `SESSION_NAME` are no longer treated as secrets. `secret_save` saves a new plain field whose value looks like a secret as concealed and reports it in `fieldNotes`; an explicit `text` kind, and a standard text field such as a login's username, is kept with a note. The item editor offers "Make concealed" under a text field whose value looks secret. `secretValueStrength`, `plainFieldSecretHint`, `credentialNameSaysSecret` and `credentialNameMayHoldSecret` are exported from `@opengeni/contracts`, and the worker counts occurrences in `opengeni_secret_mask_matches_total` (metadata only).
- b0e03f8: Update Better Auth to 1.7.16, its security release.
- Updated dependencies [58b04d1]
- Updated dependencies [fbb70bc]
- Updated dependencies [15606f6]
- Updated dependencies [3cd5677]
- Updated dependencies [feaecf8]
  - @opengeni/contracts@6.8.0
  - @opengeni/db@6.8.0
  - @opengeni/runtime@6.8.0
  - @opengeni/codex@6.8.0
  - @opengeni/capabilities@6.8.0
  - @opengeni/config@6.8.0
  - @opengeni/documents@6.8.0
  - @opengeni/events@6.8.0
  - @opengeni/observability@6.8.0
  - @opengeni/storage@6.8.0
  - @opengeni/tool-gateway@6.8.0
  - @opengeni/vaults@6.8.0
  - @opengeni/network@6.8.0
  - @opengeni/xai-subscription@6.8.0

## 6.7.0

### Patch Changes

- b0736b7: Opening a chat no longer waits for a slow subscription provider's model list. When a shared ChatGPT subscription's list is more than a minute old, the client config and model picker waited for a live refresh (token renewal plus the provider's model list, up to its 5 second timeout). They now wait at most 300 ms, then use the last list observed under the same credentials (or treat the account as unknown, never unavailable) while the refresh finishes in the background and records its result. The step now has its own trace span with its outcome.
- af08d2a: Editing someone else's queued message now makes it the editor's own message. Before, resubmitting the edit copied the original sender's identity, own (Only me) logins, account choices and model allowance, so another member could run their own words through the sender's personal accounts, and a workspace API key's edit failed with a server error. The edit now runs as the editor, with the editor's own logins and allowance; the sender's own edits are unchanged.
- Updated dependencies [c08233e]
- Updated dependencies [e764a94]
- Updated dependencies [6659742]
- Updated dependencies [6659742]
- Updated dependencies [a064a2a]
- Updated dependencies [b0736b7]
- Updated dependencies [57237db]
- Updated dependencies [cf35731]
- Updated dependencies [af08d2a]
- Updated dependencies [d7a740f]
- Updated dependencies [4a7da4c]
  - @opengeni/runtime@6.7.0
  - @opengeni/db@6.7.0
  - @opengeni/contracts@6.7.0
  - @opengeni/documents@6.7.0
  - @opengeni/events@6.7.0
  - @opengeni/capabilities@6.7.0
  - @opengeni/codex@6.7.0
  - @opengeni/config@6.7.0
  - @opengeni/observability@6.7.0
  - @opengeni/storage@6.7.0
  - @opengeni/tool-gateway@6.7.0
  - @opengeni/vaults@6.7.0
  - @opengeni/network@6.7.0
  - @opengeni/xai-subscription@6.7.0

## 6.6.0

### Minor Changes

- 2c76a2a: Each desktop dictation shortcut can pick its own speech-to-text model, such as one for English and another for Norwegian. The client config lists the models a dictation can use (`voiceInput.models`), a dictation recording may name its `providerId` and `model`, and it is then heard by exactly that model with no fallback to another provider. Escape no longer cancels a dictation, on the desktop or in the composer: only the Cancel button and the cancel shortcut do, so a stray Escape never loses speech or is taken from the app being typed in. The dictation window no longer draws a drop shadow around its pill.

### Patch Changes

- 09bc485: An agent can now finish a goal and answer in one step: `goal_complete` takes an optional `reply`, and once the completion succeeds that reply ends the turn as its final answer, shown exactly as written. A session created through the API with `unattended: true` and a first message now gets a goal to complete that message unless the request names a goal. Like any goal, it makes the run continue when the agent stops without completing or pausing it, within the deployment's continuation and budget limits, so such runs can take more turns than before; pass `goal: null` to create one without a goal, as before. A keyed retry of such an unattended create now returns the original session instead of a conflict. A task that seems infeasible, missing data or a result the agent cannot verify is no longer by itself a reason to pause a goal: the agent tries the plausible alternatives first and, if it still pauses, names them in the rationale. The goal tools' and `wait_for_input`'s descriptions are shorter.
- c0ba1cc: Opengeni now refuses to build a sandbox on the worker or API host (`local` or `docker`) when that is not the deployment's configured default, for existing sessions too. Creating such sessions is already rejected, but sessions stored before that check, and shared-box children inheriting a parent's backend, could still name one. A turn on such a session now fails before any box, repository clone, setup, Rig or hydration hook or credential is prepared, with the terminal, non-retryable code `sandbox_backend_not_served` and a message telling the person to start a new chat. Terminal, files, browser, computer and viewer requests for it get a 409 with the same message. The deployment default is kept in `Settings.deploymentSandboxBackend`, which per-session settings rebinds preserve, so the sandbox client builder applies the same rule to every other caller, whatever is installed on the host. Remote providers and the default backend are unchanged.
- Updated dependencies [01b3fcd]
- Updated dependencies [3d82830]
- Updated dependencies [fb49abf]
- Updated dependencies [074f212]
- Updated dependencies [2c76a2a]
- Updated dependencies [80eb21d]
- Updated dependencies [58a7f9f]
- Updated dependencies [09bc485]
- Updated dependencies [2e72a00]
- Updated dependencies [029497c]
- Updated dependencies [538a433]
- Updated dependencies [4930632]
- Updated dependencies [3cb05f9]
- Updated dependencies [5a26902]
- Updated dependencies [c0ba1cc]
  - @opengeni/runtime@6.6.0
  - @opengeni/config@6.6.0
  - @opengeni/db@6.6.0
  - @opengeni/contracts@6.6.0
  - @opengeni/documents@6.6.0
  - @opengeni/storage@6.6.0
  - @opengeni/events@6.6.0
  - @opengeni/capabilities@6.6.0
  - @opengeni/codex@6.6.0
  - @opengeni/observability@6.6.0
  - @opengeni/tool-gateway@6.6.0
  - @opengeni/vaults@6.6.0
  - @opengeni/network@6.6.0
  - @opengeni/xai-subscription@6.6.0

## 6.5.1

### Minor Changes

- 3f9ef93: The agent knows both GitHub identities, and the GitHub sheet names them. `github_connect_link` adds a `personal` field for the person's own account ("Your GitHub"): `{ enabled, connected, status, login, repositoryCount, connectUrl, manageUrl }`, with links only for `connections:write` and no token; the App fields are unchanged. `capability_catalog_search` offers a new `api:github-personal` capability ("Your GitHub") when personal OAuth is enabled, and `capability_authorization_request` posts its in-chat card (connect, then choose repos). Agent guidance maps "connect my GitHub" or "do it as me" to Your GitHub and "install the GitHub app" to the Opengeni app. The repositories prompt lists each mounted GitHub repository's identity (as the person, with their login, or as the Opengeni app) and says that `gh` and raw API calls do not act as the person. The GitHub sheet shows two sections, "Your GitHub" and "Opengeni app", each with one action; the header's "Connect another account" is gone, and the repository chooser opens right after connecting. New exports: `PERSONAL_GITHUB_CAPABILITY_ID`, `PERSONAL_GITHUB_SETUP_QUERY_VALUE` and `personalGitHubSetupPath` in `@opengeni/contracts/personal-github`; `AgentPromptRepositoryIdentity`, `repositoryIdentitiesFor` and the `personalGitHubLogin` build option in `@opengeni/runtime`; and `IntegrationSection` with `IntegrationViewModel.sections` in `@opengeni/react`.
- 7a9c492: Organization Knowledge works in the workspaces its organization picks (every shared workspace or listed ones, plus a switch for members' Personal workspaces), and new personal Knowledge works where it was added, in its owner's Personal workspace and where the owner turns it on. Existing entries keep working everywhere. Adds `getKnowledgeEntryReach` and `updateKnowledgeEntryReach`.
- 468e8c3: A meeting's transcript can be told how many people spoke. `transcription.speakers` (1 to 32) on a recording or a transcript re-run makes Opengeni's speaker detection find exactly that many on a recording with one track, and is each track's upper bound when the recording has several. Models with their own diarization get it as their speaker count. The meeting page's "Transcribe again" asks for the "Number of speakers", also for models that rely on Opengeni's speaker detection, and "Wrong number of speakers?" under the speakers list opens it.
- e4484f1: A member of a shared workspace (`connections:write`) now removes only the plugins, API integration accounts and integration sources they added themselves. Anything an admin, another person or no recorded installer added (every row from before members could add integrations included) is removed only by integration admins (`capabilities:manage`), who still remove anything; a member's other removal is refused with the usual `capabilities:manage` 403, decided inside the removal transaction. The installer is the existing `capability_plugin_installations.installed_by_subject_id` (an update hands it to whoever updated) and `integration_facet_bindings.created_by_subject_id` (adding a removed account or source back hands it to whoever adds it), so there is no migration. `GET …/plugins`, `GET …/integrations` and `GET …/integrations/:capabilityId/instances/:instanceKey/facets` now return `canRemove` for the caller on each plugin, account and configured source (always `false` on an API integration the organization serves here, which its settings manage), and the web app offers Remove from it, including on the plugin page for a member's own plugin when the organization keeps adding plugins for admins. New exports: `canRemoveIntegration` (core) and the `memberRemoval` option on `uninstallPluginPackage`, `uninstallApiIntegration` and `removeIntegrationFacet` (db).
- 7f3d037: A member of a shared workspace (`connections:write`) now removes the custom MCP servers they added themselves, with the new `DELETE /v1/workspaces/:workspaceId/capabilities/:capabilityId/installation` (SDK `removeCapabilityInstallation`). It removes the server's installation from the workspace; its catalog entry, connected accounts and any admin tool rules stay, and whoever adds it back becomes its installer. A server an admin or another person turned on, one with no recorded installer (every server from before this change) and one an admin turned off are removed only by integration admins (`capabilities:manage`), who remove any custom server; a member's other removal is refused with the usual `capabilities:manage` 403, decided on the locked row inside the removal transaction. The installer is recorded in the new `capability_installations.installed_by_subject_id` column (migration 1228, nullable, existing rows left empty). `GET …/capabilities` now returns `canRemove` for the caller on each catalog item, and the web app's connector page offers members "Remove from this workspace" from it; admins keep "Turn off for this workspace". Servers a plugin brings are removed with their plugin, a server the organization serves here is turned off here instead (`canRemove: false`, even once turned off), and servers configured in settings are not removable.
- f4f82c0: **My things** lists every one of a person's own logins, model subscriptions and machines in the organization in one place, grouped by kind, each with where it works. Opening one shows the same **Where it works** switches its own page has. It opens from the account menu and from Settings under Your account. Before, a person had to visit each connector, plan and machine to see which workspaces it worked in.

  `GET /v1/workspaces/:workspaceId/own-resources` returns the caller's own logins, then plans, then machines, each with its account or name, provider, reported plan and the same workspace list the reach endpoint returns. Only the caller's own things appear, and only kinds they may list. The SDK adds `listOwnResources`, and `@opengeni/react` adds `MyThings`; `useOwnResourceReach` accepts `initialWorkspaces` so a list can seed each row without reading it again.

- b18bd6c: Organizations can add an API integration once and choose where it works, the same way as an organization connector. An organization owner or admin checks an OpenAPI or GraphQL address, picks how turns sign in to it (each person with their own key or token, one organization key, or none) and which workspaces it reaches. The reviewed definition is stored with it, so every workspace it reaches runs exactly what the admin checked, and a change at the source needs a new check. In those workspaces it works like the workspace's own API integration and is listed under Custom APIs as **From your organization**. A workspace's own setup of the same API wins. A workspace manager turns it off there and back on, and a member adds their own key or token where it asks for one. New: `POST /v1/organizations/:organizationId/connectors/api-integrations/preview` (the SDK's `previewOrganizationApiIntegration`), `apiIntegration` and `apiKey` on `POST /v1/organizations/:organizationId/connectors`, `apiKey` on its `PATCH`, `kind` and `apiIntegration` on each organization connector, and `PUT /v1/workspaces/:workspaceId/integrations/:capabilityId/organization` (the SDK's `setOrganizationApiIntegrationHere`) to turn one off or on in a workspace. `ApiIntegrationInstallationSummary.organizationConnector` says when an installation comes from the organization. Migrations `1199_organization_api_integrations.sql` and `1200_validate_organization_connector_kind.sql` add `organization_connectors.kind` and validate its check.
- 0f7f559: A person's own (Only me) logins work for their messages where they turned them on. In their Personal workspace every own login works; in a shared workspace a login works once its owner turns it on there. A login starts on in the workspace it was added from, and connecting or reconnecting the same account from another shared workspace turns it on there too. Logins that existed before start on in every shared workspace their owner belongs to, so nothing that worked stops working.

  When a chat asks for a connector whose login the person added in another workspace, the Connect card offers it with one click ("Use it here") instead of a new sign-in. Each own login on a connector's Capabilities page has a "Use for my messages here" switch. In a chat shared with the workspace, the owner sees a one-line note that their logins work for their messages there and that people in the workspace see what the agent does with them, with "Stop using it here"; it never blocks a turn.

  Being turned on is a standing personal-resource grant: user-resource kind `connection` with action `connection.use`, issued with mode `always` and context `workspace_shared` and revoked like any other grant; other modes are refused for logins. `ConnectionMetadata` gains `turnedOnHere` and `turnedOnHereGrantId` on a person's own accounts. Logins that are off in a workspace are not attached to turns there. Personal GitHub keeps its own per-chat repository choice.

- 0f7f559: A turn uses its person's own Codex, Claude or SuperGrok subscription first, where they turned it on. In their Personal workspace it is always on; in any other workspace each person turns their own account on for the messages they send there, in shared and Only me chats alike, and it then pays before the organization's accounts. Other people's turns never use it, and turns without a signed-in person (scheduled and service turns) don't either. An account added from a shared workspace starts turned on there, and each account's page has a "Use for my messages in …" switch per workspace.

  Being turned on is a standing personal-resource grant: user-resource kind `subscription_connection` with action `subscription_connection.use`, issued with mode `always` and context `workspace_shared` in that workspace and revoked like any other grant. Acceptance freezes the account into the turn as consent restricted to that session and connection, and in shared chats the database refuses an automatic binding to a personal account without it. `issueUserResourceGrant` moves to the base and browser clients, beside `listUserResourceAuthorities` and `revokeUserResourceGrant`.

  The per-person personal-fallback opt-in and the organization's "personal fallback allowed" setting are retired: both are still stored and returned, but no longer change which account pays, and the settings page no longer shows them. Existing opt-ins are not converted, because that would widen where an account is used.

- dd7759c: A person's own logins, model subscriptions and machines each show **Where it works**: every workspace the person belongs to in the organization, with a switch for each. It replaces the single "Use for my messages here" switch, so a person can see and change every workspace from one place instead of visiting each. Logins and subscriptions always work in the Personal workspace; a machine can be turned off there too. The machine page shows the list under "Who can use it?".

  `GET /v1/workspaces/:workspaceId/own-resources/reach?resourceKind=&resourceId=` lists the workspaces, Personal first, each with `on`, `alwaysOn` and `canChange`; `PUT` on the same path with `{ resourceKind, resourceId, on }` turns it on or off in that workspace through the existing standing personal-resource grants. `resourceKind` is `connection`, `subscription_connection` or `connected_machine`. Anything that isn't the caller's own answers 404; turning a login or subscription off in the Personal workspace answers 422. The SDK adds `getOwnResourceReach` and `setOwnResourceReach`, and `@opengeni/react` adds `OwnWhereItWorksSection`, `OwnWhereItWorksCard` and `useOwnResourceReach`, plus a `whereItWorks` slot on `MachineDetail`.

### Patch Changes

- 4e4f77e: Archived chats that still had something pending are now stopped and stored by the archive pass instead of waiting forever. Cancelling an archived chat no longer fails when one of its sub-chats is already stored, a sub-chat archived under a chat that is already stored now stops its own work, and undelivered updates, unanswered questions or input waits in an archived chat now count as work to cancel.
- d5ce7de: Transcribing a meeting again also writes its notes again when nobody has touched them. Before, the built-in summary only ever wrote a meeting's first notes, so after a re-run the notes still described the transcript the re-run replaced, for example claiming one speaker after the new transcript found two. Now a re-run starts the built-in summary when the notes were last saved by an earlier summary chat of the same meeting in which every turn was the service's; `meetingSummaryCandidate` returns their revision as `replacesRevision`, and `meetingSummaryPrompt` takes it, telling the chat to save over exactly that revision and to keep anyone else's notes. Notes a person edited, an automation wrote, or someone talked to the notes chat about are never replaced. A first summary's message is unchanged. The Transcribe again description says so, under new message keys (`meetings.detailPage.makesANewTranscriptNotesToo`, `native.meetings.meetingView.aNewTranscriptAndNotesToo`) so hosts translate it again.
- 05ce0d6: Organization admins, like the owner, now manage the organization's vaults, organization-owned 1Password and other vault-provider connections, organization machines (approving, removing, command policy, screen control and agent updates) and organization Sandbox Environments. The rule is the organization's owner or an admin signed in as themselves, or a credential that holds `account:admin`; being an admin of one organization grants nothing in another. The Secrets, Sandbox Environments, device approval and machine pages show these controls exactly when the server allows them; device approval offers organization scope only to someone who also manages enrollments in that workspace.
- de8fc61: Own subscriptions (Claude, Codex/ChatGPT, SuperGrok and any other connected subscription) no longer pay the 5% platform fee; own API keys (provider, gateway or custom endpoint keys) still pay it from paid credit as before. With Stripe billing and subscription plans enabled, using an own subscription needs a paid plan of at least $20 a month (Pro, Max or a custom plan, active or trialing), which then allows unlimited subscription use alongside the plan's normal credits. On the Free plan, without a plan, or on a past-due or canceled plan, an own-subscription call is refused before it runs with `402 subscription_plan_required`, "Upgrade to Pro to use your own subscription." and one Upgrade to Pro action; existing connections stay connected, are not picked as the default model for new chats or scheduled tasks while the plan does not allow them, and work again after upgrading. During a rolling deploy, workers still on the previous release may charge the fee on a subscription turn until they are replaced. Scheduled runs skip the occurrence and goals pause on credits. Internal accounts on legacy billing terms stay exempt. New exports: `ownModelFunding`, `ownSubscriptionPlanAllows`, `planAllowsOwnSubscriptions`, `ownSubscriptionPlanRequired` and `checkOwnSubscriptionPlan` in core, `getOrganizationPlanStanding` in db, and `SUBSCRIPTION_PLAN_REQUIRED_CODE`, `SUBSCRIPTION_PLAN_REQUIRED_MESSAGE`, `OWN_SUBSCRIPTION_MIN_PLAN_PRICE_MICROS` and `planIncludesOwnSubscriptions` in contracts. The web app shows the refusal with one Upgrade to Pro action (React gains the `subscription_upgrade_required` refusal kind and `isUpgradeRefusal`), Pro and higher plan cards say "Your own AI subscriptions, no fee", and the billing page's fee line reads "Platform fee on your own API keys". See `docs/billing-origin.md`.
- 707c444: Creating a session now fails with a clear 422 when it asks for a sandbox backend the deployment does not serve. Previously any `sandboxBackend` value was accepted, so on a cloud deployment an agent's `session_create`, a REST/SDK create or a schedule could ask for `local` and get a box that ran as processes on the worker host. A deployment serves its configured default backend, `none`, `selfhosted` when Connected Machines are enabled, and any provider whose credentials are configured; `local` and `docker` only as the default. Forks of a session on an unserved backend are refused too. Schedules are checked when saved and again when a run is admitted, and `session_create` advertises only the served backends. A keyed retry of an already-created session still returns it. Shared children, Connected Machine targets and `new` boxes on a served backend are unchanged.
- a6f7072: A scheduled task's `agentConfig.tools` may now name an MCP server listed in the same task's `agentConfig.mcpServers`, as a session create's tools may name its inline servers. Before, create and update checked tools against the workspace's configured servers only and returned 422 `unknown MCP server id` for a server the task attaches to the chats it starts. Unknown server ids are still rejected.
- Updated dependencies [4e4f77e]
- Updated dependencies [e797d94]
- Updated dependencies [4b67778]
- Updated dependencies [7de2adf]
- Updated dependencies [89eabf0]
- Updated dependencies [b1f7c2c]
- Updated dependencies [f1998df]
- Updated dependencies [564efe9]
- Updated dependencies [ab9d32d]
- Updated dependencies [6bdd4d0]
- Updated dependencies [89eabf0]
- Updated dependencies [3f9ef93]
- Updated dependencies [02e68d1]
- Updated dependencies [8a5a03a]
- Updated dependencies [ebfd447]
- Updated dependencies [7a9c492]
- Updated dependencies [468e8c3]
- Updated dependencies [d5ce7de]
- Updated dependencies [e4484f1]
- Updated dependencies [7f3d037]
- Updated dependencies [c649c2e]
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
- Updated dependencies [a8d1310]
- Updated dependencies [7b0f510]
- Updated dependencies [1aa4b2d]
- Updated dependencies [c314c95]
- Updated dependencies [707c444]
- Updated dependencies [6099e32]
- Updated dependencies [27ac6cd]
- Updated dependencies [f866a11]
- Updated dependencies [4682263]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [52c8c3b]
- Updated dependencies [abb4af1]
- Updated dependencies [86e35f1]
- Updated dependencies [0f7f559]
  - @opengeni/db@6.5.0
  - @opengeni/capabilities@6.5.0
  - @opengeni/runtime@6.5.0
  - @opengeni/contracts@6.5.0
  - @opengeni/config@6.5.0
  - @opengeni/documents@6.5.0
  - @opengeni/events@6.5.0
  - @opengeni/codex@6.5.0
  - @opengeni/observability@6.5.0
  - @opengeni/storage@6.5.0
  - @opengeni/tool-gateway@6.5.0
  - @opengeni/vaults@6.5.0
  - @opengeni/network@6.5.0
  - @opengeni/xai-subscription@6.5.0

## 6.4.0

### Minor Changes

- 000c023: Calls on a person's own provider key or subscription pay a platform fee (`OPENGENI_BYOK_PLATFORM_FEE_BPS`, default 500 = 5% of the list-price equivalent; custom endpoints with no list price use $1.25/$10 per million input/output tokens) while credit billing is active. The fee is payable only from paid credit: a paid plan's credit for app use, then topped-up or operator-granted credits that ordinary spending has not used (it draws promotional credits first). Free, signup and promotional credit never pay it; without paid credit the call is refused with `402 byok_paid_credit_required` and one action: Upgrade to Pro on the Free plan in the app, otherwise Add credits. Paid credit counts a coupon top-up net of its discount, and a past-due plan or leftover Free period never pays the fee; each fee and each top-up, grant or refund records on its row what it did to paid credit, and each receipt carries running totals, so the balance read takes paid credit and fee debt from the latest receipt (through the new partial index `credit_ledger_receipt_rows_idx`): it does not grow with the number of fees, and accounts with or without fees read their balance as fast as before. Fee debt is never repaid by plan or promotional credit; the next top-up repays it first. Migration 1129 (rolling) makes `plan_period_usage` count only the plan-paid part of a fee and lets `plan_app_general_balance` keep API debt and unpaid fee debt (not fees paid in full) out of plan credit, matching the app's balance; migration 1130 builds the index concurrently. The web app shows these refusals as credit stops. See `docs/billing-origin.md`.
- ace882b: Members of a shared workspace (`connections:write`) can now add integrations: install and remove plugins and API integrations, add custom MCP servers, turn on any catalog integration that is not on yet, configure integration sources, finish an agent-prepared MCP key setup, and connect a workspace-owned OAuth MCP account from the chat card. Integration admins (`capabilities:manage`) still own tool approval rules (Allow/Ask/Block), auto-approval (`autoApprovedTools`, an explicit `requireApproval` other than `true`), changing an integration that is already on, and turning one off for everyone. A member's add is create-only, checked inside the install transaction: it never updates a plugin, an API integration instance or its revision, never rebinds or reconnects a shared account, and never rewrites or turns back on a server an admin set up or turned off (a plugin that would is refused with 403; retrying or resuming one's own install still works). Members can remove what an admin added. The organization integration allowlist still applies, and an organization that sets `personalIntegrationSetup: "admins"` keeps turning integrations on for admins; the workspace catalog now returns that setting as `memberIntegrationSetup`, and the web app, chat cards and the agent's setup check offer members only what the API accepts. New exports: `INTEGRATION_SETUP_PERMISSION` and `canAddIntegrations` (contracts), `requireIntegrationSetupAuthorization`, `hasIntegrationSetupPermission` and `hasIntegrationAdminPermission` (core), `MemberIntegrationSetup` (contracts), `canAddWorkspaceIntegrations`, `canManageWorkspaceIntegrations`, `canChangeWorkspaceIntegrations` and `canConnectWorkspaceMcpFromChat` (react), and `CreateCapabilityCatalogItemInput.createOnly`, `InstallApiIntegrationInput.memberCreate` and `IntegrationChangeRequiresAdminError` (db).
- dcb2352: An organization's owners and admins can now choose whether members connect machines of their own. Organization settings → Security & data has a "Members connect their own machines" switch, on by default. Through the API it is `membersConnectOwnMachines` on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, changed by the same owners, admins and administration-capable organization keys as the other privacy choices.

  Off, only the organization's owners and admins connect a new Only me machine, or any machine in a Personal workspace. Workspace permissions don't lift it. Minting a connect command and approving a pairing code answer `403` with a plain sentence; declining a code still works. Shared-workspace and organization machines keep their existing rules, and machines already connected keep working and stay their owners' to change or remove.

  `GET /v1/workspaces/:workspaceId/machines` now reports `canConnectOwnMachine` for a person (omitted for an agent listing its own chat and by older servers), and `useWorkspaceMachines` exposes it. `ConnectMachineDialog` takes a `canConnectOwnMachine` prop: false disables Only me (and This workspace in a Personal workspace), skips the this-computer path, and explains who can connect when nothing is left.

- f3e6835: Documents, spreadsheets and presentations can be Only me, like chats, Sites and files. One made by an agent in an Only me chat, or imported from an Only me file, starts Only me; everything else, including every existing one, stays shared with the workspace. An Only me one opens only for its owner and for agent turns acting for them or running in their own Only me chat; colleagues, workspace administrators, keys and services cannot read, edit, export or open it live, and the artifact library does not list it for them. A file an agent exports from it is Only me for its owner, even from a shared chat. Only the owner changes the audience, from the app: `PUT /v1/workspaces/:workspaceId/editable-artifacts/:artifactId/visibility`, the SDK's `updateEditableArtifactVisibility`, or the document's Artifacts menu. Create and import accept an optional `visibility`; editable artifact responses and catalog items carry `visibility` and `ownedByViewer`. A Site made in an Only me chat by a run without a person, such as a meeting summary, now stays Only me under the chat's owner. Rolling migration `1160_editable_artifact_audience.sql`.
- b098518: Projects can be Only me, like chats. `Channel.visibility` is `workspace` (seen by everyone in the workspace, as every project was before) or `private`: seen only by its owner and agent turns acting for them, holding only that owner's own Only me chats and Sites, with a name that is unique only among their Only me projects. `CreateChannelRequest.visibility` chooses it; omitted, a person's project is shared and an agent's `project_create` follows its chat, Only me when made in an Only me chat. Its owner shares it with `UpdateChannelRequest.visibility: "workspace"`, from a signed-in person only; nothing makes a shared project Only me. Filing another kind of chat or Site in an Only me project is refused with 422, and a chat or Site that later becomes shared leaves it. In the app, New project offers "Who can see it" where Only me chats are allowed, the sidebar marks Only me projects with a lock and offers "Share with workspace…", and choosing an Only me project for a new chat makes that chat Only me. Rolling migration 1161.
- a853c7a: Organization admins now manage the organization's Knowledge, documents and their backfills, organization Skills and the preference registry, the company profile and its agent policy, and can list the organization's sessions, as the owner does. Admins can also choose organization documents as the destination for connector syncs (Atlassian, Google Drive, Slack). The rule is "owner or admin of this organization", proven by the signed-in human session; admins don't get `account:admin`, so billing, roles, ownership and deleting the organization stay owner-only, and admin rights in one organization never apply to another. Agent turns started by an admin can propose and confirm company-profile changes (migration 1096). The web app shows these controls to admins exactly when the server allows them. New `@opengeni/core` helpers: `holdsOrganizationAdministration`, `authorizationHoldsOrganizationAdministration` and `requireOrganizationAdministrationStamp`.
- a99a7d6: Organizations can add a connector once and choose where it works. An organization owner or admin adds a catalog connector or a custom remote MCP server with how turns sign in to it (each person with their own account, an organization key, or none) and which workspaces it reaches: every shared workspace or chosen ones, with a separate switch for members' Personal workspaces. In those workspaces it works like an enabled connector of the workspace's own, listed once as **From your organization** (`lifecycle.managedBy: "organization"`, `metadata.organizationConnector`), with the same server ID a workspace setup would give. The workspace's own setup of the same connector, on or off, wins: a workspace manager turns it off there with the ordinary disable action and back on with an empty enable, while a member's personal setup never replaces it. New: `GET`/`POST /v1/organizations/:organizationId/connectors` and `PATCH`/`DELETE .../connectors/:connectorId`, the SDK's `listOrganizationConnectors`, `createOrganizationConnector`, `updateOrganizationConnector` and `deleteOrganizationConnector`, and migration `1175_organization_connectors.sql`. Only signed-in organization owners and admins (and agents acting for one) manage them; organization API keys are refused.
- c59d7f8: An organization Skill works in the workspaces its organization picks: every shared workspace or chosen ones, plus a switch for members' Personal workspaces. Existing Skills keep working everywhere. Agents in a workspace it doesn't work in stop seeing it from their next turn; people who can change it still find it there, marked "Not used here". New `PUT /v1/workspaces/:workspaceId/skills/content/:skillId/reach` and SDK `updateSkillReach`; Skill records carry `reach` and `availableHere`.
- cdb9d27: Agents answer privacy, retention, training and "where does it run" questions from server facts. The new always-visible `privacy_facts` tool reports the chat's model, provider route and how it is paid for, the route's declared region, whether the workspace is EU-only, the provider's training, retention and processing location from one reviewed table with source links and the date checked, Opengeni's own retention facts, where the deployment hosts app data and where this chat's sandbox runs, and the deployment's privacy policy, subprocessor list, terms and support contact. New optional settings `OPENGENI_DATA_HOSTING_LOCATION` and `OPENGENI_LEGAL_SUBPROCESSORS_URL` declare the hosting and subprocessor list; unset, they are reported as unknown and the agent is pointed to the privacy policy. Unknowns are stated as unknown. The operational contract tells agents to call it for these questions and answer only from it.
- 1efa378: Organization settings has a Shared page for owners and admins: everything the organization shares with its workspaces and where each works. Models and their payers link to Models; the organization's machines, rigs, Skills and Knowledge are listed as working in every workspace, Personal workspaces included; each organization vault says where it works and opens in a workspace the viewer can reach. New: `GET /v1/workspaces/:workspaceId/organization-vaults` (`account:admin` and `secrets:list`) lists every organization vault wherever it works, with `complete: false` while the server can list only the ones that work in the requested workspace, and the SDK's `listOrganizationVaults`. Migration 1218 creates its routine with the runtime grant withheld for one release. `OrganizationAdminSection` gains `"shared"`.
- 237329e: A schedule runs as its owner, so its owner's own (personal) Connected Machine can now run it whoever can see it: Workspace schedules included, not only Only me ones. Picking the machine on the schedule is the consent; following a workspace default that is a personal machine is still refused. Each run's chat gets the schedule's audience and a grant for that chat alone, and other people's messages in a shared run chat wait for the owner, as in any chat on a personal machine. Nobody else's schedule can use the machine.

  Create and update no longer refuse a Workspace schedule on the owner's machine, and widening such a schedule to Workspace is allowed. The schedule form offers your own machines whatever the schedule's audience. When a machine becomes someone's Only me machine, that person's schedules on it keep running unchanged; before, their Workspace schedules there became Only me or paused. Everyone else's still pause. The audience preview no longer produces the `make_only_me` action, and `summary.schedulesMadeOnlyMe` is always 0.

### Patch Changes

- bc5c6d5: More connections now know which account they belong to, so you can connect several accounts of the same service and connecting the same one again reuses it.

  - **New identity checks.** Linear (its `get_user` "me" tool), Notion (the token's workspace and user, or `notion-get-self`), Asana (`get_me`) and Stripe (`get_stripe_account_info`) identify the signed-in account, and are labelled with its email, name or workspace. Any other service whose authorization server advertises OpenID Connect (for example PostHog, Zapier, Vercel, Mobbin, PagerDuty and Dropbox) is asked for `openid` and `email` with a nonce, and identified by a verified `id_token` or its userinfo endpoint. These scopes are never added where the server doesn't advertise them. Every check is bounded and never fails the connection.
  - **One account per person for services that can't say.** When a service doesn't tell us which account you signed in with, each person sees at most one connection to it: a second one, a personal one beside a shared one, or a shared one beside your own is refused with "This service doesn't tell us which account you signed in with, so you can connect one account. Disconnect it to use a different one." (`account_limit_one`). Other people's personal connections never block yours. A connection made before its service could be identified must be reconnected once before another is added (`account_reconnect_required`).
  - **Yours and Shared.** Connected accounts are labelled "Yours" or "Shared" (was "Only me" and "This workspace") in account lists, pickers and the composer's Connectors menu, and agents see `<connector> — <account> · Yours` or `· Shared`, so a personal and a shared connection never look the same.
  - **API.** OAuth MCP connections in connection lists include `accountIdentity`: `verified`, `reconnect` or `single`. In `@opengeni/react`, `addAccountLimit` and `ADD_ACCOUNT_LIMIT_COPY` mirror the rule, and the connector page hides Add account with that sentence where the rule applies.

- 5b3b5d2: A new-chat draft keeps the machine it picked when that machine is an organization machine, or your own, connected from another workspace. Before, the draft dropped it as if it were gone, so the next chat started without it.
- f13df88: Requests that an organization key makes for its external users no longer authenticate one at a time. Authentication held an organization-wide lock exclusively, so a page that loads many chats in parallel waited for each request in turn (dozens of reads could take over ten seconds). A known user is now read under that lock held shared, which still waits for membership changes and revocations; only a user's first request provisions it under the exclusive lock.
- d82064d: Meeting transcription no longer pays to transcribe silence. Before sending a
  track, the worker finds its quiet stretches (below -55 dBFS for at least
  20 seconds). A track that is silent throughout, like the computer's audio in
  a room meeting, is not sent at all. When our own diarizer tells the speakers
  apart, or the model doesn't, only the stretches with sound are sent, each
  with a second of margin. A model's own speakers don't carry across pieces, so
  a track that relies on them is still sent whole. The transcript's provider
  cost counts only the audio sent, and the new
  `opengeni_recording_sent_audio_seconds_total` counter and the
  `sentAudioSeconds` log field show it. `@opengeni/core` exports
  `planRecordingSoundPieces`.
- 237329e: A person's own connected machine now runs that person's own turns in every workspace where they have it on, in private and shared chats alike, without asking again each chat. A machine is on in the owner's Personal workspace, in the workspace it was connected from (until the owner turns it off there), and in any workspace where the owner allowed it with standing permission. The first use where it is on by default records that standing permission, so the owner can turn it off later. Another person's turns still never run on someone else's personal machine; they keep waiting for the owner, unchanged.

  Allowing your own machine from a chat's machine card, or moving a chat to it, now turns it on in that workspace from then on, and the card says so; in a shared chat it also notes that people in the workspace see what the agent does there. `disallowAgentsOnComputer` in the SDK now turns the computer off in a workspace even where it was on by default. The refusal reason and setup blocker for a personal machine say that its owner has not turned it on in this workspace.

- 8a7d1c8: Provider-hosted web search and OpenAI hosted image generation now cost credit on turns whose model Opengeni pays for while credit billing is active (one check point, `paidHostedToolsChargeCredits`). Such a turn gets Opengeni's billed `web_search`/`web_fetch` tools instead of hosted search whenever a search provider is configured. Without one, the hosted searches each response reports (Claude's count, and now OpenAI `web_search_call` items) are charged at $10 per 1,000 plus the 5% web-search margin, as a separate, idempotent web-search debit per response, including a response that reported no token usage. Gateway-reported costs already include search and are not charged again. OpenAI hosted image generation on the deployment's own key is no longer offered on those turns. They use the priced Gateway image tool, so they have no image tool unless the managed Gateway image credential or a workspace Gateway key is configured.

  Paid tools on those turns are paid like other app tools: plan credit first (the Free plan's monthly credit included, whatever models its scope lists), then grants that list the turn's model, then general credit. The new tool credit usage (`toolCreditUsage`) applies to Gateway images too, so Free plan credit now pays for them on any model. These debits keep the turn's billing origin, so API work pays from credits only. Turns on the user's own keys or subscriptions, free models, billing-off deployments and legacy billing accounts (`OPENGENI_BILLING_LEGACY_ACCOUNT_IDS`, CloudGeni's host account by default) are unchanged. `OPENGENI_PAID_HOSTED_TOOLS_CREDIT_BILLING=false` (default `true`) turns the new charges off and restores free hosted search and images on every turn.

- bf3cf84: Live transcripts on a model the deployment pays for now cost credits while credit billing is active: the payer is admitted before the live secret is minted (402 without credits, 403 `policy_blocked` when credits are turned off or the payer can't be identified), and each save charges the track's audio from its charged mark (`recording_tracks.live_charged_milliseconds`, migration 1131) to its streamed total at the model's voice price. The charge's usage receipt is recorded and the mark moved in the save's own transaction, so overlapping saves and retries charge each range once and a failed receipt fails the save for the recorder to retry; the debit follows the commit, and a failed one is applied from its receipt when the meeting is finalized or by the next voice admission. The duration is the recorder's report, recorded with basis `client_reported_duration`. The SDK reports a track's streamed total about every minute while streaming (silence too), on pause and resume, and before asking for another session; a track charged in credits gets no more live sessions once the time between those reports (counted for the track only up to a report of more audio, at most that audio plus a minute and 3 minutes each, so pauses never count) runs more than 10 minutes plus a quarter ahead of what it reported, once 4 sessions went unreported, or after 20 sessions plus one per 5 minutes reported (at most 100), or when the new session's hour would take the person's time no reported audio accounts for (pauses, unreported sessions, and time beyond the audio reported, without the track's minute of slack, so a trickle of audio doesn't cover it) in the last 24 hours in that workspace past 4 hours plus six times the live audio charged in credits (`LIVE_UNBACKED_PER_CHARGED`, so meetings of about 9 minutes or longer never use the day up and free provider time stays at most 4 hours plus six times what was paid), counted only within an hour of each session's start since a provider session runs at most an hour, with each session's whole hour counted up front and swapped at each report for what it actually left unaccounted plus what it could still run (so an abandoned session costs its hour, and one the provider never started gives it back), and stored per person and hour for tracks charged in credits only (`recording_live_unbacked_hours`, migration 1131; every API key of a workspace shares one bound, as keys record no person, while personal keys and delegated sessions count as their person; session requests of one bound, and saves on a session a previous release started, are serialized by an advisory lock, so a burst can't run over it; a session's time stays in the hour it began in, and hour rows are locked oldest first so concurrent requests can't deadlock) (409 `live_grant_limit` / `live_streamed_behind`); an honest recorder isn't refused for silence, long pauses, or quick pause and resume cycles (only a day with more pauses shorter than a session than the bound allows, or many live meetings under about 9 minutes, loses the live preview), the SDK asks for no new live session while paused, and the React Native recorder now reports its pauses, resumes and interruptions to the live transcript. `live.costUsd` stays the list price of everything streamed, and usage allowances that price unbilled use count only audio not charged in credits (`live_charged_cost_usd_micros`, and a same-signature `count_unbilled_model_allowance_debit()`), so charged audio never counts twice, also after a switch to an uncharged model (audio saved through a previous-release pod during the rollout is the exception, documented). Live-transcript refusals have their own wording. A live model with no credit price isn't served then (503 `model_unavailable`, `retryable: false`). The deployment's Azure Speech account without a voice input MAI price (OPENGENI_VOICE_INPUT_MAI_PRICING_JSON) doesn't transcribe meetings while credits are billed: the default and automatic choice move to a model that can run (a priced deployment model, a subscription or the workspace's key), `GET …/recording-models` lists it `available: false` with `unavailableReason: "unpriced"`, and a meeting that names it fails with `model_unavailable`, which the app explains and offers another model for. Credit admission's own policy refusal (credits off, unidentified payer) is now a 403 `policy_blocked` on meeting transcripts too, not a 500. The SDK's live transcriber treats 402, 429 and any `retryable: false` refusal as final instead of reconnecting all meeting, and retries its last save when recording stops. Legacy billing accounts (OPENGENI_BILLING_LEGACY_ACCOUNT_IDS, CloudGeni) keep today's behaviour: no admission, no charge, no price shown on live-only models, and unpriced models still served.
- bafcf53: A meeting or dictation whose processing is cut off by the worker stopping (a deploy or a lost pod) is retried on another worker instead of failing. ffmpeg or the speaker models killed by a signal, ffmpeg's "received signal" exit, and Temporal's shutdown cancellation are now interruptions, not invalid audio, and an interrupted speaker detection no longer silently falls back to the model's speakers.
- cfce969: Integration Knowledge sync is retired. Integrations give agents tools and access; for recurring work, create an ordinary agent schedule that uses the integration's tools.

  - Google Drive and OneDrive no longer offer a "Knowledge source" (`drive-content`) facet. Configuring a `knowledge_source` facet, or browsing or saving a source, returns 410.
  - Creating a schedule with `agentConfig.knowledgeSource`, or changing a saved task's source, returns 410.
  - Saved source tasks (a `knowledge_source_sync` action or `agentConfig.knowledgeSource`) for any provider now read as retired. Fires, manual runs and resume are refused, and queued runs fail with `knowledge_source_sync_retired`. Google Drive and Atlassian tasks keep their existing retirement reasons. You can still read and delete these tasks.
  - The worker no longer contains the source sync workflow, its activities, or the `knowledge_source_fetch` and `knowledge_source_read` attempt tools.
  - New in `@opengeni/contracts/knowledge-source-sync-retirement`: `retiredKnowledgeSourceSyncTask`, `isRetiredKnowledgeSourceSyncTask` and the shared retirement reasons. `isRetiredNativeGoogleDriveTask` and `isRetiredNativeAtlassianTask` are deprecated.
  - Imported Documents, Knowledge entries, source provenance and run history stay readable. Public schemas and SDK types are unchanged, and no data or tables are removed.

- 3b9a997: Add `POST /v1/workspaces/:workspaceId/sessions/:sessionId/resources/remove` and SDK `removeSessionResources` to remove repositories from a running session and its child sessions, recorded as `session.resources.removed` events. Access through Opengeni-brokered paths and new credential mints ends on the next call: the personal Git broker, the GitHub tools and Git token minting refuse a removed repository, including for running turns, children and goal continuations. Tokens already in a sandbox stay valid until they expire, except that a dedicated token Opengeni's own GitHub App minted is best-effort revoked. The next managed-sandbox turn removes the repository folder and credential binding.

  `Session` gains an optional `removedRepositories` list (migration 1140). A removal lasts until a person attaches the repository again: an agent cannot re-attach it (with a message or a child session, which now returns 403), turns queued earlier leave it out, and child sessions inherit it. Only a person or an API caller can remove repositories. `SessionAuthorizationOperation` gains `"session.resources.write"`; hosts with an exhaustive switch over it must handle the new value.

  In the chat composer, a mounted repository can now be switched off in the repository picker. A confirmation names the repository and warns when its folder has uncommitted or unpushed changes. The SDK `Session` type gains the optional `removedRepositories` field and the `SessionRemovedRepository` type.

- 082e479: A session with repositories from more than one GitHub App installation, or with an installation next to your own GitHub, now starts. The built-in GitHub App credential broker echoes the repository binding it minted for, which mixed sessions require.

  Your GitHub's pull request, review and merge tools now get your credential. They were refused as "Personal GitHub credential is unavailable" because the frozen-connection check only knew connectors listed as MCP servers.

- 1984d0e: A meeting whose transcription provider has run out of credit now fails as out of credit (`provider_quota_exceeded`), which the meeting page explains with "top it up, then transcribe again" and an offer to transcribe with another provider, instead of saying the provider rejected its key. ElevenLabs answers a spent balance with 401, OpenAI with 429 `insufficient_quota` and Azure Speech's free tier with 403; the providers now read the error body to tell these apart from a wrong key or a rate limit, and voice input keeps the provider's own reason so a meeting transcribed through it reports it too. Live transcripts on a spent account say there is no credit left.
- Updated dependencies [1f918a4]
- Updated dependencies [106652b]
- Updated dependencies [21d0e30]
- Updated dependencies [1cc48d0]
- Updated dependencies [000c023]
- Updated dependencies [6708419]
- Updated dependencies [940e7aa]
- Updated dependencies [bc5c6d5]
- Updated dependencies [f13df88]
- Updated dependencies [7a9dc90]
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
- Updated dependencies [b3cc70d]
- Updated dependencies [53f851d]
- Updated dependencies [237329e]
- Updated dependencies [8a7d1c8]
- Updated dependencies [bf3cf84]
- Updated dependencies [3c16116]
- Updated dependencies [227e8e6]
- Updated dependencies [5ebed12]
- Updated dependencies [4a48589]
- Updated dependencies [cdb9d27]
- Updated dependencies [d15a531]
- Updated dependencies [1e98c19]
- Updated dependencies [cfce969]
- Updated dependencies [df44bd8]
- Updated dependencies [4bd54f1]
- Updated dependencies [67f4f3e]
- Updated dependencies [3b9a997]
- Updated dependencies [1efa378]
- Updated dependencies [237329e]
- Updated dependencies [ed0ba73]
- Updated dependencies [1adc5d2]
- Updated dependencies [e9e5640]
- Updated dependencies [0118724]
- Updated dependencies [af8a173]
- Updated dependencies [dbfcd1e]
  - @opengeni/contracts@6.4.0
  - @opengeni/db@6.4.0
  - @opengeni/runtime@6.4.0
  - @opengeni/observability@6.4.0
  - @opengeni/config@6.4.0
  - @opengeni/capabilities@6.4.0
  - @opengeni/documents@6.4.0
  - @opengeni/codex@6.4.0
  - @opengeni/events@6.4.0
  - @opengeni/storage@6.4.0
  - @opengeni/tool-gateway@6.4.0
  - @opengeni/vaults@6.4.0
  - @opengeni/network@6.4.0
  - @opengeni/xai-subscription@6.4.0

## 6.3.1

### Minor Changes

- 32bc3e9: App use is paid from monthly plan credit; API use (organization and personal API keys, products on the SDK, outside agents over MCP) is paid from credits only. Each turn freezes its funding origin, sub-agents and tools inherit their chat's, and API work with no credits is refused with `402 api_credits_required` and an Add credits action (`1128_billing_usage_origin`, rolling; it adds `billing_origin` to the scheduled-task execution exclusion lists in place, keeping 1115's `creator_locked`). See `docs/billing-origin.md`. A schedule an API caller edits or runs by hand, or an automation an API caller's test event or replay fires, is API use from then on, and so is an automation fired by a webhook whose signing secret or custom format an API caller set or received (`event_sources.secret_billing_origin`), and so is an automation fired by a workspace MCP source an API caller pointed at a server's URL. The agent tools that create and change webhook sources mark them the same way for an outside agent or an agent in an API chat. A custom webhook format can no longer read its event type or ids from the header its signature is in, so a shared token is never stored in events or the delivery log; one stored before reads that header as absent. Intake also drops any header that contains the source's secret and replaces copies of it in the kept body with `[secret]`, so a `url_token` secret echoed by the app or a proxy is never kept. The web app shows an API turn refused for lack of credits as a credit stop. Paid tools in the app are paid from plan credit too, the Free plan's included. Internal accounts (CloudGeni's host account and our own team's organizations) keep today's billing through `OPENGENI_BILLING_LEGACY_ACCOUNT_IDS` (listed by default). The SDK keeps the `add_credits` and `upgrade_plan` refusal actions and names the fix in its messages.
- c35704f: Meetings name themselves. Nobody has to type a name: a meeting started without one is named after the event on its owner's connected Google or Outlook calendar at the time it started, or else, once its notes are written, from what was said (the built-in summary passes a short name to `meeting_notes_save` as the new `title`). A name someone types, at start or by renaming, always wins and is never replaced. Recordings carry `titleSource` (`person`, `calendar`, `conversation`, `app` or `default`; migration 1132 adds it, and existing recordings are `person`), and create requests may pass `titleSource: "app"` for a title the app only guessed, such as the desktop app's "Zoom meeting". The web and phone recorders no longer send a made-up date name, the recorder shows the calendar name once the server has it (`serverTitle` in the upload status), and the meeting page shows the new name when the notes arrive. Private, declined, cancelled and all-day events are never used, and the calendar lookup never holds up capture.
- 83520e5: A personal (Only me) login's tool choices (Allow, Ask first, Block) now belong to the login and follow it between workspaces. They are kept once, in the workspace the login was connected from: saving them from any workspace stores them there, and a turn in another workspace that uses the login starts with them (`connectorActionPolicySnapshotForTurn`). Before, each workspace kept its own copy, so the same login asked again in every new workspace. Rolling migration 1145 merges existing copies into the login's own workspace, where the strictest choice wins (Block, then Ask, then Allow) and ties go to the most recent. Workspace logins and credential-free servers keep their workspace's choices.
- a550481: An organization can now limit what each person spends from its credits in their own Personal workspace each month. Organization settings → Billing has a "Personal workspaces" section with a monthly limit per person, off by default. Through the API it is `personalWorkspaceMonthlyCredits` (USD micros, `null` for no limit) on `GET`/`PATCH /v1/organizations/:organizationId/privacy-settings`, next to the existing Personal workspaces switch, and the same owners, admins and administration-capable organization keys change it. Agents can't, even with full access, as with workspace budgets. Setting a limit needs `OPENGENI_USAGE_ALLOWANCES_ENABLED`; removing one doesn't.

  The limit acts as the monthly budget of every Personal workspace that has no budget of its own: usage reads report it with `resetsAt` at the next calendar month (UTC), and work stops with the usual `allowance_exhausted` refusal once it is spent. It counts the month's spending so far, including before it was set. Work paid by the person's own model plans or keys spends no credits and never counts. The person sees the limit on their Usage page.

### Patch Changes

- e104fbb: Issue canonical secret permissions in default workspace grants, managed personal-workspace projections, new chat and schedule settings and new MCP OAuth grants instead of the retired Variable Set aliases. OAuth exchanges and refresh rotation canonicalize successor tokens, and live permission intersections compare equivalent names. Personal-resource discovery and grant gates require canonical secret permissions, retaining support for equivalent historical grants without rewriting them. Effective secret access is unchanged; explicit empty lists stay empty. Existing accepted turn, schedule and token snapshots retain their original authority and bytes.
- 40b79c9: Claude subscription models no longer disappear from a workspace when the Claude accounts serving it are not managed by that workspace. The catalog, model admission and cross-provider failover now count every Claude account that serves the workspace, the same accounts placement already used, for both the `workspace-claude-subscription/` and `organization-claude-subscription/` model ids. Readers also accept the upcoming canonical `claude/<model>` ids (provider `claude-subscription`), which a later release starts writing; the two legacy ids stay accepted as aliases.
- 4260008: When a custom-policy organization key states or delegates a deprecated permission name (such as `variable-sets:use`) whose canonical permission its policy holds, the 403 now says so and names the permission to state instead (`secrets:use`), rather than the generic "outside the organization key policy". What is allowed is unchanged.
- 6bbd24f: On a microphone recorded next to computer audio, the person recording is the voice that said the most words (counted in letters), not the one whose words lasted longest. A text-only model's words are placed on the audio afterwards, and a few words stretched over long silences could make a stray voice look like the main one, so the person's own speech showed under another speaker.
- 008d073: Members of a shared workspace can now edit its instructions and review the agent's proposed changes to them, like shared Skills and Knowledge. Anyone who can start chats there (`sessions:create`), acting as themselves, may create drafts, import the earlier persona, propose onboarding instructions, activate and roll back, and approve or reject instruction proposals; the Knowledge page shows these controls to them. Viewers still can't, and tokens that only carry `sessions:create` (an agent's own, a worker's, an organization or workspace API key's, or another product's person) are refused, so agents still change instructions only through agent learning. A member's personal API key, or a chat they gave full access, acts as that member, like their connected agent, within what they allowed. The workspace's learning settings stay with admins and the Personal owner. New `requireWorkspaceContributorGrant` / `workspaceContributionAuthorized` in `@opengeni/core` and `canContributeWorkspaceContent` in `@opengeni/react`.
- e8b24d1: Regular members can do more without an admin. Anyone who can start chats in a workspace can now edit or delete its shared bot templates (only the creator or an admin can make one Only me; templates now report `viewerCanMakePrivate`, and the Edit dialog offers Only me only when it is true). Members can record social posts through a connection they can see, and posts through workspace-owned connections still need workspace settings access. Organization admins, not only the owner, can now share a workspace's Slack bot with other workspaces when they manage that workspace's integrations.
- af8fb16: `sandbox_file_publish` called through Codemode from code that a `run_on` exec runs on another machine now publishes the file from that machine, where the code made it, instead of looking for the same path on the chat's active sandbox. The exec's Codemode token names the machine it runs on, the Codemode call records it, and publishing checks access to that machine exactly as `run_on` does. When the machine can no longer be reached, the call fails with `run_on`'s own reason rather than publishing a different file. Model calls and code on the active sandbox resolve paths as before.
- Updated dependencies [d5db2de]
- Updated dependencies [d91058a]
- Updated dependencies [b5c112c]
- Updated dependencies [32bc3e9]
- Updated dependencies [c2e0db6]
- Updated dependencies [923c161]
- Updated dependencies [e104fbb]
- Updated dependencies [ced76d5]
- Updated dependencies [40b79c9]
- Updated dependencies [d872b12]
- Updated dependencies [64beb77]
- Updated dependencies [c35704f]
- Updated dependencies [98542ad]
- Updated dependencies [008d073]
- Updated dependencies [d0295f8]
- Updated dependencies [e8b24d1]
- Updated dependencies [99159e9]
- Updated dependencies [f4ad926]
- Updated dependencies [e53c5ad]
- Updated dependencies [83520e5]
- Updated dependencies [a550481]
- Updated dependencies [278ad58]
- Updated dependencies [59d708c]
- Updated dependencies [79605f2]
- Updated dependencies [af8fb16]
- Updated dependencies [bb16142]
- Updated dependencies [94ba6a2]
- Updated dependencies [3a47d0b]
- Updated dependencies [139a2be]
- Updated dependencies [2c3a01c]
- Updated dependencies [1afdda0]
  - @opengeni/contracts@6.3.0
  - @opengeni/db@6.3.0
  - @opengeni/config@6.3.0
  - @opengeni/runtime@6.3.0
  - @opengeni/capabilities@6.3.0
  - @opengeni/codex@6.3.0
  - @opengeni/documents@6.3.0
  - @opengeni/events@6.3.0
  - @opengeni/observability@6.3.0
  - @opengeni/storage@6.3.0
  - @opengeni/tool-gateway@6.3.0
  - @opengeni/vaults@6.3.0
  - @opengeni/network@6.3.0
  - @opengeni/xai-subscription@6.3.0

## 6.2.1

### Minor Changes

- 7af3643: A workspace can connect its own OpenAI-compatible model API: Settings → Models → "Connect an OpenAI-compatible endpoint" asks for an HTTPS base URL, an API key, a model ID, the API format (Chat Completions or Responses) and an optional name. The model then appears in that workspace's picker like any other direct model, billed to the workspace's own key, which never leaves that workspace. The same works through `POST /connections` with `metadata.credentialRole: "direct_openai_compatible"` and `metadata.directModelProvider: { provider: "openai_compatible", baseUrl, model, api?, label? }`.

  Only public HTTPS hosts are accepted, and every request resolves the host once and refuses private addresses and redirects. These endpoints report an unknown data location, so residency policies that require a known region leave them out. A model check that cannot reach any direct provider now answers 422 with the reason instead of a generic "temporarily unavailable".

### Patch Changes

- cbfd911: Insights can show the last hour, the last 3 hours and the last 24 hours, and a custom range now takes a start and end time to the minute. Usage requests accept `range` values `1h`, `3h` and `24h`, and custom `from`/`to` as UTC instants (`YYYY-MM-DDTHH:MMZ`, end exclusive) as well as UTC days (end inclusive). Buckets follow the window length: 5 minutes up to 3 hours, hourly up to 2 days, then daily, so `bucket` can now be `five_minutes`. The prior window is always the same length immediately before. Usage responses list `availableRanges`, the ranges that server serves.
- Updated dependencies [cbfd911]
- Updated dependencies [7c94b6e]
- Updated dependencies [7af3643]
  - @opengeni/contracts@6.2.0
  - @opengeni/db@6.2.0
  - @opengeni/config@6.2.0
  - @opengeni/runtime@6.2.0
  - @opengeni/capabilities@6.2.0
  - @opengeni/codex@6.2.0
  - @opengeni/documents@6.2.0
  - @opengeni/events@6.2.0
  - @opengeni/observability@6.2.0
  - @opengeni/storage@6.2.0
  - @opengeni/tool-gateway@6.2.0
  - @opengeni/vaults@6.2.0
  - @opengeni/network@6.2.0
  - @opengeni/xai-subscription@6.2.0

## 6.1.1

### Minor Changes

- 6573dc7: The system instructions and tool list follow how a chat started and never change mid-chat, so earlier requests stay cacheable. A chat that a scheduled task or event trigger starts unattended is told so from its first turn, like a session created with `unattended: true`. When the switch, or a person writing in an automation's chat, makes a turn's attendance differ from how the chat started, that turn's input carries a short note saying so (the unattended guidance, or that a person is now present and can answer). In a chat switched to unattended after it started, a question or hand-off to a person returns at once with a result saying no one will answer.

  Unattended sessions no longer wait on a person anywhere. A call that needs someone's approval under the workspace's tool permissions is refused at once with an error result saying nobody can approve it in an unattended session, in model tool calls and in Codemode, so the agent works around it and lists it as a step left for a person. Nothing is approved and no approval request is opened; permissions stay exactly as configured. Chats that scheduled tasks and event triggers start are unattended by default; a task chooses with `agentConfig.unattended`, and a task that sets `approvalTimeoutSeconds` without it stays attended. A new **Work without me** switch in a chat's Agent tab turns unattended mode on or off from the next turn, through `PUT /v1/workspaces/:workspaceId/sessions/:id/unattended` (SDK `updateSessionUnattended`); session reads include `unattended`. Explicit choices (the switch, the create option, a task's `agentConfig.unattended`) stay; only the automatic default of a scheduled or event-triggered chat ends when a person writes in it from the web app, Slack or a voice call. Interactive sessions are unchanged.

- 9cf4bc0: Sessions can be created unattended. `unattended: true` on session create says no person will see or answer questions until the task ends, as in an API automation or another headless run. Until now the agent could not tell, so it ended such runs with a question nobody would read. An unattended session's instructions say a question ends the work unanswered: settle open choices with the most conventional option, finish the reversible work inside the workspace, never take or stand in for a step only a person can take, leave that and anything destructive, external or unauthorised undone, and end with the result, the assumptions made and the steps left for a person. Tools that wait for a person (`request_human_input`, `interaction_request_human`) are not offered. The setting is frozen at create under a reserved metadata key that caller metadata never sets, is not inherited by child sessions, a fork reads as attended, and a keyed retry that changes it conflicts. Interactive sessions are unchanged byte for byte.

### Patch Changes

- 9552358: Managed authentication now runs on Better Auth 1.7.14 (from 1.6.26), the line that receives Better Auth's security fixes. The account schema is unchanged, so there is no migration. Deployments that set `OPENGENI_BETTER_AUTH_ALLOWED_HOSTS` keep resolving the public host from `x-forwarded-host`, which 1.7 no longer trusts by default; the host must still be one of the allowed hosts. Two 1.7 defaults are turned off so authentication behaves as before: auth writes stay outside a database transaction (otherwise a password sign-up without email verification failed, because the new user was not yet visible when its first session was admitted), and auth requests no longer wait on a schema introspection of the database (a test checks the migrated schema against Better Auth's instead).
- Updated dependencies [0422c7b]
- Updated dependencies [9f02c05]
- Updated dependencies [6573dc7]
- Updated dependencies [9cf4bc0]
  - @opengeni/contracts@6.1.0
  - @opengeni/runtime@6.1.0
  - @opengeni/db@6.1.0
  - @opengeni/capabilities@6.1.0
  - @opengeni/codex@6.1.0
  - @opengeni/config@6.1.0
  - @opengeni/documents@6.1.0
  - @opengeni/events@6.1.0
  - @opengeni/observability@6.1.0
  - @opengeni/storage@6.1.0
  - @opengeni/tool-gateway@6.1.0
  - @opengeni/vaults@6.1.0
  - @opengeni/network@6.1.0
  - @opengeni/xai-subscription@6.1.0

## 6.0.2

### Minor Changes

- 44ba53b: Bots, finished. Bot templates now have a visibility: `workspace` (everyone who can open the workspace) or `private` (only the person who saved it). The template dialog has a "Who can use it" choice and private templates show an "Only me" chip. When an agent in an Only me chat saves itself with `bot_template_save`, the template is private; a run with no person behind it cannot save from an Only me chat. A `sourceSessionId` sent to `POST /bot-templates` must be a chat in the same workspace that the caller can open.

  Marketplace plugins are listed in the integration catalogue (`kind: "plugin"`), so an agent can find one with `capability_catalog_search` and offer it through the same in-chat card it uses for connectors. The card shows the agent's reason, who made the plugin and what it adds, and the person reviews and installs it from there. Someone without permission to manage the workspace's plugins sees that a workspace admin has to install it, and the agent is told the same. `PluginDetails` takes `showIdentity={false}` for hosts that already show the plugin's name and logo.

  In Slack, a bot chat with an avatar can post its replies under its own name and avatar. This uses the optional `chat:write.customize` scope, so a Slack admin must reinstall the app to grant it; without it, posts stay under the app's name. The avatar image comes from a new signed public route, `GET /v1/public/session-avatars/{token}.png`. The API image now includes an emoji font so emoji avatars render in that image.

- f385091: A person can share a chat with a read-only link. The link opens a snapshot of the conversation exactly as the chat shows it (each person's messages under the name the chat shows for them, never an email, and the replies; queued messages that were deleted, edited or cancelled before they ran, images and links to the chat's own files left out) without signing in, and only while the person who shared it can still read the chat. The share page loads no third-party analytics that record its address and is never indexed. The person who started the chat creates, refreshes or stops it from the chat's Share… menu item or by asking the agent, which runs `createSessionShareLink` after one confirmation; `listSessionShareLinks` lists their links. `OPENGENI_PRIVACY_CHAT_SHARE_LINKS_ALLOWED=false` turns links off and stops existing ones opening. Member changes on a personal workspace now say that personal workspaces are private to their owner and point to a share link when that person can create one, instead of "missing permission: members:manage".
- d8a1b83: A Codex chat can now switch to any other model in the same chat. Chats that use ChatGPT's own memory of long conversations (remote compaction) used to be locked to Codex models, so a used-up Codex plan left them stuck. Now picking another model just works: before its first reply, the chat's earlier messages are summarized again from Opengeni's stored history, so the new model can read them, and the chat keeps a shared summary from then on. The transcript shows one short note, "Earlier messages summarized for the new model". If Codex already compacted the chat, choosing another model shows one line saying earlier messages will be re-summarized, so it may remember less detail. When a Codex usage limit stops a chat, one line says when it resets, with a "Continue at reset" switch. It is on by default: the chat waits and continues on its own at the reset. Turning it off pauses the chat until the person continues it. Picking another model in the picker continues the chat with that model right away. The usage-limit failure now records `resetsAt` when the reset is known. The "Keep Codex chats portable" workspace setting is gone because switching always works; the `codexCompactionDefault` API field is still accepted. The `codex_compaction_v2_provider_locked` error code stays in the contracts for older clients but is no longer returned.
- aa6b340: When the agent changes a chat's model (for example with `session_set_model`), the composer now shows the new model and the person's next message runs on it, instead of silently switching the chat back to the model the composer had loaded. A composer draft either holds the person's own pick or follows the chat's settings: `ComposerDraft.policyFollowsSession` says which, and while it is true the draft's `model`, `reasoningEffort` and `latencyMode` are the chat's current ones. `saveComposerDraft` and `submitComposerDraft` take those three fields together or not at all; without them the draft follows the chat and the message runs on its current settings. Picking a model, effort or speed in the composer still makes it the chat's setting when the message is sent, after which the composer follows the chat again. Composers on web, phone and embeds (`useComposer`) refresh on `session.model_settings.updated`, and `useComposer` exposes `sendPolicy`: the person's pick, or null while following. Clients that always send a model keep today's behaviour.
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
- 09972b5: One mechanism reads every app's webhooks. Linear and Sentry are now presets of the custom webhook, like Tailscale, and their own adapters are gone: `WEBHOOK_FORMAT_PRESETS` has `linear`, `sentry` and `tailscale`, and sources stored with the `linear` or `sentry` adapter read as `custom` with that preset (`currentWebhookAdapter`, `webhookPresetOf`). Creating one with the older adapter still works and stores it as `custom`. A format can now say more:

  - `signedContent` on `hmac_sha256` for apps that sign more than the body, such as `v0:{header:X-Request-Timestamp}:{body}`.
  - An `ed25519` scheme, whose secret is the app's public key.
  - A `url_token` scheme for apps that can't sign: the secret is part of the address, at least 24 URL-safe characters.
  - `freshness`, which refuses deliveries whose send time is too old.
  - A `type` joined from `parts`, lists of fallback paths for the text fields, and `actorKind` to tell people from bots.

  Agents with `scheduled_tasks:manage` can add webhook sources themselves. `event_sources_create_webhook` takes a preset or a format and a signing secret, which can be a secret reference, and returns the address to give the app. `event_sources_update` and `event_sources_delete` change and remove sources. For a webhook source, `event_sources_list` with its `sourceId` now shows its format and last five deliveries. The event-triggers Skill explains how to write a format from an app's webhook docs.

  A secret reference in those tools' `signingSecret` resolves to its value, and only there: the source keeps the secret encrypted, and a name or format next to it stays reference text. A reference that could not resolve is refused rather than stored.

- 6e33a98: A meeting recorded with computer or tab audio now tells apart the people in the room with the person recording. Before, its microphone was never diarized and every word on it was named after the owner, so someone sitting next to them disappeared into the owner's speaker. Now every track is diarized. One voice on the microphone is still the owner. With several, the owner's voice is the one matching their remembered voice when the workspace recognizes voices, else the one that spoke the most, and the others become `Speaker 1`, `Speaker 2`…. Echo removal runs first, so the call's echo never counts as the owner. The owner's voice vector is now kept under `track-N` too. Diarized labels are numbered across the whole recording (`speaker_0`, `speaker_1`, …) instead of per track with a `t1_` prefix, so two tracks no longer both show a "Speaker 1". `RecordingTrackPlan` now has `recorderLabel` instead of `fixedLabel` and `diarize`, `RecordingTrackWords` has `recorder` instead of `fixedLabel`, and `withRecorderVoice` (core) plus `memberVoiceprints`, `voiceMatchingVoiceprints` and the `KnownVoice` type (db) are new exports. Re-run a transcript to apply this to an earlier meeting.
- 047bf8c: A Personal workspace now learns and keeps files like a shared workspace. Its workspace chats, scheduled tasks and Site guest chats save Knowledge, Skills and instructions to the Personal workspace's own Workspace layer under its modes, and its files and Sites follow the chat's audience. Only me chats still learn for their person. Nobody but the owner can be in a Personal workspace, so its Workspace layer stays private to them; organization admins, other members and other workspaces still cannot reach it. As in a shared workspace, a workspace chat there doesn't read the owner's Personal Knowledge or Only me files, and the files it makes are Workspace files; existing workspace chats and schedules there no longer read the owner's earlier Personal Knowledge or Only me files, and a schedule there takes Only me files only for an Only me target chat. Migration 1095 copies the owner's Personal learning modes, and their chat and task overrides from that workspace, to its Workspace layer when it has none, and existing personal data is unchanged: the owner and their Only me chats keep it. The Agent learning page in a Personal workspace shows its Workspace layer beside "Your private chats". Publishing an Only me Site no longer silently shares it; share it first, as in any workspace.
- 942fcc1: Workspace owners and admins can remove a secret from stored session history with `POST /v1/workspaces/:workspaceId/secret-redactions`. Choose sessions (optionally with their descendants) and match either a vault reference, whose value is read in memory only and never returned, logged or audited (this also needs `secrets:use` on the item), or built-in patterns: URL passwords, optionally for named hosts only, and GitHub tokens. Every stored copy, including archived sessions' long-term storage, is replaced by `[redacted: <reference or kind>]`. `dryRun` counts without changing anything, a second run is a no-op, and the response and audit event carry counts only. New contract exports: `SecretRedactionRequest`, `SecretRedactionResponse`, `SecretRedactionMatch`, `SecretRedactionPattern` and `SecretRedactionCounts`. `@opengeni/storage` now exports `writeCompressedJsonLines`, `readCompressedJsonLines` and the `WorkspaceArchiveSpool` type.
- a744c56: Bots. Any chat can now have a one-line description and an avatar (an emoji, an icon, letters, or an image from the workspace) next to its title, which is its name. People set them from the chat header and the sidebar menu; the agent sets them with `set_session_title` and `set_other_session_title`. They are display-only and never sent to the model. `PATCH /sessions/{id}` accepts `description` and `avatar`, and `createSession` accepts `profile`.

  Bot templates (`/bot-templates`) hold a name, description, avatar and setup instructions. Starting a bot from one opens a kept-live chat with the instructions as its first message, and the agent sets itself up from there. The agent can save itself as a template with the new `bot_template_save` tool, and templates export and import as `opengeni.bot-template` files. See `docs/bots.md`.

- a1e75dc: An organization key acting as an external user can now state that user's workspace membership on each request: `asUser(id, { source, membership: { permissions } })`, or `membership` in the `x-opengeni-external-actor` value. Opengeni makes the stored grant in the request's shared workspace exactly those permissions before authorizing the request. It creates a missing member, writes only when the grant differs, and applies the external-members ceiling and last-administrator rules with their errors. Removing the member wins over requests already in flight. Without `membership`, the stored grant applies as before.
- ac2e841: A Microsoft Teams 1:1 chat with the bot now lands in the sender's own Personal workspace, as a Slack bot DM already does, while Personal workspaces are on and they can start chats there. Otherwise it stays in the installation's shared workspace. The Personal workspace comes from the sender's active organization membership, never from Teams. Channels and group chats stay in the shared workspace. An existing 1:1 chat stays where it is; the next message starts a fresh chat in the Personal workspace, and turning Personal workspaces off returns to the earlier one. The bot's installation and the person's Teams link stay in the shared workspace, so losing access there still stops the chat. Migration 1097 adds `teams_bot_routes.session_workspace_id`.
- 149a15c: A custom webhook's `eventId` can join 2 to 4 `parts`, each a path in the event or a header, with a `separator` (a dot by default). An alert's status, fingerprint and start time name one firing episode, so an app that resends a group of alerts runs each episode once, while a resolve or a later re-fire is a new event. An event missing a part has no id. Header parts are kept with the delivery, so a replay reads the same id.

### Patch Changes

- 073127d: A session parked in `wait_for_input` now resumes as soon as its background command's result is settled, instead of on the wake dispatcher's next 10-second sweep. Terminal background-command settlement returns the wake it commits. Its callers signal the session workflow after commit, concurrently and for at most 5 seconds: a Connected Machine's pushed completion, in-turn, API and reaper retained-process settlement, the selfhosted reaper, and lost or contained sandbox boxes. The dispatcher still delivers any wake a caller could not signal. Local Temporal (`docker compose` and the native dev stack) now serves each task queue from one partition, so queued turns start in the order they were queued. Start an existing local stack with no queued work, or reset its Temporal state, so no backlog is left in the removed partitions.
- 9a450e3: Reduce repeated database reads during prompt admission and input-wait evaluation, and batch session artifact metadata reads while preserving live per-item authorization and bounded concurrency.
- 9abe3cc: Fiken, the Opengeni Slack bot and X/Reddit "Connect only for me" now connect in a person's own Personal workspace. A Personal workspace has no workspace membership row, so an OAuth callback finds its owner only through the signed personal-owner claim. The Fiken and Slack bot start routes never signed that claim, and the X/Reddit callback started from a chat re-checked with a plain membership lookup, so all three refused the owner after the provider consent screen (Fiken returned `fiken=error&reason=callback_failed`, the Slack bot `slack=error`, X/Reddit `not_authorized`).

  Every OAuth/install start that names its owner now signs the owner fields through one helper whose claim argument is required. The owner type that callbacks re-check makes the claim required too, so leaving it out no longer compiles. Every callback re-checks its owner through the shared authority check instead of a bare membership lookup, and a source test keeps new connectors on both paths. Ownership is unchanged: Fiken and the Slack bot stay workspace-owned, and X/Reddit "Connect only for me" stays personal. Because the chat-started X/Reddit callback now uses that shared check, it also accepts a workspace connection started with an API key, as the Connect flow already did.

  A Fiken or Slack bot state signed before this change carries no claim, so it is still refused in a Personal workspace; restart the connection after the upgrade. Shared workspaces are unaffected.

  Fiken OAuth states now carry their own kind, and the Fiken callback refuses a signed state of another kind. Before, a person's own Slack bot install state replayed into the Fiken callback was accepted as a Fiken state. A refused or expired owner claim, for example after the person is suspended between consent and callback, still fails before any provider call.

- ad1dc82: First-use admission of an external user now respects workspace member removals the same way a stated membership does: a request that authenticated before the user was removed no longer re-creates the membership, even when it states no membership. A request that authenticates after the removal still admits the user.
- 089abc5: An agent's machine list shows a computer once when one running agent serves two enrollments of it, such as its owner's own (Only me) enrollment and the same computer shared with the workspace. Both entries used to appear with the same name, so an agent could pick the personal one and ask its owner to allow the chat, although the shared one needed no permission. The list now keeps the entry the chat is already on, and otherwise the shared one. Enrollments served by different running agents are still listed separately.
- 37538aa: Meetings get their notes written automatically. When a meeting's transcript is ready, Opengeni starts one chat for the meeting's owner (Only me for an Only me meeting, a workspace chat for a shared one) that writes the notes: an overview, topics, decisions and action items, with speakers and people linked as `speaker:` and `person:` mentions. The chat can only read that one meeting and save its notes, and nobody can widen it later. It runs on the workspace's shared Codex or Claude subscription accounts like other background work, and doesn't start when no subscription account can serve it, so it never spends credits or an API key. It never writes over saved notes and steps aside when the owner has their own automation for ready transcripts. Admins can turn it off with "Write notes after each meeting" in the meeting settings (`settings.recordings.autoSummary: false`). `meeting_read` now gives each speaker's label, and the "Meeting notes" template asks for the same format.
- bd7200d: Meeting notes are written entirely in the meeting's language, headings included. The built-in summary and the "Meeting notes" automation template named their Decisions and Action items headings in English, and notes for a meeting held in another language kept those two headings in English.
- 0230e1a: A call heard through the speakers no longer becomes extra people on the microphone. Since every track is diarized, a meeting recorded without headphones could show the echo of the call as new "Speaker N" voices on the microphone, made of the few words echo removal didn't catch. `withoutMicrophoneEchoes` now marks a microphone voice whose spoken time was at least 80% echo in `echoSpeakers`, and `withRecorderVoice` never picks such a voice over a real one as the person recording and drops what the echo left of it. A single voice on the microphone stays whole, as before.
- 5a3ed41: Each person can now choose their own default machine in a shared workspace ("Your default machine" in workspace settings). The chats they start begin there, ahead of the workspace default, and any active machine they can use qualifies, including their own Only me machine. Nobody else sees the choice. Automations and agent-created chats keep following the workspace default, and when the chosen machine is removed or no longer available, the person's new chats fall back to the workspace default until they choose again. `GET`/`PUT /v1/workspaces/:workspaceId/my-default-execution-target` reads and saves it (`null` clears it), the new-session draft returns it as `memberDefaultExecutionTarget`, and the SDK adds `getMyDefaultExecutionTarget` and `setMyDefaultExecutionTarget`.
- 755adaf: Agents can look up colleagues with a work or school Microsoft 365 account: SharePoint and Teams can search the organization directory and read a colleague's profile and direct reports. SharePoint requests basic profiles (User.ReadBasic.All, no administrator consent). Teams requests User.Read.All, which adds job title, department and manager lookups. Teams can also search chat and channel messages with Microsoft Search, limited to Teams messages, without asking for approval. Existing Teams connections need to reconnect, with administrator consent, to use the new tools.
- 7c481a8: Connecting a personal account again from another workspace reuses the account you already connected instead of adding a second connection for the same mailbox or login. Personal accounts are available in every workspace you belong to, but the duplicate check only looked at the workspace you connected from. Each reconnect from elsewhere added a copy without your saved tool approvals, and the agent could pick that copy and ask before every action again. Turning on a connector with your own account also accepts an account you connected in another of your workspaces.
- 60c6c56: `modelContextTools` (a session's opening tools) can now name an application's own MCP tools by the names its server publishes, not only Opengeni's first-party tools. A host whose chat opens on one of its records, such as an estimate, can have the first turn load the tools for that record before its first model request, as a tool search by name would, so the agent can use them without searching first. The session's tools, tool policy and first request's tool block are unchanged, and a name loads only if a server the session selects authorizes a tool by that name.
- a2d28b5: In a Personal workspace, Connect provider now opens the key form for that workspace for OpenRouter, Vercel AI Gateway, Opper and Anthropic, as it already did from an organization key's page; organization keys can't be used there. Sandbox environment versions and changes, and Site Data records, now show the person's name (or "you") instead of a raw `user:user:<id>`. New sandbox environment versions record the person's subject once (`user:<id>`); older versions still show the right name. Site Data owners keep their documented form. Removes the unused Site agent member SQL tool list and corrects a stale comment about Site agent workspace tools.
- 3b411ff: The owner of a Personal workspace can now open its Insights, edit its instructions and manage its automations, like a workspace admin of a shared workspace; Members of shared workspaces keep the admin-only refusal. That refusal now reads "Only a workspace admin, or the owner of a Personal workspace, can do this". The workspace Usage page also shows people what they used this month when no limit applies to them.
- 840d3fc: The owner of a Personal workspace can now save its model settings, connect and disconnect its own social accounts and send connector Knowledge to it, like a workspace admin of a shared workspace. Organization-wide settings (Slack and Teams bots, the subscription pool, sharing policies) stay admin-only. API callers who lack a permission now get a plain sentence such as "You don't have permission to manage this workspace's tools and integrations." instead of "missing permission: capabilities:manage"; the permission stays available in the error details, and refusal metrics classify these refusals by permission.
- d166d88: A Personal workspace's default machine can now be its owner's own (Only me) machine, so new chats there start on it. Chats that start on it still ask for the owner's personal-machine consent. Shared workspaces still need a shared machine. `machineCanBeWorkspaceDefault` in `@opengeni/contracts` states the rule. An automation still can't follow a workspace default that is a personal machine: the form no longer offers it, and the API and scheduled runs explain that the automation has to choose the machine.
- fb41dfd: Known secret values are masked before they are stored or shown to the model. Each agent attempt remembers the values its secret references resolve to, the credentials Opengeni injects (Codemode bearer, git and broker tokens, host run credentials, MCP header values) and, best effort, the hosted vault values the session tree used before. Tool results, tool-call arguments, model input, context compaction, model-context snapshots and stored conversation text (events, history, messages, goals, notes, run state) replace a known value, and its JSON-escaped, percent-encoded and base64 forms, with the reference that resolved it. Values shorter than 8 characters are left alone, and masking never fails a tool call or a turn. The pure matchers (`SecretValueMemory`, `compileSecretValueMasks`, `maskSecretValues`, `maskSecretValuesInText`) are exported from `@opengeni/contracts`.
- 31e07a6: Secret-shaped strings in tool output are masked. High-precision detectors find URL passwords (any scheme), connection-string passwords, Azure account keys, shared access keys and SAS signatures, PEM private keys and well-known token formats (GitHub, OpenAI, Anthropic, Slack, Stripe, npm, GitLab, Google, 1Password, Opengeni bearers, JWTs), and replace only the secret part. Each value is captured into the root session's Task vault under a stable keyed-HMAC item name and replaced by its reference, so the agent can keep using it without seeing it; when capture is not possible a `[masked <kind>]` marker is written and the tool call still succeeds. The detectors (`detectSecretShapes`, `maskSecretShapes`, `maskSecretShapesInText`, `collectSecretShapes`) are exported from `@opengeni/contracts`.
- 4246602: Add a SharePoint integration for work and school Microsoft 365 accounts: search SharePoint content, find sites, browse document libraries and read files, read lists, and add or update list items with review. Microsoft Search is a reviewed read limited to file, list and site results, so searching never asks for approval and cannot reach mail, calendar or chats. Reviewed read-only overrides are part of the revision identity. OneDrive and Outlook Contacts consent screens now label only the permissions they actually request. The Atlassian and Google Drive catalog entries are marked as verified vendor-hosted servers, and Atlassian gets consent copy and admin guidance for allowing the Opengeni domain.
- 5c4f5b0: Account administrators without an organization membership (a deployment's configured access key, an account-scoped key or a signed delegation with `account:admin`) can administer the organization's subscription accounts again: connect, reconnect, rename, settings, access and disconnect for Codex, SuperGrok and Claude, in the API and on Organization > Models. Migrations 1103 (rolling) and 1104 let the API record its verified `account:admin` proof for one transaction, and the organization-administrator check accepts it for that subject and account only. The recording routine is created without runtime EXECUTE. A follow-up release grants it, as with any new runtime definer, and that is when the database starts honouring the proof. A workspace owner key can also remove its own workspace's account, starting with this release.
- 05a3728: A transcript asked for in one language is listed in that language only. A model that labels a few phrases with a neighbouring language (Danish phrases in Norwegian speech) no longer adds it to the transcript's languages; Norwegian Bokmål, Nynorsk and Norwegian count as one. Without a language asked for, every language heard is still listed. `transcriptLanguages(requested, heard)` is exported from `@opengeni/core`.
- Updated dependencies [907e806]
- Updated dependencies [f252d90]
- Updated dependencies [205b05a]
- Updated dependencies [e1ebd25]
- Updated dependencies [b1cffc3]
- Updated dependencies [83ed5c0]
- Updated dependencies [073127d]
- Updated dependencies [44ba53b]
- Updated dependencies [9a450e3]
- Updated dependencies [202e3fd]
- Updated dependencies [c7e16f0]
- Updated dependencies [d4fd76d]
- Updated dependencies [f385091]
- Updated dependencies [7a5395e]
- Updated dependencies [d8a1b83]
- Updated dependencies [4d88263]
- Updated dependencies [aa6b340]
- Updated dependencies [765e264]
- Updated dependencies [df7dd0d]
- Updated dependencies [3ef97dc]
- Updated dependencies [12b773f]
- Updated dependencies [050ca2f]
- Updated dependencies [86c3295]
- Updated dependencies [7f627c9]
- Updated dependencies [3742a21]
- Updated dependencies [e8bc121]
- Updated dependencies [ecc876a]
- Updated dependencies [f6c6c0f]
- Updated dependencies [dfc7190]
- Updated dependencies [7bb4ea9]
- Updated dependencies [d25f0d4]
- Updated dependencies [ad1dc82]
- Updated dependencies [09972b5]
- Updated dependencies [8b06d0a]
- Updated dependencies [54f07b1]
- Updated dependencies [f249828]
- Updated dependencies [a6004c8]
- Updated dependencies [7b98d86]
- Updated dependencies [cebc433]
- Updated dependencies [ac9aeba]
- Updated dependencies [0ba40f0]
- Updated dependencies [28a87b9]
- Updated dependencies [449bcae]
- Updated dependencies [37538aa]
- Updated dependencies [6e33a98]
- Updated dependencies [d9df3db]
- Updated dependencies [c6ba725]
- Updated dependencies [5a3ed41]
- Updated dependencies [755adaf]
- Updated dependencies [a02dca4]
- Updated dependencies [8b727bf]
- Updated dependencies [a1a060b]
- Updated dependencies [b5e61c5]
- Updated dependencies [60c6c56]
- Updated dependencies [177de8d]
- Updated dependencies [8e0b7e2]
- Updated dependencies [840d3fc]
- Updated dependencies [d166d88]
- Updated dependencies [047bf8c]
- Updated dependencies [f74d748]
- Updated dependencies [66d1e08]
- Updated dependencies [6833d1b]
- Updated dependencies [6c5a6b5]
- Updated dependencies [bdac9fc]
- Updated dependencies [a133a9d]
- Updated dependencies [676426c]
- Updated dependencies [21856c5]
- Updated dependencies [4b0dd0b]
- Updated dependencies [3c0113c]
- Updated dependencies [71bcf11]
- Updated dependencies [46f1de4]
- Updated dependencies [942fcc1]
- Updated dependencies [fb41dfd]
- Updated dependencies [31e07a6]
- Updated dependencies [fd80817]
- Updated dependencies [a744c56]
- Updated dependencies [a895f0b]
- Updated dependencies [4246602]
- Updated dependencies [c47b489]
- Updated dependencies [b0f7062]
- Updated dependencies [670913f]
- Updated dependencies [3aaf6ed]
- Updated dependencies [0f77b2d]
- Updated dependencies [77f483f]
- Updated dependencies [e4f699c]
- Updated dependencies [a1e75dc]
- Updated dependencies [5c4f5b0]
- Updated dependencies [ac2e841]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [7148073]
- Updated dependencies [c21b3f6]
- Updated dependencies [067d06b]
- Updated dependencies [5cab358]
- Updated dependencies [35387c2]
- Updated dependencies [af0437b]
- Updated dependencies [149a15c]
  - @opengeni/runtime@6.0.0
  - @opengeni/contracts@6.0.0
  - @opengeni/db@6.0.0
  - @opengeni/config@6.0.0
  - @opengeni/observability@6.0.0
  - @opengeni/documents@6.0.0
  - @opengeni/capabilities@6.0.0
  - @opengeni/tool-gateway@6.0.0
  - @opengeni/storage@6.0.0
  - @opengeni/vaults@6.0.0
  - @opengeni/codex@6.0.0
  - @opengeni/events@6.0.0
  - @opengeni/network@6.0.0
  - @opengeni/xai-subscription@6.0.0

## 5.5.1

### Minor Changes

- 1908715: Dictation listens for a vocabulary, and dictation from anywhere keeps each dictation's speech to play and transcribe again.

  - A dictation recording's `transcription` takes `keyterms` as well as `language`. The worker passes them to the voice input model when it takes keyterms: ElevenLabs Scribe and Azure Speech as keyterms, OpenAI and Azure OpenAI as the prompt (their text models now report `keyterms: true`, so meetings on them listen for keyterms too).
  - `useVoiceInput` takes `keyterms` and `onAudio`, which hands over each dictation's microphone audio with its text, and returns `transcribe(blob)` to transcribe audio kept earlier as a new dictation.
  - `@opengeni/sdk/recordings`: `uploadRecordingAudio()` uploads finished audio as a one-track recording.
  - `@opengeni/desktop/dictation`: settings gain `vocabulary`, `retryShortcut` (transcribes the last dictation again and types it) and `cancelShortcut`; the status reports `actionShortcutErrors`. The history keeps each dictation's speech on the computer (private to the person, deleted with the history), and `historyAudio(id)` and `transcribeAgain(id)` play and re-transcribe it. While dictation is on, the app opens at login.
  - `DesktopDictationSettings` offers the vocabulary, the retry and cancel shortcuts, and Play and Transcribe again on each recent dictation.

### Patch Changes

- 9e8fb2f: A message sent with personal resources (a connected machine, rig or variable set) just after the chat's access changed, for example right after it was made private, now gets a 409 that says the chat's access changed and asks to check the attached resources and send it again. It used to fail with a generic 500. The same refusals for an invalid, unauthorized or conflicting attachment now reach the client as the 422, 403 and 409 they were meant to be, instead of being reported as database persistence failures.
- Updated dependencies [a6b3a97]
- Updated dependencies [fa7516a]
- Updated dependencies [23fb6ef]
- Updated dependencies [f23588a]
- Updated dependencies [1600e2d]
- Updated dependencies [e555018]
- Updated dependencies [22b129b]
- Updated dependencies [093b9e2]
- Updated dependencies [a4b57e6]
- Updated dependencies [b2e3119]
- Updated dependencies [c09ae08]
- Updated dependencies [729329e]
- Updated dependencies [5729b13]
- Updated dependencies [e473f84]
- Updated dependencies [4a86d4d]
- Updated dependencies [220c431]
- Updated dependencies [d569481]
- Updated dependencies [8382bdb]
- Updated dependencies [9e8fb2f]
- Updated dependencies [83bd1e4]
- Updated dependencies [45eec8d]
- Updated dependencies [fbcc3cd]
- Updated dependencies [18c7cfa]
- Updated dependencies [b1673ab]
- Updated dependencies [b56bf3f]
- Updated dependencies [031e173]
- Updated dependencies [81502bb]
- Updated dependencies [d450fe5]
- Updated dependencies [5eb6eb8]
- Updated dependencies [f980186]
- Updated dependencies [22fa944]
- Updated dependencies [9c8a5d5]
  - @opengeni/runtime@5.5.0
  - @opengeni/contracts@5.5.0
  - @opengeni/db@5.5.0
  - @opengeni/observability@5.5.0
  - @opengeni/config@5.5.0
  - @opengeni/tool-gateway@5.5.0
  - @opengeni/capabilities@5.5.0
  - @opengeni/codex@5.5.0
  - @opengeni/documents@5.5.0
  - @opengeni/events@5.5.0
  - @opengeni/storage@5.5.0
  - @opengeni/vaults@5.5.0
  - @opengeni/network@5.5.0
  - @opengeni/xai-subscription@5.5.0

## 5.4.2

### Minor Changes

- 5aa883b: Automations have a new overlap choice, `overlapPolicy: "steer"`, and it is the default for new automations. When an automation that continues a chat gets its next run while its own earlier run is still working there, the run reaches that turn at its next model step, the way a person's Steer does: the step's tool calls finish, and the agent then reads the new run together with the work so far instead of waiting for the whole turn. A turn anyone else started (a person, a goal continuation, another automation) still finishes first, and the run follows it; a run waiting on a person's approval keeps waiting. Runs that each start a new chat never overlap, so the choice changes nothing for them.

  Creating an automation without `overlapPolicy` now gives `steer` (previously `allow_concurrent`, or `buffer_one` for a message scheduled into a chat). Existing automations keep their stored choice. Pass `buffer_one` to keep waiting for the whole turn. The automation form offers Steer, Queue and Skip, starting on Steer; the reusable automation panel creates chat automations with the default; and the agent tools now explain every overlap choice, including that `allow_concurrent` and `buffer_one` both wait in a chat.

  A turn whose steer watch had noticed a waiting Steer that was then withdrawn (or whose automation was paused) no longer has every later model request cut short; it listens again and keeps working.

- 801743c: A connected MCP server's own icon now shows as its connector logo. When a workspace connects or enables its own (custom) MCP server, Opengeni reads the `icons` the server lists in its `initialize` reply (`serverInfo.icons`, MCP 2025-11-25), picks the best one for a single tile (theme-neutral before light or dark, vector before a large raster, favicons last), and stores it as the item's logo. Icons go through the same checks as vendored catalog logos (an image type the asset route serves, at most 512 KB, no scripts or external references in SVGs), are fetched through the deployment's outbound network policy with a timeout and at most three redirects, and are served from `/v1/catalog-assets/...`, so the browser never loads them from the server's host. A server without a usable icon keeps its monogram and connects as before. Tool steps from such a server also find the logo by the server's host. Editing a custom catalog item no longer clears its logo. New `@opengeni/capabilities` exports: `mcpServerIcons`, `rankMcpServerIcons`, `decodeDataUriIcon`, `validateLogoAsset`, `catalogAssetObjectKey` and the other logo-asset checks previously private to the catalog scripts; new `@opengeni/db` export `setWorkspaceCapabilityCatalogItemLogo`.
- 01188c9: Automations can listen to any app's webhooks. A new `custom` webhook adapter reads deliveries as the source's `format` describes: how they are signed (`standard_webhooks`, `hmac_sha256` of the body in a header, `timestamped_hmac_sha256` as Stripe and Tailscale send, or a shared `token` header), whether one delivery holds a list of events, and where each event's type, id, time, summary, subject, link and actor are (JSON paths or headers). The whole event is the event's data, so trigger conditions can filter on any field. The secret is the one the app shows or the one a person set there; the source waits, blocked, until it is pasted. `WEBHOOK_FORMAT_PRESETS` ships Tailscale's format: "Add a source" offers Tailscale by name, and its event-type catalog lists Tailscale's documented types.
- d30a243: The live transcript preview can stream to gpt-4o-transcribe and gpt-4o-mini-transcribe on OpenAI or Azure OpenAI, so a deployment that keeps audio in one region (for example Azure in the EU) can offer it. `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` (`provider/model`) names the deployment's live model; with `OPENGENI_SPEECH_TO_TEXT_PINNED`, the preview goes only to the pinned provider or this model, while meetings and dictation stay on the pin. Live sessions use the new `openai.realtime` protocol: the grant carries a short-lived client secret (`token`) and a `webrtcUrl`. A browser recorder sends a copy of each track over WebRTC, muted while paused and after Stop; React Native streams PCM over a WebSocket signed in with a header. `createLiveTranscriber` takes `mediaTrack`, `RTCPeerConnection`, `fetch`, `now` and `webSocketHeaders`, and the transcriber has `setPaused`. Audio held while connecting is resampled when the session's rate differs. The Azure OpenAI voice input provider can sign in with the deployment's own Microsoft Entra identity when its endpoint or deployment is named for voice input and it has no key.
- 3cd4985: Passkeys kept in a connected password manager now work for agents. A Bitwarden or Vaultwarden login with a passkey, a Keeper login record with a passkey, or a Proton Pass login with a passkey shows `hasPasskey`, matches a `passkey` search, and signs in through the agent's managed browser like a hosted passkey. Only which items hold a passkey is mirrored (credential id, site, account name); the private key is read live from the provider when a browser needs it and is never stored. After a sign-in the signature counter is written back to Bitwarden and Keeper unless the vault is linked read-only; for Proton Pass, whose CLI cannot edit items, Opengeni keeps the count itself. Providers implement the new optional `readPasskeys` and `updatePasskeySignCount`, and `capabilities().passkeys` becomes a boolean. 1Password's SDK does not expose passkeys, so 1Password passkeys stay unusable. Items that need approval for each use are no longer loaded into a browser, hosted passkeys included.

### Patch Changes

- 484a6ff: A meeting with no speech transcribed by Azure Speech no longer shows its language as "unk".
- 57e4bee: A compute sandbox is no longer refused as "built with an older agent" just because its first heartbeat was recorded before its Hello. A desktop sandbox's heartbeat records the desktop state among the agent's capabilities, and a session's first request could arrive in that moment and see capabilities without `OpRelease`. A sandbox is now refused only once its Hello has recorded the agent's version and what it serves.
- 995c16f: App actions in a chat driven by someone who uses Opengeni through another product (an external user, such as a person in an embedded chat) now work. Every call used to fail with 403 `invalid delegated human authorization`, because the person proof accepted only native accounts. These calls now run as that person in the chat's workspace only, with their live access there capped by the access frozen with their message, and no organization-level authority, so reads such as `getMyUsage` answer at once. Action search offers such a person only actions that can succeed for them: that workspace's actions, only reads unless their message allows changes, nothing that carries a secret, and only actions whose first access check their access passes (each catalog entry now records that permission as `permission` when its handler shows one). With full access, such a person can do everything they can in that one workspace, and every path (search, a call, a session tool reaching another workspace) gives the same answer. A call outside that workspace is refused before anything runs, with a plain message that names the one workspace they can use. Refusals and 403 hints for them no longer point to Opengeni app pages. The exact-workspace person proof used by published Sites is now also exported as `stampWorkspacePersonAuthorization`, and it also covers an external person's own workspace, as their active organization membership names it (`externalPersonPersonalWorkspaceId`).
- f0e8083: A Gmail mailbox connected more than once, for example from two workspaces, now counts as one account for event sources. The ready-to-use list offers it once instead of once per connection, and stops offering it once the person receives that mailbox through any of its connections. Adding a Gmail source without naming a connection no longer asks which account to use when every connection is the same mailbox; it uses this workspace's connection when there is one.
- 1e015c1: Meeting transcripts no longer repeat what the others in a call said. When a recording has computer audio and the person recording has no headphones, the microphone also hears the others from the speakers, so their words showed up twice: once from computer audio and again as if the person recording had said them. The transcript now leaves out microphone words that were said at the same moment in computer audio (runs of at least two matching words within 1.5 seconds, allowing a misheard word or two). What the person says, even right after someone else, stays. `withoutMicrophoneEchoes` in `@opengeni/core` does this before the transcript's segments are built.
- 5769285: Meetings transcribe with a model the workspace can use. When nothing names a model, a meeting runs the deployment's default if this workspace can use it, else the first model in the provider order that serves meetings and is usable here, so a workspace signed in to a ChatGPT or SuperGrok subscription, or holding its own key, no longer fails with "No transcription provider is connected". `meetingModelFor` resolves it, and `GET …/recording-models` reports it as `default`.
- 96502c5: A message someone else sends to a chat that runs on another member's personal machine no longer blocks the chat. It waits for the machine's owner instead: it never starts or interrupts the owner's turns, the owner's next message brings it to the agent as context, and it runs on its own once the chat moves to a machine the sender may use. Steering a waiting message, and an agent steering such a chat on behalf of somebody else, are refused with a clear reason. Send results report `waitsForMachineOwner`, and the chat's machine explanation lists whose messages wait (`waitingMessages`). This takes effect once a later release grants the runtime the new machine-owner lookup; until then chats behave as before.
- 47a0e5b: Avoid an empty database transaction when resolving the Site or schedule viewer from a human or service grant. Agent audiences retain their live attempt checks, and resource access keeps its existing tenant and permission checks.
- 50989e2: Avoid unused presentation reads during message admission while retaining fresh session model policy, scoped visibility, and cursor/control validation.
- 47a0e5b: Avoid repeating attachment ownership reads when creating a session with no file resources. Agent child creation retains its outer live authority checks and file-bearing requests retain attachment validation.
- Updated dependencies [931325b]
- Updated dependencies [23e7e1e]
- Updated dependencies [d649005]
- Updated dependencies [5aa883b]
- Updated dependencies [f884a9b]
- Updated dependencies [a57cfa8]
- Updated dependencies [8a13aa9]
- Updated dependencies [9db3491]
- Updated dependencies [4488c59]
- Updated dependencies [5a48fe7]
- Updated dependencies [3ee89da]
- Updated dependencies [2408444]
- Updated dependencies [f6298be]
- Updated dependencies [58d272f]
- Updated dependencies [3708369]
- Updated dependencies [38f5eb2]
- Updated dependencies [4024f23]
- Updated dependencies [bed99c5]
- Updated dependencies [bd8e4b4]
- Updated dependencies [a345601]
- Updated dependencies [0b76a0a]
- Updated dependencies [801743c]
- Updated dependencies [b85edfc]
- Updated dependencies [d562814]
- Updated dependencies [01188c9]
- Updated dependencies [7ba1be6]
- Updated dependencies [995c16f]
- Updated dependencies [53e1fe5]
- Updated dependencies [f721495]
- Updated dependencies [3532517]
- Updated dependencies [d30a243]
- Updated dependencies [659f5a4]
- Updated dependencies [5b9feb9]
- Updated dependencies [de7087a]
- Updated dependencies [cb15454]
- Updated dependencies [a8b429e]
- Updated dependencies [57cfc37]
- Updated dependencies [f20b8fb]
- Updated dependencies [96502c5]
- Updated dependencies [e74e3db]
- Updated dependencies [1ed80fb]
- Updated dependencies [51915c3]
- Updated dependencies [d3d8ccf]
- Updated dependencies [cf22870]
- Updated dependencies [1d2b021]
- Updated dependencies [82a9da9]
- Updated dependencies [5f332c1]
- Updated dependencies [3cd4985]
- Updated dependencies [fd43805]
- Updated dependencies [bd71666]
- Updated dependencies [ba4c9dc]
- Updated dependencies [e4eaded]
- Updated dependencies [24b71c6]
- Updated dependencies [50989e2]
- Updated dependencies [7f9c06b]
- Updated dependencies [1320698]
- Updated dependencies [54c2f9e]
- Updated dependencies [936d9e0]
- Updated dependencies [4651b0d]
- Updated dependencies [616950d]
- Updated dependencies [f5b8289]
- Updated dependencies [7a02989]
- Updated dependencies [b833bfc]
- Updated dependencies [30b9cd2]
  - @opengeni/contracts@5.4.0
  - @opengeni/config@5.4.0
  - @opengeni/db@5.4.0
  - @opengeni/runtime@5.4.0
  - @opengeni/network@5.4.0
  - @opengeni/capabilities@5.4.0
  - @opengeni/observability@5.4.0
  - @opengeni/vaults@5.4.0
  - @opengeni/storage@5.4.0
  - @opengeni/codex@5.4.0
  - @opengeni/documents@5.4.0
  - @opengeni/events@5.4.0
  - @opengeni/tool-gateway@5.4.0
  - @opengeni/xai-subscription@5.4.0

## 5.3.1

### Minor Changes

- e3782bb: Automation templates and a "This workspace" event source.

  - **Templates.** A template is where a new automation starts: its message, a schedule without a time zone, and event triggers that name a kind of source. Using one opens the ordinary form filled in; nothing is created until the person saves. `@opengeni/react/automations` ships built-in templates (`builtinAutomationTemplates(t)`, including "Meeting notes"), and `AutomationsPanel` takes `templates` (the host's own), `workspaceTemplates` (offer and save the workspace's saved templates, on by default) and `workspaceEvents` (offer this workspace's own events as a source, off by default). The new-automation view offers "Start from scratch", the host's templates and the saved ones; an automation's menu has "Save as template". `useEventSourceStandIns`, `AutomationTemplateList`, `AutomationTemplateTile` and `AutomationTemplateDialog` are exported for hosts that build their own.
  - **Saved templates.** Workspaces keep the templates their people save: `GET`/`POST /v1/workspaces/:workspaceId/automation-templates` and `PATCH`/`DELETE …/:templateId`, with `listAutomationTemplates`, `createAutomationTemplate`, `updateAutomationTemplate` and `deleteAutomationTemplate` in the SDK. Reading needs `scheduled_tasks:run`, saving needs `scheduled_tasks:manage`; whoever saved a template and workspace admins can rename or delete it (`viewerAccess`). A workspace keeps up to 200; saving more returns 409.
  - **"This workspace" source.** `createEventSource({ kind: "workspace" })` creates the caller's own source for the workspace's recording events (`recording.started`, `recording.finished`, `recording.transcript.ready` and the rest). It reads under the owner's row security, so a trigger only sees the meetings its owner may open.

- f3d19a2: Bitwarden and Vaultwarden connect directly, like the other password managers. A new package, `@opengeni/vaults-bitwarden`, talks to the server's client API with the account's personal API key and decrypts items itself, so connecting needs only the server address, the API key and the master password, entered once. No bridge program or Bitwarden CLI runs anywhere, and nothing has to be unlocked by hand. Opengeni stores the API key, the server's addresses and the account's user key; the master password is used during setup and never stored. Works with Bitwarden Cloud (US and EU), self-hosted Bitwarden and Vaultwarden.

  The account sees My vault and every organization collection it belongs to, each as its own vault, read-only where the collection is. A hide-passwords collection allows plain fields but refuses passwords, one-time passwords and files. Values are read live on every use and never cached. Writes create logins and notes, patch fields and move items to Bitwarden's trash, and a write that raced another client is a conflict instead of an overwrite.

  Breaking for Bitwarden connections only: the Bitwarden credential is now `{ provider: "bitwarden", serverUrl, clientId, clientSecret, masterPassword }`, Bitwarden is no longer a remote provider on the signed `opengeni.vault.v1` protocol (`VaultProviderWireProvider` is `"external"` only), and a connection saved with the old bridge settings reports that it must be removed and connected again. The bridge package is gone. The shared provider operation helpers Keeper and Proton Pass used now live in `@opengeni/vaults`.

- 31bca3c: Composer dictation is now a recording with `purpose: "dictation"`, recorded, uploaded and kept by the same local-first pipeline as meetings, so a closed tab, a killed phone app, a dropped connection or a failed transcription never loses what was said. A dictation has one microphone track, is always private, is transcribed and billed as voice input, sends no webhook events, never appears with meetings, and is deleted a day after it is heard. `GET …/recordings?purpose=dictation` (and `listRecordings({ purpose })`) lists the caller's own kept dictations, so the next composer offers text an earlier page left behind.

  `useVoiceInput` records through the recordings API when the client can and the deployment advertises `voiceInput.resumable`, inserts the text once (taking it deletes the dictation first, so two tabs never insert it twice), keeps anything longer than three seconds on Cancel or Escape, and hears a failed dictation again on Retry. It is also exported from `@opengeni/react/recordings`, and `useNativeDictation` in `@opengeni/react-native/recordings` brings the same dictation to phones on the native recorder. A client with only `transcribeAudio` records in memory and sends one request, as before. `ComposerTranscriptionControl` accepts `recordings` and `platform`; `createRecordingStore` and `createOwnerId` are deprecated and ignored.

  The `transcription-recordings` routes and their SDK methods are deprecated, answer with `Deprecation` and `Sunset` headers, and are kept until January 26, 2027. See https://docs.opengeni.ai/integrate/meetings#moving-from-transcription-recordings.

- 6acfbd3: Event sources and triggers now say why they are blocked or off as a code clients can word in their own language. `EventSource` and `EventTrigger` gain `statusReasonCode` and `statusReasonDetail`, and `EventTypeDescriptor` gains `unavailableReasonCode` and `unavailableReasonDetail`, next to the existing English sentence (codes are listed in `EVENT_STATUS_REASON_CODES`). `@opengeni/react/automations` adds `eventStatusReasonText`, which words a known code from the host's message catalog (`automations.statusReason.*`) and shows the server's sentence for a code it doesn't know; source and trigger badges, the event source picker and the event type picker use it.
- 4695d41: Meetings and dictation share one set of speech-to-text providers. Each model says what it can do and who pays for it (`funding`: a workspace key, a workspace subscription or the deployment). Dictation can use any of them, including Azure Speech and ElevenLabs Scribe. Meetings need a model with word timings; models that return only text (the subscriptions, OpenAI and Azure OpenAI) serve dictation only. `OPENGENI_SPEECH_TO_TEXT_PINNED` makes one model the only one for every use, so a deployment can guarantee where audio goes. Deployment-funded meeting transcripts are charged in credits at the model's price. `GET …/recording-models` adds each model's funding, `dictationDefault` and `pinned`. The voice input provider `azure-mai` is now `azure-speech`; the old name is still accepted.
- f9f0607: Event sources that need no setting up are ready to use. An MCP server the person is signed in to that offers events, a Gmail account they connected and "This workspace" are listed by `GET /v1/workspaces/:workspaceId/event-sources/ready` (`client.listReadyEventSources`) with a key such as `mcp-server:<serverId>`, `gmail:<connectionId>` or `workspace`. A trigger's `sourceId` can be that key: saving adds the person's own source behind it, or reuses the one they have. Agents see them under `readyToAdd` in `event_sources_list` and can set up an automation on one without anyone adding a source first. `AutomationsPanel` and the web app's form offer them in the source picker; `useEventSourceStandIns` takes `readySources`, and stand-in ids are now the ready keys.
- a9809ee: A blocked "ask before each use" secret use now reaches the person through Opengeni itself instead of depending on the agent to relay a card. The resolver posts Opengeni's own approval card as a human-input request with the new `origin: "secret_use_approval"`, so it appears in the chat, the inbox, a phone notification (without an inline answer) and the Slack thread; an identical blocked use while the request is pending reuses it and never notifies again. The card outlives the turn that hit it. When the signed-in person answers, the grant or denial is recorded and the agent receives the new immediate `secret_use_approval_decided` update telling it to retry the call, or not to, which wakes an idle chat. `SessionHumanInputRequest` gains optional `origin`, `SessionSystemUpdateKind` gains `secret_use_approval_decided`, and `SecretReferenceError` carries `approval: { approvalId, asked }` instead of `approvalCard`; the `approval_required` tool output no longer includes a card and its hint says the person was asked. `request_human_input` refuses `secret-approval:` questions, and agent-relayed approval questions no longer carry authority. Migration 0961 (rolling) adds the request `origin` column and the new update kind, and keeps pending approval cards open in the inbox when a turn ends.
- f3d19a2: Vault items, or single fields of them, can be marked "ask me each time". Agents still see and reference a marked item, but a use that no approval covers stops before any value is read and fails with the new `approval_required` code, and Opengeni asks the person with its own card describing the blocked use (item and field, surface, tool and destination). Only the person the run acts for can answer it, and the answer becomes a grant: allow once, allow in this chat, allow for an hour across the person's chats in the workspace, or deny. The check runs in the shared resolver, so hosted and connected vaults and every surface behave the same. New routes `GET`/`PUT /v1/workspaces/:workspaceId/vaults/:vaultId/items/:itemId/approval` and `POST …/approval/grants/:grantId/revoke` (people only for changes), SDK methods `getItemApproval`, `setItemApproval` and `revokeItemGrant`, an "Ask before each use" section on the item page, and migration 0952 (rolling) adding the `secret_approval_rules` and `secret_use_approvals` tables. `SecretUseContext` gains optional `destination` and `lookupDestination`, and secret-use audit rows list the approvals a use relied on.
- 119f33d: Add independently gated Microsoft Teams agent tools and linked Teams conversations, with durable admission and delivery, private-message authority checks, and workspace setup APIs. Both integrations remain disabled by default.

### Patch Changes

- 1988e97: A person can now have the agent do in the chat what they would otherwise do in settings: switch this chat's model, invite someone or share the chat, check their plan, credits and usage, or change a workspace preference. In a chat a person started, `admin_actions_search`, `admin_action_describe` and `admin_action_call` are listed by default and run as the person who sent the message, never with more than that message itself could do: what it may do is frozen with its turn when it is accepted, capped to the chat's workspace. Reads run at once; every change first shows that person a plain confirmation card in the chat ("Invite anna@example.com to your organization as an admin?", one line of the key values, Allow and Cancel, the raw call behind Details), and the API refuses a change that person did not confirm. Only someone signed in to the app itself can confirm changes; with any delegated sign-in (an embed's host-issued token, an external user, another integration's person token) the route only reads unless the deployment sets `OPENGENI_DELEGATED_SIGN_IN_APP_ACTION_CHANGES=true`, which applies to all of them. An Allow given through an API key, a Slack button or a delegated sign-in that isn't turned on never confirms: approvals now record who decided (`decision_by_kind`) and whether they were signed in to the app (`decision_by_signed_in_person`), both fixed with the decision. Calls that create, show, copy or rotate keys, passwords, tokens or other secrets, or carry one in their body, are left to the app unless the session has full access. Contract schemas mark secret fields with the new `secretValue(...)` helper (registry `secretValues`); the catalog generator records them, plus secret-sounding field names, as `secretFields` on catalog entries. Codex and SuperGrok device sign-in starts now have a response schema (`SubscriptionDeviceSignInStart`). A session with full access behaves as before. Scheduled, goal and other unattended turns, API-key and service turns, child sessions and service sessions gain nothing.

  This is on by default for every organization, including existing ones: migration `0971` adds `chatActionsAllowed` (default true) to the agent admin-access setting. Owners and admins turn it off under Security & data > Agents, or with `PATCH /v1/organizations/:organizationId/agent-admin-access` (which now accepts either field). Embedding hosts that draw approvals with `ApprovalSurface` get the same card, with `approvalSurface.allow` and `approvalSurface.cancel` messages to translate; a host can leave the route off by not selecting these tools. The app-action catalog moved to `@opengeni/contracts/app-actions`. `SESSION_ADMIN_ACCESS_TOOL_NAMES` and `SESSION_ADMIN_ACCESS_TOOL_NAME_SET` are deprecated aliases of `SESSION_APP_ACTION_TOOL_NAMES` and `SESSION_APP_ACTION_TOOL_NAME_SET`. `toolReviewFields` takes an optional tool name.

- 0676499: Archiving a chat with Pause now removes the one-time waits that continue it or its sub-chats: a run-once event automation that has not run yet, and a one-time scheduled run still ahead. They go in the same transaction as the pause, so an archived chat is never woken by a "wake me when" it was waiting on, and Restore does not bring them back. Repeating automations stay, and Hide for me changes nothing. The archive confirmation says so.
- 4c6bf32: An organization's Azure OpenAI connection can now sign in with Microsoft Entra ID instead of an API key, so Azure resources that turn key authentication off can run agent turns. Admins choose the sign-in method when connecting: an API key (unchanged), the organization's own Entra app registration with a client secret, or, when the operator sets `OPENGENI_AZURE_OPENAI_DEPLOYMENT_IDENTITY_ENABLED=true` and configures the standard `AZURE_TENANT_ID`, `AZURE_CLIENT_ID` and `AZURE_FEDERATED_TOKEN_FILE` or `AZURE_CLIENT_SECRET` variables, the deployment's own workload identity. Tokens for the `https://cognitiveservices.azure.com/.default` scope are cached per credential and renewed before they expire. The upsert request accepts `authentication` in place of `apiKey`, connection responses report `authMethod`, and the client config reports `azureOpenAIDeploymentIdentity`. `@opengeni/network/azure-entra` exports the shared token source.
- f6f112a: Saving a browser recording now works when the browser runs on a machine with a slow link to storage. Previously a save waited for the whole recording to upload inside one request; anything that took longer than a minute failed, and every retry started the upload from scratch.

  The browser host now uploads the recording in the background. A save waits up to 45 seconds and then answers `202` with `retryAfterMs`. Repeating the save with the same `operationId` joins the upload that is already running. The SDK's `saveBrowserRecording` repeats the request until the save completes, or until its signal aborts.

  Staged recording objects are scheduled for deletion on a durable deadline, so a save that is never repeated leaves nothing behind. Controllers that predate background uploads are still waited on in a single request.

- 2dc5e41: An agent's browser recording is now a recording, so it is stored, owned, shared and deleted like any other. Saving one makes a recording whose purpose is `browser`, with one video track from the browser tab whose chunk is the frame bundle the browser host uploads. The worker encodes the MP4 and its action log in the background instead of the API encoding it inside the save request, then the save copies both into the chat's files and publishes the video as before. While the video is being made, the save answers 202 with `state: "encoding"`, and the SDK keeps repeating it as it does while uploading. The recording follows the chat: a private chat's recording is its owner's and private; a shared chat's belongs to the person the agent acts for. Meeting lists show meetings only, and browser recordings have no transcripts. A recording's tracks now say their `kind` (`audio` or `video`) and, for a video, its size and frame count; a recording says its `purpose` and, if its video failed, an `errorCode`. Migration 0945 adds the columns.
- 6f6c356: A chat that an automation will post into now says what it is waiting for. Sessions and session list entries carry `automationWait` (`nextRunAt`, the `event` with its `source` and `eventTypes`, and how many `automations` wait), and the lineage read carries `sessionAutomationWait`, for readers who may see schedules. Only automations the reader can see count, and a source that is private to someone else stays unnamed. `sessionAutomationWaitWords(t, session, { now })` from `@opengeni/react/automations` turns it into a sentence ("Waiting for deploy.finished from Deploys. Next run: Tomorrow, 09:00") and a chip label ("Waiting on Deploys"), and falls back to the plain "Waiting for an event" or "On a schedule" for servers without the details. The sidebar mark, hover card, command menu and chat header use it.
- 3fa5c6e: Show connected-vault usernames in secret search and vault summaries using an
  optional, bounded provider display hint. Encrypt the hint separately from
  provider-resolved fields without fetching additional secret values. Existing
  mirrors receive the hint on their next item sync; force a refresh to populate
  unchanged inventories immediately.
- 41bff65: Event source routing keeps no provider identity. The route table has no tenant RLS, so a GitHub route is now keyed by an HMAC of the installation under a secret derived from the deployment's encryption key, and Slack and Gmail sources need no route at all: Slack callbacks already arrive resolved to their workspace and Gmail is read, not delivered. Migration 0941 removes the old plain routes; adding a GitHub source again recomputes its routes. The GitHub binding writers take the route secret as `eventRouteSecret` (`eventRouteSecret(settings)` from `@opengeni/core`). A deployment without `OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY` can't add a GitHub source.
- 627b2f1: Google Calendar can now be connected from the chat or the Capabilities page, like Gmail: each person connects their own calendar with the deployment's existing Google sign-in app, and the agent can list events in a time range, read one event, check free/busy times, and create, move or delete events. Changes ask first by default, guests are emailed only when asked, and every answer uses the calendar's own time zone. Operators enable it with `OPENGENI_GOOGLE_CALENDAR_ENABLED=true` after enabling the Google Calendar API and adding the `calendar.calendarlist.readonly`, `calendar.events` and `calendar.freebusy` scopes to their Google consent screen.
- e9dae07: MCP event sources accept servers built for ChatGPT's MCP Events integration. Those servers advertise a top-level `events` capability and number their errors -32011 to -32015, as the extension's earlier design sketch does; both are now read like SEP-3415's. An HTTP error that carries a JSON-RPC error is classified by that error, so a server that stops offering events blocks its triggers instead of being retried as a transient failure.
- 1cac78f: Record meetings on phones. `@opengeni/react-native` adds native microphone capture for iOS and Android that keeps recording in the background and writes AAC chunks to the device before they are uploaded, an on-device chunk store, and an Expo config plugin for the microphone permission and background audio. `useRecorder` from `@opengeni/react/recordings` takes a `platform`, so the same hook drives the browser and the phone recorder; the meeting list and transcript view models are shared from `@opengeni/react/recordings`.

  The SDK's `RecordingUploader` no longer leaves a recording that captured no audio stuck uploading: it removes it, on the server and on the device, and reports `discarded`. Stopping a recording while a chunk is still being uploaded can no longer be lost. The worker accepts AAC tracks and remuxes them before transcription.

  Speakers nobody named now read the same on the server and in every client: `defaultRecordingSpeakerName` from `@opengeni/contracts` gives "Speaker 2" for a diarized `speaker_1` and "Microphone" or "Shared audio" for a whole-track label, and the API's speaker `name` uses it. A speaker counts as named only when it has an assignment (`source` is set). Transcript versions report BCP 47 language tags, so ElevenLabs' `eng` is now `en`.

  An upload refused with 401, 408, 425 or 429 is retried with backoff instead of failing, since a sign-in that loads late or is refreshed, a timeout or rate limiting doesn't make the recording bad. `useRecorder` sends its uploads through the latest client it was given, so a recorder created before the app's sign-in token loaded no longer uploads without it, and only the current recording updates what the hook shows.

  `RecordingUploadStatus.created` says when the server has a new recording, so a list can refresh then and show it while it is still being recorded. `languageName` names ISO 639-2 codes such as `eng` on engines that don't canonicalize them, like Hermes.

- 4998a79: Meetings can have a language. A workspace sets the language new meetings are in (`recordings.language`), the recorder picks one per meeting, and both the live transcript and the final transcript use it. The live transcript hears only a few seconds at a time, so detecting the language can drift there, which a named language prevents. In a request, `transcription.language: null` detects the language even when the workspace names one (`RecordingTranscriptionRequest`). ElevenLabs gets Norwegian Bokmål and Nynorsk as Norwegian, the one Norwegian it knows. `useRecorder().start()` also accepts `transcription` for one recording. On a meeting page, a speaker can be named "It's me", which links the name to your account so your own voice can be remembered, and naming yourself offers to remember it. When the workspace doesn't recognize voices, naming someone says once that names won't carry over to later meetings.
- d6c7c4a: New `connections:personal` permission: connect your own accounts and use them in your own chats without administering the workspace. It allows creating, listing and removing only the caller's own (personal) connections, signing in to one's own account through Connect, and turning a reviewed catalog OAuth integration on for personal accounts when it is not on yet (create-only, subject-scoped, no credentials or config, within the organization integration policy). It never covers custom MCP servers, shared or workspace connections, other people's connections, or disabling or reconfiguring integrations. `connections:write` includes it, so existing roles, keys and organization key policies keep their meaning, and workspace Members can now turn such an integration on for their own accounts. Once on, the integration is visible to the workspace's other members as optional; each must connect their own account.

  Organizations can reserve this for admins with the new `personalIntegrationSetup` integration policy setting (`members` by default, `admins`), also in Organization settings → Integrations (migration 0974).

  Embeds: per-user workspaces now get `connections:personal` by default, and the new `identities` option (`"per_user"` or `"shared"`) on the `Opengeni` facade and `createWorkspaceIdResolver` decides it for tenant workspaces: `per_user` adds signed-in tenant users with it, `shared` keeps it off everywhere. `memberPermissions` still overrides both. The shared connect card and the stock conversation's in-chat connect decision use the new `personalIntegrationSetupAccess` helper from `@opengeni/contracts/personal-integration-setup`, offering only a personal connection when that is all the person may do.

- 986d7e0: Meeting and dictation processing is measured stage by stage: CPU, memory and time of the programs each stage runs, provider wait, audio, list-price spend, credits and stored bytes, labelled by provider, model and who pays, plus failure, re-run and diarization signals and live preview usage. A new **Opengeni · Meetings & Transcription** Grafana dashboard prices it per audio hour at configurable cloud rates. The ffmpeg transcription segmenter accepts a `runCommand` so a host can account for each run.
- 3c486ea: Meetings can run on speech-to-text models that return only text. With `OPENGENI_RECORDING_WORD_ALIGNMENT=true` (set in the stock images), the worker hears each track whole or in the largest pieces the model takes, then places the returned words on the audio with a CPU forced aligner (Omnilingual ASR CTC, about 1,600 languages), and takes speakers from Opengeni's diarizer. `speechToTextServesMeetings` says whether a model can serve meetings on a deployment, and the worker reports an `align` stage with placement and fit metrics.
- e5446f1: Recordings can tell speakers apart without the transcription model's help: the worker runs its own CPU diarizer (pyannote segmentation and CAM++ voice vectors on ONNX Runtime), chosen with `diarizer: "ours"` per request or in workspace recording settings, and used automatically when the model has no diarization.
- 83682c3: Meetings can recognize people by voice. It is off by default. When a workspace turns on `settings.recordings.voiceprints`, each diarized speaker's voice vector is kept with the transcript. People who agreed to be remembered get a voiceprint learned from the speakers named as them, and new transcripts suggest them by name with a confidence. The new routes are `PUT` and `DELETE /v1/workspaces/:workspaceId/recording-people/:personId/voice`. A member agrees with `self` consent, and someone from outside the workspace with `attested` consent. Turning the setting off forgets every voice. `PATCH …/speakers` takes `rejectSuggestions` to turn a suggestion down. The SDK adds `rememberRecordingPersonVoice` and `forgetRecordingPersonVoice`, `useRecordingPeople` adds `rememberVoice` and `forgetVoice`, and `useTranscript` adds `rejectSuggestion`.
- 48cb71a: Preserve run_on secret references through the tool gateway so the existing target-shell delivery path sends values only through per-command environment variables or private files, never inline command text. Restore secretfile support and single-pass escaping for one-off machine operations.

  Return the canonical gateway secret-error envelope and preserve its missing-secret or per-use approval cards at the run_on MCP boundary, with correct target attribution.

- 0383280: User messages can now carry the sender's IANA time zone (`timeZone`) on `user.message` events, steer requests, composer submits and the initial message of a new session. The server validates the name, freezes it with the accepted turn, and the agent sees the sender's local time first, for example `[Message sent Sunday 2026-10-25 09:08 Europe/Oslo (08:08 UTC) by Ada]`. Messages without a zone render exactly as before. The zone is not part of a message's idempotency identity, so a retry that names another zone (or none) replays the original message. Published Sites forward their viewer's zone the same way.

  The SDK client fills the zone automatically on a person's device (browser, desktop app, React Native) from `Intl.DateTimeFormat().resolvedOptions().timeZone` when the caller did not pass one. Server-side callers never attach their own zone. Pass `messageTimeZone: false` in the client options to opt out. When an older server rejects the field, the client retries the message once without it.

  Schedules an agent creates or edits without a `timeZone` now use the zone of the message that asked for them instead of UTC (or, in a turn no person's message started, the chat's latest message that had a zone); an edited schedule keeps its current zone, and UTC applies only when there is neither. The create and update receipts report the zone that was used (`facts.scheduleTimeZone`). Requests from people and schedules that name a zone are unchanged.

- 1e30d5c: Reuse the verified workspace account when client config checks subscription-backed voice readiness, avoiding redundant workspace hydration while retaining fresh provider checks.
- 286058a: New optional `OPENGENI_WEBHOOK_BASE_URL`: the public address other services send webhooks to, when it is not `OPENGENI_PUBLIC_BASE_URL`. Event source webhook URLs, the GitHub App's webhook URL and MCP Events callback URLs use it, so a deployment whose console is reachable only on a private network can publish just the signed webhook paths at another address. Unset, everything uses `OPENGENI_PUBLIC_BASE_URL` as before.
- Updated dependencies [c8ddf55]
- Updated dependencies [de7e142]
- Updated dependencies [e0b3ccf]
- Updated dependencies [1988e97]
- Updated dependencies [0676499]
- Updated dependencies [4b3f4b7]
- Updated dependencies [e7f5d38]
- Updated dependencies [e3782bb]
- Updated dependencies [e1838ff]
- Updated dependencies [ce72530]
- Updated dependencies [4c6bf32]
- Updated dependencies [f3d19a2]
- Updated dependencies [f6f112a]
- Updated dependencies [2dc5e41]
- Updated dependencies [2ae88c7]
- Updated dependencies [9f6cab2]
- Updated dependencies [6f6c356]
- Updated dependencies [d502ba3]
- Updated dependencies [6e50f56]
- Updated dependencies [8b08c70]
- Updated dependencies [7023400]
- Updated dependencies [cccd692]
- Updated dependencies [3e52c3c]
- Updated dependencies [7ccc761]
- Updated dependencies [f8ed9e5]
- Updated dependencies [22cfb09]
- Updated dependencies [a59ecc1]
- Updated dependencies [226bb1d]
- Updated dependencies [3fa5c6e]
- Updated dependencies [d6c7c4a]
- Updated dependencies [bbc8f6d]
- Updated dependencies [392db50]
- Updated dependencies [f6f3ed1]
- Updated dependencies [31bca3c]
- Updated dependencies [41bff65]
- Updated dependencies [6acfbd3]
- Updated dependencies [21e7ecf]
- Updated dependencies [5c4cf54]
- Updated dependencies [627b2f1]
- Updated dependencies [0854838]
- Updated dependencies [2c34440]
- Updated dependencies [ae5963e]
- Updated dependencies [c307566]
- Updated dependencies [8bd2c99]
- Updated dependencies [1cac78f]
- Updated dependencies [826b002]
- Updated dependencies [4998a79]
- Updated dependencies [baf128f]
- Updated dependencies [4695d41]
- Updated dependencies [1ac6e9d]
- Updated dependencies [d6c7c4a]
- Updated dependencies [fa00bb2]
- Updated dependencies [e0f94c2]
- Updated dependencies [f9f0607]
- Updated dependencies [a42a3b5]
- Updated dependencies [cc319f3]
- Updated dependencies [3b1d8c1]
- Updated dependencies [3c486ea]
- Updated dependencies [7d419e2]
- Updated dependencies [e5446f1]
- Updated dependencies [83682c3]
- Updated dependencies [efd5e62]
- Updated dependencies [67f9ca6]
- Updated dependencies [2b72f7c]
- Updated dependencies [48cb71a]
- Updated dependencies [a5e68e4]
- Updated dependencies [a6f6c56]
- Updated dependencies [a9809ee]
- Updated dependencies [acac580]
- Updated dependencies [eafdd84]
- Updated dependencies [f3d19a2]
- Updated dependencies [31c3308]
- Updated dependencies [e509f04]
- Updated dependencies [34f54fe]
- Updated dependencies [4e44f04]
- Updated dependencies [7c9904b]
- Updated dependencies [119f33d]
- Updated dependencies [c194abb]
- Updated dependencies [19d9791]
- Updated dependencies [c665cd4]
- Updated dependencies [0383280]
- Updated dependencies [1a7c434]
- Updated dependencies [286058a]
- Updated dependencies [7c02dbd]
  - @opengeni/contracts@5.3.0
  - @opengeni/runtime@5.3.0
  - @opengeni/observability@5.3.0
  - @opengeni/db@5.3.0
  - @opengeni/config@5.3.0
  - @opengeni/network@5.3.0
  - @opengeni/vaults@5.3.0
  - @opengeni/capabilities@5.3.0
  - @opengeni/events@5.3.0
  - @opengeni/codex@5.3.0
  - @opengeni/documents@5.3.0
  - @opengeni/storage@5.3.0
  - @opengeni/tool-gateway@5.3.0
  - @opengeni/xai-subscription@5.3.0

## 5.2.1

### Patch Changes

- 9413acc: Read a scoped Skill-presence boolean for session effective-tool metadata instead of loading every active Skill descriptor. Preserve live visibility and activation rules; full Skill catalog reads remain unchanged.
- Updated dependencies [e1126c2]
- Updated dependencies [fb72b9d]
- Updated dependencies [9413acc]
  - @opengeni/codex@5.2.0
  - @opengeni/db@5.2.0
  - @opengeni/contracts@5.2.0
  - @opengeni/config@5.2.0
  - @opengeni/runtime@5.2.0
  - @opengeni/documents@5.2.0
  - @opengeni/events@5.2.0
  - @opengeni/capabilities@5.2.0
  - @opengeni/observability@5.2.0
  - @opengeni/storage@5.2.0
  - @opengeni/vaults@5.2.0
  - @opengeni/network@5.2.0

## 5.1.2

### Patch Changes

- Updated dependencies [4e1a73f]
- Updated dependencies [442354f]
  - @opengeni/db@5.1.0
  - @opengeni/runtime@5.1.0
  - @opengeni/documents@5.1.0
  - @opengeni/events@5.1.0
  - @opengeni/capabilities@5.1.0
  - @opengeni/codex@5.1.0
  - @opengeni/config@5.1.0
  - @opengeni/contracts@5.1.0
  - @opengeni/network@5.1.0
  - @opengeni/observability@5.1.0
  - @opengeni/storage@5.1.0
  - @opengeni/vaults@5.1.0

## 5.0.2

### Minor Changes

- 487bd43: External users have an inbox. A product's own users (external actors resolved through its organization key) now receive their sessions' questions, approvals, paused goals and agent notifications in an Opengeni inbox, as members do, and `notify_user` delivers to them instead of reporting `no_human_recipient`. `createSessionProxyHandler` relays the user's own inbox: `GET /v1/inbox` and `PATCH /v1/inbox/items/{id}` limited to the resolved workspace, and `GET`/`PUT /v1/inbox/settings`, so the stock app shows it behind a product's sign-in. `PATCH /v1/inbox/items/{id}` accepts `workspaceId` to act only on an item in that workspace. Phone pushes still need an Opengeni native-app sign-in.

### Patch Changes

- a9d20b3: Pause chat work atomically before personal archiving, require confirmation for active shared work, and retain explicit hide-only behavior for read-only and embedded proxy clients. Restore does not resume work. Keep sidebar survivors stable across archive completion and overlap independent session response reads without changing transaction or authorization boundaries.
- Updated dependencies [93bd89d]
- Updated dependencies [b331283]
- Updated dependencies [ca3f931]
- Updated dependencies [960ae8d]
- Updated dependencies [487bd43]
- Updated dependencies [3f6fd05]
- Updated dependencies [a9d20b3]
- Updated dependencies [2ffad67]
- Updated dependencies [6d29c01]
- Updated dependencies [217ed52]
  - @opengeni/db@5.0.0
  - @opengeni/runtime@5.0.0
  - @opengeni/events@5.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/documents@5.0.0
  - @opengeni/capabilities@5.0.0
  - @opengeni/codex@5.0.0
  - @opengeni/config@5.0.0
  - @opengeni/observability@5.0.0
  - @opengeni/storage@5.0.0
  - @opengeni/vaults@5.0.0
  - @opengeni/network@5.0.0

## 4.8.0

### Patch Changes

- b0d752d: Batch artifact-list source-session authorization reads within existing response windows, while preserving per-source host authorization and a separate post-host visibility check.
- Updated dependencies [b0d752d]
- Updated dependencies [85fb89e]
- Updated dependencies [e4712be]
- Updated dependencies [238c599]
  - @opengeni/db@4.8.0
  - @opengeni/contracts@4.8.0
  - @opengeni/runtime@4.8.0
  - @opengeni/documents@4.8.0
  - @opengeni/events@4.8.0
  - @opengeni/capabilities@4.8.0
  - @opengeni/codex@4.8.0
  - @opengeni/config@4.8.0
  - @opengeni/observability@4.8.0
  - @opengeni/storage@4.8.0
  - @opengeni/vaults@4.8.0
  - @opengeni/network@4.8.0

## 4.7.2

### Patch Changes

- 61ec823: Read public workspace model metadata in one short tenant scope instead of three.
  Keep default selection, fresh admission, subscription discovery and execution
  credential resolution separate; no catalog or authorization cache is introduced.
- Updated dependencies [c6499fc]
- Updated dependencies [9efd9b3]
- Updated dependencies [a6a1dac]
- Updated dependencies [106b430]
- Updated dependencies [8301382]
- Updated dependencies [61ec823]
- Updated dependencies [b3fc68b]
  - @opengeni/runtime@4.7.2
  - @opengeni/contracts@4.7.2
  - @opengeni/db@4.7.2
  - @opengeni/capabilities@4.7.2
  - @opengeni/codex@4.7.2
  - @opengeni/config@4.7.2
  - @opengeni/documents@4.7.2
  - @opengeni/events@4.7.2
  - @opengeni/observability@4.7.2
  - @opengeni/storage@4.7.2
  - @opengeni/vaults@4.7.2
  - @opengeni/network@4.7.2

## 4.7.1

### Patch Changes

- Updated dependencies [2138bba]
  - @opengeni/db@4.7.1
  - @opengeni/documents@4.7.1
  - @opengeni/events@4.7.1
  - @opengeni/capabilities@4.7.1
  - @opengeni/codex@4.7.1
  - @opengeni/config@4.7.1
  - @opengeni/contracts@4.7.1
  - @opengeni/network@4.7.1
  - @opengeni/observability@4.7.1
  - @opengeni/runtime@4.7.1
  - @opengeni/storage@4.7.1
  - @opengeni/vaults@4.7.1

## 4.7.0

### Minor Changes

- 31095f1: Add a single personal Google Drive MCP connection with reviewed file-management extensions and ordinary agent scheduling. Retire native Drive source-sync and publishing setup while preserving historical connections, imported documents and run history. Keep Drive MCP setup disabled by default until provider prerequisites and OAuth verification are complete.

### Patch Changes

- Updated dependencies [bf88717]
- Updated dependencies [31ef5b7]
- Updated dependencies [31095f1]
- Updated dependencies [5e3fb3c]
- Updated dependencies [0e9e59e]
- Updated dependencies [afb32f5]
- Updated dependencies [1ea2039]
- Updated dependencies [7308de5]
- Updated dependencies [b8452ee]
  - @opengeni/runtime@4.7.0
  - @opengeni/db@4.7.0
  - @opengeni/config@4.7.0
  - @opengeni/contracts@4.7.0
  - @opengeni/documents@4.7.0
  - @opengeni/events@4.7.0
  - @opengeni/storage@4.7.0
  - @opengeni/capabilities@4.7.0
  - @opengeni/codex@4.7.0
  - @opengeni/observability@4.7.0
  - @opengeni/vaults@4.7.0
  - @opengeni/network@4.7.0

## 4.6.1

### Patch Changes

- Updated dependencies [d0eb91c]
  - @opengeni/db@4.6.0
  - @opengeni/runtime@4.6.0
  - @opengeni/documents@4.6.0
  - @opengeni/events@4.6.0
  - @opengeni/capabilities@4.6.0
  - @opengeni/codex@4.6.0
  - @opengeni/config@4.6.0
  - @opengeni/contracts@4.6.0
  - @opengeni/network@4.6.0
  - @opengeni/observability@4.6.0
  - @opengeni/storage@4.6.0
  - @opengeni/vaults@4.6.0

## 4.5.0

### Minor Changes

- f838cb7: A deployment that ships its own branded build of the browser extension can now name and link it. Set `OPENGENI_BROWSER_EXTENSION_NAME` and `OPENGENI_BROWSER_EXTENSION_INSTALL_URL`. Agent tool descriptions, setup notes and errors, `/v1/config/client` (`browserExtension`), the machine card's Chrome step and the browser panel's install hint then use that name and install link. Without them, everything still says Opengeni Browser and links its Chrome Web Store page, unchanged.

### Patch Changes

- Updated dependencies [6c7b552]
- Updated dependencies [cfefee3]
- Updated dependencies [f838cb7]
- Updated dependencies [65fc9ab]
- Updated dependencies [1b8ca50]
- Updated dependencies [acbf24e]
- Updated dependencies [bce44cc]
- Updated dependencies [4e8a749]
- Updated dependencies [d0bc2d6]
- Updated dependencies [60e9756]
- Updated dependencies [51d84b7]
  - @opengeni/runtime@4.5.0
  - @opengeni/db@4.5.0
  - @opengeni/config@4.5.0
  - @opengeni/contracts@4.5.0
  - @opengeni/documents@4.5.0
  - @opengeni/events@4.5.0
  - @opengeni/storage@4.5.0
  - @opengeni/capabilities@4.5.0
  - @opengeni/codex@4.5.0
  - @opengeni/observability@4.5.0
  - @opengeni/vaults@4.5.0
  - @opengeni/network@4.5.0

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
- 926e0b8: The Excel add-in now has its own Capabilities tile, "Microsoft Excel". The tile explains the add-in, shows the three setup steps and links to the deployment's install page. It uses the deployment's own add-in name and install URL (`OPENGENI_OFFICE_ADDIN_NAME`, `OPENGENI_OFFICE_ADDIN_INSTALL_URL`).

  Agents can find it with `capability_catalog_search` (excel, spreadsheet, xlsx) and post its install card with `capability_authorization_request` (`api:excel-addin`). The card reports ready when the person already has a workbook open with the add-in. `excel_run` and the spreadsheets Skill tell agents to offer the add-in when someone works on a spreadsheet and no workbook is connected. `excelAddin`, `excelAddinCatalogItem` and `EXCEL_ADDIN_CAPABILITY_ID` are exported from `@opengeni/core`.

### Patch Changes

- 6930cf0: An agent in a private chat can again save files to that chat's cloud workspace through the API, for example when stopping a browser recording. The write is now attributed to the person who started the chat instead of the internal worker identity, which the private-chat owner check rejected.
- 2677b14: Read router-history presence for session response pages in one scoped transaction instead of one transaction per session. Preserve the indexed history predicate and existing effective-tool response fields.
- 005c442: Resolve each distinct retained model once per catalog request. Session pages with repeated Claude models no longer repeat the same scoped database read for every row; catalog contents, first-seen ordering and fresh reads on later requests are unchanged.
- 9c25110: New sessions mark Knowledge search as eager on the `docs` server only when that server actually offers `knowledge_search`. A deployment that defines its own `docs` server with other tools no longer gets an eager entry for a tool the server doesn't have.
- Updated dependencies [2677b14]
- Updated dependencies [032d671]
- Updated dependencies [d705817]
- Updated dependencies [d948555]
- Updated dependencies [e697879]
- Updated dependencies [11e56da]
- Updated dependencies [7c8a57d]
- Updated dependencies [9ba6486]
- Updated dependencies [926e0b8]
- Updated dependencies [eec0cab]
- Updated dependencies [25d1500]
- Updated dependencies [9a3df31]
- Updated dependencies [73a4ad9]
- Updated dependencies [dbc847f]
- Updated dependencies [ec6a821]
- Updated dependencies [a9a54f4]
- Updated dependencies [f1a619f]
- Updated dependencies [9979e45]
- Updated dependencies [d295544]
- Updated dependencies [81a516c]
- Updated dependencies [9c0c6d1]
- Updated dependencies [81e817c]
- Updated dependencies [2581842]
- Updated dependencies [ea21aa0]
- Updated dependencies [6282659]
- Updated dependencies [a75f55e]
- Updated dependencies [f4508d6]
- Updated dependencies [f0c2065]
- Updated dependencies [9850b5b]
- Updated dependencies [84b1a18]
- Updated dependencies [aa280c9]
  - @opengeni/db@4.4.0
  - @opengeni/runtime@4.4.0
  - @opengeni/contracts@4.4.0
  - @opengeni/config@4.4.0
  - @opengeni/documents@4.4.0
  - @opengeni/events@4.4.0
  - @opengeni/capabilities@4.4.0
  - @opengeni/codex@4.4.0
  - @opengeni/observability@4.4.0
  - @opengeni/storage@4.4.0
  - @opengeni/vaults@4.4.0
  - @opengeni/network@4.4.0

## 4.3.1

### Patch Changes

- 31c6406: Batch editable artifact catalog metadata reads while preserving per-artifact live authorization and revision fences. Custom application and storage adapters retain their existing single-read fallback.
- 1b1805f: Batch current collection reads during Knowledge save preparation while retaining per-entry authorization, current-view checks, ordering, and cursor behavior.
- 3fbbe43: Session creation no longer refuses an API or SDK client whose `firstPartyMcpTools` names a tool of an agent capability that is off. The tool is left out instead, so a client built against an older capability map keeps working when a tool moves under a capability. An agent's own list is still checked strictly.
- 1ce8ea5: A Docker sandbox whose container is reported missing during an idle drain no longer loses its chat. The drain used to commit the lease as archive-only and drop the provider state, so the workspace was declared unrecoverable even though its host directory was still on disk, and every later turn in that chat was blocked (this also happened when the daemon briefly reported NotFound while the host was under memory pressure). The cold commit now keeps the same Docker continuity receipt a lost warm instance keeps, and the next turn restarts a container on the same host directory, or reattaches the one a false NotFound missed. Separately, sandbox recovery consent can now be given through the API by an organization key acting as one verified external user on that user's own behalf (asUser), not only from the browser cookie session. Agents, bare API keys, service initiators and delegated bearers still cannot consent.
- b20c9b2: Retain bounded agent-update blocker categories/counts and show their report age
  and elapsed holds in Machines and fleet, without disclosing private session IDs. Distinguish controller work
  from native request admission without changing update safety, killing work or
  adding command deadlines. Older agents that cannot identify a blocker remain
  explicitly unspecified. These diagnostics do not establish the cause of an earlier
  hold whose admission snapshot was not retained.
- 70f0522: A chat whose sandbox workspace cannot be restored is no longer stranded: the current archive can be retried on a new attempt, a cold workspace follows the session's selected sandbox backend, and a person can explicitly continue with an empty workspace. The agent then sees a filesystem-discontinuity notice on every later turn, appended at the end of its history.
- 1d62cf3: When an agent tries to use someone's personal (Only me) computer that they have not yet allowed in the chat, the chat now shows them the card to allow it right away. The agent is told the card is posted in the chat and gets the chat link, so it tells the person in one sentence (or gives the link when they are reading in Slack or a worker chat) instead of waiting or retrying the same command. Cards for other connections, such as Slack and GitHub together, are not limited; only a repeated computer refusal in the same turn reuses that turn's computer card, even when several are refused at once.
- 5934780: Remote MCP servers that answer the 2026-07-28 `server/discover` probe but send 2025-era results (no `resultType`) are reconnected over the 2025 handshake instead of losing every tool. This covers agent turns, connector tool permissions, capability probes and OAuth connection checks. A best-effort server's failed `tools/list` warning now names its structural cause (error class, SDK or numeric code, validation violation) without message text.
- 6794bf2: Removing a workspace member or offboarding an organization member now works when that person's sessions selected their own connected account. Previously two session fences rejected the revocation and the removal failed with a generic "not available". External membership errors now also name the database check that refused them.
- 7517fbc: Organization owners and admins can now connect OpenAI and Azure OpenAI once for the whole organization in Organization settings → Models, next to the other organization providers. OpenAI stores an encrypted API key; Azure OpenAI stores an encrypted key plus the Azure resource endpoint. Admins add the organization's OpenAI model IDs or Azure deployments as its models, and each is checked with the organization's key (and Azure endpoint) before it is saved. The models (`organization-openai/<model>` and `organization-azure-openai/<deployment>`) inherit into the organization's current and future shared workspaces (Personal workspaces stay local), work for sessions created through the web app and the public API, and are billed to the organization's own provider account with no Opengeni credits. `OrganizationModelProviderKind` and `ModelConnectionAccessKind` gain `openai` and `azure_openai`; organization provider connection requests and responses gain an optional `endpoint` (Azure only). A missing or revoked connection fails closed and never falls back to deployment credentials. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `organization-openai` or `organization-azure-openai` provider ids. Rolling migration `0898_organization_direct_openai_model_providers.sql` widens the provider-kind, lifecycle-fact and analytics allow-lists and adds the nullable endpoint columns.

  An organization ElevenLabs key no longer counts as an OpenRouter access policy when a workspace's model restrictions are read.

- 29a1d94: Allow catalog projections to reuse a request-local billing balance when selecting a default model, and overlap the session-create response read with joined post-commit notifications.
- 9ff7e74: Retain long-running attempt-owned Connected Machine one-offs in the existing command ledger, returning a command ID after a bounded observation without imposing a process deadline or tying cancellation to HTTP lifetime. Preserve terminal result fields, Unix update handover, existing update diagnostics and the Windows exec_command shell default.
- 7b1da5b: Reuse public workspace connection metadata within each model catalog or admission-input load to avoid a second direct-provider query. Preserve per-request scope, private connection filtering, fresh admission boundaries, and standalone or transaction-scoped fallback reads.
- 734ad21: Resolve model metadata once per distinct model in a session response page instead of reparsing the provider registry for every row. Reuse is limited to the page's freshly loaded catalog context; session responses, permissions, and subsequent-request freshness are unchanged.
- b95784c: Support multiple personal Slack identities with exact-account reconnect, selected-workspace bot availability, and the same bot posting capabilities in scheduled and interactive work. Preserve existing schedule destinations as defaults without adding excluded tools.

  Keep role provisioning compatible with database schemas that predate selected-workspace bot access.

  Add workspace default machines for new chats and schedules that follow the workspace. Preserve accepted execution placement across retries and report unavailable machines without silently choosing another computer.

- Updated dependencies [75101c9]
- Updated dependencies [e907c46]
- Updated dependencies [2d1350b]
- Updated dependencies [cca885b]
- Updated dependencies [29a1d94]
- Updated dependencies [31c6406]
- Updated dependencies [1b1805f]
- Updated dependencies [b1a5fad]
- Updated dependencies [a363a8c]
- Updated dependencies [49f2177]
- Updated dependencies [29a1d94]
- Updated dependencies [3d83bfd]
- Updated dependencies [d142e5b]
- Updated dependencies [0e135b2]
- Updated dependencies [03947ed]
- Updated dependencies [5e32e0f]
- Updated dependencies [cd3fdb2]
- Updated dependencies [74f6ab1]
- Updated dependencies [f1fd83b]
- Updated dependencies [ed3a64c]
- Updated dependencies [659c01a]
- Updated dependencies [c8c2ca9]
- Updated dependencies [d776a1f]
- Updated dependencies [bf39d5e]
- Updated dependencies [b7ee3dc]
- Updated dependencies [fda625e]
- Updated dependencies [f47e3b2]
- Updated dependencies [b8aaefa]
- Updated dependencies [c2cbeae]
- Updated dependencies [d1de8b4]
- Updated dependencies [2acb52c]
- Updated dependencies [2963eca]
- Updated dependencies [374dd81]
- Updated dependencies [91329fc]
- Updated dependencies [ec0855c]
- Updated dependencies [1ce8ea5]
- Updated dependencies [46a2ef3]
- Updated dependencies [579239a]
- Updated dependencies [ffe09c2]
- Updated dependencies [1b57d74]
- Updated dependencies [277c99c]
- Updated dependencies [b20c9b2]
- Updated dependencies [70f0522]
- Updated dependencies [dc9a23b]
- Updated dependencies [a252bf9]
- Updated dependencies [18030c8]
- Updated dependencies [23fed2a]
- Updated dependencies [29a1d94]
- Updated dependencies [95c5219]
- Updated dependencies [8c58607]
- Updated dependencies [eeab39f]
- Updated dependencies [8f66667]
- Updated dependencies [ebdd6dc]
- Updated dependencies [f83cd2a]
- Updated dependencies [4a2e10f]
- Updated dependencies [559eaa8]
- Updated dependencies [00a0865]
- Updated dependencies [e4915c1]
- Updated dependencies [1d62cf3]
- Updated dependencies [5934780]
- Updated dependencies [6794bf2]
- Updated dependencies [1e63001]
- Updated dependencies [9eae8df]
- Updated dependencies [d3996f9]
- Updated dependencies [fa5347a]
- Updated dependencies [d8289f0]
- Updated dependencies [dc1dd93]
- Updated dependencies [a00e4bb]
- Updated dependencies [d8761a7]
- Updated dependencies [16781e5]
- Updated dependencies [0432630]
- Updated dependencies [27a5a89]
- Updated dependencies [7517fbc]
- Updated dependencies [6f150d1]
- Updated dependencies [9ff7e74]
- Updated dependencies [18030c8]
- Updated dependencies [59a90e2]
- Updated dependencies [9976132]
- Updated dependencies [b45d380]
- Updated dependencies [0cc6b93]
- Updated dependencies [724b529]
- Updated dependencies [bc64dbb]
- Updated dependencies [3915617]
- Updated dependencies [4fadd37]
- Updated dependencies [9508318]
- Updated dependencies [29a1d94]
- Updated dependencies [726c332]
- Updated dependencies [b1a2e5b]
- Updated dependencies [390562e]
- Updated dependencies [a1265ca]
- Updated dependencies [7b1da5b]
- Updated dependencies [4199cd5]
- Updated dependencies [017121f]
- Updated dependencies [7851b64]
- Updated dependencies [cc0d008]
- Updated dependencies [d21ada4]
- Updated dependencies [72e00f6]
- Updated dependencies [a78e908]
- Updated dependencies [6e61993]
- Updated dependencies [1bc6fe5]
- Updated dependencies [72e032c]
- Updated dependencies [d0c8261]
- Updated dependencies [a82b6a4]
- Updated dependencies [a5d6f8a]
- Updated dependencies [06b8b74]
- Updated dependencies [b95784c]
- Updated dependencies [d6a83bc]
- Updated dependencies [22e3585]
- Updated dependencies [b603f10]
- Updated dependencies [67262de]
- Updated dependencies [db09421]
- Updated dependencies [e6b2285]
- Updated dependencies [1b76e0d]
  - @opengeni/runtime@4.3.0
  - @opengeni/observability@4.3.0
  - @opengeni/db@4.3.0
  - @opengeni/events@4.3.0
  - @opengeni/config@4.3.0
  - @opengeni/contracts@4.3.0
  - @opengeni/network@4.3.0
  - @opengeni/codex@4.3.0
  - @opengeni/documents@4.3.0
  - @opengeni/storage@4.3.0
  - @opengeni/capabilities@4.3.0
  - @opengeni/vaults@4.3.0

## 4.2.0

### Minor Changes

- 641e179: A finished command's stored output is now released on its runner in one answered exchange, for foreground and background commands alike. The agent serves a new `OpRelease` request (advertised as `capabilities.op_release`): it drops the operation at once and confirms the release in its answer, so the release settles right where the output is stored, while the agent is live from the command, and nothing about the command is left for a later maintenance pass. When the storing process dies first, the agent's own operation inventory recovers the release, so maintenance never sends such an agent anything to release output. Every request Opengeni sends on its own behalf carries `Opengeni-No-Wake`, which a compute host answers itself instead of waking a sleeping sandbox; an unanswered one records nothing and is left to the agent's next inventory. The agent remembers every operation it has started for longer than Opengeni may resend a start for it, independent of output retention and across an in-place update, so a released operation never runs again. Connected Machine agents without the capability keep the existing final acknowledgement and later observation; a compute sandbox whose agent lacks it is refused as an image built with an older agent.

### Patch Changes

- 7dcb1d5: Making room on a full browser controller is now safer. A browser is saved to make room only if it is still idle, active on the same controller and free of other operations at the moment it is claimed, and a browser another request already saved no longer counts as room made. A failure while preparing the save returns the browser to active instead of leaving it stuck suspending. Downloads kept when any browser is saved stay private to the owner of a private chat instead of becoming workspace files, even when another person's request made the room, and are read back as that owner once the request is authorized for the chat. Keeping downloads no longer risks the save expiring before capture. The memory-based browser limit now honours memory limits on the controller's own nested cgroup and its ancestors, wherever the cgroup hierarchy is mounted.
- 4c90154: Agents handle the person's own computers better. `sandboxes_list` describes the person's Connected Machines, so tool search finds it. Its description says to check the list before saying a computer cannot be reached, to use the only fitting machine without asking which, and to work on a machine by swapping to it, where staying afterwards is fine. Agents never mention internal terms, tool names or ids to the person. The `sandboxes_list` result carries a short notice: when no machine is connected, some are offline, or the computer the person means is not listed, it asks for one `capability_authorization_request` call for `api:connected-machine` instead of described setup steps. Opening the screen on a machine with no display now says this may not be the person's own computer and points to `sandboxes_list` and `sandbox_swap`, instead of leading the agent to tell the person their computer has no display. A `run_on` command that times out says it may be waiting on a dialog on the person's screen. Nothing tells agents to swap back any more: the wrong-machine message for computers and browsers only says to swap to the requested machine, and a swap to `session` on a deployment without a managed sandbox says to keep working on the current machine. `computer_open` says to swap to another machine to use its screen and to operate apps through the computer tools rather than `osascript`, which makes macOS ask for permission and hang.
- 47eeb80: Site and console chat turns now use the same native authority, tools and execution settings. Remove automatic Site-agent restrictions and forced member profiles; retain normal access checks, approvals and outside-workspace visitor identities. Existing saved member settings and accepted turns are not rewritten. Site authors can explicitly choose narrower ordinary chat settings.
- Updated dependencies [641e179]
- Updated dependencies [641e179]
- Updated dependencies [7dcb1d5]
- Updated dependencies [e189078]
- Updated dependencies [49b121d]
- Updated dependencies [b02f045]
- Updated dependencies [aebb860]
- Updated dependencies [c27cffc]
- Updated dependencies [93e20fe]
- Updated dependencies [641e179]
- Updated dependencies [1830cf0]
- Updated dependencies [507caf7]
- Updated dependencies [e018445]
- Updated dependencies [b8d5b64]
- Updated dependencies [a336e51]
- Updated dependencies [5715a3e]
- Updated dependencies [4c90154]
- Updated dependencies [523bac6]
- Updated dependencies [47eeb80]
- Updated dependencies [78bd3fd]
- Updated dependencies [641e179]
- Updated dependencies [da09a6e]
- Updated dependencies [32c356f]
- Updated dependencies [dfd0ce5]
- Updated dependencies [641e179]
- Updated dependencies [184167c]
- Updated dependencies [6c603cb]
- Updated dependencies [fd7e63f]
- Updated dependencies [ac63730]
- Updated dependencies [daec93b]
- Updated dependencies [25c316a]
  - @opengeni/runtime@4.2.0
  - @opengeni/db@4.2.0
  - @opengeni/contracts@4.2.0
  - @opengeni/config@4.2.0
  - @opengeni/events@4.2.0
  - @opengeni/observability@4.2.0
  - @opengeni/documents@4.2.0
  - @opengeni/capabilities@4.2.0
  - @opengeni/codex@4.2.0
  - @opengeni/storage@4.2.0
  - @opengeni/vaults@4.2.0
  - @opengeni/network@4.2.0

## 4.1.3

### Patch Changes

- Updated dependencies [1e77fbc]
- Updated dependencies [3beb7bc]
- Updated dependencies [175f595]
  - @opengeni/runtime@4.1.2
  - @opengeni/db@4.1.2
  - @opengeni/documents@4.1.2
  - @opengeni/events@4.1.2
  - @opengeni/capabilities@4.1.2
  - @opengeni/codex@4.1.2
  - @opengeni/config@4.1.2
  - @opengeni/contracts@4.1.2
  - @opengeni/network@4.1.2
  - @opengeni/observability@4.1.2
  - @opengeni/storage@4.1.2
  - @opengeni/vaults@4.1.2

## 4.1.1

### Patch Changes

- a254a76: Read execution-time provider catalog inputs in one scoped transaction instead of repeating serial catalog and connection-list queries. Turn startup and stateless model calls share the same settings-building path. Catalog ordering, retained-model handling, live workspace credential checks and selected model policy remain unchanged; no data is cached across executions.
- c602300: Fix large Connected Machine writes for machine-addressed operations, including run_on. Negotiate epoch-zero transactional upload support without inventing session epochs or replaying mutations. Older transactional agents receive a preflight 256 KiB limit and update guidance; nonzero session transfers remain compatible. Large machine-addressed transfers require the corresponding native agent release.
- 9be9a82: Steer reaches the agent within seconds and no longer kills work in progress. A model request still generating when a Steer arrives is cut short: assistant messages the provider had completed stay in history, unfinished text and unstarted tool calls are dropped, and the next request carries the Steer on the unchanged history. Short tool calls finish; long `exec_command`/`write_stdin`, `command_wait`/`command_read` and `session_wait` waits return early with their handle while the work keeps running (`session_wait` reports kind `steer`). The turn then hands over (`turn.superseded` with reason `steer`, `atModelStep: true` and, for a cut-off answer, `cutOffText`) and the Steer runs next. Several Steers are read together, in the order they were sent. Agent Steer (`session_steer`) behaves the same way. Queue (an ordinary Send) is unchanged and still runs after the whole turn. Custom model transports can honour preemption with the exported `isModelPreempted` and `preemptedResponseDone`.

  The web and React Native session screens show a Steer only as the person's message: no status row, chip or "Send now". API callers can still stop the running attempt with `interrupt: true` on `steerQueueItem` on the turn that `steerMessage` returned. A new workspace setting `busySend` (`queue` by default, or `steer`) and a matching `busySend` option on `useComposer`, `SessionConversation` composer options and `useOpenGeniNativeSession` let a product make a normal Send act as Steer while the agent is busy; Cmd/Ctrl+Enter then does the other one.

- 523d8f9: Release the workbench correction for permission-aware optional reads: keep published Knowledge available to readers without requesting management-only pending entries, and discover rigs and Connected Machines only with their existing workspace read permissions. Preserve authorized errors and invalidate stale results when authority changes. No API permission or runtime authorization changes.
- Updated dependencies [a254a76]
- Updated dependencies [373f408]
- Updated dependencies [afff3f9]
- Updated dependencies [6156fab]
- Updated dependencies [e6f56a1]
- Updated dependencies [84688e2]
- Updated dependencies [cf899f4]
- Updated dependencies [cf899f4]
- Updated dependencies [c602300]
- Updated dependencies [e4e30b8]
- Updated dependencies [7837e4f]
- Updated dependencies [57e3a3e]
- Updated dependencies [89ac8a8]
- Updated dependencies [f20f60c]
- Updated dependencies [91dc10d]
- Updated dependencies [9be9a82]
- Updated dependencies [3b980e6]
  - @opengeni/db@4.1.0
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@4.1.0
  - @opengeni/codex@4.1.0
  - @opengeni/config@4.1.0
  - @opengeni/documents@4.1.0
  - @opengeni/events@4.1.0
  - @opengeni/capabilities@4.1.0
  - @opengeni/observability@4.1.0
  - @opengeni/storage@4.1.0
  - @opengeni/vaults@4.1.0
  - @opengeni/network@4.1.0

## 4.0.4

### Patch Changes

- e428801: Completed browser downloads stay saveable after the browser is suspended. Suspension removes the browser's working directory, so before an explicit suspend or an automatic idle or deadline save, each completed download is now kept as a workspace file. Listing, reading and saving a download then work while the browser is suspended, after it resumes on a new controller, and after the task moves to another machine, which imports the file from storage. A download that cannot be kept is logged and never blocks the suspension.
- 9482fe0: Report observed command-scope cleanup of background child processes with an
  append-only result notice, preserving structured output and process containment.
- 79ec9fd: Let a machine owner move a running chat to their personal Connected Machine. Record the click as consent for the current logical turn, retain it across replacement attempts, and recheck ownership and access before each operation without exposing other personal machines or resources. Remove the obsolete busy-chat refusal.
- 3e061d6: Preserve default-following tool selection in schedules while retaining explicit choices and permission limits. Route ordinary notifications to the human whose authority the calling turn uses, including scheduled turns in an existing chat.
- Updated dependencies [e7113e3]
- Updated dependencies [35dcfa0]
- Updated dependencies [fb0a25f]
- Updated dependencies [26b4c24]
- Updated dependencies [a819a58]
- Updated dependencies [b5fe653]
- Updated dependencies [1e2ebb6]
- Updated dependencies [e428801]
- Updated dependencies [327d53a]
- Updated dependencies [a8c5057]
- Updated dependencies [6e8ab51]
- Updated dependencies [958d157]
- Updated dependencies [b4a3b7f]
- Updated dependencies [88459ff]
- Updated dependencies [3f21c12]
- Updated dependencies [575b127]
- Updated dependencies [2f6b8bd]
- Updated dependencies [01b790e]
- Updated dependencies [9482fe0]
- Updated dependencies [2708a32]
- Updated dependencies [09758fd]
- Updated dependencies [08a7a88]
- Updated dependencies [2a81601]
- Updated dependencies [f2d5d8b]
- Updated dependencies [903a3f5]
- Updated dependencies [aeea237]
- Updated dependencies [605af85]
- Updated dependencies [d5b0003]
- Updated dependencies [9cc3e18]
- Updated dependencies [4098e67]
- Updated dependencies [62a3815]
- Updated dependencies [85889a5]
- Updated dependencies [eeab688]
- Updated dependencies [bf7a8f7]
- Updated dependencies [b1b51e2]
- Updated dependencies [0f1ea90]
- Updated dependencies [71dfe30]
- Updated dependencies [f010292]
- Updated dependencies [9fb9db3]
- Updated dependencies [6f005fa]
- Updated dependencies [c378f15]
- Updated dependencies [47584d8]
- Updated dependencies [bd35473]
- Updated dependencies [b1c5753]
- Updated dependencies [42f4213]
- Updated dependencies [e278e4d]
- Updated dependencies [0eab0c8]
- Updated dependencies [c6be5c7]
- Updated dependencies [7931f9c]
- Updated dependencies [79ec9fd]
- Updated dependencies [40b175f]
- Updated dependencies [6384b14]
- Updated dependencies [ddaebe9]
- Updated dependencies [1d24639]
- Updated dependencies [7bac0d9]
- Updated dependencies [a34aebb]
- Updated dependencies [5927aae]
- Updated dependencies [ff38f1d]
- Updated dependencies [5632ffc]
- Updated dependencies [790ac6e]
- Updated dependencies [6ab7b55]
- Updated dependencies [3e061d6]
- Updated dependencies [9c61ebd]
- Updated dependencies [a22ed79]
- Updated dependencies [0ce7609]
- Updated dependencies [cc182c7]
- Updated dependencies [a312aaf]
- Updated dependencies [6e15cfe]
- Updated dependencies [2072131]
- Updated dependencies [a2a47b3]
- Updated dependencies [0c82106]
- Updated dependencies [e47c979]
- Updated dependencies [ba9ff31]
- Updated dependencies [eaf6de4]
- Updated dependencies [7b7b2b5]
- Updated dependencies [23fc624]
- Updated dependencies [9ddadf6]
  - @opengeni/contracts@4.0.0
  - @opengeni/network@4.0.0
  - @opengeni/runtime@4.0.0
  - @opengeni/db@4.0.0
  - @opengeni/codex@4.0.0
  - @opengeni/observability@4.0.0
  - @opengeni/config@4.0.0
  - @opengeni/capabilities@4.0.0
  - @opengeni/documents@4.0.0
  - @opengeni/events@4.0.0
  - @opengeni/storage@4.0.0
  - @opengeni/vaults@4.0.0

## 3.4.0

### Patch Changes

- acc2718: Preserve the caller's actor scope while building a capability catalog inside a transaction, so prepared MCP setup persists its replay receipt. Roll back completion writes if the receipt cannot be saved instead of reporting success.
- 3418893: Report authorized browser and computer entry tools as upfront in the effective tool projection, matching the runtime's progressive disclosure behavior.
- 8d93488: Session authorization reads everything it needs in one database round trip. Authorizing an agent's action on its own session used to make five sequential scoped reads (Slack ownership, the session's authority, the full caller session with its event cursor and connector metadata, the live attempt's turn with its goal snapshot, and the target identity), about 37 statements. One scoped statement now returns the target's authority and Slack ownership together with the caller session and its live attempt turn, so the check is BEGIN, setup, read and COMMIT. Every fact comes from the same snapshot and the same RLS visibility, and every denial (missing or hidden target, stale or forged attempt, ended attempt, revoked linked authority, Slack-private ownership, private sessions, cross-tree reach and host decisions) is decided exactly as before.
- Updated dependencies [28844d8]
- Updated dependencies [e5a48d2]
- Updated dependencies [a544972]
- Updated dependencies [0ed367a]
- Updated dependencies [ceaf911]
- Updated dependencies [42caae1]
- Updated dependencies [fbb2765]
- Updated dependencies [acc2718]
- Updated dependencies [462fa87]
- Updated dependencies [2f370c3]
- Updated dependencies [960fea8]
- Updated dependencies [ad17c9e]
- Updated dependencies [cac0334]
- Updated dependencies [33bf04d]
- Updated dependencies [ab48465]
- Updated dependencies [8d93488]
- Updated dependencies [c594c1d]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [7998676]
- Updated dependencies [8053c9b]
  - @opengeni/contracts@3.4.0
  - @opengeni/runtime@3.4.0
  - @opengeni/db@3.4.0
  - @opengeni/codex@3.4.0
  - @opengeni/config@3.4.0
  - @opengeni/capabilities@3.4.0
  - @opengeni/documents@3.4.0
  - @opengeni/events@3.4.0
  - @opengeni/observability@3.4.0
  - @opengeni/storage@3.4.0
  - @opengeni/vaults@3.4.0
  - @opengeni/network@3.4.0

## 3.3.0

### Patch Changes

- 38ac98e: Run Site AI privately per viewer through native sessions, with optional headless
  inline results and app-defined prompts. Keep app work out of ordinary workspace
  discovery, preserve native permissions and accounting, and expose private-safe
  per-Site AI costs and separate platform metrics in Insights. Usage retains limits.
- Updated dependencies [190a322]
- Updated dependencies [38ac98e]
  - @opengeni/runtime@3.3.0
  - @opengeni/contracts@3.3.0
  - @opengeni/db@3.3.0
  - @opengeni/capabilities@3.3.0
  - @opengeni/codex@3.3.0
  - @opengeni/config@3.3.0
  - @opengeni/documents@3.3.0
  - @opengeni/events@3.3.0
  - @opengeni/observability@3.3.0
  - @opengeni/storage@3.3.0
  - @opengeni/vaults@3.3.0
  - @opengeni/network@3.3.0

## 3.2.2

### Minor Changes

- a0c35a1: Linked vaults accept the external, Proton Pass, Keeper and Bitwarden sources (migration 0789). Linking checks the connection's provider identity, active and verified status and ownership in the database: a personal connection backs only its owner's Only-me vaults, and a shared connection only vaults of its own ownership. Vaults record the provider's effective operations, its own freshness observation and a durable cache epoch that every complete mirror replacement advances.

  A mirror is replaced only by a complete inventory of at most 2,000 items; otherwise the previous mirror is kept and the failure recorded. Refreshes never bypass an active provider rate limit, even when forced, and record operations and freshness even when nothing changed. `secret_search` accepts `refresh` (first page only) and reports `complete` and the checked `sources` on every page, so an unavailable provider is never shown as an empty healthy vault. A reference that misses while a relevant connected vault could not be checked fails with that provider's error instead of a missing-secret ask card; explicitly named healthy or hosted vaults are unaffected. Vault summaries include `providerOperations` and `freshness`.

  Connected-vault writes check the vault's effective operations (item type, field removal, one-time passwords, files, archive) before any value is resolved or generated. Permanent deletion, restore and field-history restore are refused for connected items. A move out of a connected vault needs a recoverable archive and archives the original only after the target confirmed the write. An unconfirmed provider write is reported as `provider_outcome_unknown` and never retried; a confirmed write that cannot be listed yet is reported as saved (`provider_inventory_incomplete` with `details.saved`).

### Patch Changes

- a0c35a1: Overlapping syncs of one connected vault now replace its mirror one at a time. The mirror replacement takes the vault row lock before it reads the mirror, so an older listing can no longer re-add an item that a newer one removed while the newer content version is recorded, which also stopped later unchanged syncs from repairing it.

  A reference that finds nothing now refreshes every connected vault that could change the answer: those at or above the priority tier that matched. A hosted workspace item without a one-time password no longer stops a stale Only-me connected vault from being refreshed, so `Item/otp` resolves once that provider has the one-time password, or reports the provider as unavailable, rate limited or needing reconnection instead of asking for the secret. A lower-priority connected vault that is down no longer turns a miss decided by a higher tier into an unchecked one.

- 7e50b4a: Add an optional deployment-wide override for margins applied to provider-rate credit charges.
- a0c35a1: A move out of a connected vault records the provider's version of the original from a fresh listing before copying its values. If it differs from the version Opengeni last synced (so the item's fields here may be out of date), the move is refused with `provider_conflict` before anything is saved; sync the vault and move again. The original is listed again just before archiving: if it changed, is no longer listed or cannot be checked, it is kept and the move reports the copy as saved with `sourceArchived: false` (`sourceChanged: true` when it changed). These checks are not an atomic read, and providers have no conditional archive, so an edit landing after the last check is still archived recoverably; providers that do not version items get no drift check.
- a0c35a1: Provider listings now say whether they prove which items are absent. `traverseProviderPages`, `readProviderVaultInventory` and `readProviderItemInventory` return `{ items, consistent }`, where consistent means one response or every page under one snapshot. `collectProviderPages`, `listProviderVaults` and `listProviderItems` keep their bounded enumeration for discovery.

  A connected vault's mirror is replaced only from a consistent inventory. A multi-page listing without a snapshot keeps the previous mirror and records `provider_inventory_incomplete`, because offset cursors can skip an existing item when an earlier one is deleted between pages; a vault missing from such a vault listing is not reported as removed. An item with more than 50 fields or 20 websites, or a website over 2,048 characters, also makes the inventory incomplete instead of being cut down, and the previous mirror is kept.

- a0c35a1: Settle connected-vault inventory and status together against the cache epoch read before provider I/O. A late overlapping refresh cannot overwrite another completed check, including unchanged checks and failures. Superseded refreshes are not replayed; reference resolution rereads the settled inventory.

  Preflight managed 1Password creation through the exact local link checks, rolling back all local trial effects before provider I/O. Predictable name, quota and authority refusals create nothing upstream. If a race or a later step fails after confirmed creation, return the existing provider vault identity and link/refresh recovery guidance instead of inviting another create. Failed group grants retain the created identity and still link the vault; unknown creates are never automatically retried. No destructive compensation or exactly-once guarantee is introduced.

- Updated dependencies [5af5889]
- Updated dependencies [a0c35a1]
- Updated dependencies [7e50b4a]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
- Updated dependencies [d5858bb]
- Updated dependencies [a0c35a1]
- Updated dependencies [a0c35a1]
  - @opengeni/db@3.2.0
  - @opengeni/config@3.2.0
  - @opengeni/vaults@3.2.0
  - @opengeni/runtime@3.2.0
  - @opengeni/contracts@3.2.0
  - @opengeni/documents@3.2.0
  - @opengeni/events@3.2.0
  - @opengeni/storage@3.2.0
  - @opengeni/capabilities@3.2.0
  - @opengeni/codex@3.2.0
  - @opengeni/observability@3.2.0
  - @opengeni/network@3.2.0

## 3.1.2

### Minor Changes

- 1e67711: An MCP server can recommend Ask for a tool with `_meta: { "opengeni/recommendedPermission": "ask" }` in `tools/list` (`MCP_TOOL_RECOMMENDED_PERMISSION_META_KEY`). It applies on model and Codemode calls from the next attempt of every session, and only when the workspace has saved no choice for the tool. A tool asks when either this or the session's `requireApproval` says so. Connector permission settings show the same recommendation.

### Patch Changes

- 3f3b476: A new chat no longer starts on a model that was removed from the deployment catalog. When the model a person last picked for new chats is no longer listed for the workspace (its provider was removed or the model retired), the new-chat form follows the workspace default again until they pick another model. A model that is still listed but temporarily unavailable keeps the person's choice, and a catalog read failure never discards it.
- Updated dependencies [17d61c6]
- Updated dependencies [0b164a9]
- Updated dependencies [2bdc71f]
- Updated dependencies [1e67711]
- Updated dependencies [0bdb953]
- Updated dependencies [79af429]
- Updated dependencies [877c70d]
- Updated dependencies [86df483]
  - @opengeni/db@3.1.0
  - @opengeni/contracts@3.1.0
  - @opengeni/observability@3.1.0
  - @opengeni/runtime@3.1.0
  - @opengeni/events@3.1.0
  - @opengeni/documents@3.1.0
  - @opengeni/capabilities@3.1.0
  - @opengeni/codex@3.1.0
  - @opengeni/config@3.1.0
  - @opengeni/storage@3.1.0
  - @opengeni/vaults@3.1.0
  - @opengeni/network@3.1.0

## 3.0.0

### Minor Changes

- db3efc5: Sites can now be published to the web. A Site's owner or a workspace admin can give it its own address under the deployment's Sites domain (for example `team-crm-4k9x.opengeni.site`) and choose who can open it: workspace members, invited people who sign in with their email, or anyone, with anonymous visitors as guests. Published Sites keep their Site Data and embedded agent, but their direct tool calls return 403 (tools need a person's session in the console), and only a workspace admin can give the embedded agent workspace tools (guests get them only with `agent.guestTools`). Site code reads the viewer with `site.viewer` and starts sign-in with `site.auth.signIn()`, and no Opengeni credential reaches the Site. Collections gain a guest rule (`none`, `read`, `append`, `own`). Embedded agent use is paid by the organization under a limit profile (free, credits, unlimited or custom) per workspace and per Site. Visitors can report a Site, and managers can take it down and restore it. Breaking: Site HTTP is limited to an explicit operation allowlist (`SITE_OPERATIONS`) in every host, so a console Site that called other API routes through the bridge is now refused; an agent started from a Site page may send workspace API writes only to its tools, its conversations, files and content, and other writes return 403. The SDK adds `getSitePublication`, `updateSitePublication`, `unpublishSite`, `checkSiteHostname`, `takeDownSite`, `restoreSite`, `listSiteAbuseReports`, `updateSiteAbuseReport`, `getSiteLimitProfile`, `updateSiteLimitProfile` and `authorizeSiteViewer`; `ArtifactSandbox` and `SiteView` accept a `viewer`; agents get `site_publication_get`, `site_publication_update` and `site_hostname_check`. Publishing is off until `OPENGENI_SITES_DOMAIN` is set.
- 6339cec: Published Site limits now follow the viewer. Workspace members have no Site caps, only the flood brakes, and keep the embedded agent even when it is off for everyone else. Invited and signed-in people share one Site spend limit ($10 a month by default, or a daily limit) with an optional per-person limit; guests also meet the bot guards (20 conversations per visitor per day, 500 per Site per day, 50 turns and $1 per conversation). Workspace tools reach only members who may use connections, and outsiders never get a subscription-billed model: they use the workspace's credit-billed default or are refused. Sites also meter platform usage (gateway requests, Site SQL rows read and written, stored bytes) against a monthly workspace allowance with overage prices, in `usage_only`, `shadow` or `credits` billing mode, and a deployment-wide monthly spend brake an operator can lift with `scripts/operator/site-platform-brake.ts`. Managers see what each audience can use, readiness warnings with one-click fixes and a View as visitor preview; Site code reads `site.capabilities`. The SDK adds `applySitePublicationFix` and `getSitePlatformUsage`, and agents get `site_publication_apply_fix`.

  Breaking: `agent.guestTools` is accepted but ignored. On published hosts, `not_available_for_viewer` (with the feature name) replaces `site_agents_unavailable`, `site_tools_unavailable` and audience-only Site Data and Site SQL forbidden errors. `details.legacyCode` retains the earlier code for migration; clients must explicitly adopt the new code or read that alias. Ownership refusals keep their own code. `effectiveLimits` now describes non-member limits, never a member's budget. The `free` profile is now `standard` (`free` remains an accepted alias). Limits follow the viewer. These immediate user-directed semantic changes are recorded in the API compatibility exception log, not claimed as a 90-day transition or security exception.

  Migration 0790 adds platform metering, spend windows and verified conversation viewer emails. Migration 0791 is a no-write compatibility checkpoint: legacy stored kinds and overrides stay readable by old releases, with no locked backfill. New writers store standard as free. Request-time normalization ignores old-free defaults in unmarked custom overrides and preserves other owner values; new explicit overrides carry an internal version marker so intentional old-default values are preserved. Existing Sites and old-pod writes pick up the new defaults without republishing. See `docs/published-sites.md` for the exact values and compatibility mapping.

  Members receive no Site budget or session usage-limit stamp. Every published-host conversation gets its own Site Data tools, viewer-bound Site SQL named queries when enabled, and member-only read-only SQL, never management tools. Site agents have no sandbox; publication settings expose no sandbox opt-in. Console-frame tools are narrowed per tool name. Non-member models are explicit and existing subscription conversations are refused. A configurable $0.25 per-turn reservation avoids consuming entire conversation caps; reservation contention returns retryable 429 `site_budget_busy`. React renders audience, budget and platform-brake refusals inline.

  Migration 0790 also adds nullable pending-admission tokens. Funding stays reserved across dispatch, and enqueue transactions verify the token. Crash/unknown-outcome recovery revokes delayed requests and reconciles the locked canonical queue before refunding; neither an idle label nor a timeout can double-allocate funds.

  Keyed Site Start retries also repair sessions whose shell committed but whose first turn did not. Repair reuses the original prompt/model, acquires fresh funding without duplicating conversation or turn counts, and invokes the existing core initialization path.

  Platform usage excludes model spend and defaults to metering only. Site SQL has no monthly row quotas by default and 5 GiB storage per Site. Publishing can return 402 `site_platform_quota_exhausted` only in credits mode and 503 `site_platform_brake_engaged` while the global brake is engaged. The `OPENGENI_SITES_FREE_*` agent settings are deprecated fallbacks for `OPENGENI_SITES_AGENT_*` and `OPENGENI_SITES_GUEST_*` settings.

### Patch Changes

- ec2bb80: Agent browser, computer, file and terminal requests now reach a personal (Only me) Connected Machine that their chat is allowed to use. The agent acts for the person who started its turn and passes the same per-chat check as swap and run_on, instead of failing with "machine-home session points to an unavailable Connected Machine". Without the chat's permission the request is still refused.
- 2077293: When an agent switches to or runs on someone's personal (Only me) machine that the chat is not allowed to use, the swap now returns a typed refusal (`personal_machine_permission_required` or `personal_machine_not_permitted`) with a plain reason saying how the owner can allow it, and leaves the chat's route unchanged. Previously the tool failed with a raw database error. One-off `run_on` calls give the same reason.
- 6fd7005: Triggering a paused schedule (Run now, the API or the agent tool) is now refused with a clear "resume it first" error. Before, the trigger was accepted and reported as triggered, but the paused schedule never ran and no run was recorded.
- d1d72ae: Scheduled tasks that start a new agent on an organization Claude subscription model run again. Their fresh-run admission did not pass the task's accepted Claude authority, so the model was always refused and the run was rolled back, leaving no run, no session and no visible failure. The scheduler now admits the model against the task's accepted authority as the person accountable for the task. A refused model is recorded as a visible run with its reason instead of vanishing. Every custom-model admission now states its Claude authority explicitly, so an omitted authority can no longer refuse a model silently.
- d3595a7: Opening a linked vault in the app refreshes its mirror when it is stale, so items added straight in 1Password appear without pressing Sync.
- Updated dependencies [99ab991]
- Updated dependencies [a1d31ec]
- Updated dependencies [2fef158]
- Updated dependencies [b5a790a]
- Updated dependencies [1e4bed2]
- Updated dependencies [b0f5351]
- Updated dependencies [501bb83]
- Updated dependencies [dfb3ef7]
- Updated dependencies [d7da8e4]
- Updated dependencies [aa5b7d8]
- Updated dependencies [5087e5d]
- Updated dependencies [03ff7a1]
- Updated dependencies [0031661]
- Updated dependencies [664368a]
- Updated dependencies [2077293]
- Updated dependencies [db3efc5]
- Updated dependencies [f7abc0b]
- Updated dependencies [6339cec]
- Updated dependencies [957f6ee]
- Updated dependencies [6339cec]
- Updated dependencies [6339cec]
- Updated dependencies [37169cd]
- Updated dependencies [ae3a892]
- Updated dependencies [d367818]
- Updated dependencies [76c6a73]
  - @opengeni/db@3.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/contracts@3.0.0
  - @opengeni/config@3.0.0
  - @opengeni/documents@3.0.0
  - @opengeni/events@3.0.0
  - @opengeni/capabilities@3.0.0
  - @opengeni/codex@3.0.0
  - @opengeni/observability@3.0.0
  - @opengeni/storage@3.0.0
  - @opengeni/vaults@3.0.0
  - @opengeni/network@3.0.0

## 2.0.1

### Patch Changes

- a9052e9: Connected 1Password vaults work again and stay current on their own.

  - The API and worker images ship the 1Password SDK as a real package. Bundling it left its WASM core behind, so every 1Password connect, sync and read failed with a generic error.
  - An Only-me vault's personal 1Password token now loads in every workspace the vault reaches, not only the one it was added in. Before, using or syncing it elsewhere marked the vault "expired, reconnect 1Password" for everyone. Organization vaults likewise load their organization connection in every workspace they are available in.
  - Linked vault mirrors refresh themselves: agent secret search refreshes mirrors older than 10 minutes, and a reference that finds nothing refreshes mirrors older than 2 minutes and looks again. Each refresh is one provider call (plus an item listing only when the vault changed), honours provider rate limits, and retries a failing vault at most once per period.

- Updated dependencies [dfc66e9]
- Updated dependencies [a9052e9]
- Updated dependencies [2ea5f7b]
- Updated dependencies [f2ffb76]
  - @opengeni/db@2.0.1
  - @opengeni/contracts@2.0.1
  - @opengeni/documents@2.0.1
  - @opengeni/events@2.0.1
  - @opengeni/capabilities@2.0.1
  - @opengeni/codex@2.0.1
  - @opengeni/config@2.0.1
  - @opengeni/observability@2.0.1
  - @opengeni/runtime@2.0.1
  - @opengeni/storage@2.0.1
  - @opengeni/vaults@2.0.1
  - @opengeni/network@2.0.1

## 2.0.0

### Minor Changes

- 6861501: Goal continuations, wait wake-ups, command and child results now use the person's current connector accounts instead of copying the accounts of the turn they continue. Each accepted turn records its account intent (whose personal accounts it may use and which accounts were explicitly picked), and work that continues it resolves that intent again, exactly as the person's next message would. A reconnected or newly connected account is picked up by long-running work, and a revoked one stops being bound. A picked account that can no longer be used is never swapped for another account: that connector is left out of the continued turn. Child sessions carry their parent turn's intent. Turns accepted before this release keep copying their exact accounts.
- f96605f: Connect a machine from the chat. Agents can post a Connected Machine card (`capability_authorization_request` with `api:connected-machine`, or `sandbox_provision` with `kind: "selfhosted"`) the way they request integrations. The person copies a one-line Mac/Linux or PowerShell command minted in their browser, the card notices when the machine comes online, and **Use in this chat** moves the conversation there. Once a machine is connected, the card links the Opengeni Browser Chrome extension and shows when Chrome is linked. Agents that can already reach a machine install it themselves with `connected_machine_enroll_token`, and their tool guidance now names the extension link and the machine-first requirement.

  Enroll tokens are now single-use: each carries a `jti` that the exchange records (migration 0696), so one token connects one machine. The same machine may repeat the exchange while it is still enrolled; another machine, or a machine removed since, gets `401`. Tokens minted before this release stay multi-use until they expire. The Machines page connect dialog shares the new command component, adds Windows, and no longer calls a multi-use token "one-time".

- 5b4a738: Products that attach their own MCP server to sessions can now let workspace admins choose Allow, Ask first, or Block for each of its tools, or for all of them at once. `getSessionMcpToolPermissions` and `updateSessionMcpToolPermissions` read and save those choices by the server's id and exact URL. Saved choices replace the session's `requireApproval` recommendation from the next run, and Opengeni enforces them like any connector permission, so a run that reaches an Ask tool waits for a person to approve it. Changing these permissions needs `capabilities:manage`, so an agent cannot change its own.
- 8e878ac: Turn screen control on for an already-connected machine, in place, with no reconnect, token or human click. `POST /v1/workspaces/:ws/machines/:enrollmentId/screen-control` (SDK `enableMachineScreenControl`; agent tool `connected_machine_enable_screen_control`) records the consent on the enrollment without a new credential generation. It then sends the live agent the new `credential_renew` control op, and the agent renews its credentials with its install-key proof. The response is `active`, or `pending` with `offline`, `agent_update_required`, `renewal_failed` or `reconnect_required`. Pending consent applies automatically on the machine's next Hello. Each change records a `connected_machine.screen_control.allowed` audit event with the actor.

  Agents advertise `Capabilities.credential_renew`. Mac agents report Screen Recording, Accessibility and Input Monitoring (`MacDesktopPermissions`) on Hello and desktop heartbeats, which surface as `runtime.macPermissions`. `runtime.capabilities.screenControl` says whether the live agent holds the consent. `POST /v1/workspaces/:ws/machines/:enrollmentId/privacy-settings` (SDK `openMachinePrivacySettings`) opens one of those System Settings panes on the Mac. The Connected Machine card shows **Turn on**, then walks the missing Mac permissions from what the machine reports.

- 945c247: Add `@opengeni/vaults-onepassword`, a 1Password service-account vault provider on the pinned `@1password/sdk` 0.5.0: live value reads with a per-attempt cache, a metadata mirror, two-way item writes (generated passwords and TOTP), archive, managed-vault creation, error mapping and a plan-aware request quota. Embedders can supply their own password manager as `connectionCredentials.vaultProvider`, linked as vaults with `source: "host"`. `OPENGENI_ONEPASSWORD_FAKE_TOKENS` enables fake 1Password tokens for local development and is refused by the managed runtime.
- 3426850: Personal API keys: an organization member can create a key (`ogp_…`) that acts as them. A script or outside agent using it does what that person can do in the organization right now, capped by the key's access setting, and shows up as them, including on the organization MCP server. A changed role applies on the next request, suspension pauses the key, and leaving the organization revokes it. Keys are created in Organization settings > Developer with a choice of access and an expiry of 30, 90 (the default) or 365 days, or never; the key is shown once. People see and revoke their own keys; owners and admins see and revoke everyone's. Only the person, or an agent or key with their full access, can create one, so a limited key never mints a broader one. New routes `GET|POST /v1/organizations/:id/personal-api-keys` and `DELETE …/:apiKeyId`, with SDK methods `listPersonalApiKeys`, `createPersonalApiKey` and `revokePersonalApiKey`. Migration `0722` is rolling: older API instances read a personal key as having no access.
- 63bf721: Prepare a complete personal or workspace MCP connection once, with non-secret headers and protected secret-field mappings. People enter only the missing key in the conversation card; authorized agents that already have credentials use the same native Connect verification and storage lifecycle without another confirmation card.

  Connection, installation and receipt writes are atomic. Exact retries do not repeat verification or create duplicate accounts. The agent path intersects frozen attempt permissions with live ownership, selection, policy and execution fences, and never makes new tools available inside an already accepted attempt. Existing OAuth and explicit account selections remain separate and unchanged.

  Deploy matching API and worker packages before using direct agent setup. Historical attempt catalogs without the frozen permission snapshot do not gain new setup authority.

- 3a4a435: Organization privacy settings: owners and admins choose whether new chats and schedules start as Workspace or Only me, and whether admins see Only me schedule summaries. Deployment settings can turn Only me off, require the Workspace default, or require admin summaries, and organizations cannot widen past them.
- ae01a91: An Only-me session can now share a sandbox or Connected Machine with other sessions. Who can read a conversation and who can use a box are separate: making a session private, or creating one private, no longer requires its own sandbox group, and its conversation, events, command records, terminals and stream access stay scoped to its audience while files on the box stay as shared as the box. Migration 0739 (rolling) drops the singleton-group requirement from visibility transitions and whole-session forks, counts only sandbox access attributed to the session itself as a quiescence blocker, and lets a top-level private create join a group its creator can already see. Effective control now walks the complete ancestry, so a paused private parent still pauses its workspace-visible children, shown to other members only as "An ancestor session". Variable Set changes still require a singleton group, now counted across every member including private ones, and the stream-capabilities shared-exposure flag counts every session on the box while listing only the ids the caller can read.
- 14343e4: Leftover records no longer block making a chat Only me. The private visibility change now settles them in the same transaction: turns stuck `queued`, `recovering` or `waiting_capacity` on an idle chat are cancelled, RunState rows, questions and capacity waiters on finished turns are ignored, a finished background-command result carrying someone else's authority is cancelled, and schedules that can no longer run stop counting (rolling migration 0768). Work the person can see (a running or parked response, queued messages, an active goal) answers a typed `active_work` conflict unless `UpdateSessionVisibilityRequest.stopActiveWork` is sent; with it the change cancels that work, pauses the goal, interrupts a response a worker is executing and then completes, answering a retryable `stopping_active_work` with the same idempotency key if the worker is slow. New owner-only `GET /v1/workspaces/:workspaceId/sessions/:sessionId/visibility/preview?visibility=private` (SDK `previewSessionVisibilityChange`) reports that work and any block stopping it would not clear; the console shows one summary and one "Stop work and limit to me" confirmation. Blocks that protect another person's authority are unchanged.
- 2b8ee21: Nothing in a chat refuses making it Only me any more (rolling migration 0769). Another member's authority is dropped by the change: their pending updates are cancelled, a subscription account choice pointing at their personal connection is removed, and a pending update that later arrives with someone else's authority on a private chat is stored cancelled. A live voice session ends. Schedules, sandbox processes, file operations and viewers no longer count. `SessionVisibilityWork` gains `liveVoice`, `otherPeoplePendingUpdateCount` and `otherPeopleAccountChoiceCount`; any of them, like running work, needs `stopActiveWork` ("make private anyway"). The visibility preview's `blocker` is deprecated and always `null`. The console skips the dialog when nothing is in the way and otherwise shows one short list with a single button.
- 6861501: Every create, edit or access refresh that changes a schedule's pinned accounts, `pinnedAccountsRequired` or connector choices now writes a `scheduled_task.account_choices_changed` audit event in the same transaction, with the acting subject, the caller's principal kind and each changed choice before and after. Only server and connection ids are recorded.
- 6861501: Scheduled task reads now include `accountPlan` for a viewer who can act on the task: for each connector, whether it follows the owner's current accounts (`default`) or uses accounts a person pinned (`pinned`), which accounts a run would use if it started now, and any pinned account that can no longer be used. It is resolved at read time from the owner's live connections and never stored.

  The schedule page shows this as an Accounts section, and a pin that can no longer be used can go back to the owner's current accounts in one step.

- a81a567: Schedules can now be Only me, like chats. An Only me schedule is visible only to its owner through the API, the agent's schedule tools and Slack, and each run creates an Only me chat owned by that person after rechecking that they may still create one. A schedule that posts into an Only me chat or saves to personal knowledge is always Only me; existing ones become Only me. Workspace admins see other people's Only me schedules only as a summary (owner, cadence, status, last run and 30-day cost) and can pause them, but never see their name, message or runs. `ScheduledTask.visibility` reports the audience, create and update requests accept `visibility`, and `GET .../scheduled-tasks/private-summaries` and `POST .../scheduled-tasks/private-summaries/:taskId/pause` serve the admin summary. The schedule form asks who can see it, and the Schedules list marks Only me schedules.
- 6861501: Schedules that start their own session now follow the workspace's default connectors at each run, the way a new chat does. A schedule created without choosing tools stores `agentConfig.toolPolicy` (`{ mode: "workspace_default", excludedMcpServerIds }`) instead of a copy of the defaults, so a connector the workspace adds later reaches its next run. Its `tools` list only connectors added on top, and an edit that does not name a policy keeps the existing one. Creating a schedule with an explicit `tools` list and no policy still gives it exactly that list.

  The schedule editor shows what the next run gets and saves defaults a person turns off as exclusions. Agent schedule tools cannot set `toolPolicy`; their reads report where a run's connectors come from (`configuration.connectors`).

  Migration 0754 moves agent- and service-created schedules that start their own session to follow the defaults, keeping their saved tools as additions. A list a person created directly is kept exactly.

- 6861501: Schedules use the owner's current connector accounts on every run instead of a saved snapshot. Saving a schedule no longer stores which accounts were connected at that moment, so a reconnected, renamed or newly added account is picked up by the next run, and an account that was removed is simply no longer used.

  A person can still pin accounts on a schedule that starts its own session, with `pinnedAccounts` on create and update (`[]` unpins everything). A pin narrows only its own connector; every other connector keeps following the owner's current accounts. Agents, API keys and services cannot pin accounts (403). A schedule that posts into an existing chat has no pins: that chat supplies its connectors and the owner's current accounts.

  When a pinned account can no longer be used, the run goes ahead without that connector and never substitutes another account; the run records it in `degradedAccounts`. Set `pinnedAccountsRequired: true` to skip the run instead.

  Migration: `connectionAccounts` and `connectionAccountsFrozen` are removed from schedule requests and `ScheduledTask.agentConfig`, and `attachableAccounts` is removed from `ScheduledTaskPolicyDrift`. Requests that still send `connectionAccounts` for a schedule are rejected; send `pinnedAccounts` only for an account a person chose, or nothing to follow the owner's current accounts. A database migration turns every saved account snapshot into the default behaviour. Session and message `connectionAccounts` are unchanged.

- b90e5fa: Only me schedules can run on their owner's own connected machine. Saving the schedule is the owner's consent; each run gets a grant for exactly that run's chat, and every attempt rechecks that the owner is still a member, the machine is still theirs and the grant is still active. Workspace schedules and other people's schedules are still refused, and the schedule form locks Who can see it to Only me when a personal machine is picked.
- 11779ba: Add optional per-task usage limits. A root session can carry a limit in USD micros of API-equivalent model usage (the pre-margin provider list-price estimate) shared by all of its child agents. New model requests are refused once recorded usage reaches it; requests already running finish, so usage can go above it. Set it with `usageLimitMicros` on create or `setSessionUsageLimit`, read it with `getSessionUsageLimit`; both verify the server's echo. A reached limit is a typed `session_usage_limit_reached` refusal and a `segmentLimit: "session_usage_limit"` stop, never a credits error. New producers are gated by `OPENGENI_SESSION_USAGE_LIMITS_ENABLED` (default off); persisted limits are always enforced.
- 09928dc: Agents can choose a Site's audience. `artifacts_create` takes an optional `visibility` (`private` or `workspace`); without it, a Site published from an Only me chat starts Only me and other Sites start shared. `artifacts_list`, `artifacts_get_source` and the create, publish, rollback, archive and restore results include each Site's `visibility` and `ownerSubjectId`. Agents still cannot change an existing Site's audience; only its owner can, from the Site page.
- 66b3026: Sites now have an audience, like chats and schedules: **Only me** or **Workspace**. An Only me Site is visible only to its owner, everywhere it can be reached: the Site page, versions, content and downloads, the artifact library, Site tools and Site conversations; admins cannot see it, as with an Only me chat. New Sites start shared unless `visibility` is set when creating one over HTTP; Sites agents publish start shared and are owned by the person the agent acts for. The Site page shows who can see it and gives its owner a "Share with workspace" action (and "Limit to me" while Only me is allowed), each confirmed first. Only the owner changes the audience, through `PUT /v1/workspaces/{workspaceId}/published-artifacts/{artifactId}/visibility` or the SDK's `updateWorkspaceArtifactVisibility`; agents cannot. Sites expose `visibility` and `ownerSubjectId`, and artifact catalog items for Sites include `visibility`. Existing Sites stay shared with the workspace; migration 0737 records their owner.

### Patch Changes

- fc57bd2: An agent acting as a person with their full access (an agent with session admin access, or a connected agent given Full access over all workspaces) can now do what that person can in the organization: give their sessions admin access and allow it for the organization, approve an agent sign-in they started, manage connected agents, read and tidy their inbox and session mutes, and redeem usage-limit resets. An agent with less access is refused the steps that give or approve access, so it can never widen its own. Creating organizations, invitations, organization recovery and identity links stay with the person in the browser. The session control action now describes that cancel is permanent while pause is reversible, and the agent sign-in and connected-agent bodies are named contract schemas (`McpConnectionDecision`, `UpdateOrganizationMcpConnectionRequest`).
- b194e31: Agent capability catalog search now tolerates near spellings, so "Wispr" or "Wisprflow" finds a custom MCP named "Whisprflow". Typo-only hits rank below exact, prefix and substring hits and carry `approximate: true`. Custom catalog entries without a provider domain are also matched by their endpoint's registrable domain (for example `api.wisprflow.ai` matches `wisprflow.ai`). When nothing matches, `capability_catalog_search` returns the closest catalog names as labelled `suggestions` instead of a bare empty result, so the agent does not conclude an existing integration is missing.
- 69a3f42: Prepare Claude subscription chat turns for the shared subscription core. A Claude turn reads its provider route once: without the Claude cutover it runs exactly as before; during maintenance it fails with typed copy; on the core it is placed, leased and funded like the other subscriptions, every model, web-search continuation and session-title request is reserved and settled before and after it goes out, an unknown outcome is never replayed, and an unauthorized response is retried at most once, on the same account, after one forced refresh. On the core, workspace model policy must allow a workspace-scoped Claude model under both its own and the organization's provider identity. Nothing changes today: no organization has the Claude cutover, so Claude, SuperGrok and Codex behave exactly as before.
- 35fb6fd: Remove the legacy Claude subscription runtime now that Claude runs on the shared subscription core. Claude turns, refusals, waits and readiness use only the shared core; without the Claude cutover a Claude turn fails closed instead of using the old account pool. Organization Claude custom models are offered and admitted only while the shared core serves the model in that workspace (an enabled cutover and a usable shared Claude connection that allows it); otherwise they are refused. Workspace-scoped Claude custom models are not offered for new selections on the shared core, and their admission check follows the same core rule. A single Claude model call (the API model-calls endpoint) fails closed with capacity unavailable in every case, including after the cutover, until the shared core serves it. Until the shared core serves them, the Claude account, usage, sign-in, setup-token and access-policy endpoints keep their permission checks (the strictest workspace check where the old check depended on the account's scope) and then answer 503 instead of reading or writing the old account pool. The no-legacy runtime check now covers Claude.
- 4192cb9: A session whose start fails before its first event or turn is now discarded instead of staying visible as a queued session that never runs. A keyed create also releases its idempotency key, so retrying with the same key starts the session normally.
- bc599cc: Pause exhausted one-shot and bounded interval schedules after accepted runs settle, preserving Temporal catch-up semantics. Repair existing exhausted schedules and durably reconcile their Temporal state against the latest saved task.
- ce7b403: Track built-in tool default inheritance independently of connector selection. New sessions and explicit resets follow current workspace defaults on the next attempt, while explicit lists, exclusions, deployment ceilings, capability restrictions, and frozen catalogs remain authoritative. A rolling migration adopts default intent only for older root sessions whose latest retained policy event proves a full reset and still matches their stored selection; ambiguous legacy selections remain pinned.
- b061e43: An idle deployment no longer starts a Temporal workflow on every tick of the session wake dispatcher (every 10 seconds), Knowledge indexing (every 15 seconds) and site-auth maintenance (every minute). The control worker now runs these cadences itself: each tick is one cheap read-only check of whether the job's claim could find work, and the workflow starts only when it could. Periods and claims are unchanged, and a failed check still starts the workflow. The old per-tick Temporal Schedules are deleted at startup; an older release recreates them, so rollback keeps working. Immediate wake requests now signal-with-start one fixed dispatcher execution, and a request that arrives during a sweep runs exactly one more sweep. New migration 0730 adds the read-only checks with the same owner and grants as the claims they preview. New metrics: `opengeni_maintenance_cadence_ticks_total{job,outcome}` and `opengeni_maintenance_cadence_last_success_timestamp_seconds{job}`. `registerKnowledgeIndexingSchedule`, `registerSiteAuthMaintenanceSchedule` and `registerSessionWorkflowWakeDispatcherSchedule` are replaced by `startInternalMaintenanceCadences`.
- 0c6f5c4: Require verified human identity for personal Inbox access and include session mute methods in the browser SDK.
- c878320: Only a session created without an idempotency key is discarded when its start fails before the first turn. A keyed session stays, so a retry with the same key repairs it with the parameters it was first accepted with.
- 6313dd8: Local installs have an Inbox. A local install's one human (the fixed `dev` subject of the built-in local organization) now gets its agents' questions, approvals, paused goals and notifications in the Inbox and can answer them there, as a signed-in person can. Only that human qualifies: the local bootstrap must have produced the request's access, as a keyless, non-delegated human session. API keys, services, agents, delegated bearers that name `dev`, and `dev` in any other organization still have no inbox. Phone pushes stay for signed-in people, because a push device is registered only by a native-app sign-in that local installs do not have.
- 5eb1c32: Choosing a session's model account is now classified internally as the provider-neutral `session.model_account.write` operation, for the neutral `PUT .../model-account` route and the older Codex pin route alike. Hosts receive the older name `session.codex_account.write` by default, preserving existing allow/deny policies. After migrating policy keys, hosts opt in to neutral delivery with `SessionAuthorizationPort.capabilities.modelAccountOperation: true`. Both names remain valid; `canonicalSessionAuthorizationOperation` and `SESSION_AUTHORIZATION_OPERATION_ALIASES` normalize old names, but input normalization alone does not migrate policy keys. Each authorization calls the host once, never retrying a denial under another alias. Turning a person's personal-fallback opt-in on now wakes only that person's own waiting turns instead of every waiting turn in the organization, because no other session can place on their personal accounts.
- eb68b58: Notification webhooks now carry the notification itself. `session.notification.posted` deliveries include its bounded `key`, `title`, `subtitle`, `body`, `facts`, `link`, `urgency`, `replaced`, and member `recipientSubjectId`/`sender`, and `session.notification.withdrawn` includes its `key`, on both workspace and organization lanes. Other event fields are never copied. When Opengeni notified nobody because the session works for no person (an API key or service started it), the event and its webhook carry `undeliveredReason: "no_human_recipient"`, so an integration can deliver it itself.

  Deployment policy no longer narrows an explicit request silently. A resolved agent configuration now reports `unavailableReasons` next to `unavailable`, naming why each capability is off. Updating a session's tool policy with first-party tools the deployment disables now fails with 422, naming every such tool and the allowed set; tools echoed from the session's stored selection or defaults are still filtered as before, so a later policy change never blocks an unrelated edit.

- 42c87e4: Spell the product Opengeni in agent prompts, bundled Skills, tool descriptions and vault messages. Code identifiers, header names, wire values, persisted labels and pinned curated Skills keep their existing spelling.
- 6960770: Opper is a first-class model provider with the same three rails as OpenRouter and Vercel AI Gateway. `OPENGENI_OPPER_API_KEY` adds reviewed EU-pinned `opper/vertexai/gemini-3.8-flash-eu` and `opper/aws/claude-sonnet-4-6-eu` routes billed in Opengeni credits at the exact Opper-reported cost +5% (reviewed list price as fallback); workspace admins can connect their own Opper key (`workspace-opper/…`, billed to their Opper account) and add exact custom Opper ids; organization owners can connect Opper once for every shared workspace (`organization-opper/…`). The SDK adds `listWorkspaceOpperCustomModels`, `createWorkspaceOpperCustomModel`, `deleteWorkspaceOpperCustomModel`, `ModelConnectionAccessKind`, and `"opper"` as an organization model provider kind. Opper management keys (`op-mak-…`) are rejected with an explanation. Deployment catalog documents accept a reviewed `opperModels` list. Host `OPENGENI_MODEL_PROVIDERS_JSON` can no longer use the reserved `opper`, `workspace-opper`, or `organization-opper` provider ids; move a hand-written Opper registry entry to `OPENGENI_OPPER_API_KEY`. Rolling migration `0636_opper_model_providers.sql` widens the provider-kind, lifecycle-fact, and analytics allow-lists.
- a4f19c2: Organization owners and admins can now remove their own access to a shared workspace from the organization settings, the same way they already grant or change it, including workspaces an organization API key created for an embedded tenant. They can also list, add, change, and remove members from any shared workspace's own Members page, whether or not they hold a role in that workspace. The organization Workspaces list and each person's Workspace access editor gain a name search for organizations with many shared workspaces.
- 7f257db: Forward the live Connected Machine transactional-write capability to one-off `run_on` operations so large writes use bounded, verified transfers. Preserve per-request authority checks, connection fencing, and legacy-agent behavior without replaying uncertain writes.
- 322f26c: Agents can page through every secret they can use. `secret_search` returns a `nextCursor` to continue the same search, lists each reachable vault with its item count on the first page, and checks websites across a whole vault instead of only its first 50 items.
- 5cb6d71: `session_create` now advertises in `firstPartyMcpTools` only the deployment-allowed tools the calling session actually holds, instead of the whole first-party catalog, and its description tells agents to omit the field in almost every case. Its `agent`, `goal` and `machineTarget` object inputs also accept the same object sent as a JSON string, validated exactly like the object form; anything else is still rejected.

  Creating a session with first-party tools the deployment disables now names every such tool and the allowed set, instead of only the first one, and checks the caller's own tool names before legacy aliases expand them. A capability unavailable because its tools are not allowed now names those tools. `notify_user` results report `undeliveredReason: "no_human_recipient"` when no one was notified.

- 726bdc1: Add `PUT /v1/workspaces/:workspaceId/sessions/:sessionId/skills` and SDK `updateSessionSkills` to replace the Skills a session carries itself. It uses the session's tool-policy version, applies from the next turn and records a `session.skills.updated` event; an agent can only remove Skills.
- bc1f47f: Read only target session identity during authorization instead of expanding chat content and controls. Preserve the late visibility check, account matching, and request-scoped read reuse.
- f4b1061: Reconfiguring a connector no longer fails every agent-started turn in existing chats. When a connector is removed, made public, or moved to another provider after a chat accepted an account for it, the worker drops that frozen account route instead of failing the turn with "Accepted MCP account route does not match canonical provider". The route is still never rebound to the new configuration; the chat's other tools keep working, and the next human message picks up the connector's current accounts.
- a9a0395: Add a stateless OpenAI-compatible Chat Completions endpoint for single model calls without tools (`POST /v1/workspaces/:workspaceId/chat/completions`, `GET /v1/workspaces/:workspaceId/models`). Calls route through the workspace model catalog, including Codex, Claude and SuperGrok subscription accounts, admit on a positive credit balance, and settle actual usage once per request. Session titles use the same single-call path and stay on the turn's subscription account (Codex titles with `codex/gpt-6-luna`, Claude with Haiku 5.5).
- 733f01d: Claude account usage, model readiness and organization custom-model admission can now run on the shared subscription core, the same runtime Codex uses, once a deployment records the Claude cutover. Until then every Claude and Codex route, model listing and admission answers exactly as before. Usage decoding can now receive the models a connection serves.
- 35fb6fd: Remove the legacy SuperGrok subscription runtime now that SuperGrok runs only on the shared subscription core. The old SuperGrok account repository, its waiters, leases, pins, legacy quota refresh, organization surface, API authorization helper, legacy video token envelope and shadow comparison are deleted; a SuperGrok request that does not reach the shared core fails closed, as it does during maintenance. The stateless Chat Completions API (`GET /v1/workspaces/:workspaceId/models`, `POST .../chat/completions`) no longer lists or serves SuperGrok subscription models, because the shared core's single-call operation is Codex-only; a request for one answers `model_not_found`. A SuperGrok video operation whose stored credential is not a shared-core connection reference now ends at its recovery deadline instead of retrying. The legacy tables stay read-only. Claude is unchanged. Rolling change; no migration.
- 35fb6fd: Keep Codex models selectable with unknown readiness when an eligible account's
  catalog cannot be read, instead of letting another account's smaller plan veto
  the pool. Actual placement continues to check the selected account's authority
  and entitlement. Align legacy-retirement tests and accepted-policy fixtures with
  the shared runtime, without restoring removed decision paths.
- 35fb6fd: Preserve per-person fallback consent during the Claude and SuperGrok cutovers.
  Existing warm automatic personal bindings survive a fallback opt-out until
  re-selection, while live revocation still takes effect. Cross-provider recovery
  counts refusals and serving changes together and reports a typed exhausted
  failure at the bound. Unknown account catalogs no longer imply an entitlement
  denial based on another account's plan.

  Take the membership lifecycle fence before organization access reads so explicit
  personal-account sharing cannot deadlock against management revocation. Cover
  sharing, refresh and disconnect races without changing existing credentials,
  pins, leases, quota, accepted authority or history.

- fe01a43: Make newly connected personal accounts usable automatically in their owner's Personal workspace while preserving permission and accepted-authority checks. Include unknown quota in normal rotation. Persist generation-fenced Codex model catalogs so allocation, waiter recovery and extra-credit admission use the same account capabilities, including retained accepted models. Correct credit-refusal retry deadlines and extend independent policy verification.
- 9975001: Prepare SuperGrok chat turns for the shared subscription core. A SuperGrok turn reads its provider route once: without the SuperGrok cutover it runs exactly as before; during maintenance it fails with typed copy; on the core it is placed, leased and funded like a Codex turn, every model request is reserved and settled before and after it goes out, and an unknown outcome is never replayed. The SuperGrok transport gains request identity and settlement hooks. Nothing changes today: no organization has the SuperGrok cutover, so SuperGrok and Codex behave exactly as before.
- 8906166: Targeted tool resolution, invocation, approvals and Site manifests evaluate one live fence per physical provider request instead of re-running nested caller, Site, registry, account and policy checks. The fence reads only the selected rows in a `statement_timeout`-bounded transaction, re-reads an organization key without a lock or write, and reads a pinned Site once per evaluation however many tools it pins. Authority that cannot be read within 2.5 seconds is answered as 503 `upstream_unavailable` with `details.code: "tool_authority_unavailable"` instead of a silently missing tool (404). `Server-Timing` adds `gw-fence`.
- Updated dependencies [fc57bd2]
- Updated dependencies [04ebc42]
- Updated dependencies [dbb2cb6]
- Updated dependencies [e03f1ff]
- Updated dependencies [12bcb8e]
- Updated dependencies [14a9340]
- Updated dependencies [608e907]
- Updated dependencies [c2f4153]
- Updated dependencies [d4c17b3]
- Updated dependencies [de2d721]
- Updated dependencies [35fb6fd]
- Updated dependencies [0380bc5]
- Updated dependencies [9eccfe5]
- Updated dependencies [7ae7683]
- Updated dependencies [931ac51]
- Updated dependencies [055015d]
- Updated dependencies [b969da0]
- Updated dependencies [8df9e66]
- Updated dependencies [4b2d2c5]
- Updated dependencies [1ee99c1]
- Updated dependencies [4cccd33]
- Updated dependencies [1756cfe]
- Updated dependencies [262e6b5]
- Updated dependencies [40e2542]
- Updated dependencies [90f297f]
- Updated dependencies [6861501]
- Updated dependencies [cd6bf1d]
- Updated dependencies [91c7c0e]
- Updated dependencies [e8a3d83]
- Updated dependencies [63140a3]
- Updated dependencies [69a3f42]
- Updated dependencies [f86c658]
- Updated dependencies [ab1ea00]
- Updated dependencies [35fb6fd]
- Updated dependencies [f5ad69f]
- Updated dependencies [32528f8]
- Updated dependencies [bfed4f1]
- Updated dependencies [6372501]
- Updated dependencies [4532435]
- Updated dependencies [92b6aef]
- Updated dependencies [851cbdc]
- Updated dependencies [efb4c0c]
- Updated dependencies [590e42a]
- Updated dependencies [d393b9b]
- Updated dependencies [7e59f42]
- Updated dependencies [e112198]
- Updated dependencies [6d5f287]
- Updated dependencies [0eae048]
- Updated dependencies [17b262f]
- Updated dependencies [124bf22]
- Updated dependencies [c9f2c11]
- Updated dependencies [1d3019e]
- Updated dependencies [f96605f]
- Updated dependencies [715e812]
- Updated dependencies [496ce55]
- Updated dependencies [21d64c1]
- Updated dependencies [4943abb]
- Updated dependencies [6a237fc]
- Updated dependencies [aab88de]
- Updated dependencies [5b31ec7]
- Updated dependencies [3822e5f]
- Updated dependencies [c47d199]
- Updated dependencies [3962da3]
- Updated dependencies [a90e943]
- Updated dependencies [e656292]
- Updated dependencies [c4dd318]
- Updated dependencies [4192cb9]
- Updated dependencies [225fcfc]
- Updated dependencies [4c42f16]
- Updated dependencies [adf96dc]
- Updated dependencies [bc599cc]
- Updated dependencies [aeabfec]
- Updated dependencies [129ead3]
- Updated dependencies [ce7b403]
- Updated dependencies [f0244af]
- Updated dependencies [445baf4]
- Updated dependencies [7ae7683]
- Updated dependencies [2becf01]
- Updated dependencies [5b4a738]
- Updated dependencies [9712020]
- Updated dependencies [5baab79]
- Updated dependencies [3e00c37]
- Updated dependencies [b061e43]
- Updated dependencies [17374c1]
- Updated dependencies [334c470]
- Updated dependencies [296e862]
- Updated dependencies [96d7167]
- Updated dependencies [f7d53b2]
- Updated dependencies [9a84080]
- Updated dependencies [e29b641]
- Updated dependencies [c13d080]
- Updated dependencies [0a743b9]
- Updated dependencies [c878320]
- Updated dependencies [061ae01]
- Updated dependencies [b55185c]
- Updated dependencies [810d1d9]
- Updated dependencies [8e7cb8d]
- Updated dependencies [6313dd8]
- Updated dependencies [c7165c2]
- Updated dependencies [945490f]
- Updated dependencies [4d8eb5e]
- Updated dependencies [f718376]
- Updated dependencies [8e878ac]
- Updated dependencies [a876a1d]
- Updated dependencies [757c3d5]
- Updated dependencies [c502add]
- Updated dependencies [0001298]
- Updated dependencies [d842107]
- Updated dependencies [72b0312]
- Updated dependencies [c43f174]
- Updated dependencies [9701372]
- Updated dependencies [bc40348]
- Updated dependencies [4e4507c]
- Updated dependencies [6819496]
- Updated dependencies [d15e8e9]
- Updated dependencies [5eb1c32]
- Updated dependencies [da01634]
- Updated dependencies [ab3306a]
- Updated dependencies [0152516]
- Updated dependencies [4cb80a9]
- Updated dependencies [9ffe528]
- Updated dependencies [c7f468c]
- Updated dependencies [4435af0]
- Updated dependencies [560acdd]
- Updated dependencies [259d77e]
- Updated dependencies [eb68b58]
- Updated dependencies [86797dd]
- Updated dependencies [6b506e5]
- Updated dependencies [6a510ec]
- Updated dependencies [945c247]
- Updated dependencies [906d3c2]
- Updated dependencies [38b1ba1]
- Updated dependencies [42c87e4]
- Updated dependencies [1da17d9]
- Updated dependencies [6960770]
- Updated dependencies [4c73e2e]
- Updated dependencies [9a252af]
- Updated dependencies [7b825ec]
- Updated dependencies [a4f19c2]
- Updated dependencies [3426850]
- Updated dependencies [412671a]
- Updated dependencies [55eb9b0]
- Updated dependencies [32851ac]
- Updated dependencies [a15f487]
- Updated dependencies [63bf721]
- Updated dependencies [bd61cb7]
- Updated dependencies [d060b10]
- Updated dependencies [3a4a435]
- Updated dependencies [83af41e]
- Updated dependencies [ae01a91]
- Updated dependencies [14343e4]
- Updated dependencies [2b8ee21]
- Updated dependencies [1489689]
- Updated dependencies [78c28ca]
- Updated dependencies [71c42bf]
- Updated dependencies [9a7c8fe]
- Updated dependencies [5d42a57]
- Updated dependencies [6d5b2ba]
- Updated dependencies [a9f5b24]
- Updated dependencies [a390b9e]
- Updated dependencies [7b51a1a]
- Updated dependencies [db51750]
- Updated dependencies [10624f7]
- Updated dependencies [2fb5ec6]
- Updated dependencies [70332a4]
- Updated dependencies [feb1737]
- Updated dependencies [6861501]
- Updated dependencies [a81a567]
- Updated dependencies [6861501]
- Updated dependencies [6861501]
- Updated dependencies [d2abf63]
- Updated dependencies [fe9bbb4]
- Updated dependencies [322f26c]
- Updated dependencies [945c247]
- Updated dependencies [d1796f9]
- Updated dependencies [e8c3557]
- Updated dependencies [5cdfbaa]
- Updated dependencies [7926f10]
- Updated dependencies [1041a61]
- Updated dependencies [5cb6d71]
- Updated dependencies [732a788]
- Updated dependencies [8cf9e0a]
- Updated dependencies [132684f]
- Updated dependencies [726bdc1]
- Updated dependencies [11779ba]
- Updated dependencies [dde17a8]
- Updated dependencies [66b3026]
- Updated dependencies [844c089]
- Updated dependencies [6d97d6a]
- Updated dependencies [bc1f47f]
- Updated dependencies [3179009]
- Updated dependencies [11946c9]
- Updated dependencies [a9a0395]
- Updated dependencies [7ce535f]
- Updated dependencies [d7be9e8]
- Updated dependencies [2be8529]
- Updated dependencies [340472b]
- Updated dependencies [90561db]
- Updated dependencies [35fb6fd]
- Updated dependencies [df83216]
- Updated dependencies [35fb6fd]
- Updated dependencies [ab4378c]
- Updated dependencies [733f01d]
- Updated dependencies [0613dca]
- Updated dependencies [f7c7eec]
- Updated dependencies [ce61681]
- Updated dependencies [d94b666]
- Updated dependencies [43f9b03]
- Updated dependencies [347b581]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [35fb6fd]
- Updated dependencies [b6ce509]
- Updated dependencies [35fb6fd]
- Updated dependencies [1727b17]
- Updated dependencies [a34d8f5]
- Updated dependencies [35fb6fd]
- Updated dependencies [fe01a43]
- Updated dependencies [35fb6fd]
- Updated dependencies [9975001]
- Updated dependencies [35fb6fd]
- Updated dependencies [5a4a742]
- Updated dependencies [e712954]
- Updated dependencies [8906166]
- Updated dependencies [1382728]
- Updated dependencies [2889108]
- Updated dependencies [7bf1a02]
- Updated dependencies [a13bf1a]
- Updated dependencies [443ac28]
- Updated dependencies [dd82a5c]
- Updated dependencies [0b5bf2c]
- Updated dependencies [4750ce7]
- Updated dependencies [51c2be9]
- Updated dependencies [4e19def]
- Updated dependencies [4b568b4]
- Updated dependencies [d7b947e]
- Updated dependencies [aa0f483]
- Updated dependencies [e8a5b0a]
- Updated dependencies [a91718c]
- Updated dependencies [c245c16]
  - @opengeni/contracts@2.0.0
  - @opengeni/config@2.0.0
  - @opengeni/runtime@2.0.0
  - @opengeni/db@2.0.0
  - @opengeni/observability@2.0.0
  - @opengeni/codex@2.0.0
  - @opengeni/events@2.0.0
  - @opengeni/storage@2.0.0
  - @opengeni/documents@2.0.0
  - @opengeni/vaults@2.0.0
  - @opengeni/capabilities@2.0.0
  - @opengeni/network@2.0.0

## 1.4.4

### Patch Changes

- Updated dependencies [db21f93]
- Updated dependencies [62e718d]
- Updated dependencies [6384dbd]
- Updated dependencies [2edfa4c]
  - @opengeni/db@1.4.4
  - @opengeni/runtime@1.4.4
  - @opengeni/contracts@1.4.4
  - @opengeni/observability@1.4.4
  - @opengeni/documents@1.4.4
  - @opengeni/events@1.4.4
  - @opengeni/capabilities@1.4.4
  - @opengeni/codex@1.4.4
  - @opengeni/config@1.4.4
  - @opengeni/storage@1.4.4
  - @opengeni/network@1.4.4

## 1.4.3

### Patch Changes

- Updated dependencies [19a16ef]
- Updated dependencies [63c7473]
- Updated dependencies [1a05862]
  - @opengeni/runtime@1.4.3
  - @opengeni/config@1.4.3
  - @opengeni/db@1.4.3
  - @opengeni/documents@1.4.3
  - @opengeni/storage@1.4.3
  - @opengeni/events@1.4.3
  - @opengeni/capabilities@1.4.3
  - @opengeni/codex@1.4.3
  - @opengeni/contracts@1.4.3
  - @opengeni/network@1.4.3
  - @opengeni/observability@1.4.3

## 1.4.2

### Patch Changes

- @opengeni/capabilities@1.4.2
- @opengeni/codex@1.4.2
- @opengeni/config@1.4.2
- @opengeni/contracts@1.4.2
- @opengeni/db@1.4.2
- @opengeni/documents@1.4.2
- @opengeni/events@1.4.2
- @opengeni/network@1.4.2
- @opengeni/observability@1.4.2
- @opengeni/runtime@1.4.2
- @opengeni/storage@1.4.2

## 1.4.1

### Patch Changes

- eeb73ee: Model admission and workspace catalog resolution read workspace connection metadata, workspace custom models, and organization provider readiness and models with one scoped read per family instead of one per provider. Session creation issues about 20% fewer database statements and transactions.
- 0674635: Add an unused private native declaration request/data join that owns verified bytes and rechecks current expiry and configuration after the live-origin SQL lock wait. It issues no grant, native context or provider permission.
- 0674635: Add unused private explicit native configuration sampling and protected equality groundwork; no custody grant, caller or recovery activation.
- c06d45a: Session responses hydrate the workspace once for the effective tool policy, and the session detail route reads its activity, schedules, and policy context concurrently. Session creation gains named trace spans for replay, resource validation, sandbox environment binding, model admission, and connection freezing.
- f290348: Signup credits now pay for dictation and live voice like general credits. Admission counts their remainder, each voice charge is allocated to them first, and balances report `coversVoice` on those grants. Other model-scoped promotional credits still do not cover voice.
- Updated dependencies [fe1f64d]
- Updated dependencies [9145bad]
- Updated dependencies [82cd591]
- Updated dependencies [e6d35b9]
- Updated dependencies [d14de0c]
- Updated dependencies [55bddfe]
- Updated dependencies [f290348]
- Updated dependencies [aedc3b9]
  - @opengeni/db@1.4.1
  - @opengeni/contracts@1.4.1
  - @opengeni/config@1.4.1
  - @opengeni/runtime@1.4.1
  - @opengeni/documents@1.4.1
  - @opengeni/events@1.4.1
  - @opengeni/capabilities@1.4.1
  - @opengeni/codex@1.4.1
  - @opengeni/observability@1.4.1
  - @opengeni/storage@1.4.1
  - @opengeni/network@1.4.1

## 1.4.0

### Minor Changes

- 673bb53: Add provider-agnostic web search. When a deployment names a search provider (TinyFish, Exa, Tavily, Firecrawl, Brave, Jina, or self-hosted SearXNG), models without hosted search receive `web_search` and `web_fetch` tools; hosted search stays the default where it exists, and `replace` mode can swap it. Priced calls are credit-billed at provider cost plus 5%. Off until configured.

### Patch Changes

- 664eabf: Stop offering features whose backend this deployment does not run. The new `OPENGENI_ARTIFACT_MATERIALIZER_DEPLOYED` setting (default `false`; Helm sets it from `artifactMaterializer.enabled`) removes `editable_artifact_export` and `editable_artifact_export_status` from the first-party tool ceiling when no materializer drains export jobs, and an explicit session request for them is dropped rather than rejected. The Gmail bridge offers `watch_mailbox` only when `OPENGENI_GMAIL_WATCH_TOPIC_NAME` is set.
- ee1c07e: Show every eligible personal connector account in approval settings and resolve tool discovery through the selected account's origin workspace. Keep saved choices scoped to the selected account and current workspace.
- 5451b38: Distinguish an exact committed sandbox mutation receipt from rejection of its output after authority changes. Preserve the non-retryable typed failure through SDK tools and stop later dispatches in the same invocation without hiding uncertain batch items. Missing, mismatched, rolled-back, and caller-owned transaction receipts remain unknown; existing history and recovery authority are unchanged.
- Updated dependencies [bd9521c]
- Updated dependencies [664eabf]
- Updated dependencies [48c5eec]
- Updated dependencies [08ce841]
- Updated dependencies [92a5024]
- Updated dependencies [ee1c07e]
- Updated dependencies [673bb53]
- Updated dependencies [5451b38]
- Updated dependencies [36ff885]
- Updated dependencies [2a65d6e]
  - @opengeni/contracts@1.4.0
  - @opengeni/db@1.4.0
  - @opengeni/config@1.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/capabilities@1.4.0
  - @opengeni/codex@1.4.0
  - @opengeni/documents@1.4.0
  - @opengeni/events@1.4.0
  - @opengeni/observability@1.4.0
  - @opengeni/storage@1.4.0
  - @opengeni/network@1.4.0

## 1.3.0

### Minor Changes

- 414d416: Support explicit organization sharing of installed Slack bots and durable bot posting from ordinary chats. Add bot inventory and organization-access SDK methods, preserve person-chosen scheduled destinations, and keep personal Slack identities separate.

### Patch Changes

- 1670f64: Keep the API process alive and answer a retryable 503 (`upstream_unavailable`, `details.code: DATABASE_UNAVAILABLE`) when the database terminates its connections during a deploy drain, failover, or restart, instead of crashing on an unhandled Slack interaction claim rejection or answering an opaque 500.
- 178b5ae: Unify connector Allow, Ask first and Block decisions across tool transports and settings. Add durable programmatic approval handles, exact stored-operation continuation, and shared review facts with portable React presentation and paginated protected details.

  Add lightweight Gmail message selection and bounded pagination/chunk helpers. Preserve exact access checks, uncertain outcomes and existing client compatibility. Deploy matching API, worker and native runtime artifacts through the documented maintenance migration.

- Updated dependencies [1670f64]
- Updated dependencies [62006f1]
- Updated dependencies [fd4346c]
- Updated dependencies [178b5ae]
- Updated dependencies [757a7e4]
- Updated dependencies [414d416]
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.3.0
  - @opengeni/contracts@1.3.0
  - @opengeni/capabilities@1.3.0
  - @opengeni/observability@1.3.0
  - @opengeni/documents@1.3.0
  - @opengeni/events@1.3.0
  - @opengeni/codex@1.3.0
  - @opengeni/config@1.3.0
  - @opengeni/storage@1.3.0
  - @opengeni/network@1.3.0

## 1.2.0

### Minor Changes

- d870f32: Support model-scoped signup and coupon credits with a shared operator default and
  per-offer overrides. Update coverage at runtime, spend eligible promotions before
  general credits, and preserve allocation and retry accounting. Keep scoped coupon
  redemption separate from paid top-ups. Show credit funding in model selection and
  current coverage on demand in billing. Legacy unrestricted grants stay unrestricted.

### Patch Changes

- Updated dependencies [7424e7c]
- Updated dependencies [1033595]
- Updated dependencies [21c8904]
- Updated dependencies [d870f32]
  - @opengeni/db@1.2.0
  - @opengeni/config@1.2.0
  - @opengeni/contracts@1.2.0
  - @opengeni/runtime@1.2.0
  - @opengeni/documents@1.2.0
  - @opengeni/events@1.2.0
  - @opengeni/storage@1.2.0
  - @opengeni/codex@1.2.0
  - @opengeni/observability@1.2.0
  - @opengeni/capabilities@1.2.0
  - @opengeni/network@1.2.0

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

- c600e3a: Use the full scoped model catalog for goal continuation and validate goal Resume before changing state. Preserve specific admission pause reasons and show the actionable rationale in the existing goal controls.
- 4cd01cd: Every organization is now session-tenancy activated (rolling migration 0611): private ("Only me") sessions, visibility changes, forks, and personal-resource grants no longer require a per-organization activation receipt, and the owner/admin Only-me setting defaults to enabled when an organization has never changed it (owners and admins can still turn it off). `OPENGENI_ORGANIZATION_TENANCY_CANONICAL_ACTIVATION_ENABLED` and `Settings.organizationTenancyCanonicalActivationEnabled` are retired (the variable is accepted and ignored with a warning), the runtime posture no longer has an activation startup interlock, and the `db:activate-session-tenancy` operator command is removed.
- Updated dependencies [5fd6c55]
- Updated dependencies [c600e3a]
- Updated dependencies [f895d19]
- Updated dependencies [411b3b5]
- Updated dependencies [208dec1]
- Updated dependencies [4cd01cd]
  - @opengeni/contracts@1.1.0
  - @opengeni/runtime@1.1.0
  - @opengeni/db@1.1.0
  - @opengeni/config@1.1.0
  - @opengeni/codex@1.1.0
  - @opengeni/documents@1.1.0
  - @opengeni/events@1.1.0
  - @opengeni/observability@1.1.0
  - @opengeni/storage@1.1.0
  - @opengeni/capabilities@1.1.0
  - @opengeni/network@1.1.0

## 1.0.2

### Patch Changes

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
- Updated dependencies [ee6b145]
- Updated dependencies [6fccfa0]
- Updated dependencies [4476ca7]
- Updated dependencies [f9e33b5]
- Updated dependencies [e16aa17]
- Updated dependencies [cbe4357]
- Updated dependencies [9925fe2]
  - @opengeni/db@1.0.1
  - @opengeni/runtime@1.0.1
  - @opengeni/contracts@1.0.1
  - @opengeni/observability@1.0.1
  - @opengeni/documents@1.0.1
  - @opengeni/events@1.0.1
  - @opengeni/codex@1.0.1
  - @opengeni/config@1.0.1
  - @opengeni/storage@1.0.1
  - @opengeni/capabilities@1.0.1
  - @opengeni/network@1.0.1

## 1.0.0

### Major Changes

- Reset package versioning: every published `@opengeni/*` package now releases together at one shared version, starting at 1.0.0. Install all `@opengeni` packages at the same version. Earlier versions are retired.

## 5.3.2

### Patch Changes

- Updated dependencies [6fee02a]
  - @opengeni/db@6.7.2
  - @opengeni/documents@0.8.44
  - @opengeni/events@0.4.42

## 5.3.1

### Patch Changes

- 627ff68: Preserve exact account choices and newer edits when updating schedules. Reusable schedules inherit their chat's current Variable Sets, and changing to fresh chats permits new creation settings. Keep scheduler synchronization ordered against edits and deletion, and expose frozen account state in the SDK.
  - @opengeni/runtime@4.8.1
  - @opengeni/db@6.7.1
  - @opengeni/documents@0.8.43
  - @opengeni/events@0.4.41

## 5.3.0

### Minor Changes

- 2f09c54: Add unified workspace/organization usage and visible-call readers over recorded
  facts without changing debit or access semantics.
  Distinguish deleted retained usage from private amounts and expose the prior
  cache denominator and historical telemetry coverage.
  Bound successful responses to a 60-second, authorization/visibility-fenced server
  cache and return an actionable friendly error for statement timeouts.

### Patch Changes

- aa41b15: Use hosted Atlassian MCP for Jira and Confluence agent access. Retire native API tools and Knowledge sync admission while preserving historical wire types, encrypted grants, imported Documents and cleanup paths. Existing native schedules no longer fetch provider content; pending authorization attempts settle without exchanging a native grant. Google Drive integration is unchanged.
- 8ce490f: Support multiple Claude subscription accounts with shared workspace, organization and owning-user account controls, verified browser sign-in profiles, usage windows, exact credential leases and quota-aware rotation. Preserve accepted work during capacity waits and recovery. Upgrade existing encrypted subscription credentials through the documented maintenance migration before starting matching runtime binaries.
- 1b482bf: Cut per-request CPU of the first-party MCP route. Within one request, the agent-attempt context, the route's session check, and a tool's entry check share identical caller-session and attempt reads (keyed by database handle and session RLS actor; re-checks after a handler's first await read fresh). Static tool inputs are built once per process, and each tool's described-input check runs once per process instead of converting every schema to JSON Schema on every request.
- a651f55: Complete the reviewed Gmail tool surface under the existing OAuth scopes: exact attachment and original message downloads, individual message search, draft updates/deletion, label lifecycle, atomic and batch organization, trash/restore, imports, history, optional operator-configured watches and settings reads. Bind draft sends and workspace-file attachment inputs to reviewed hashes, preserve MIME metadata and report bounded body projections explicitly.
- aa41b15: Connect personal Gmail accounts through Google's regular OAuth and Gmail API without depending on the hosted MCP preview. Require the configured Google Web client, the reviewed Gmail scopes, a fresh offline grant and successful mailbox verification before saving a connection. Failed reconnects preserve the previous account, and historical workspace-owned Gmail grants remain available for cleanup.
- 3395acc: Automatically reuse the existing send credential hook for approval/human-input responses, with atomic write-only MCP header updates and no integration changes.
- 18216d2: Add an unused private worker-host Modal proof transport with explicit deployment-root selection, separate HMAC domains, strict exact-body and acquisition correlation, and short transport expiry. It does not widen ordinary delegated access, issue custody grants, call providers or activate recovery.
- 2a47520: Reject blank or oversized scheduled-message edits and preserve exact text when moving a schedule. Resolve reusable schedules against their current chat settings and combined message attachments. Show inherited settings accurately and preserve unrelated model, tool, and eligible account choices in the schedule editor.
- 6cdc0aa: Agent configuration is always on. The `OPENGENI_AGENT_CONFIG_ADMISSION_ENABLED` and `OPENGENI_AGENT_CONFIG_DEFAULT_FOR_NEW_SESSIONS` settings are removed: `agent` is admitted on every surface, and a top-level session that omits it resolves to the workspace default or `{ capabilities: "all" }`. The client config still reports `agentConfig.enabled` and `defaultForNewSessions` (deprecated, always `true`).
- 0fba21e: Schedule messages in existing chats without duplicating execution settings. Default conversational scheduling to the calling chat, add lossless message edits and guarded retargeting, and preserve captured account authority. Improve destination controls, exact prompt retrieval and filtered history paging; remove obsolete deployment guidance.
- 8323e90: Run Slack account MCP tools through a reviewed Web API bridge while preserving OAuth, exact account authority, and tool approvals. Add scope-aware discovery and shared app/workspace request quotas for unlisted pilots. Preserve bot reaction and message tasks under throttled optional context, and remove unavailable generic Real-time Search.

  Migration 0597 requires stopped application processes and matching role provisioning before starting this release.

- Updated dependencies [a0f5728]
- Updated dependencies [aa41b15]
- Updated dependencies [981ba72]
- Updated dependencies [3be5798]
- Updated dependencies [af57cf9]
- Updated dependencies [6ca71f6]
- Updated dependencies [8ce490f]
- Updated dependencies [692a1f5]
- Updated dependencies [fe2aa8c]
- Updated dependencies [b710f5e]
- Updated dependencies [a651f55]
- Updated dependencies [e103581]
- Updated dependencies [e0d4bd4]
- Updated dependencies [c7c09fd]
- Updated dependencies [2f09c54]
- Updated dependencies [303ed6c]
- Updated dependencies [9ca494c]
- Updated dependencies [3cc26b5]
- Updated dependencies [3395acc]
- Updated dependencies [f38dac6]
- Updated dependencies [18216d2]
- Updated dependencies [5b809eb]
- Updated dependencies [81a5d9d]
- Updated dependencies [aa41b15]
- Updated dependencies [7705d65]
- Updated dependencies [746464c]
- Updated dependencies [ac20181]
- Updated dependencies [fa0a9ef]
- Updated dependencies [53b2c83]
- Updated dependencies [6fc73e3]
- Updated dependencies [6cdc0aa]
- Updated dependencies [b32b5f6]
- Updated dependencies [0fba21e]
- Updated dependencies [97d4f07]
- Updated dependencies [14e95e9]
- Updated dependencies [8323e90]
- Updated dependencies [8f8629d]
- Updated dependencies [f23caa9]
- Updated dependencies [44d5ee5]
  - @opengeni/db@6.7.0
  - @opengeni/contracts@5.8.0
  - @opengeni/config@3.4.0
  - @opengeni/runtime@4.8.0
  - @opengeni/network@0.3.2
  - @opengeni/observability@0.8.39
  - @opengeni/capabilities@0.3.7
  - @opengeni/documents@0.8.42
  - @opengeni/events@0.4.40
  - @opengeni/codex@0.2.33
  - @opengeni/storage@0.2.140

## 5.2.0

### Minor Changes

- 351cd79: Resolve session-page connector availability and defaults from one current registry read instead of loading it twice. Keep workspace and subject scopes unchanged.

  Reduce temporary query allocations and repeated session-path strings in the SDK without changing request values or legacy response handling.

### Patch Changes

- da4ba6f: Expose exact managed browser download discovery and workspace save through attempt-scoped tools and the typed Code Mode facade, retaining existing authority, integrity checks and operation identity.
- 56584f9: Expose additive, defaulted private-chat amount summaries and organization model payer totals. Organization and workspace totals include every usage ledger row, including another member's Only me chats and retained usage for missing or deleted sessions, without changing billing debits.

  Private-chat breakdowns disclose person-level amounts only, never unseen content, titles, session/root identities, or drilldown links; detail and sample lists remain actor-visible. Workspace breakdowns share provider/model filters and are empty for root/session scopes. Organization payer totals use all model facts independently of the capped model list, distinguishing OpenGeni credits, subscriptions, and own-key billing. New lists default to empty for older responses, truncation defaults to false, and unknown cost remains unknown.

  The released v1 cache percentages retain their numeric types and original computation. Nullable cache-contract changes are deferred to a separate follow-up; this release adds no cache deprecation, response-version selector, or breaking-change exception.

- 76ff363: Support workspace OpenAI and Azure OpenAI API keys with provider verification, isolated encrypted credentials, and externally billed model selection. Add the optional model verification flag to connection creation and preserve shell cancellation on macOS local sandboxes.
- d1bb05c: Default omitted latency mode to standard for fresh agent-created sessions while preserving model and reasoning inheritance. Explicit faster modes retain model validation, and creation replay and later messages preserve accepted settings.
- 946f6c3: Keep OAuth completion polling active when browser isolation detaches the provider window, and discover authentication for custom MCP connection setup from the live endpoint. Resolve tool-permission discovery for selectors with a single matching account, refusing ambiguous account choices.
- cbb3e36: A send that names a model no longer in the live catalog now returns its 422 with `details: { code: "model_unavailable", modelId }` (the status, code and message are unchanged). `@opengeni/react` maps it to plain composer copy, offers Edit message instead of a Retry that cannot succeed, and exports `COMPOSER_MODEL_UNAVAILABLE_MESSAGE` and `isModelUnavailableSubmissionError`.
- Updated dependencies [12ef019]
- Updated dependencies [45e1b4f]
- Updated dependencies [09289aa]
- Updated dependencies [521ae01]
- Updated dependencies [1ac93e3]
- Updated dependencies [da4ba6f]
- Updated dependencies [697263e]
- Updated dependencies [b052ad3]
- Updated dependencies [56584f9]
- Updated dependencies [31e3771]
- Updated dependencies [76ff363]
- Updated dependencies [d2fe11d]
- Updated dependencies [c60d38a]
- Updated dependencies [4a63d4f]
- Updated dependencies [7f70820]
- Updated dependencies [fb55322]
- Updated dependencies [7dc8eaf]
- Updated dependencies [82b6358]
- Updated dependencies [9b70b4a]
- Updated dependencies [f146f78]
- Updated dependencies [1f3e11a]
- Updated dependencies [91cc03e]
- Updated dependencies [3b7496e]
- Updated dependencies [c755ff4]
- Updated dependencies [e9b9730]
- Updated dependencies [1133a8e]
- Updated dependencies [351cd79]
- Updated dependencies [131eda2]
- Updated dependencies [cbb3e36]
- Updated dependencies [328eaaa]
- Updated dependencies [479ec20]
- Updated dependencies [351cd79]
- Updated dependencies [fcaf518]
- Updated dependencies [404854d]
- Updated dependencies [70af8bb]
- Updated dependencies [103faae]
- Updated dependencies [3a921bf]
  - @opengeni/contracts@5.7.0
  - @opengeni/db@6.6.0
  - @opengeni/runtime@4.7.0
  - @opengeni/config@3.3.0
  - @opengeni/capabilities@0.3.6
  - @opengeni/observability@0.8.38
  - @opengeni/codex@0.2.32
  - @opengeni/documents@0.8.41
  - @opengeni/events@0.4.39
  - @opengeni/storage@0.2.139

## 5.1.1

### Patch Changes

- Updated dependencies [3a688de]
- Updated dependencies [5e1175d]
  - @opengeni/runtime@4.6.0
  - @opengeni/db@6.5.0
  - @opengeni/documents@0.8.40
  - @opengeni/events@0.4.38

## 5.1.0

### Minor Changes

- e5b0123: Release the developer-setup API-key preset and SDK mirror with its credential ceiling preserved across sessions, delegated tools, automations and scheduled runs. Include the scheduled setup-policy identity migration and the bundled skills-only developer setup guide.

### Patch Changes

- 4762e1a: Collect product usage analytics server-side, independent of browser analytics consent.

  Record throttled, batched presence for managed browser sessions and publish `opengeni_active_users{window}` from control workers. Add the `user.active`, `credits.granted` (grant class) and `connection.revoked` (provider class) lifecycle facts, live `opengeni_sessions_created_total{surface,created_by_kind,root}` and `opengeni_user_messages_total{surface}` counters, and database-derived `opengeni_credit_grants_total{grant_class}` / `opengeni_credit_granted_micros_total{grant_class}` that include trigger-written trial grants.

  Add an idempotent operator backfill (`bun run db:backfill-lifecycle-facts`) for lifecycle facts captured before the first lifecycle consumer registered.

  Give the logical workspace capture its own `opengeni_workspace_capture_revision_duration_seconds` histogram so it no longer collides with the physical capture histogram's label set in one worker registry.

- Updated dependencies [e5b0123]
- Updated dependencies [e5b0123]
- Updated dependencies [4762e1a]
  - @opengeni/contracts@5.6.0
  - @opengeni/db@6.4.0
  - @opengeni/runtime@4.5.0
  - @opengeni/codex@0.2.31
  - @opengeni/config@3.2.1
  - @opengeni/documents@0.8.39
  - @opengeni/events@0.4.37
  - @opengeni/observability@0.8.37
  - @opengeni/storage@0.2.138

## 5.0.1

### Patch Changes

- 0bbe2e7: `installApiIntegration` accepts `autoApprovedTools`: selected write or destructive tools of a custom or curated API Integration (a curated definition may forbid specific operations) that run without per-call human approval, so scheduled and other unattended runs no longer wait forever on an approval. It needs `capabilities:manage`, passes organization integration policy again, and is declarative (omit it and every write tool asks again). Connector tool-permission and session approval-policy errors for API Integration ids now point to this setting.
- 45d1301: Share the complete default model and reasoning-effort fallback between client config and omitted-model session creation when the deployment default is stably blocked.

  Preserve older nonempty allowedModels parsers when no model is admitted by returning one explicit unavailable legacyModelFallback hint, while keeping models as the exact admitted set and leaving creation gates unchanged.

  Keep cookie-only managed browser bootstrap unscoped so account reconciliation can load before actor-fenced workspace reads.

- 45d1301: Resolve caller-scoped client model lists and fresh session creation through the same workspace selection rules, including credential readiness, policy, and connection model permissions. Hide unavailable subscription models from public bootstrap, support an explicit workspace selector in client config, and allow an empty selectable model list.
- 04640d1: Use live Codex account catalogs for browser and agent model choices and automatic new-session defaults. Require exact model support on every permitted serving account, refresh expired credentials, and preserve provider unsupported-model explanations through the OpenAI SDK error envelope.
- b45621d: Revalidate live editor source-session authority in the mutation commit transaction, and enforce source-bound socket lease expiry independently of stalled authorization. Publish the session-proxy JavaScript entry and negotiate artifact support without breaking conversation bootstrap against older APIs.
- b45621d: Fix embedded artifact viewing for external users by resolving fresh effective workspace grants, checking exact session associations on every request, and binding live editor tickets to their source session. Keep editor authority and reconnect reads current when clients or sessions change, and allow retrying temporary viewer configuration failures.

  Source-bound editor sockets renew a 15-second lease through the host proxy, rechecking product authorization; existing unbound console sockets are unchanged. Compact authenticated source tickets remain within the existing wire limit.

  Add server-only `@opengeni/sdk/session-proxy` helpers. Stream embedded Site HTML with backpressure and cancellation and enforce a 25 MiB actual-byte ceiling; oversized streams fail with `site_html_too_large`. Preserve the console's existing shared artifact components and list behavior.

  Allow PostgreSQL test fixtures to use an explicitly configured native server while preserving restricted-role and FORCE-RLS verification.

- c7bb6f1: Stop deterministic goal retries for terminal or unavailable-model sessions,
  preserve frozen connector authority through voice delegation and handoff, and
  request advertised OAuth offline access for generic native MCP connections.
  Distinguish MCP teardown warnings from connection failures in safe telemetry.

  Freeze initial-turn connector accounts against executable workspace defaults,
  matching follow-up admission while preserving explicit selections and exclusions.

  Validate scheduled generated sessions against the full accepted agent
  configuration and instruction alias during queued recovery.

- 0bbe2e7: `previewApiIntegration` and `installApiIntegration` accept an inline OpenAPI document: `source: { kind: "openapi_document", sourceKey, document, baseUrl? }` (JSON or YAML, at most 8 MiB). `sourceKey` is the stable installation identity, server URLs must be absolute (or `baseUrl` given), and the preview echoes only the document's SHA-256. Calls still follow the deployment network policy, so a product on a private or loopback address still needs a public tunnel unless the operator enables private targets.
- 665e849: Share execution's effective turn-tool selection with credential-provider MCP
  targeting and preparation so follow-up turns retain their per-turn headers,
  without widening tool selection or connection authority.
- 0bbe2e7: A top-level `createSession` now selects every server it attaches through `mcpServers`, whether `tools` is omitted or explicit (including `tools: []`). Previously an attached server that `tools` did not name was stored but never contacted, so the model reported that no tools were available. An explicit ref for the same id is kept unchanged, so `tools` is only needed to set `eager` or `optional`.
- 45d1301: Use the same stable model admission predicate for client config and direct session creation. Preserve creation during transient provider health or deployment credential-resolver uncertainty, while exposing optional per-model availability hints for degraded UI display.
- 0bbe2e7: `api_key` Connections now must store `{ headers: {...} }` or `{ placements: [...] }`; create and update reject any other shape (such as a bare `{ apiKey }`) with 422 instead of accepting it and failing every tool call later. The SDK types this as `ApiKeyConnectionCredential`. `previewApiIntegration` warns when the selected Connection does not place its credential where the API description declares.
- Updated dependencies [e01fc8e]
- Updated dependencies [a6ff780]
- Updated dependencies [0bbe2e7]
- Updated dependencies [55f1cdd]
- Updated dependencies [6a97313]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [c8830e0]
- Updated dependencies [04640d1]
- Updated dependencies [fd5fb34]
- Updated dependencies [0bbe2e7]
- Updated dependencies [b45621d]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [f874217]
- Updated dependencies [b45621d]
- Updated dependencies [45d1301]
- Updated dependencies [c7bb6f1]
- Updated dependencies [0bbe2e7]
- Updated dependencies [79f4635]
- Updated dependencies [46e3a8e]
- Updated dependencies [f26c4f5]
- Updated dependencies [3545ca3]
- Updated dependencies [665e849]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [45d1301]
- Updated dependencies [0bbe2e7]
- Updated dependencies [dd6795c]
- Updated dependencies [0bbe2e7]
- Updated dependencies [45d1301]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [5b48f00]
- Updated dependencies [0bbe2e7]
  - @opengeni/db@6.3.0
  - @opengeni/contracts@5.5.0
  - @opengeni/capabilities@0.3.5
  - @opengeni/runtime@4.4.0
  - @opengeni/codex@0.2.30
  - @opengeni/config@3.2.0
  - @opengeni/documents@0.8.38
  - @opengeni/events@0.4.36
  - @opengeni/observability@0.8.36
  - @opengeni/storage@0.2.137

## 5.0.0

### Major Changes

- 14990d0: A task started from Slack now starts from what the workspace offers every new session instead of the person's last website composer selection. Connectors follow the workspace default connector policy (including the person's own personal connections when that policy includes connected servers, still executable only through the frozen delegation snapshot), OpenGeni tools follow the workspace default selection, and the Sandbox Environment and its Variable Sets follow the workspace default. Only an explicitly chosen model carries over. Mentions, commands, DMs and shortcuts now always add the read-only Slack context tools, including when the workspace has its own default OpenGeni tool selection; reactions still do not.

  Repositories are the person's own recently used repositories in that workspace: those on the top-level sessions they started there in the last 30 days, most recent first, at most five, and only through their current entry in the workspace GitHub App catalog (same catalog and `github:use` permission as the website picker), on the default branch. Archived and empty repositories are skipped. A person with no recent repositories gets none; GitHub is asked only when there is something to look up, and an outage starts the task without repositories. These repositories are attached best effort.

  Repository resources gain an optional `optional: true` flag (contracts and SDK). A failed clone of such a repository logs a warning, is reported as `skippedOptionalRepositories` on the `repository-clone` operation event, and no longer fails sandbox setup; a repository without the flag keeps the strict behavior. `GitHubRepository` gains optional `archived` and `sizeKb`, filled from GitHub when reported.

  The Slack acknowledgement adds one line naming what the task started with, for example `Using connectors: Gmail, Linear; repos: opengeni.` It names only connectors the first accepted turn can reach, so a personal-only connector the person never connected is not claimed. The line is frozen on the interaction when its session binds (rolling migration 0529 adds the nullable `slack_interactions.session_defaults_line`), so a repaired acknowledgement re-renders identical bytes. A Slack message or a reacted-to message that links a workspace or session on a different deployment under the same parent domain (for example staging versus production) now carries a model-context note, so the agent says the link is for the other deployment instead of reporting the session as not found.

  Breaking: `@opengeni/core` removes `getActorNewSessionDefaults`. Use `getActorNewSessionModelChoice`, which returns only an explicitly chosen model policy. `@opengeni/db` adds `SlackInteraction.sessionDefaultsLine`, an optional `sessionDefaultsLine` input to `bindSlackInteractionSession` (written only by the bind that wins), `listRecentSessionRepositoryResources`, and `getSessionFirstTurnConnectionAuthority`.

### Minor Changes

- 3f9c757: An organization service key can change an existing external member's
  permissions in one shared workspace without removing and re-adding them:
  `PATCH /v1/organizations/:organizationId/workspaces/:workspaceId/external-members/:membershipId`
  (`updateExternalWorkspaceMember` in the SDK) with `{ operationId, permissions }`.
  It is keyed and idempotent like a grant, capped by the key's permissions, and
  never cancels or tears down work. Narrowing also advances the member's
  organization authorization revision so frozen authority re-checks on next use.
  Rolling migration 0540 adds the `update` action to the external membership
  operation ledger.
- f986809: Scheduled tasks can post to one Slack channel as the OpenGeni workspace bot. A person chooses the channel in the schedule editor ("Post to Slack" under Advanced), stored as `agentConfig.slackBotChannelId` next to `slackBotConnectionId`. Choosing or changing it needs a signed-in person with `connections:write`, and the bot must be a member of an active channel that is not shared with another organization. Agents, services and API keys cannot set or change it. `listScheduledTaskSlackChannels` in the SDK lists the eligible channels.

  Runs of such a task get two tools, `slack_bot_prepare_message` and `slack_bot_send_prepared_message`, which take no channel. Prepare saves the exact text; send posts it to the task's channel with the saved server-owned id as the Slack post operation id, so a retried send never posts twice. Both re-read the task at every call, so clearing or changing the channel takes effect immediately and never redirects an already prepared message. Rolling migration 0530 adds the private prepared-message table and its two capabilities.

- 1ea4c69: Show when a scheduled task's frozen access is out of date, let its owner refresh it, and tell the owner when a run could not use a connector.

  For the task owner (or, for a task without an owner, people who manage schedules), scheduled task reads include a read-only `policyDrift`: workspace default connectors the task lacks, connectors the workspace no longer sets up, default OpenGeni tools missing from an agent-created task's frozen creator policy, connectors whose chosen account can no longer be used, and connectors with no account although one is now available. `POST /v1/workspaces/:workspaceId/scheduled-tasks/:taskId/refresh-access` (SDK `refreshScheduledTaskAccess`) re-freezes exactly that with the calling person's current authority through the ordinary owner update path. Only a signed-in person may call it; API keys, services, delegated bearers and agents cannot, a changed task returns 409, and a refreshed creator policy keeps a frozen permission only while that person holds it, adds only the permissions its newly added tools need (within the default worker set and that person's grant), and never changes the creator session policy.

  Scheduled runs whose own turn recorded `tool.auth_needed` carry `accessFailures`, and `GET .../scheduled-tasks/attention` (SDK `listScheduledTaskAccessAttention`) lists schedules whose latest run failed that way until a later run succeeds. It also lists schedules the scheduler refuses before creating a run because a chosen connector account can no longer be used (`unavailableAccounts`, with a null `runId` and `firedAt`), checked at read time with the same account plan as the drift; each item carries the task's `executionDigest`. The web console shows a dot on the Schedules navigation item, a badge on the schedule's row, a notice on the schedule's page with a one-click refresh, and the failure on each run row.

  The refresh accepts an optional `leaveOut` naming default connectors and OpenGeni tools to keep off the schedule; it only narrows what the refresh adds. The schedule page's "Keep without these" hides those defaults in that browser for the reviewed task head and passes them as `leaveOut` when the owner refreshes.

  `@opengeni/contracts` exports `ScheduledTaskPolicyDrift`, `ScheduledTaskAccessConnector`, `ScheduledTaskRunAccessFailure`, `ScheduledTaskAccessAttention`, `ListScheduledTaskAccessAttentionResponse`, and `RefreshScheduledTaskAccessRequest`; `ToolAuthNeededReason` is unchanged but now declared earlier in the module. `@opengeni/db` adds `listScheduledTaskCreatorPolicies`, `listScheduledTaskRunAuthNeededEvents`, `listScheduledTaskAccessAttentionEvents`, `listActiveScheduledTasksWithConnectionAccounts`, and `ScheduledTaskHeadChangedError`, and `updateScheduledTask` accepts `expectedExecutionDigest` and `creatorFirstPartyPolicy`.

- 30414a0: Add the first-party `session_set_model` MCP tool for changing an existing session's future model and reasoning defaults without waking it or rewriting accepted work. Preserve ordinary target authorization and exact-attempt fencing, provide stable idempotent receipts across reconnects, and report canonical model, reasoning and latency settings in full session readback. Share effective defaults across prompt admission, goal continuation, compaction and scheduled snapshots so older queued or resumed turns cannot undo an explicit choice. Deploy API and workers from a matched source cohort before using the new operation.
- d1f4724: Every accepted turn now records the product surface its request entered through: `web`, `slack`, `api_key`, `embedded`, `scheduled`, `agent`, `voice`, `site`, `automation`, `mcp`, or `system`. Slack, realtime voice, automations and maintenance name their surface; other requests derive it once from the verified access path (a managed or local browser session is `web`, an API or configured key is `api_key`, signed delegation or an external actor is `embedded`, workspace MCP OAuth is `mcp`, an agent attempt is `agent`, and a validated Site origin is `site`, including follow-up Send and Steer from the Site bridge). A scheduled occurrence records `scheduled` and another agent's message records `agent`, so scheduled runs no longer look like generic system work; other machine turns inherit the session's latest surface. `origin` is unchanged. Embedding hosts that call core directly can pass `surface` to `createSessionForRequest` and `acceptSessionUserMessage`.

  The durable host export carries `surface` and `modelProvider` (the provider family from the turn's execution policy, with operator-configured providers reported as `registry`) on session events and usage facts, and `toolFamily` on `agent.toolCall.created` (a first-party tool name, `integration:<reviewed domain>`, or `custom`). The worker stamps `toolFamily` on the tool-call event payload. All values come from fixed lists and carry no content. Rolling migration 0533 adds the immutable, checked `session_turns.surface` column, the three export columns, and the `host_export_claim_analytics_sidecars` companion, which inherits the claim function's exporter grants. Published export function signatures are unchanged.

### Patch Changes

- d480872: Agent links to OpenGeni objects now work inside an embedding product. `artifact:` files download by default from `SessionConversation`; sandbox-path downloads require explicit proxy `sandboxFiles: true` and use bounded, no-symlink reads within the session working directory. Editable artifacts and Sites route through a new `resolveLink` prop (`MessageTimeline`, `SessionConversation`, `Markdown`, `OpenGeniLinkProvider`) instead of rendering console paths that 404 on the host origin. Invalid reserved references render unavailable. `parseOpenGeniLink` in `@opengeni/sdk` classifies the same hrefs for non-React clients and preserves validated console return hints. Editable-artifact export uses configured exporter capabilities and preflights the exact format and options before creating a snapshot or pinning a version. Stock deployments serve spreadsheet XLSX; the artifact Skills stop promising unsupported PDF/DOCX/PPTX exports.
- b591ea1: Support native Claude Messages with separate encrypted Anthropic API-key and Claude subscription setup-token connections, workspace access policies, streaming tools and thinking, prompt caching and usage accounting. Add connection UI and payment-source labels. Migration 0544 expands organization connection kinds and lifecycle validation.

  Pin the Claude subscription client identity headers, persist account/device metadata with encrypted credentials, and add request-scoped attribution. Existing token-only connections require replacement with identity metadata. The captured billing checksum remains unverified and is not replayed.

  Preserve Claude session identity across worker turns and recovery while keeping prompt lineage scoped to each run.

  Admit organization Claude models through session creation and lock their correct connection kind. Preserve Claude provider labels in the client catalog. Project initial system/developer instructions into Anthropic’s top-level system field so full agent sessions with skill instructions execute successfully.

  Polish Claude setup with local settings import, full-page token renewal, named model choices, provider marks, accurate subscription payment labels, and workspace discovery of organization-owned connections.

  Support workspace-owned Claude credentials, model generations, access controls and setup/account screens alongside organization connections. Migration 0545 expands workspace custom-model provider kinds. Gate Claude subscriptions behind OPENGENI_CLAUDE_SUBSCRIPTION_ENABLED (default off), leaving Anthropic API keys and other providers unchanged.

- 3f9c757: Another member's private session is now indistinguishable from a missing one
  on every session route. Request-facing session authorization refuses a target
  the caller cannot see (including one that does not exist) as `404` before the
  route runs, instead of letting routes such as `GET .../queue`,
  `GET|PUT .../composer-draft`, `POST .../events` and `POST .../control` fail
  with a retryable `500` on the absent row. A missing session is now refused
  before request-body validation.
- 2088678: Support an optional exact email allowlist for native human account admission.
- 57f030c: Retain failed scheduled occurrences when connection-account selection blocks
  dispatch. Run history includes structured connector/account identifiers and
  safe eligibility reasons without credential values or raw error messages.
  Replaying an occurrence retains its original outcome without admitting work.
- 3f9c757: Scheduled tasks created by an organization or workspace API key (or the
  configured key) are now ownerless service schedules and run. Previously the
  key subject became the schedule's immutable owner, and every occurrence failed
  invisibly in the scheduler. An occurrence refused because its frozen authority
  cannot be proven is now recorded as a failed run with error
  `scheduled_authority_unavailable` instead of being retried to exhaustion with
  no run.
- 3f9c757: A scheduled run whose turn waits for a tool approval or a structured question
  is now visible: `ScheduledTaskRun.awaitingHuman` (`{ since, expiresAt }`) on run
  listings and `awaitingHuman` on the scheduled-task attention list, instead of the
  run looking merely "dispatched". The new optional
  `agentConfig.approvalTimeoutSeconds` (60 s to 30 days; default none) lets the
  scheduler reject the pending approval (or skip the question) as a labelled
  system decision once nobody answered in time, driven by a durable workflow
  timer.
- 11151c6: Support a lossless scheduled-task model and reasoning patch through MCP, HTTP and the SDK. Preserve unrelated stored configuration and existing-session settings, keep normal authority validation, and reject concurrent execution-config changes instead of overwriting them.
- 95c700a: Saving a session's connector selection no longer fails with `422 first-party MCP tool is disabled by deployment policy` when the session's stored tool catalog still names a first-party tool the deployment has since disallowed. The update now drops those tools, matching what the runtime already does, instead of blocking unrelated connector toggles.
- c823664: New scheduled tasks and new web sessions now pick up the workspace default Sandbox Environment and the default Variable Sets it carries. A scheduled task that omits `rigId` stores the workspace default at creation, the way session create resolves it (an existing-session task keeps its target session's environment, a Connected Machine task stores none, and `null` still opts out); a later change to the workspace default does not move an existing task. Binding an environment to a task's generated sessions, whether by default, by an explicit `rigId` on create or edit, or by switching an existing-session task to generated sessions, now requires permission to attach that environment's default Variable Sets, as session create already did. In a workspace with a default, a Sandbox Environment picked in the composer applies to that session only and is no longer carried into the next new-session form, so later sessions return to the workspace default.
- Updated dependencies [3dc46a8]
- Updated dependencies [01f50bf]
- Updated dependencies [3f9c757]
- Updated dependencies [378327b]
- Updated dependencies [872391f]
- Updated dependencies [aad6598]
- Updated dependencies [6146167]
- Updated dependencies [8d2bcdf]
- Updated dependencies [8019cac]
- Updated dependencies [e14db2a]
- Updated dependencies [e917ce3]
- Updated dependencies [a5e93ba]
- Updated dependencies [cb25b14]
- Updated dependencies [d480872]
- Updated dependencies [3f9c757]
- Updated dependencies [056997b]
- Updated dependencies [c4d0d1a]
- Updated dependencies [3b58ff8]
- Updated dependencies [a6644b6]
- Updated dependencies [a6644b6]
- Updated dependencies [9732749]
- Updated dependencies [6f28afd]
- Updated dependencies [32598eb]
- Updated dependencies [a6854a7]
- Updated dependencies [b591ea1]
- Updated dependencies [5ab0b13]
- Updated dependencies [a1b6b8e]
- Updated dependencies [a82657f]
- Updated dependencies [cabfc5e]
- Updated dependencies [f68b176]
- Updated dependencies [8669490]
- Updated dependencies [126a395]
- Updated dependencies [359382e]
- Updated dependencies [2088678]
- Updated dependencies [8d19289]
- Updated dependencies [7a08660]
- Updated dependencies [57f030c]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [3f9c757]
- Updated dependencies [f986809]
- Updated dependencies [1ea4c69]
- Updated dependencies [11151c6]
- Updated dependencies [1ffeb7c]
- Updated dependencies [30414a0]
- Updated dependencies [740bebd]
- Updated dependencies [514f8ea]
- Updated dependencies [b28d5fa]
- Updated dependencies [b37af05]
- Updated dependencies [e193b13]
- Updated dependencies [14990d0]
- Updated dependencies [22e8ebf]
- Updated dependencies [b99fd06]
- Updated dependencies [bcd9988]
- Updated dependencies [b5a77df]
- Updated dependencies [d1f4724]
- Updated dependencies [6f4be14]
- Updated dependencies [c823664]
  - @opengeni/runtime@4.3.0
  - @opengeni/contracts@5.4.0
  - @opengeni/events@0.4.35
  - @opengeni/db@6.2.0
  - @opengeni/config@3.1.1
  - @opengeni/codex@0.2.29
  - @opengeni/storage@0.2.136
  - @opengeni/observability@0.8.35
  - @opengeni/documents@0.8.37

## 4.0.5

### Patch Changes

- 3aab8f9: Allow a single MCP provider to use the existing aggregate tool-count allowance instead of dropping otherwise bounded catalogs above 1,000 tools. Align permissions discovery and explicit tool selections with the same allowance. Preserve definition, response, per-provider and aggregate byte limits and shared count accounting.
- Updated dependencies [74e0dfb]
- Updated dependencies [1fa1216]
- Updated dependencies [1842911]
- Updated dependencies [d83d5d0]
- Updated dependencies [9d0c1bb]
- Updated dependencies [585f2c1]
- Updated dependencies [ec707de]
- Updated dependencies [a63a029]
- Updated dependencies [b9482ea]
- Updated dependencies [4124c7c]
- Updated dependencies [82fa577]
- Updated dependencies [3aab8f9]
- Updated dependencies [2563950]
  - @opengeni/config@3.1.0
  - @opengeni/runtime@4.2.0
  - @opengeni/contracts@5.3.0
  - @opengeni/db@6.1.1
  - @opengeni/observability@0.8.34
  - @opengeni/documents@0.8.36
  - @opengeni/storage@0.2.135
  - @opengeni/codex@0.2.28
  - @opengeni/events@0.4.34

## 4.0.4

### Patch Changes

- 6eb431b: Allow authenticated hosts to replace an existing session MCP attachment with an accessible native connection through the standalone credential rotation API. An optional explicit replacement URL must match the native account's stored destination while the old URL remains a compare-and-set precondition. Preserve resource restrictions, version fencing, quiescence and idempotent receipts without replacing session history or accepted-attempt identity.
- a307c83: Remove inherited account selections for integrations removed from a scheduled task. Retained integrations keep their exact accounts, and explicitly supplied selections still undergo normal validation.
- f2ee81e: Count the one-time verified-signup trial grant as OpenGeni credits when resolving the default model for new work. Any positive credit balance now selects the configured credits default (after a saved workspace default or a connected subscription), and a balance at or below zero falls back to the deployment default.
- Updated dependencies [f3d178b]
- Updated dependencies [084616e]
- Updated dependencies [9cdeef1]
- Updated dependencies [b6d65a1]
- Updated dependencies [1a427e0]
- Updated dependencies [d582db0]
- Updated dependencies [cbb7aa4]
- Updated dependencies [6fd328b]
- Updated dependencies [9b9c6df]
- Updated dependencies [6eb431b]
- Updated dependencies [f11a3e3]
- Updated dependencies [48a8774]
- Updated dependencies [51aa35e]
- Updated dependencies [e422b62]
- Updated dependencies [fa12bd4]
- Updated dependencies [36e1764]
- Updated dependencies [f2ee81e]
- Updated dependencies [f48191e]
- Updated dependencies [c1756ef]
- Updated dependencies [bd365b7]
  - @opengeni/runtime@4.1.0
  - @opengeni/contracts@5.2.0
  - @opengeni/config@3.0.0
  - @opengeni/db@6.1.0
  - @opengeni/storage@0.2.134
  - @opengeni/events@0.4.33
  - @opengeni/observability@0.8.33
  - @opengeni/codex@0.2.27
  - @opengeni/documents@0.8.35

## 4.0.3

### Patch Changes

- Updated dependencies [6de2d5d]
- Updated dependencies [f4192b2]
  - @opengeni/runtime@4.0.3
  - @opengeni/db@6.0.3
  - @opengeni/documents@0.8.34
  - @opengeni/events@0.4.32

## 4.0.2

### Patch Changes

- 8ae84ec: Preserve Fiken's connection-derived catalog status so session OAuth completion
  can attach its tools. Distinguish connected integrations awaiting human tool
  selection from connections needing reconnection, and report readiness only for
  Fiken tools available in the current attempt.
- Updated dependencies [31cf6ac]
- Updated dependencies [c41aecd]
- Updated dependencies [23f4717]
- Updated dependencies [d0b5efd]
- Updated dependencies [c41aecd]
- Updated dependencies [e65a4ac]
- Updated dependencies [7217a79]
- Updated dependencies [22b2dd5]
  - @opengeni/config@2.1.1
  - @opengeni/contracts@5.1.1
  - @opengeni/codex@0.2.26
  - @opengeni/runtime@4.0.2
  - @opengeni/db@6.0.2
  - @opengeni/documents@0.8.33
  - @opengeni/storage@0.2.133
  - @opengeni/events@0.4.31
  - @opengeni/observability@0.8.32

## 4.0.1

### Patch Changes

- f60ca2b: Raise Skill folder limits eightfold to 1,024 files, 2 MiB per file, and 8 MiB total, while retaining bounded reads and existing validation.
- a11d810: Allow Codex catalog entries to retire from new selection while retaining exact already-accepted execution under unchanged live authorization checks.
- b1ad0c6: Start Slack tasks with the initiating user's saved website repositories, variable sets, compute and tool selections in the destination workspace. Preserve draft content, explicit empty tools, and ordinary resource authorization.
- 5fbb333: Freeze follow-up connector accounts against a workspace-default session's effective tool list. A session that tracks workspace defaults stores only its creation-time snapshot, so account selections for a connector enabled later were rejected as unmatched and its personal delegation was never frozen.
- Updated dependencies [701ea95]
- Updated dependencies [e9c4379]
- Updated dependencies [a642885]
- Updated dependencies [793a6c9]
- Updated dependencies [d92af11]
- Updated dependencies [f60ca2b]
- Updated dependencies [56ddcfb]
- Updated dependencies [a11d810]
- Updated dependencies [86c710a]
- Updated dependencies [38b9857]
- Updated dependencies [ab3adb3]
- Updated dependencies [2f8bc58]
- Updated dependencies [a11d810]
- Updated dependencies [90e089a]
- Updated dependencies [a184108]
- Updated dependencies [b1ad0c6]
- Updated dependencies [a463199]
  - @opengeni/runtime@4.0.1
  - @opengeni/codex@0.2.25
  - @opengeni/config@2.1.0
  - @opengeni/db@6.0.1
  - @opengeni/contracts@5.1.0
  - @opengeni/documents@0.8.32
  - @opengeni/storage@0.2.132
  - @opengeni/events@0.4.30
  - @opengeni/observability@0.8.31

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

- c64a94f: Support simultaneous authorized personal and workspace MCP account attachments with immutable account-qualified routing, sender isolation, and scheduled execution binding. Move attachment controls inside Connectors with readable ownership labels; keep account setup on the Capabilities page.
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

- 7e2436a: Keep ordinary chat attachments out of Knowledge unless selected as useful evidence or a reusable reference. Distinguish supporting evidence from discoverable references, preserve exact originals and revisions, and add read-only collection and duplicate discovery before saving. Includes maintenance migration 0469; old runtimes must be drained before activation.

### Patch Changes

- b1adc9f: Recover missing OAuth metadata for existing custom native connections. Resolve connector readiness through accepted account routes, and distinguish unavailable execution tools from a missing account selection instead of requesting unnecessary reconnection.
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
- 348e54d: Use Sandbox Environment terminology in user-facing controls, errors, tool descriptions, and runtime guidance. Existing rig routes, tool names, IDs, permissions, and stored definitions remain unchanged.
- aa09567: Preserve explicit host MCP delegation selections through durable composer Send and Steer admission, including exact retries after an uncertain response. Keep existing owner, generation, visibility, revocation and replay checks; omitted selections do not inherit authority.
- 3fa175e: Provide bundled OpenGeni product help with official documentation links,
  integration and billing boundaries, and dependency recovery guidance. Hosts can
  exclude it with the existing bundledSkillIds selection, including an empty list
  for embedded agents. Update the canonical integration guide.
- 9d9b94b: Keep the published dependency closure aligned with the updated plugin removal
  contracts. The SDK exposes named removal outcomes and optional preview-token
  confirmation alongside the existing installation-version check.
- d9190f7: Use an existing target session's persisted MCP configuration when admitting scheduled host-tool authority. Preserve exact destination matching and accepted-attempt delegation checks without inheriting authority from ordinary inline credentials.
- f90d628: Add durable native supervision for supported stock Modal non-PTY commands. Retain
  the idle invocation before provider dispatch and user-code release, verify native
  capability on the exact warm instance, persist descendant-quiescence proof
  before supervisor acknowledgment, and fence canonical settlement on provider exit
  plus captured output. Deadline cancellation keeps a monotonic stdin fence without
  cancelling ordinarily adopted background commands. Unsupported and legacy paths
  remain explicit and cannot manufacture supervision proof.
- d3672c0: Measure workspace capture gate waits on every routed sandbox operation, including
  mid-turn and API-direct operations, without changing provider-call accounting or
  admission guarantees. Record physical warm capture and publication duration at
  actual settlement, including captures that outlive the initiating caller.
- f7c9169: Support verified-email Google and GitHub sign-in linking and personal sign-in
  method management. Preserve canonical user ownership and email-verification
  checks, require recent authentication for sensitive changes, prevent removal of
  the last usable method, and respect explicit provider disconnection until a
  verified reconnect. Surface actionable callback feedback and security
  notification outcomes without granting integration access.
- 0ea365c: Route user-facing reports, including secondary audit outputs, to native document
  Artifacts before authoring. Persist explicit report requirements and require
  server-verified current-head inspection evidence at goal completion, preserving
  ordinary chat, internal worker findings, code navigation and explicitly requested
  local-file workflows. Keep unavailable or failed report delivery incomplete
  instead of silently substituting sandbox links.
- Updated dependencies [a6d3e4a]
- Updated dependencies [4ddab4a]
- Updated dependencies [6d0a4de]
- Updated dependencies [59bad3f]
- Updated dependencies [c64a94f]
- Updated dependencies [c387603]
- Updated dependencies [1c924ed]
- Updated dependencies [c31a951]
- Updated dependencies [f90d628]
- Updated dependencies [348e54d]
- Updated dependencies [c6f98cc]
- Updated dependencies [aa09567]
- Updated dependencies [d1ab270]
- Updated dependencies [f90d628]
- Updated dependencies [c3f1705]
- Updated dependencies [9de8e51]
- Updated dependencies [0bf014d]
- Updated dependencies [c702159]
- Updated dependencies [a74ea02]
- Updated dependencies [3977932]
- Updated dependencies [f90d628]
- Updated dependencies [9a7931c]
- Updated dependencies [c8bb974]
- Updated dependencies [406a62e]
- Updated dependencies [3fa175e]
- Updated dependencies [332a02d]
- Updated dependencies [132b945]
- Updated dependencies [779b16b]
- Updated dependencies [9d5bb1c]
- Updated dependencies [1cb688d]
- Updated dependencies [9d9b94b]
- Updated dependencies [0a41330]
- Updated dependencies [621201d]
- Updated dependencies [e261b39]
- Updated dependencies [f90d628]
- Updated dependencies [a6251eb]
- Updated dependencies [ac006ef]
- Updated dependencies [1bfb6a4]
- Updated dependencies [6f82814]
- Updated dependencies [f90d628]
- Updated dependencies [d3672c0]
- Updated dependencies [d84b1a3]
- Updated dependencies [7e2436a]
- Updated dependencies [0bf014d]
- Updated dependencies [6ed7dfb]
- Updated dependencies [b0a5a54]
- Updated dependencies [e261718]
- Updated dependencies [bfc92c2]
- Updated dependencies [1d6e49a]
- Updated dependencies [bd6319b]
- Updated dependencies [23d4542]
- Updated dependencies [f90d628]
- Updated dependencies [c2b66d5]
- Updated dependencies [9d9b94b]
- Updated dependencies [c66ba31]
- Updated dependencies [f7c9169]
- Updated dependencies [0ea365c]
- Updated dependencies [a74ea02]
- Updated dependencies [b384b43]
  - @opengeni/runtime@4.0.0
  - @opengeni/db@6.0.0
  - @opengeni/contracts@5.0.0
  - @opengeni/codex@0.2.24
  - @opengeni/observability@0.8.30
  - @opengeni/config@2.0.0
  - @opengeni/documents@0.8.31
  - @opengeni/events@0.4.29
  - @opengeni/storage@0.2.131

## 3.0.1

### Patch Changes

- de5569f: Allow native full organization API keys to administer host MCP resolver registrations. Align request authorization, live-key revalidation, and the database write trigger with the public key contract without granting human organization-admin permissions. Read-only, workspace-scoped, delegated, external-user, expired, and revoked credentials remain denied.
- Updated dependencies [084e56b]
- Updated dependencies [de5569f]
- Updated dependencies [7746251]
- Updated dependencies [37f16c2]
- Updated dependencies [85cafd0]
  - @opengeni/capabilities@0.3.4
  - @opengeni/db@5.0.1
  - @opengeni/contracts@4.1.0
  - @opengeni/runtime@3.0.1
  - @opengeni/documents@0.8.30
  - @opengeni/events@0.4.28
  - @opengeni/config@1.2.2
  - @opengeni/observability@0.8.29
  - @opengeni/storage@0.2.130

## 3.0.0

### Major Changes

- efeaa9c: Replace autonomous Memory and reviewed Knowledge authoring with structured Knowledge entries, exact revisions, evidence, groups and nonblocking review. Add centralized Agent learning defaults with chat and scheduled-task overrides, private original-file ownership, canonical source preparation and rebuildable retrieval. Retire legacy Memory/learning mutation APIs and SDK methods; migration 0461 requires a drained maintenance cutover and the matching runtime. See docs/knowledge.md and docs/deployment.md.

### Minor Changes

- ad9dc2f: Add a non-provisioning external identity lookup and opt-in, operation-keyed service workspace onboarding. Cancellation-bearing revocation reuses native membership teardown and the organization-workspace receipt ledger to fence a delayed grant, including when no membership exists yet. Legacy unkeyed onboarding remains unchanged and cannot be fenced retroactively.
- da4a85f: Add native organization-admin MCP credential resolver registration by stable workspace externalSource. Support encrypted, idempotent generation-checked endpoint/secret rotation and revocation with fail-closed namespace routing and live physical-use fencing. Existing accepted participant, schedule and child authority remains unchanged. Migration 0463 requires maintenance and matching API/worker binaries.

### Patch Changes

- 50ac837: Add explicit accepted-turn host binding selection for shared conversations. Capture each participant's exact owner delegation without changing the configured destination or borrowing creator credentials, preserve fixed bindings and scheduled/child live authority checks, and apply session-local server configuration to follow-up selection. Document the supported empty-session then first-text admission flow.
- Updated dependencies [50ac837]
- Updated dependencies [ad9dc2f]
- Updated dependencies [750060c]
- Updated dependencies [71fd840]
- Updated dependencies [da4a85f]
- Updated dependencies [123cf57]
- Updated dependencies [efeaa9c]
  - @opengeni/contracts@4.0.0
  - @opengeni/config@1.2.1
  - @opengeni/db@5.0.0
  - @opengeni/runtime@3.0.0
  - @opengeni/codex@0.2.23
  - @opengeni/documents@0.8.29
  - @opengeni/events@0.4.27
  - @opengeni/observability@0.8.28
  - @opengeni/storage@0.2.129

## 2.10.0

### Minor Changes

- 935af4e: Add an authorized standalone session inline MCP credential rotation operation with durable idempotent receipts, exact destination and credential-version fencing, and atomic quiescence checks. Expose the operation through HTTP and the SDK without sending messages, scheduling work, retrying external mutations, or widening connection or attempt authority. Keep existing message-bound credential updates unchanged.

### Patch Changes

- Updated dependencies [4e2b59d]
- Updated dependencies [4661bbd]
- Updated dependencies [8a60104]
- Updated dependencies [a1bb8db]
- Updated dependencies [4e2b59d]
- Updated dependencies [e41027c]
- Updated dependencies [1598498]
- Updated dependencies [488a69b]
- Updated dependencies [935af4e]
- Updated dependencies [22a9e4d]
- Updated dependencies [d08dbb6]
  - @opengeni/db@4.4.0
  - @opengeni/runtime@2.6.0
  - @opengeni/contracts@3.1.0
  - @opengeni/config@1.2.0
  - @opengeni/documents@0.8.28
  - @opengeni/events@0.4.26
  - @opengeni/observability@0.8.27
  - @opengeni/storage@0.2.128

## 2.9.4

### Patch Changes

- Updated dependencies [e1a50ba]
  - @opengeni/runtime@2.5.3
  - @opengeni/storage@0.2.127
  - @opengeni/contracts@3.0.2
  - @opengeni/db@4.3.3
  - @opengeni/documents@0.8.27
  - @opengeni/config@1.1.2
  - @opengeni/events@0.4.25
  - @opengeni/observability@0.8.26

## 2.9.3

### Patch Changes

- Updated dependencies [a9cc903]
  - @opengeni/db@4.3.2
  - @opengeni/documents@0.8.26
  - @opengeni/events@0.4.24

## 2.9.2

### Patch Changes

- Updated dependencies [6a60a58]
  - @opengeni/db@4.3.1
  - @opengeni/runtime@2.5.2
  - @opengeni/contracts@3.0.1
  - @opengeni/documents@0.8.25
  - @opengeni/events@0.4.23
  - @opengeni/config@1.1.1
  - @opengeni/observability@0.8.25
  - @opengeni/storage@0.2.126

## 2.9.1

### Patch Changes

- Updated dependencies [be17b8e]
  - @opengeni/runtime@2.5.1

## 2.9.0

### Minor Changes

- cffd21b: Use authenticated canonical users instead of session end-user labels. Session
  creation rejects caller-supplied identity scope; list filters use scopeSubjectId.
  Chat user mode uses asUser and explicit workspace membership, while collaborators
  address the same session ID. Reopen legacy user-namespaced chats by session ID.

  Retire active session Memory in favor of task notes. Historical session Memory
  remains stored and old selectors hydrate as off, never workspace. User Memory
  uses the verified active-turn user. Preserve frozen scheduled agent-reach policy.
  Migration 0457 requires the documented maintenance cutover and matching writers.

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
  - @opengeni/db@4.3.0
  - @opengeni/config@1.1.0
  - @opengeni/runtime@2.5.0
  - @opengeni/documents@0.8.24
  - @opengeni/events@0.4.22
  - @opengeni/observability@0.8.24
  - @opengeni/storage@0.2.125

## 2.8.5

### Patch Changes

- Updated dependencies [5b17932]
  - @opengeni/runtime@2.4.5

## 2.8.4

### Patch Changes

- Updated dependencies [5249b0d]
  - @opengeni/runtime@2.4.4

## 2.8.3

### Patch Changes

- Updated dependencies [1b0f4f2]
- Updated dependencies [87fbd92]
- Updated dependencies [8a55774]
- Updated dependencies [5835c27]
- Updated dependencies [eb21b93]
  - @opengeni/contracts@2.15.2
  - @opengeni/db@4.2.2
  - @opengeni/events@0.4.21
  - @opengeni/runtime@2.4.3
  - @opengeni/config@1.0.4
  - @opengeni/documents@0.8.23
  - @opengeni/observability@0.8.23
  - @opengeni/storage@0.2.124

## 2.8.2

### Patch Changes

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
- Updated dependencies [69924e8]
- Updated dependencies [d1cb266]
- Updated dependencies [9233c88]
- Updated dependencies [2fa33e4]
  - @opengeni/contracts@2.15.1
  - @opengeni/db@4.2.1
  - @opengeni/runtime@2.4.2
  - @opengeni/events@0.4.20
  - @opengeni/config@1.0.3
  - @opengeni/documents@0.8.22
  - @opengeni/observability@0.8.22
  - @opengeni/storage@0.2.123

## 2.8.1

### Patch Changes

- 392c575: Retain Modal command handles, provider execution identities, output, and exact exit status across provider-client reconstruction. Persist stream pages before acknowledging their cursors, and treat unavailable historical locators as unknown rather than proof of process loss. Execution status is provider-owned and never read from sandbox-writable files.
- 9827c25: Add message action slots and an optional source message boundary for managed-human forks. The web UI places turn feedback and Fork from here beside Copy and the timestamp. Message forks preserve existing authorization and idempotency, copy only the selected canonical history prefix, and reject ambiguous, compacted, or incomplete boundaries.

  Migration 0429 requires draining the API and both worker pools and provisioning the updated runtime routine contract before starting the new binary.

- c915b0f: Remove the separate `@opengeni/react/chat` component. Use the existing
  `SessionConversation` or compose the timeline and composer for the full agent
  experience. The server-side `@opengeni/sdk/chat` wrapper and adapters remain
  unchanged; their protocol requires a custom or compatible frontend.
- 14dd6fe: Add workspace transcription provider preferences and optional fallback after explicit rejection, preserving recording pins after uncertain or successful attempts. Refresh expired SuperGrok credentials and recover the provider's invalid-credential 403 response.
- f04243d: Preserve durable wake acknowledgment receipts through API and worker signalers. Report pending admission and unconfirmed legacy signal delivery separately from acknowledged revisions, so transport acceptance cannot be mistaken for agent execution progress. Existing wake retries and admission fences remain authoritative.
- Updated dependencies [231b103]
- Updated dependencies [392c575]
- Updated dependencies [befd389]
- Updated dependencies [9827c25]
- Updated dependencies [f3bd0d0]
- Updated dependencies [7e73418]
- Updated dependencies [5904fd1]
- Updated dependencies [29551cb]
- Updated dependencies [14dd6fe]
  - @opengeni/db@4.2.0
  - @opengeni/contracts@2.15.0
  - @opengeni/runtime@2.4.1
  - @opengeni/documents@0.8.21
  - @opengeni/events@0.4.19
  - @opengeni/config@1.0.2
  - @opengeni/observability@0.8.21
  - @opengeni/storage@0.2.122

## 2.8.0

### Minor Changes

- 4536385: Expose independently configurable GitHub action approval policies for routine writes, review submission, and pull-request merges, while preserving capability-first defaults, explicit policies, and attempt-frozen execution authority.
- 0c39126: Add per-connection turn-model permissions and organization workspace assignment
  for subscriptions and model gateways. Migration 0424 requires draining APIs and
  workers; do not restart older workers after policies are enabled.

  Fix organization Codex sign-in in local mode without granting managed-human reset-credit ownership to the local administrator.

- b1d3673: Add the `@opengeni/sdk/chat` facade (`OpenGeni`, `Chat`, `createChatHandler`, Vercel AI SDK and OpenAI adapters) and the `@opengeni/react/chat` drop-in component. Sessions gain `agentAccess`, an opaque `endUser` label, and `memoryScope`, enforced in the session-authorization seam so one workspace per customer can hold isolated, per-user, or shared chats. Organization API keys gain `access: "read"` and `GET /v1/organizations/:id/sessions`. Close the tool-widening paths: child tool selection, agent tool-policy updates, scheduled-task sessions, and the Codemode SDK proxy can no longer exceed the creating session.

  Private-memory identities use bounded hashes of exact source/user tuples. Correction, archival, and replacement enforce the private writable scope. Chat reload restores unresolved approvals and questions, and the chat component uses the complete human-input form with multiple selections and Other answers.

  Session-scoped discovery preserves the embedding host's allowlist. Responses streams emit the complete message/content lifecycle with stable per-response IDs, including incomplete settlement for human waits and cancellation. Streaming text preserves the same paragraph separators as the final reply.

- 0a81cc8: Add durable workspace pause/resume timers with duration controls, countdowns,
  manual cancellation, and idempotent worker execution. Migration 0420 requires a
  maintenance deployment: drain old writers and deploy matching API/workers.

### Patch Changes

- 582dc62: Inherit only repository resources when spawning child sessions. File attachments now require explicit selection; document this in the session creation tool.
- c90f3fc: Make workspace tool and plugin defaults independently inheritable. Add explicit reset patches, preserve existing custom lists, and prevent unrelated plugin saves from freezing built-in defaults. Show inherited/custom mode and partial group counts, with deliberate customization and inspectable individual tools.
- 414946c: Inherit model, effort and speed from the latest started turn for follow-ups and voice handoffs. Project the same policy in session reads, fresh drafts and Insights without changing accepted turns or stored creation settings.
- 7772511: Let verified Personal workspace owners manage preferences, model configuration,
  runtime controls, and instruction/Skill autonomy without granting membership or
  API-key delegation powers.
- 6de9fe3: Preserve newer composer draft content and project provenance when a stale realtime create records selection history, while exposing optional project provenance consistently across contracts and SDK types. Store project provenance in rolling-upgrade-safe additive draft columns behind a metadata fence, concurrent partial index, bounded resumable backfill, and separately committed validation; dual-write mixed-version draft writers without holding schema locks across legacy-row scans. Avoid passive hydration autosaves and honor the latest route launch intent when hydration completes.
- 2fb17fd: Track published Site session origin automatically; add origin-filtered session
  listing and skill defaults for reusable in-Site conversations. Site provenance
  remains independent of project placement and session authorization.
- d8a70ec: Unify first-party and integration tools behind one workspace gateway for MCP, model execution, Codemode, SDK, and browser clients; require host-confirmed SDK approval for human-gated model calls, keep Codemode claims live through gateway preparation, and deduplicate reclaimed tool-created events; add opt-in resource-bound MCP OAuth; ship governed self-contained HTML Sites with retained source, version rollback, an exact-version direct-call tool allowlist, and a native Site-authoring Skill; and default Modal self-hosts to OpenGeni's public digest-pinned desktop runtime image.
- Updated dependencies [7dac7e3]
- Updated dependencies [22a6704]
- Updated dependencies [4536385]
- Updated dependencies [7dac7e3]
- Updated dependencies [8db607e]
- Updated dependencies [d8b0012]
- Updated dependencies [fa2b99a]
- Updated dependencies [694c1ff]
- Updated dependencies [5cc0aac]
- Updated dependencies [341a7f6]
- Updated dependencies [fa12951]
- Updated dependencies [c1dc59b]
- Updated dependencies [c1dc59b]
- Updated dependencies [ac7e07c]
- Updated dependencies [09de906]
- Updated dependencies [cc1bfe0]
- Updated dependencies [52cf486]
- Updated dependencies [d8a70ec]
- Updated dependencies [1fc0889]
- Updated dependencies [ba9e5a4]
- Updated dependencies [d06450c]
- Updated dependencies [d9dbd5d]
- Updated dependencies [c69ad5f]
- Updated dependencies [123a72a]
- Updated dependencies [1c4b707]
- Updated dependencies [cc1bfe0]
- Updated dependencies [c90f3fc]
- Updated dependencies [414946c]
- Updated dependencies [712967e]
- Updated dependencies [0c39126]
- Updated dependencies [ba890d1]
- Updated dependencies [0c39126]
- Updated dependencies [b1d479b]
- Updated dependencies [64c7c5c]
- Updated dependencies [ccbf227]
- Updated dependencies [6e167eb]
- Updated dependencies [575af5b]
- Updated dependencies [66326b3]
- Updated dependencies [b43a821]
- Updated dependencies [b272df2]
- Updated dependencies [eac6a61]
- Updated dependencies [6de9fe3]
- Updated dependencies [732bece]
- Updated dependencies [19c51e2]
- Updated dependencies [baa1c36]
- Updated dependencies [380bba5]
- Updated dependencies [cda46e8]
- Updated dependencies [c1dc59b]
- Updated dependencies [b1d3673]
- Updated dependencies [2fb17fd]
- Updated dependencies [3a29372]
- Updated dependencies [107aa14]
- Updated dependencies [92cdc31]
- Updated dependencies [9e412ef]
- Updated dependencies [d8a70ec]
- Updated dependencies [0a81cc8]
  - @opengeni/runtime@2.4.0
  - @opengeni/contracts@2.14.0
  - @opengeni/db@4.1.0
  - @opengeni/codex@0.2.22
  - @opengeni/config@1.0.1
  - @opengeni/network@0.3.1
  - @opengeni/storage@0.2.121
  - @opengeni/documents@0.8.20
  - @opengeni/events@0.4.18
  - @opengeni/observability@0.8.20
  - @opengeni/capabilities@0.3.3

## 2.7.5

### Patch Changes

- 6b65383: Replace goal-scoped long waits with self-only session-level `wait_for_input`, add provider-neutral `command_wait`, and deliver terminal background-command proof as exactly-once durable agent input with workflow wakes for nonterminal sessions while preserving event-only audit for terminal sessions.
- Updated dependencies [6b65383]
- Updated dependencies [6f84c02]
  - @opengeni/contracts@2.13.0
  - @opengeni/db@4.0.0
  - @opengeni/runtime@2.3.0
  - @opengeni/config@1.0.0
  - @opengeni/codex@0.2.21
  - @opengeni/documents@0.8.19
  - @opengeni/events@0.4.17
  - @opengeni/observability@0.8.19
  - @opengeni/storage@0.2.120

## 2.7.4

### Patch Changes

- Updated dependencies [599a64e]
  - @opengeni/runtime@2.2.1

## 2.7.3

### Patch Changes

- d63ee0f: Keep Connected Machine file links in the target's canonical filesystem namespace, including Windows drive and UNC roots, and reject stale file requests with a retryable route conflict.
- Updated dependencies [d63ee0f]
- Updated dependencies [b420912]
- Updated dependencies [fab39d2]
- Updated dependencies [d8f84ac]
  - @opengeni/contracts@2.12.0
  - @opengeni/runtime@2.2.0
  - @opengeni/db@3.9.0
  - @opengeni/config@0.23.3
  - @opengeni/documents@0.8.18
  - @opengeni/events@0.4.16
  - @opengeni/observability@0.8.18
  - @opengeni/storage@0.2.119

## 2.7.2

### Patch Changes

- 0214875: Price model usage with a 5% default markup and dedicated cache-write rates, and show provider estimates, equivalent OpenGeni credit prices, and actual credit-path prices separately in Insights.
- e2a668b: Add the built-in, instruction-only OpenGeni Product Integration Pack for adaptive, tenant-safe customer integrations, with explicit per-session activation that prevents its implementation guidance from entering ordinary customer chats.
- Updated dependencies [38de50d]
- Updated dependencies [8b42f58]
- Updated dependencies [0214875]
- Updated dependencies [7c5897f]
- Updated dependencies [e2a668b]
- Updated dependencies [9c45eae]
- Updated dependencies [ae19409]
  - @opengeni/contracts@2.11.1
  - @opengeni/db@3.8.2
  - @opengeni/config@0.23.2
  - @opengeni/runtime@2.1.2
  - @opengeni/documents@0.8.17
  - @opengeni/events@0.4.15
  - @opengeni/observability@0.8.17
  - @opengeni/storage@0.2.118

## 2.7.1

### Patch Changes

- Updated dependencies [a5ca001]
- Updated dependencies [8f81b57]
  - @opengeni/db@3.8.1
  - @opengeni/contracts@2.11.0
  - @opengeni/runtime@2.1.1
  - @opengeni/documents@0.8.16
  - @opengeni/events@0.4.14
  - @opengeni/config@0.23.1
  - @opengeni/observability@0.8.16
  - @opengeni/storage@0.2.117

## 2.7.0

### Minor Changes

- 2d0fad4: Add deployment-defined model catalogs and cost policy, workspace-managed Gateway and OpenRouter credentials plus custom models, a separate deployment-managed OpenRouter rail, live catalog refresh, the `list_models` agent tool, and model-picker/API/SDK support for the new catalog surfaces.
- 9fe5c5b: Add organization-scoped Vercel AI Gateway and OpenRouter BYOK/custom models for shared workspaces while preserving independent workspace connections.

### Patch Changes

- c356468: Add explicit host authority provenance for opaque MCP connection references so embedding hosts can resolve any binding identity, including UUID values, without native delegation, catalog, attachment reauthorization, or reconnect flows reinterpreting it. Preserve the legacy non-UUID host-binding lane during rolling upgrades, retain host provenance after successful credential resolution, make auth-needed events inert in legacy browsers, and gate newly marked refs behind a default-off two-phase fleet activation.
- Updated dependencies [f5e2dfc]
- Updated dependencies [8e2f71d]
- Updated dependencies [6934f99]
- Updated dependencies [aa19556]
- Updated dependencies [2d0fad4]
- Updated dependencies [9fe5c5b]
- Updated dependencies [9e21a09]
- Updated dependencies [bcacd54]
- Updated dependencies [c356468]
- Updated dependencies [5ef0757]
- Updated dependencies [9af1666]
  - @opengeni/db@3.8.0
  - @opengeni/runtime@2.1.0
  - @opengeni/config@0.23.0
  - @opengeni/contracts@2.10.0
  - @opengeni/events@0.4.13
  - @opengeni/documents@0.8.15
  - @opengeni/storage@0.2.116
  - @opengeni/observability@0.8.15

## 2.6.4

### Patch Changes

- Updated dependencies [3589136]
  - @opengeni/db@3.7.4
  - @opengeni/documents@0.8.14
  - @opengeni/events@0.4.12

## 2.6.3

### Patch Changes

- Updated dependencies [463c709]
  - @opengeni/db@3.7.3
  - @opengeni/documents@0.8.13
  - @opengeni/events@0.4.11

## 2.6.2

### Patch Changes

- 3a7fe2f: Reconcile retained-process terminal settlement races without leaving completed routes pinned.
- 478f572: Harden organization API keys with explicit credential provenance, fail-closed revocation of ambiguous legacy account keys, bounded delegation, atomic organization-key and workspace limits, and safer rotation and one-time-secret UI behavior.
- Updated dependencies [59b286a]
- Updated dependencies [3a7fe2f]
- Updated dependencies [7e67729]
- Updated dependencies [9b844c8]
- Updated dependencies [4fb337b]
- Updated dependencies [478f572]
- Updated dependencies [5b9acd1]
  - @opengeni/config@0.22.5
  - @opengeni/runtime@2.0.1
  - @opengeni/db@3.7.2
  - @opengeni/codex@0.2.20
  - @opengeni/contracts@2.9.2
  - @opengeni/documents@0.8.12
  - @opengeni/storage@0.2.115
  - @opengeni/events@0.4.10
  - @opengeni/observability@0.8.14

## 2.6.1

### Patch Changes

- 4bacdd3: Add fixed-scope organization API keys, idempotent external tenant workspace provisioning, Personal-workspace exclusion, and the matching SDK and integration guidance.
- Updated dependencies [c3b43a5]
- Updated dependencies [fab355b]
- Updated dependencies [b471a90]
- Updated dependencies [973b1dd]
- Updated dependencies [e41285f]
- Updated dependencies [1f289a0]
- Updated dependencies [c9ac869]
- Updated dependencies [96624a7]
- Updated dependencies [fab355b]
- Updated dependencies [fab355b]
- Updated dependencies [4bacdd3]
- Updated dependencies [72de39c]
  - @opengeni/db@3.7.1
  - @opengeni/contracts@2.9.1
  - @opengeni/runtime@2.0.0
  - @opengeni/events@0.4.9
  - @opengeni/config@0.22.4
  - @opengeni/documents@0.8.11
  - @opengeni/observability@0.8.13
  - @opengeni/storage@0.2.114

## 2.6.0

### Minor Changes

- 699477a: Restore autonomous agent Workspace Memory writes whenever workspace Memory is enabled. Agents can save and correct active facts, decisions, incidents, fixes, and outcomes independently of Learning mode while all existing Memory kinds remain retrieval-only through search. Autonomous learning may activate eligible concise Workspace instructions and focused Skills through their governed, auditable, undoable lifecycles; Review first keeps proposals inactive and Off creates no derived change.
- ddce5cc: Allow scheduled generated sessions and nested workers to target an exact Connected Machine, and fail closed without leaving an unstarted generated session behind when that route cannot be established.
- 132c8d3: Require self-hosted-only session defaults to resolve to a reachable Connected Machine. Keep the composer blocked when no eligible machine exists instead of submitting an unroutable session.
- 88b6b48: Share Variable Set reserved-name validation between the API and web UI, and make Variable Set editing and variable management clearer and more actionable.

### Patch Changes

- Updated dependencies [699477a]
- Updated dependencies [ec1aebc]
- Updated dependencies [3ef2488]
- Updated dependencies [ddce5cc]
- Updated dependencies [132c8d3]
- Updated dependencies [88b6b48]
  - @opengeni/contracts@2.9.0
  - @opengeni/db@3.7.0
  - @opengeni/runtime@1.5.0
  - @opengeni/config@0.22.3
  - @opengeni/documents@0.8.10
  - @opengeni/events@0.4.8
  - @opengeni/observability@0.8.12
  - @opengeni/storage@0.2.113

## 2.5.7

### Patch Changes

- 06460ae: Return governed-learning activation receipts before optional Slack publication settles, so exact retries recover durable outcomes even when notification dispatch stalls.
- Updated dependencies [3c75347]
- Updated dependencies [551cead]
- Updated dependencies [06fda28]
- Updated dependencies [499cc48]
- Updated dependencies [37faec3]
  - @opengeni/runtime@1.4.6
  - @opengeni/db@3.6.3
  - @opengeni/documents@0.8.9
  - @opengeni/events@0.4.7

## 2.5.6

### Patch Changes

- @opengeni/runtime@1.4.5

## 2.5.5

### Patch Changes

- 595939e: Add managed Google and GitHub sign-in through fenced browser session-set transactions, server-side OAuth state, provider-aware canonical login bindings, and isolated popup UI flows.
- 246b71f: Route explicit Connected Machine-to-session sandbox switches through the deployment's managed backend consistently across fleet projection, readiness, viewers, direct operations, worker manifests, and turns.
- Updated dependencies [595939e]
- Updated dependencies [8dc432d]
- Updated dependencies [c705de3]
- Updated dependencies [e4655a7]
- Updated dependencies [95d3971]
- Updated dependencies [80d7594]
  - @opengeni/config@0.22.2
  - @opengeni/contracts@2.8.0
  - @opengeni/db@3.6.2
  - @opengeni/runtime@1.4.4
  - @opengeni/documents@0.8.8
  - @opengeni/storage@0.2.112
  - @opengeni/events@0.4.6
  - @opengeni/observability@0.8.11

## 2.5.4

### Patch Changes

- 17d253b: Complete personal GitHub identity support across managed, self-hosted, and local modes. Add a compact connect-and-repository UI, exact local-human authority persistence, Docker-safe credential brokering, durable child and goal propagation, and reviewed GitHub tools for pull-request reviews and merges without exposing provider tokens to agents.
- c116379: Improve organization and workspace administration with compact people management, workspace-admin member controls, personal integration and Codex subscription setup, clearer permission presets, consistent connector presentation, and organization-scoped resource navigation.
- Updated dependencies [17d253b]
- Updated dependencies [ff4af61]
- Updated dependencies [c116379]
- Updated dependencies [c116379]
  - @opengeni/config@0.22.1
  - @opengeni/db@3.6.1
  - @opengeni/runtime@1.4.3
  - @opengeni/contracts@2.7.1
  - @opengeni/documents@0.8.7
  - @opengeni/storage@0.2.111
  - @opengeni/events@0.4.5
  - @opengeni/observability@0.8.10

## 2.5.3

### Patch Changes

- Updated dependencies [7238fa4]
  - @opengeni/config@0.22.0
  - @opengeni/contracts@2.7.0
  - @opengeni/db@3.6.0
  - @opengeni/documents@0.8.6
  - @opengeni/runtime@1.4.2
  - @opengeni/storage@0.2.110
  - @opengeni/events@0.4.4
  - @opengeni/observability@0.8.9

## 2.5.2

### Patch Changes

- Updated dependencies [18afc44]
- Updated dependencies [bc88a28]
- Updated dependencies [3a004ff]
  - @opengeni/db@3.5.2
  - @opengeni/documents@0.8.5
  - @opengeni/events@0.4.3

## 2.5.1

### Patch Changes

- 92f227f: Make session and workspace Pause/Resume desired-state mutations report authoritative changed, unchanged, and replayed outcomes. Represented no-ops no longer allocate control revisions, events, interruptions, or wakes, while newer descendant overrides and missing lifecycle repairs still produce real mutations. First-party MCP session control now returns the same versioned mutation receipt for agent-bound and sessionless callers.
- Updated dependencies [da0c2d2]
- Updated dependencies [09beefa]
- Updated dependencies [92f227f]
  - @opengeni/db@3.5.1
  - @opengeni/observability@0.8.8
  - @opengeni/documents@0.8.4
  - @opengeni/events@0.4.2

## 2.5.0

### Minor Changes

- a7912ea: Add a one-click, owner-authorized OpenGeni Lens GitHub App installation flow for the PR Review Pack, backed by durable single-use OAuth authority, shared signed-webhook routing, and exact-repository least-privilege installation tokens. Keep bring-your-own GitHub App, GitLab, and Azure DevOps registration as the provider-neutral advanced path.
- 5d4edd4: Add a public atomic composer application command shared by HTTP and in-process hosts, including atomic host-authorized resource augmentation without a trusted draft rewrite; add a receiver-safe narrow React session client constructor with host submit overrides and draft projection; and add presentation-only file-node filtering across the packaged workbench surfaces.
- 986f5fe: Add provider-neutral browser login session sets with bounded independently revocable slots, explicit actor switching, isolated add and re-authentication, scoped logout, non-enumerating cross-slot deep-link recovery, and rolling legacy/dual/broker compatibility.

### Patch Changes

- d7ab403: Bundle Workspace Insights usage and model projections into bounded analytical reads while preserving filter, visibility, and UTC boundary semantics.
- Updated dependencies [a7912ea]
- Updated dependencies [d7ab403]
- Updated dependencies [9ef491b]
- Updated dependencies [986f5fe]
- Updated dependencies [03d1c6e]
- Updated dependencies [f6375f2]
- Updated dependencies [6e12f3a]
- Updated dependencies [a521e65]
  - @opengeni/config@0.21.0
  - @opengeni/contracts@2.6.0
  - @opengeni/db@3.5.0
  - @opengeni/documents@0.8.3
  - @opengeni/runtime@1.4.1
  - @opengeni/storage@0.2.109
  - @opengeni/events@0.4.1
  - @opengeni/observability@0.8.7

## 2.4.0

### Minor Changes

- b5071cf: Require every Rig to layer setup and checks on the deployment-managed platform sandbox, reject new explicit Rig image overrides, keep provider-native image ids out of durable lease identity, and verify Browser, Terminal, and Computer services before publishing a Rig provider image.

### Patch Changes

- Updated dependencies [76d6396]
- Updated dependencies [b5071cf]
  - @opengeni/contracts@2.5.0
  - @opengeni/db@3.4.0
  - @opengeni/events@0.4.0
  - @opengeni/runtime@1.4.0
  - @opengeni/config@0.20.1
  - @opengeni/documents@0.8.2
  - @opengeni/observability@0.8.6
  - @opengeni/storage@0.2.108

## 2.3.1

### Patch Changes

- Updated dependencies [8fabf12]
- Updated dependencies [8fabf12]
  - @opengeni/db@3.3.1
  - @opengeni/documents@0.8.1
  - @opengeni/events@0.3.126

## 2.3.0

### Minor Changes

- 47b88d3: Add explicit managed onboarding: ordinary verified signup completes an organization-name-only setup that creates only the owner membership and canonical Personal workspace, while unregistered invitees can use a digest-only one-time account setup link before signing in normally.

### Patch Changes

- 977fa0f: Add durable provider-neutral invited-user email delivery with scope-bound retention fences, ambiguity-preserving retries, digest-only setup preview, and explicit delivery state across the API, SDK, and organization administration experience.
- Updated dependencies [47b88d3]
- Updated dependencies [d47da57]
- Updated dependencies [c5e4684]
- Updated dependencies [977fa0f]
- Updated dependencies [ba29352]
- Updated dependencies [9d251cb]
- Updated dependencies [dc10a36]
- Updated dependencies [dc6cfff]
- Updated dependencies [c10f396]
  - @opengeni/contracts@2.4.0
  - @opengeni/db@3.3.0
  - @opengeni/documents@0.8.0
  - @opengeni/config@0.20.0
  - @opengeni/runtime@1.3.2
  - @opengeni/events@0.3.125
  - @opengeni/observability@0.8.5
  - @opengeni/storage@0.2.107

## 2.2.0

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

### Patch Changes

- Updated dependencies [1b21135]
- Updated dependencies [f30555c]
- Updated dependencies [a78124f]
- Updated dependencies [4d83368]
- Updated dependencies [47ccfab]
- Updated dependencies [cb116e0]
- Updated dependencies [b74e557]
- Updated dependencies [16387c3]
- Updated dependencies [b2cd0f0]
- Updated dependencies [fc80fdf]
- Updated dependencies [1789977]
- Updated dependencies [4e48785]
- Updated dependencies [e720d3e]
- Updated dependencies [3e3b09a]
- Updated dependencies [64d8d2c]
- Updated dependencies [ad6acbe]
- Updated dependencies [92324b5]
  - @opengeni/contracts@2.3.0
  - @opengeni/db@3.2.0
  - @opengeni/runtime@1.3.1
  - @opengeni/observability@0.8.4
  - @opengeni/documents@0.7.0
  - @opengeni/config@0.19.1
  - @opengeni/events@0.3.124
  - @opengeni/storage@0.2.106
  - @opengeni/codex@0.2.19

## 2.1.0

### Minor Changes

- 4be2055: `requireSessionAuthorization` denies `session.approval.write` to every agent attempt on every surface: tool approvals stay human-only, while structured human input (`session.human_input.write`) remains answerable by a live attempt. The React queue chrome and timeline label the new child lifecycle notice kinds (`child_requires_action`, `child_requires_action_resolved`, `child_paused`, `child_waiting_capacity`, `child_progress`) instead of dropping them.
- de3f376: Bound and shape the durable text an agent authors on a user's behalf. The budget
  follows the destination, on every agent surface that reaches it. A mandatory
  workspace rule is composed verbatim into the prompt of every session it applies
  to, so `remember`, `instruction_policy_propose`, and `task_note_promote_instruction_policy`
  are all capped at 600 characters; the preference destination is capped at 1,200
  across its three surfaces, because only its short descriptor is composed and the
  content is retrieved on demand. Task-note promotion is checked in the database
  layer, where the content is the note rather than a request field, and is rejected
  rather than truncated before any evidence, claim, or proposal row is written.
  `company_profile_propose`, the largest always-on surface, is capped for agents at
  400 characters per scalar, 200 per list entry, and 4,096 UTF-8 bytes total. The
  Knowledge lane keeps its 4,000-character retrieval-evidence ceiling, and every
  human editor limit is unchanged so nothing a person already typed becomes
  invalid. Tool descriptions now state the prompt cost and the authoring shape, and
  the `remember` confirmation card names the character count and destination so a
  human can judge the cost before saving. Existing stored revisions are never
  rewritten.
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

### Patch Changes

- 72f8fc6: Add GitHub App repository-binding resolution for bare `https://github.com/<owner>/<repo>` resources: parse coordinates, list the workspace's auditable installation allowlists under RLS, and stamp `githubInstallationId`/`githubRepositoryId` only when exactly one bound allowlist holds the repository id reported through an injected provider lookup. Unbound, non-allowlisted, ambiguous, and unavailable outcomes leave the resource bare and are reported so callers can warn without failing.
- 45bffc3: Return empty personal-resource authority pages before session-tenancy activation while keeping mutations and runtime use activation-gated. Allow managed humans to read their personal Rig catalog without granting Rig administration.
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [4be2055]
- Updated dependencies [1fc235b]
- Updated dependencies [de3f376]
- Updated dependencies [c5c7e5a]
- Updated dependencies [a9cd9e7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [e6ffdc7]
- Updated dependencies [0b3b8df]
- Updated dependencies [5e9795c]
- Updated dependencies [bbd19e0]
- Updated dependencies [3398c2f]
- Updated dependencies [acd38d1]
- Updated dependencies [e91d89e]
- Updated dependencies [8e2361b]
- Updated dependencies [5d664d8]
- Updated dependencies [45bffc3]
  - @opengeni/config@0.19.0
  - @opengeni/contracts@2.2.0
  - @opengeni/db@3.1.0
  - @opengeni/runtime@1.3.0
  - @opengeni/documents@0.6.9
  - @opengeni/storage@0.2.105
  - @opengeni/events@0.3.123
  - @opengeni/observability@0.8.3

## 2.0.1

### Patch Changes

- b2dd2f7: Bound the remaining request-scoped workspace control-row mutations and make the lock budget a first-class setting: `updateWorkspaceSettings`, `deleteSessionTreeIfQuiescent`, queue move/edit/delete, composer draft save, and the MCP agent message accept an optional `controlLockTimeoutMs` that API routes and core commands pass (lifecycle callers keep the unbounded wait), so a busy workspace yields the same typed retryable 503 `WORKSPACE_CONTROL_BUSY`. `OPENGENI_WORKSPACE_CONTROL_LOCK_TIMEOUT_MS` is now parsed and validated once at boot by `@opengeni/config` (`workspaceControlLockTimeoutMs`, positive integer ms, default 20000), installed into `@opengeni/db` by `createApp` through `configureWorkspaceControlRequestLockTimeoutMs`, and rendered by the deployment runtime-env generator as an optional passthrough.
- Updated dependencies [b2dd2f7]
- Updated dependencies [ab81e47]
  - @opengeni/db@3.0.1
  - @opengeni/config@0.18.1
  - @opengeni/contracts@2.1.1
  - @opengeni/documents@0.6.8
  - @opengeni/events@0.3.122
  - @opengeni/runtime@1.2.1
  - @opengeni/storage@0.2.104
  - @opengeni/observability@0.8.2

## 2.0.0

### Major Changes

- fba437f: Resolve a managed human's personal-workspace authority in the connection grant layer on top of the session-surface prerequisite's canonical workspace-authority resolver.

  A managed human's personal workspace deliberately has no `workspace_memberships` row (migration 0219 raises on one); the owner's access is the `organization_memberships.personal_workspace_id` pointer. `getWorkspaceGrant` is a bare membership join, so every seam using it as a "does this subject still hold workspace authority here" predicate denied the one human who always belongs. In their own personal workspace, `freezePersonalConnectionDelegations` returned no delegations at all and Google Drive publication resolved no target. Those seams now use the pointer-aware resolver.

  The landed session-surface prerequisite renamed the public database oracle to `namedSubjectHasLiveWorkspaceAuthority`, extracted the canonical in-scope authority rule, and declared the one required `@opengeni/db` major. This change consumes that landed API rather than declaring the same database break again. The named-subject wrapper continues to restore the caller's prior `opengeni.subject_id`; calling it on a transaction handle must never redefine who the rest of that transaction runs as.

  **BREAKING (`@opengeni/core`):** `PersonalConnectionDelegationSource`'s `subject` variant now requires `accountId` — the personal-workspace pointer lives on an organization membership, so the account is part of the question. `personalConnectionDelegationSourceForGrant` supplies it.

  **BREAKING behaviour change (`@opengeni/core`):** a delegated/bearer grant (`metadata.delegated === true`) now yields no personal-connection delegations **in any workspace**, including ordinary shared workspaces where it previously worked through a real membership row. A delegated payload's `subjectId` and `workspaceId` are signed token fields with no database row behind them, so treating that subject as authority to borrow a user's private provider credentials is not a boundary worth holding — in a shared workspace any more than a personal one. Embedding hosts minting user-facing delegated tokens lose personal X/Reddit/Atlassian/Google Drive delegation for those sessions; workspace-owned connections are unaffected. See `docs/embedding.md`.

### Minor Changes

- 3e1ad07: Add turn-atomic personal Variable Set and Rig attachments for create, Send, and
  Steer, including logical-turn once receipts, recovery-safe snapshots, warning
  acknowledgement, and SDK contracts.
- dc8c73f: Add professional organization administration with canonical rename and a
  Personal-safe shared-workspace access inventory, explicit Organization /
  Workspace / Only-me scope at Rig and Variable Set creation, and activation-gated
  atomic private visibility when creating sessions.
- 650d6f9: Add an optional OpenSandbox Kubernetes sandbox backend with exact ID-addressed
  resume, renewable provider TTL, portable workspace archives, private server
  proxy support, pinned upstream deployment artifacts, and Azure sandbox-pool
  capacity isolation. Existing backend defaults, including Modal, remain
  unchanged unless `opensandbox` is selected explicitly.
- f7497fd: Add a disabled-by-default, user-owned personal GitHub OAuth lifecycle with
  separate deployment credentials, signed PKCE state, encrypted token custody,
  verified GitHub identity, typed SDK routes, reconnect fencing, and idempotent
  disconnect.
- ba0be3d: Add activation-gated owner management for personal-resource session and standing grants, with kind-derived actions and permissions, exact session authority epochs, route-workspace-fenced revocation, RFC3339 lifecycle timestamps, bounded keyset pages, complete credential-free delegation receipts, FORCE-RLS-safe expiry and invalid-action settlement, and SDK methods that intentionally exclude standalone `once` and custom expiry.
- c7cafb1: Activate owner-only session visibility changes and same-workspace private forks
  through the public API and SDK after per-organization tenancy activation.

  Expose activation-gated session tenancy metadata, typed quiescence and
  idempotency conflicts, exact durable event fanout, and explicit retry fences.

### Patch Changes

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
- 3825727: Normalize legacy or malformed workspace-membership permissions before member listing and authorization, without restoring any obsolete authority.
- 9530e19: Let a managed human use the session surface inside their own personal workspace, without widening the owner-only exception to anyone else.

  A managed human's personal workspace deliberately has no `workspace_memberships` row (migration 0219 raises on one) — their access is the `organization_memberships.personal_workspace_id` pointer. Three session seams fenced on a bare membership probe and therefore denied the one human who always belongs: `GET /v1/workspaces/:id/sessions` returned **403** so the workspace looked empty, `PUT …/sessions/:id/pin` returned **403**, and `PUT …/new-session-draft` returned **403**.

  `subjectHasLiveWorkspaceAuthorityInScope` (`packages/db/src/workspace-authority.ts`) is now the single implementation of the corrected rule. It refuses to set `opengeni.subject_id`, which makes the arbitrary-subject oracle shape unrepresentable at these seams and keeps the authority read inside the caller's transaction and advisory fence.

  **The authorization is not that resolver.** Neither it nor the exported `namedSubjectHasLiveWorkspaceAuthority` establishes who the caller is — both answer "does subject X hold authority here". The one thing that authorizes the exception is `AccessGrantAuthorization.canonicalManagedHumanSession`, stamped only inside the branch of `resolveAccessContext` that verified a Better Auth cookie. Inspecting the grant would not do: a delegated bearer chooses its own `principalKind`, `metadata.delegated`, `serviceInitiator`, and `subjectId`. Bearer/delegated principals, API keys, service initiators, same-organization co-members, organization admins and owners, and account administrators all fail closed, as does any authentication path added later.

  The public helper is renamed `subjectHasLiveWorkspaceAuthority` → `namedSubjectHasLiveWorkspaceAuthority`, and it now restores `opengeni.subject_id` after probing (`withRlsContext` restores account/workspace but not subject, so the probed subject leaked out of the savepoint). This changeset declares the required `@opengeni/db` **major** at the first PR that lands the breaking rename; the companion connection-authority change retains its own `@opengeni/core` major for its separate public break.

- d8ba09d: Make private children inherit their parent's visibility through an exact live-attempt capability, expose effective tool policy in session monitoring, keep late child results from restarting settled parents, and preserve private-owner authority on internal-update turns.
- 48b9f09: Allow organization administrators to invite an email before registration, bind
  the invitation only after exact Better Auth email verification, and apply its
  initial shared-workspace access when the invited user joins without creating a
  redundant fallback organization.
- 3b6b30e: Make the workspace control prefix fair and bounded: `lockWorkspaceInferenceControl` takes a FIFO transaction advisory lock before the row lock so Pause/Resume cannot be starved by continuous shared claim/settlement/append traffic, Send/Steer/queued Steer/realtime sync hold the prefix shared while the target branch is active and escalate through a savepoint only for a paused branch, and request-scoped API mutations fail with a typed retryable `WorkspaceControlBusyError` (HTTP 503) instead of parking a pooled connection and snapshot when the prefix stays busy.
- Updated dependencies [7d15265]
- Updated dependencies [3e1ad07]
- Updated dependencies [e57ce11]
- Updated dependencies [438e476]
- Updated dependencies [3825727]
- Updated dependencies [1cd0eb0]
- Updated dependencies [ebb3669]
- Updated dependencies [dc8c73f]
- Updated dependencies [3999dd5]
- Updated dependencies [9b4d5d5]
- Updated dependencies [492fb71]
- Updated dependencies [66593eb]
- Updated dependencies [fbc760e]
- Updated dependencies [650d6f9]
- Updated dependencies [cc2fa1b]
- Updated dependencies [e9ff652]
- Updated dependencies [3141b5d]
- Updated dependencies [650d6f9]
- Updated dependencies [fe54954]
- Updated dependencies [8cb165d]
- Updated dependencies [f7497fd]
- Updated dependencies [ff011e6]
- Updated dependencies [ba0be3d]
- Updated dependencies [9530e19]
- Updated dependencies [d8ba09d]
- Updated dependencies [f51adf8]
- Updated dependencies [009b947]
- Updated dependencies [72736ef]
- Updated dependencies [5b509be]
- Updated dependencies [6909443]
- Updated dependencies [c7cafb1]
- Updated dependencies [5a651c8]
- Updated dependencies [29a44c2]
- Updated dependencies [c83c590]
- Updated dependencies [48b9f09]
- Updated dependencies [3b6b30e]
  - @opengeni/runtime@1.2.0
  - @opengeni/contracts@2.1.0
  - @opengeni/db@3.0.0
  - @opengeni/config@0.18.0
  - @opengeni/codex@0.2.18
  - @opengeni/documents@0.6.7
  - @opengeni/events@0.3.121
  - @opengeni/observability@0.8.1
  - @opengeni/storage@0.2.103

## 1.5.1

### Patch Changes

- 4f9b2a9: Let a live agent read, message, and control peer workspace sessions instead of denying siblings and other roots.
- Updated dependencies [81d2da0]
- Updated dependencies [3e60b2a]
- Updated dependencies [f275cc7]
- Updated dependencies [b230459]
- Updated dependencies [8fa9820]
- Updated dependencies [323db7f]
- Updated dependencies [4f9b2a9]
- Updated dependencies [2a70d94]
- Updated dependencies [3d451bf]
- Updated dependencies [18474f1]
- Updated dependencies [c19fad8]
- Updated dependencies [093c17f]
  - @opengeni/config@0.17.1
  - @opengeni/db@2.1.0
  - @opengeni/storage@0.2.102
  - @opengeni/documents@0.6.6
  - @opengeni/runtime@1.1.3
  - @opengeni/events@0.3.120

## 1.5.0

### Minor Changes

- 1c78ed0: Separate new-session and established-session composer policy authority. Exact draft submission now atomically freezes queued-turn text, resources, model, reasoning, and latency, then rotates the server draft; queue Edit restores that exact snapshot and stale revisions surface as conflicts instead of silent rebases.

### Patch Changes

- a7df809: Harden the four `remember` instruction-policy edges.

  A moved policy head is now one typed, actionable `RememberError` (`baseline_stale`) on both the propose and confirm sides instead of an untyped error or a raw SQLSTATE 40001. The activation baseline no longer contributes to operation identity, so an ordinary turn-recovery replay of the same `operationId` stays idempotent across a head change; staleness is still enforced by the compare-and-set and by the activation function. A governed write that fails now archives the evidence task note it created instead of stranding it.

  A confirmation stranded by a head that moved after the human already answered now rebaselines onto the current head and completes, instead of hard-failing and forcing the human to answer again. Proposal uniqueness moves from one-per-source to one-per-source-per-baseline to admit that successor; the successor reuses the same knowledge proposal, so the human's confirmation stays bound to exactly the content they approved.

  Two consequences worth stating plainly:

  - Activating a rule replaces the whole active policy document, so confirming a second rule discards a first rule that a human also approved, without asking again. That is the existing whole-document-replacement design of this lane rather than something the rebaseline introduces - previously the stale baseline forced a round trip that would have clobbered anyway - and the audit trail stays exact, with the activation event naming the revision it replaced and `undo` restoring it. The rebaseline removes the round trip, which makes the behaviour easier to reach.
  - Excluding the baseline from operation identity changes both the proposal request fingerprint and the governed-write input hash (which derives the service actor subject id). A `remember` operation that durably wrote rows under the previous release and is replayed under this one computes a different identity and fails as an operation-reuse conflict. This is bounded to operations in flight across the deploy and self-heals with a fresh operation id; no dual-identity compatibility path was added.

- 6d22ab5: Widen the task-note expiry ceiling from 30 to 90 days. Task notes are pure agent-to-agent coordination within one root session tree; resuming a paused root session/task tree after a longer gap previously lost all coordination notes silently. `TASK_NOTE_MAX_LIFETIME_DAYS` is now the single source of truth, referenced by the application-layer bound checks and `remember`'s evidence note instead of a hardcoded literal. Fully backward compatible: every existing row and every caller supplying 1-30 days keeps working unchanged.
- Updated dependencies [5dc88ef]
- Updated dependencies [1c78ed0]
- Updated dependencies [f4afa19]
- Updated dependencies [f4afa19]
- Updated dependencies [d581eef]
- Updated dependencies [994a743]
- Updated dependencies [a7df809]
- Updated dependencies [51123b4]
- Updated dependencies [8583779]
- Updated dependencies [a99ef33]
- Updated dependencies [79ee99b]
- Updated dependencies [368ee6c]
- Updated dependencies [2cb04e0]
- Updated dependencies [f4afa19]
- Updated dependencies [4541ab2]
- Updated dependencies [747222a]
- Updated dependencies [7bc1cd1]
- Updated dependencies [6d22ab5]
  - @opengeni/db@2.0.0
  - @opengeni/contracts@2.0.0
  - @opengeni/runtime@1.1.2
  - @opengeni/config@0.17.0
  - @opengeni/observability@0.8.0
  - @opengeni/documents@0.6.5
  - @opengeni/events@0.3.119
  - @opengeni/storage@0.2.101

## 1.4.1

### Patch Changes

- Updated dependencies [a03b86f]
  - @opengeni/db@1.5.0
  - @opengeni/documents@0.6.4
  - @opengeni/events@0.3.118

## 1.4.0

### Minor Changes

- b05130a: Hard-cut editable spreadsheets to authored-only canonical state, deterministic formula projections, and explicit current compatibility protocols. Preserve React compatibility with artifact-tool 0.1 and 0.2 while adding the 0.3 line.

### Patch Changes

- Updated dependencies [0a6c577]
- Updated dependencies [f804057]
- Updated dependencies [6937eaf]
- Updated dependencies [e6c2fee]
- Updated dependencies [b05130a]
- Updated dependencies [418b531]
- Updated dependencies [55e0417]
  - @opengeni/config@0.16.8
  - @opengeni/db@1.4.0
  - @opengeni/storage@0.2.100
  - @opengeni/contracts@1.4.0
  - @opengeni/documents@0.6.3
  - @opengeni/runtime@1.1.1
  - @opengeni/events@0.3.117
  - @opengeni/observability@0.7.11

## 1.3.0

### Minor Changes

- 4c2d958: Google Drive publication freezes its exact output destination on the accepted delegation, so a later connection-settings change fails an already-accepted turn's publication closed instead of silently redirecting it. Every publication sits behind exactly one durable execute-once connector fence (the attempt connector-action wrapper for model callers, the tool's own registration for Codemode callers): a failure before the first mutating provider request settles not_executed with a retry-safe message, while a failure after it settles uncertain and surfaces the unknown outcome.

### Patch Changes

- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
- Updated dependencies [4c2d958]
  - @opengeni/contracts@1.3.0
  - @opengeni/db@1.3.0
  - @opengeni/runtime@1.1.0
  - @opengeni/config@0.16.7
  - @opengeni/documents@0.6.2
  - @opengeni/events@0.3.116
  - @opengeni/observability@0.7.10
  - @opengeni/storage@0.2.99

## 1.2.1

### Patch Changes

- Updated dependencies [a65505d]
  - @opengeni/db@1.2.0
  - @opengeni/documents@0.6.1
  - @opengeni/events@0.3.115

## 1.2.0

### Minor Changes

- ca75ed9: Add the governed-learning activation controller with exact authority revalidation, destination-native workspace activation, immutable content-free receipts, and supersession-safe append-only undo.
- c297fc0: Route derived Company Brain proposals through the immutable workspace learning-policy snapshot before destination admission.
  Add exact rooted Task-note to proposed workspace Knowledge promotion with immutable value-free provenance and replay-safe MCP tools.
  Add atomic Task-note correction/revert with immutable old/new lineage, strict attempt/version fencing, and replay-safe first-party tooling.
- db758f3: Publish governed-learning activations and undos to the configured workspace Slack channel through the existing durable publication outbox. The dead durable-learning adapter (`publishDurableLearningOutcomeToSlack`) is replaced by `publishGovernedLearningEventToSlack`, which projects only content-free receipt facts, uses `governed-learning:<event>:<receiptId>` idempotency, and fails closed for Slack-derived evidence.
- e9aabaa: Wire the governed-learning evaluator and activation controller into the Company Brain learning-policy router. Ways-of-working proposals now record a content-free decision receipt after they commit; under `automatic`, an eligible preference decision is activated through the destination lifecycle (instruction policy keeps a human activation boundary). The route receipt gains `learning`, `learningFailure`, and activation receipt/destination facts; `activation.activated` is no longer always `false`.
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
- 4eb7abd: `remember` with `lane: knowledge` now returns `confirmation_required` bound to the Knowledge claim, and `remember_confirm` (`claimId`) approves the claim through the Knowledge review lifecycle after the exact initiating human answered the bound canonical question with `save` (rolling migration 0274, `confirm_remember_knowledge_claim`, immutable `remember_knowledge_confirmation_receipts`). `remember_confirm` accepts either `proposalId` + `decisionReceiptId` (preference / instruction policy) or `claimId` (knowledge); the confirm receipt carries `claimId` and a `knowledge` activation summary with `undo: knowledge_review`.
- 89d4ab3: Add the explicit user-directed `remember` / `remember_confirm` agent tools. Content becomes exact task-note evidence promoted through the learning-policy router; a preference activates immediately under `automatic`, Knowledge stays proposal-only, and everything else returns a bound `request_human_input` payload whose `save` answer authorizes activation through the new rolling migration 0272 `activate_human_confirmed_learning_decision` capability (`authority_kind = human_confirmed`, human-input request id recorded on the receipt).
- 30ba620: Make every accepted scheduled agent occurrence an immutable, credential-free
  execution snapshot bound to one run, session, scheduled update, logical turn,
  and attempt chain. Agent tasks accept explicit `connectionAuthorities`
  (omitted preserves, `[]` clears, an array replaces), execution-affecting edits
  require the same causal human, `once` grants are consumed exactly once per
  run, cold reusable sessions converge on one revision-bound materialization
  receipt, and task deletion becomes a one-way paused tombstone with durable
  connector cleanup. Create/update requests are byte-bounded at ingress while
  stored rows stay readable. Migration `0275` is a maintenance cutover.
- f72563d: Slack now has exactly two authorities: the personal hosted Slack MCP grant and the OpenGeni workspace bot. The workspace-owned hosted Slack MCP connection is removed: OAuth start, reconnect, the callback fence, and capability enablement reject an explicit non-personal ownership for `https://mcp.slack.com/mcp`, an omitted ownership on that resource defaults to personal, and `listEnabledMcpCapabilityServers` no longer runs a workspace-scoped Slack MCP installation enabled by an earlier release. The bot manifest and canonical bot allowlist gain the bot-token Real-time Search scopes `search:read.public`, `search:read.files`, and `search:read.users` as requested-but-not-required extras; apply them to the Slack app before deploying, since the install URL requests every requested scope. The bot search tool itself is a separate change.
- c297fc0: Add deterministic governed-learning evaluation over exact accepted policy and evidence authority, with immutable content-free decision receipts and no activation capability.
- cac85bc: Every persistable /workspace writer admission and retained process now freezes its exact authority tuple (causal initiator, initiating human, organization-membership grant identity with observed revision, and session tenancy epoch/visibility/owner). Direct and process actors are fenced like turns: a revoked or suspended grant, or an unattributed pre-0277 tenancy half, fails a new mutation closed before any workspace generation is consumed, and the running provider process is never terminated or re-owned.

### Patch Changes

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

- 5cd7b46: `remember` with `lane: instruction_policy` now binds the draft to the target's current activation baseline (active head revision and CAS version, including a deactivated-to-null boundary) instead of assuming an empty workspace, so a user-directed rule can be proposed and confirmed in a workspace that already has an active policy.
- 6860c5f: Add organization, workspace, and owner-private scopes for Rigs and Connected Machines. Personal machine use and Rig materialization now revalidate exact-attempt grants, membership, workspace access, authority epochs, and generations before runtime access.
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
- Updated dependencies [02e21fa]
- Updated dependencies [c297fc0]
- Updated dependencies [987742d]
- Updated dependencies [987742d]
- Updated dependencies [db758f3]
- Updated dependencies [e9aabaa]
- Updated dependencies [1f860f0]
- Updated dependencies [6a8954f]
- Updated dependencies [c297fc0]
- Updated dependencies [22c0c21]
- Updated dependencies [5cd7b46]
- Updated dependencies [4eb7abd]
- Updated dependencies [89d4ab3]
- Updated dependencies [304462e]
- Updated dependencies [7454580]
- Updated dependencies [16cbd7b]
- Updated dependencies [30ba620]
- Updated dependencies [d168b8f]
- Updated dependencies [6860c5f]
- Updated dependencies [f72563d]
- Updated dependencies [c297fc0]
- Updated dependencies [c297fc0]
- Updated dependencies [6c45ceb]
- Updated dependencies [c297fc0]
- Updated dependencies [ea52ff2]
- Updated dependencies [cac85bc]
  - @opengeni/config@0.16.6
  - @opengeni/contracts@1.2.0
  - @opengeni/db@1.1.0
  - @opengeni/documents@0.6.0
  - @opengeni/runtime@1.0.3
  - @opengeni/storage@0.2.98
  - @opengeni/events@0.3.114
  - @opengeni/observability@0.7.9

## 1.1.0

### Minor Changes

- eeb7cb6: Add immutable personal/workspace connection authority contracts and immediate
  pre-use revalidation helpers.

### Patch Changes

- 90c0c3e: Persist bounded, content-free Company Brain prompt contribution estimates on authoritative model-call facts and expose their source breakdown and coverage in Workspace Insights.
- e0e0102: Unify browser, computer, identity, realtime, and Codemode behavior across managed sandboxes and connected machines.
- 4d1ed07: Preserve complete bounded lazy-search tool schemas across durable model history, expose Linux desktop application launch when the image supports it, suppress the managed Chrome sandbox warning, label Computer sessions as Desktops in the UI, and keep AnyDoc available in headed desktop sandboxes.
- ffbbf4c: Add organization, workspace, and owner-private Variable Set scopes with independent metadata, plaintext-read, write, attachment, and runtime-use authority. Runtime secret materialization now revalidates the exact live attempt and personal grant immediately before ciphertext egress while audits remain value-free.
- d2f172c: Add fail-closed, metadata-only capability, exact rig-version health, exact alert-selector data-source checks, and source/claim authority fencing for scheduled incident telemetry responders before expensive retrieval.
- 04b1a1f: Add exact-attempt, workspace-local governed Knowledge proposal/correction
  routing and inactive instruction-policy and preference proposal adapters while
  preserving human activation authority and immutable Knowledge provenance.
- Updated dependencies [a551666]
- Updated dependencies [31231dc]
- Updated dependencies [90c0c3e]
- Updated dependencies [9c4e0b8]
- Updated dependencies [e0e0102]
- Updated dependencies [4d1ed07]
- Updated dependencies [ce3b370]
- Updated dependencies [e98daf6]
- Updated dependencies [b2af2df]
- Updated dependencies [e9e1016]
- Updated dependencies [d7dfc01]
- Updated dependencies [ec00479]
- Updated dependencies [ffbbf4c]
- Updated dependencies [3843825]
- Updated dependencies [1ab8023]
- Updated dependencies [d34dd9a]
- Updated dependencies [79f57b5]
- Updated dependencies [eeb7cb6]
- Updated dependencies [886682d]
- Updated dependencies [234a5e7]
- Updated dependencies [c3f0598]
- Updated dependencies [79f57b5]
- Updated dependencies [d2f172c]
- Updated dependencies [04b1a1f]
- Updated dependencies [c056063]
  - @opengeni/db@1.0.2
  - @opengeni/observability@0.7.8
  - @opengeni/contracts@1.1.0
  - @opengeni/config@0.16.5
  - @opengeni/events@0.3.113
  - @opengeni/runtime@1.0.2
  - @opengeni/documents@0.5.42
  - @opengeni/storage@0.2.97

## 1.0.1

### Patch Changes

- 448117d: Enforce fresh per-object Google Drive ACL authorization across Knowledge
  retrieval and every file-byte consumer, and project only reauthorized,
  principal-free provider citations.
- Updated dependencies [448117d]
  - @opengeni/contracts@1.0.1
  - @opengeni/db@1.0.1
  - @opengeni/documents@0.5.41
  - @opengeni/runtime@1.0.1
  - @opengeni/config@0.16.4
  - @opengeni/events@0.3.112
  - @opengeni/observability@0.7.7
  - @opengeni/storage@0.2.96

## 1.0.0

### Major Changes

- 083387e: Replace the removed per-turn `turnInstructions` system-prefix contract with generic per-message `modelContext` content. This is a breaking release-train cutover: old mutating clients are rejected after migration 0240. Context now enters canonical user history without standard timeline rendering, preserves the persistent prompt-cache prefix, and works across initial, queued, steer, realtime delegation, and transcript handoff paths.

### Patch Changes

- 11913b7: Add separately consented Google Drive editable-artifact publishing with an explicit writable destination, connector-action approval policy, Google-native conversion, and retry-safe provider reconciliation.
- Updated dependencies [083387e]
- Updated dependencies [11913b7]
  - @opengeni/contracts@1.0.0
  - @opengeni/db@1.0.0
  - @opengeni/runtime@1.0.0
  - @opengeni/config@0.16.3
  - @opengeni/documents@0.5.40
  - @opengeni/events@0.3.111
  - @opengeni/observability@0.7.6
  - @opengeni/storage@0.2.95

## 0.28.1

### Patch Changes

- Updated dependencies [944be7f]
- Updated dependencies [499c70c]
  - @opengeni/codex@0.2.17
  - @opengeni/runtime@0.23.1
  - @opengeni/db@0.36.1
  - @opengeni/config@0.16.2
  - @opengeni/documents@0.5.39
  - @opengeni/events@0.3.110
  - @opengeni/storage@0.2.94

## 0.28.0

### Minor Changes

- 6435af7: Add a provider-neutral conversation integration kernel with strict normalized
  identities, inbound envelopes, delivery operations, receipts, outcome safety,
  and deterministic wire projections.

### Patch Changes

- d86610d: Prevent deterministic model-generated worker-spawn failures, hide exhausted nested-agent creation, and show bounded structured session orchestration diagnostics in worker timeline rows while preserving the advanced public REST/SDK create contract.
- d86610d: Show elapsed UTC-hour buckets for the Insights Today range while retaining UTC-day buckets for longer ranges.
- d86610d: Run published HTML artifacts as exact source in an opaque-origin sandbox, raise their UTF-8 ceiling to 4 MiB, and expose reusable React rendering. Add deployment-configurable default and allowed built-in session tools plus configured shared-key delegation fallback.
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [d86610d]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
- Updated dependencies [478d7fe]
  - @opengeni/contracts@0.50.0
  - @opengeni/runtime@0.23.0
  - @opengeni/db@0.36.0
  - @opengeni/config@0.16.1
  - @opengeni/documents@0.5.38
  - @opengeni/events@0.3.109
  - @opengeni/observability@0.7.5
  - @opengeni/storage@0.2.93

## 0.27.2

### Patch Changes

- Updated dependencies [b0b2bed]
- Updated dependencies [a01170c]
  - @opengeni/config@0.16.0
  - @opengeni/contracts@0.49.0
  - @opengeni/runtime@0.22.0
  - @opengeni/db@0.35.1
  - @opengeni/documents@0.5.37
  - @opengeni/storage@0.2.92
  - @opengeni/events@0.3.108
  - @opengeni/observability@0.7.4

## 0.27.1

### Patch Changes

- Updated dependencies [61e0b89]
  - @opengeni/runtime@0.21.2

## 0.27.0

### Minor Changes

- 8beed26: Activate server-authoritative session visibility and content forking. Add user-private session ownership, authority-epoch transitions, explicit cross-workspace fork operations, session-scoped RLS actor propagation, and API authorization that preserves workspace-shared access while enforcing private-session ownership.

### Patch Changes

- 8beed26: Add workspace-governed Slack shared-conversation task policies with durable enforcement and public contracts, and enforce vertical-only agent session authority across core and persistence.
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
- Updated dependencies [8beed26]
  - @opengeni/contracts@0.48.0
  - @opengeni/db@0.35.0
  - @opengeni/config@0.15.1
  - @opengeni/documents@0.5.36
  - @opengeni/events@0.3.107
  - @opengeni/observability@0.7.3
  - @opengeni/runtime@0.21.1
  - @opengeni/storage@0.2.91

## 0.26.0

### Minor Changes

- 1e78f58: Make Facet definitions and bindings authoritative throughout the Integration domain. Public routes, SDK methods, Pack components, owner identities, physical tables, persisted manifests, and runtime projections now use one Facet vocabulary with a maintenance cutover and no compatibility aliases.
- 746bbbe: Add canonical human identities with multiple verified login bindings, revisioned and audited lifecycle operations, immediate session invalidation, fail-closed recovery and collision handling, and metadata-minimal managed identity API routes.
- 1e78f58: Make normalized Plugin, Version, Skill Facet, and component-owner records authoritative for curated and imported Skills. Add reviewed library install, list, update, preview, and uninstall contracts; preserve Pack and Plugin ownership independently; and retire every non-MCP row from the generic capability catalog and installation ledger through a collision-free maintenance migration.

### Patch Changes

- Updated dependencies [1e78f58]
- Updated dependencies [1c4ac69]
- Updated dependencies [1e78f58]
- Updated dependencies [746bbbe]
- Updated dependencies [1e78f58]
- Updated dependencies [9849e25]
- Updated dependencies [1e78f58]
  - @opengeni/config@0.15.0
  - @opengeni/contracts@0.47.0
  - @opengeni/db@0.34.0
  - @opengeni/runtime@0.21.0
  - @opengeni/documents@0.5.35
  - @opengeni/storage@0.2.90
  - @opengeni/events@0.3.106
  - @opengeni/observability@0.7.2

## 0.25.1

### Patch Changes

- Updated dependencies [73d34d6]
- Updated dependencies [3d74340]
  - @opengeni/codex@0.2.16
  - @opengeni/contracts@0.46.0
  - @opengeni/db@0.33.0
  - @opengeni/config@0.14.1
  - @opengeni/runtime@0.20.1
  - @opengeni/documents@0.5.34
  - @opengeni/events@0.3.105
  - @opengeni/observability@0.7.1
  - @opengeni/storage@0.2.89

## 0.25.0

### Minor Changes

- d2def0c: Add the complete browser-native and semantic computer interaction system across managed sandboxes, Connected Machines, attached Chrome, and external browser placements. Ship durable browser identities, authentication repair, network routing, downloads/uploads, shared causal control, public SDK and React workbench surfaces, and one exact MCP/Codemode execution catalog with native Connected Machine access.
- 5215c0e: Add the first-party Fiken connector: a registered-app OAuth flow (`startFikenOAuth` + public callback, Basic-auth code exchange, broker-owned refresh with rotating refresh tokens) and a verified paste-a-token install route, both storing one workspace-owned `fiken.no` connection; explicit-only `fiken_*` first-party MCP tools (reads plus contact-create and idempotent invoice-draft-create); a serialized single-concurrent-request Fiken client; an `api:fiken` capability tile whose connect sheet leads with OAuth and folds the token form behind a toggle; and operator config `OPENGENI_FIKEN_OAUTH_CLIENT_ID`/`_SECRET`.

### Patch Changes

- Updated dependencies [d2def0c]
- Updated dependencies [314c7ba]
- Updated dependencies [5215c0e]
- Updated dependencies [d15d3e8]
- Updated dependencies [d241d13]
- Updated dependencies [3f81608]
- Updated dependencies [733c22f]
- Updated dependencies [42a1242]
  - @opengeni/config@0.14.0
  - @opengeni/contracts@0.45.0
  - @opengeni/db@0.32.0
  - @opengeni/observability@0.7.0
  - @opengeni/runtime@0.20.0
  - @opengeni/documents@0.5.33
  - @opengeni/storage@0.2.88
  - @opengeni/events@0.3.104

## 0.24.1

### Patch Changes

- 5c5ea4a: Add the universal capabilities platform with named API integration instances,
  provider-specific feature bindings, and local runtime adapters.
- Updated dependencies [b57d61f]
- Updated dependencies [5c5ea4a]
- Updated dependencies [98e807e]
  - @opengeni/contracts@0.44.1
  - @opengeni/runtime@0.19.2
  - @opengeni/db@0.31.1
  - @opengeni/config@0.13.2
  - @opengeni/documents@0.5.32
  - @opengeni/events@0.3.103
  - @opengeni/observability@0.6.2
  - @opengeni/storage@0.2.87

## 0.24.0

### Minor Changes

- aeb07f4: Add durable workspace decision publication to verified Slack bot channels with immutable configuration revisions, outbox attempts and receipts, bounded retries and terminal states, admin review/history UX, typed SDK methods, and a post-persistence governed-learning outcome adapter.

### Patch Changes

- 87e9ae6: Add durable Google Drive Changes cursors, Shared Drive-aware delta draining,
  bounded full reconciliation, cursor-invalid repair, and a default-off
  Workspace Events wake seam. Normalize My Drive's root alias before ancestry
  checks and preserve cumulative item, provider-request, and elapsed budgets
  across delta, continuation, and full-repair checkpoints. Carry bounded
  per-object revision floors across delta-to-full and checkpointed full scans so
  older or equal Drive revisions cannot regress accepted metadata/current-version
  state, fail closed on conflicting fallback identities, and keep the first
  observation in one scan generation as a durable monotonic floor. Fence item
  version/metadata writes plus checkpoint and terminal cursor settlement to the
  exact lease, initiating subject, scan, checkpoint generation, and accepted
  floor, so a lost full-page checkpoint cannot replay version 8 as version 7.
- 8b6803a: Make Modal sandbox recovery command-ready and accurately diagnosed, use workspace-only snapshots for new sessions, enforce checkpoint cadence, and publish cached rig images only after an independent cold boot.
- ff7203c: Add a read-only Atlassian Jira and Confluence connector with shared OAuth setup, selected-source live agent search and reads, and optional governed knowledge synchronization.
- Updated dependencies [87e9ae6]
- Updated dependencies [8b6803a]
- Updated dependencies [aeb07f4]
- Updated dependencies [ff7203c]
  - @opengeni/config@0.13.1
  - @opengeni/db@0.31.0
  - @opengeni/contracts@0.44.0
  - @opengeni/runtime@0.19.1
  - @opengeni/documents@0.5.31
  - @opengeni/storage@0.2.86
  - @opengeni/events@0.3.102
  - @opengeni/observability@0.6.1

## 0.23.0

### Minor Changes

- dcfe6eb: Add canonical attempt-scoped CodeMode, browser and computer interaction, and durable collaborative editable artifacts. Agents and humans now share one artifact head through the same application authority; direct MCP and CodeMode support bounded inspection, fenced edits, trusted Office import, and asynchronous export to workspace files. The session UI gains a first-class Artifacts workspace, and React interaction viewers move to an explicit lazy-loadable subpath.

### Patch Changes

- 2f4ce5e: Add durable Seedance video generation with workspace model and funding policy,
  secure media references, retained video artifacts, sandbox materialization,
  OpenGeni-credit and workspace-gateway funding, and SDK/React playback surfaces.
- d1db1d3: Make agent-spawned workers inherit omitted model, reasoning, and latency settings from the exact calling turn so Codex subscription sessions do not silently fall back to OpenGeni-credit models.
- bd5514e: Add explicitly enabled provider-neutral knowledge-source schedules with durable wake provenance, generation-fenced execution checkpoints and index obligations, fail-closed ACL activation seams, no-agent execution, layered pause state, shared schedule administration, and Google Drive source lifecycle integration.
- Updated dependencies [b46f4de]
- Updated dependencies [2f4ce5e]
- Updated dependencies [d55a093]
- Updated dependencies [7954468]
- Updated dependencies [dcfe6eb]
- Updated dependencies [cccc2b3]
- Updated dependencies [96965c2]
- Updated dependencies [a8e44ae]
- Updated dependencies [ad9123b]
- Updated dependencies [eade67f]
- Updated dependencies [31666e2]
- Updated dependencies [bd5514e]
- Updated dependencies [90eea29]
- Updated dependencies [a858835]
- Updated dependencies [5fcad0a]
  - @opengeni/contracts@0.43.0
  - @opengeni/db@0.30.0
  - @opengeni/config@0.13.0
  - @opengeni/runtime@0.19.0
  - @opengeni/observability@0.6.0
  - @opengeni/documents@0.5.30
  - @opengeni/events@0.3.101
  - @opengeni/storage@0.2.85
  - @opengeni/codex@0.2.15

## 0.22.2

### Patch Changes

- 98b94e8: Project physical cancellation immediately from atomic Steer and Pause receipts, then reconcile it against durable queue truth.
- 2cd6dce: Build and reuse version-bound immutable provider images after clean rig verification, with content-hash invalidation and runtime-setup fallback for missing or unsupported providers.
- Updated dependencies [2cd6dce]
  - @opengeni/contracts@0.42.1
  - @opengeni/db@0.29.1
  - @opengeni/runtime@0.18.39
  - @opengeni/config@0.12.10
  - @opengeni/documents@0.5.29
  - @opengeni/events@0.3.100
  - @opengeni/observability@0.5.16
  - @opengeni/storage@0.2.84

## 0.22.1

### Patch Changes

- df985c0: Keep turn-activity heartbeats and the Temporal SDK cancellation throttle at 500
  milliseconds so Pause and Steer retain the full four-second physical-cancellation
  budget for writer drain and receipt-gated replacement admission.

## 0.22.0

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
  - @opengeni/db@0.29.0
  - @opengeni/config@0.12.9
  - @opengeni/documents@0.5.28
  - @opengeni/events@0.3.99
  - @opengeni/observability@0.5.15
  - @opengeni/runtime@0.18.38
  - @opengeni/storage@0.2.83

## 0.21.27

### Patch Changes

- Updated dependencies [bea1e89]
  - @opengeni/runtime@0.18.37

## 0.21.26

### Patch Changes

- Updated dependencies [ef78ecf]
  - @opengeni/contracts@0.41.4
  - @opengeni/runtime@0.18.36
  - @opengeni/config@0.12.8
  - @opengeni/db@0.28.18
  - @opengeni/documents@0.5.27
  - @opengeni/events@0.3.98
  - @opengeni/observability@0.5.14
  - @opengeni/storage@0.2.82

## 0.21.25

### Patch Changes

- Updated dependencies [8485ff5]
- Updated dependencies [dfcf698]
- Updated dependencies [1385585]
  - @opengeni/runtime@0.18.35
  - @opengeni/db@0.28.17
  - @opengeni/contracts@0.41.3
  - @opengeni/observability@0.5.13
  - @opengeni/documents@0.5.26
  - @opengeni/events@0.3.97
  - @opengeni/config@0.12.7
  - @opengeni/storage@0.2.81

## 0.21.24

### Patch Changes

- Updated dependencies [435a4f2]
  - @opengeni/runtime@0.18.34

## 0.21.23

### Patch Changes

- Updated dependencies [e627d88]
  - @opengeni/observability@0.5.12

## 0.21.22

### Patch Changes

- 7f70d33: Bound long-running service memory, upgrade the OpenAI Agents SDK to 0.14.3, and preserve exact provider, streaming, and durable-resume semantics.
- Updated dependencies [e2edfbc]
- Updated dependencies [db82911]
- Updated dependencies [7f70d33]
  - @opengeni/codex@0.2.14
  - @opengeni/config@0.12.6
  - @opengeni/contracts@0.41.2
  - @opengeni/db@0.28.16
  - @opengeni/runtime@0.18.33
  - @opengeni/documents@0.5.25
  - @opengeni/storage@0.2.80
  - @opengeni/events@0.3.96
  - @opengeni/observability@0.5.11

## 0.21.21

### Patch Changes

- Updated dependencies [56f612b]
  - @opengeni/observability@0.5.10
  - @opengeni/runtime@0.18.32

## 0.21.20

### Patch Changes

- Updated dependencies [5806484]
  - @opengeni/db@0.28.15
  - @opengeni/documents@0.5.24
  - @opengeni/events@0.3.95

## 0.21.19

### Patch Changes

- Updated dependencies [b59e5bd]
  - @opengeni/runtime@0.18.31

## 0.21.18

### Patch Changes

- Updated dependencies [81a51ac]
  - @opengeni/db@0.28.14
  - @opengeni/observability@0.5.9
  - @opengeni/documents@0.5.23
  - @opengeni/events@0.3.94

## 0.21.17

### Patch Changes

- 2727236: Make sandbox draining crash-safe with durable capture and teardown ownership, idempotent Modal snapshots, scoped operator holds, parallel Temporal reaping, exact lifecycle errors, and verified Local/Docker workspace recovery.
- Updated dependencies [2727236]
- Updated dependencies [c8eb465]
  - @opengeni/config@0.12.5
  - @opengeni/contracts@0.41.1
  - @opengeni/db@0.28.13
  - @opengeni/runtime@0.18.30
  - @opengeni/documents@0.5.22
  - @opengeni/storage@0.2.79
  - @opengeni/events@0.3.93
  - @opengeni/observability@0.5.8

## 0.21.16

### Patch Changes

- Updated dependencies [e1daf06]
  - @opengeni/events@0.3.92

## 0.21.15

### Patch Changes

- bb9a346: Add token and cache coverage plus nullable provider-rate cost comparisons to Workspace Insights, preserving exact Gateway billing while keeping incomplete configured telemetry unpriced.
- Updated dependencies [bb9a346]
  - @opengeni/config@0.12.4
  - @opengeni/contracts@0.41.0
  - @opengeni/db@0.28.12
  - @opengeni/runtime@0.18.29
  - @opengeni/documents@0.5.21
  - @opengeni/storage@0.2.78
  - @opengeni/events@0.3.91
  - @opengeni/observability@0.5.7

## 0.21.14

### Patch Changes

- Updated dependencies [a2099b1]
  - @opengeni/runtime@0.18.28

## 0.21.13

### Patch Changes

- Updated dependencies [74e7a31]
  - @opengeni/runtime@0.18.27

## 0.21.12

### Patch Changes

- Updated dependencies [909daef]
- Updated dependencies [dec7ada]
  - @opengeni/runtime@0.18.26
  - @opengeni/config@0.12.3
  - @opengeni/db@0.28.11
  - @opengeni/documents@0.5.20
  - @opengeni/storage@0.2.77
  - @opengeni/events@0.3.90

## 0.21.11

### Patch Changes

- Updated dependencies [7d13f51]
- Updated dependencies [7ac558e]
  - @opengeni/config@0.12.2
  - @opengeni/db@0.28.10
  - @opengeni/documents@0.5.19
  - @opengeni/runtime@0.18.25
  - @opengeni/storage@0.2.76
  - @opengeni/events@0.3.89

## 0.21.10

### Patch Changes

- Updated dependencies [fed43cf]
- Updated dependencies [410835e]
  - @opengeni/contracts@0.40.0
  - @opengeni/runtime@0.18.24
  - @opengeni/storage@0.2.75
  - @opengeni/config@0.12.1
  - @opengeni/db@0.28.9
  - @opengeni/documents@0.5.18
  - @opengeni/events@0.3.88
  - @opengeni/observability@0.5.6

## 0.21.9

### Patch Changes

- 5dfb93d: Make Connected Machine command duration unbounded by default over replayable op-stream execution, preserve explicit positive deadlines for constrained deployments, wire and finalize streaming across direct and swapped machine routes, remove the generated service's aggregate memory throttle while retaining accounting and OOM isolation, and bound transient reordering memory by bytes without limiting command resources or output.
- 5dfb93d: Let one Connected Machine agent retain and serve independent connections to multiple OpenGeni workspaces and deployments, with additive connection UX and connection-scoped runtime isolation.
- Updated dependencies [f8eb9f9]
- Updated dependencies [5dfb93d]
- Updated dependencies [200586a]
- Updated dependencies [5dfb93d]
- Updated dependencies [5dfb93d]
  - @opengeni/config@0.12.0
  - @opengeni/runtime@0.18.23
  - @opengeni/contracts@0.39.5
  - @opengeni/db@0.28.8
  - @opengeni/documents@0.5.17
  - @opengeni/storage@0.2.74
  - @opengeni/events@0.3.87
  - @opengeni/observability@0.5.5

## 0.21.8

### Patch Changes

- Updated dependencies [377180c]
  - @opengeni/db@0.28.7
  - @opengeni/documents@0.5.16
  - @opengeni/events@0.3.86

## 0.21.7

### Patch Changes

- 43fa8f4: Expose authorized Codex Apps through the server-authoritative tool catalog and make setup recovery actionable without widening explicit session policies.
- 70ced80: Add an offline-safe Connected Machine enrollment removal lifecycle with credential revocation, durable audit history, guarded route and lease handling, SDK/MCP support, and accessible active-list reconciliation.
- Updated dependencies [43fa8f4]
- Updated dependencies [70ced80]
- Updated dependencies [2c83ce5]
  - @opengeni/runtime@0.18.22
  - @opengeni/contracts@0.39.4
  - @opengeni/db@0.28.6
  - @opengeni/config@0.11.5
  - @opengeni/documents@0.5.15
  - @opengeni/events@0.3.85
  - @opengeni/observability@0.5.4
  - @opengeni/storage@0.2.73

## 0.21.6

### Patch Changes

- Updated dependencies [43d45c6]
  - @opengeni/codex@0.2.13
  - @opengeni/config@0.11.4
  - @opengeni/db@0.28.5
  - @opengeni/runtime@0.18.21
  - @opengeni/documents@0.5.14
  - @opengeni/storage@0.2.72
  - @opengeni/events@0.3.84

## 0.21.5

### Patch Changes

- fc7cc08: Normalize established-session composer resources through the same canonical boundary used by Send and Steer.
- 5d8bb99: Allow scheduled tasks to target and durably wake one authorized existing session without creating a helper session or replacing its goal.
- Updated dependencies [b783f12]
- Updated dependencies [ece124b]
- Updated dependencies [7a84e1b]
- Updated dependencies [5d8bb99]
- Updated dependencies [238fb7e]
- Updated dependencies [af24281]
- Updated dependencies [34c5cdb]
  - @opengeni/runtime@0.18.20
  - @opengeni/db@0.28.4
  - @opengeni/contracts@0.39.3
  - @opengeni/config@0.11.3
  - @opengeni/documents@0.5.13
  - @opengeni/events@0.3.83
  - @opengeni/observability@0.5.3
  - @opengeni/storage@0.2.71

## 0.21.4

### Patch Changes

- 7dbd057: Preserve provider-defined repository clone paths and centralize provider-declared `.git` alias semantics across resource identity and credential routing.
- 30a0b9a: Preserve internal content exactly, replace heuristic rewriting with lossless persistence, and keep public telemetry on reviewed structural projections.
- c3876d4: Preserve sliding managed-session renewal cookies on protected API responses so active browser sessions do not expire at their original sign-in boundary.
- 23de73b: Add explicitly permissioned, audited plaintext reads for encrypted workspace variable-set values across REST, SDK, React, MCP, and UI surfaces.
- Updated dependencies [1fbb6e7]
- Updated dependencies [7dbd057]
- Updated dependencies [78a1577]
- Updated dependencies [30a0b9a]
- Updated dependencies [23de73b]
- Updated dependencies [1503151]
- Updated dependencies [0b23696]
- Updated dependencies [4c7b956]
- Updated dependencies [42c04ce]
- Updated dependencies [a296081]
  - @opengeni/runtime@0.18.19
  - @opengeni/contracts@0.39.2
  - @opengeni/observability@0.5.2
  - @opengeni/codex@0.2.12
  - @opengeni/db@0.28.3
  - @opengeni/events@0.3.82
  - @opengeni/config@0.11.2
  - @opengeni/documents@0.5.12
  - @opengeni/storage@0.2.70

## 0.21.3

### Patch Changes

- 41f7ae3: Treat the SDK's exact UnixLocal missing-workspace proof as provider loss so stale local leases can recover or drain cleanly, and expose ordinary sandbox-operation availability separately from live attach/swap readiness.
- ce823ce: Replace first-party MCP mutation entity echoes with strict, versioned compact
  receipts; add bounded scheduled-task list/detail projections and preserve worker
  session references across receipt and legacy timeline results.
- Updated dependencies [110d255]
- Updated dependencies [41f7ae3]
- Updated dependencies [5d1d0c2]
- Updated dependencies [ce823ce]
  - @opengeni/db@0.28.2
  - @opengeni/runtime@0.18.18
  - @opengeni/events@0.3.81
  - @opengeni/contracts@0.39.1
  - @opengeni/documents@0.5.11
  - @opengeni/config@0.11.1
  - @opengeni/observability@0.5.1
  - @opengeni/storage@0.2.69

## 0.21.2

### Patch Changes

- Updated dependencies [33166b0]
  - @opengeni/observability@0.5.0

## 0.21.1

### Patch Changes

- Updated dependencies [55f6ad0]
- Updated dependencies [18eea76]
  - @opengeni/db@0.28.1
  - @opengeni/runtime@0.18.17
  - @opengeni/documents@0.5.10
  - @opengeni/events@0.3.80

## 0.21.0

### Minor Changes

- 6eb0b23: Add production resumable composer transcription with exact-subject durable
  manifests, idempotent SHA-256 chunk uploads, bounded ffmpeg segmentation, one
  recording-wide provider pin, persisted retryable segment results, deterministic
  assembly, cross-browser SDK recovery, object-ledger cleanup, and expiry purging
  of transcript metadata after every provider object is confirmed deleted. Legacy
  one-shot voice input remains compatible.

### Patch Changes

- Updated dependencies [49c7f9c]
- Updated dependencies [5b6d36e]
- Updated dependencies [6eb0b23]
- Updated dependencies [5b6d36e]
  - @opengeni/db@0.28.0
  - @opengeni/config@0.11.0
  - @opengeni/contracts@0.39.0
  - @opengeni/runtime@0.18.16
  - @opengeni/documents@0.5.9
  - @opengeni/events@0.3.79
  - @opengeni/storage@0.2.68
  - @opengeni/observability@0.4.17

## 0.20.17

### Patch Changes

- Updated dependencies [cbf165a]
  - @opengeni/db@0.27.12
  - @opengeni/documents@0.5.8
  - @opengeni/events@0.3.78

## 0.20.16

### Patch Changes

- Updated dependencies [8135dbb]
- Updated dependencies [17643a5]
  - @opengeni/config@0.10.14
  - @opengeni/db@0.27.11
  - @opengeni/documents@0.5.7
  - @opengeni/runtime@0.18.15
  - @opengeni/storage@0.2.67
  - @opengeni/events@0.3.77

## 0.20.15

### Patch Changes

- Updated dependencies [c6c9acb]
  - @opengeni/runtime@0.18.14

## 0.20.14

### Patch Changes

- 69bc207: Keep Codex history canonical across subscriptions and providers, separate optional owner-designated Codex Apps authority from inference allocation, and fence Apps authorization through each remote request.
- Updated dependencies [69bc207]
- Updated dependencies [144fd9e]
- Updated dependencies [c0f8e40]
  - @opengeni/codex@0.2.11
  - @opengeni/db@0.27.10
  - @opengeni/runtime@0.18.13
  - @opengeni/contracts@0.38.3
  - @opengeni/config@0.10.13
  - @opengeni/documents@0.5.6
  - @opengeni/events@0.3.76
  - @opengeni/observability@0.4.16
  - @opengeni/storage@0.2.66

## 0.20.13

### Patch Changes

- Updated dependencies [8105c25]
  - @opengeni/runtime@0.18.12

## 0.20.12

### Patch Changes

- 4502474: Add workspace-default and explicitly personal ownership for first-party social connections, preserve causal personal authority for agent work, and retain actionable structured gateway errors.
- ee79969: Repair release-head recovery when GitHub emits duplicate legacy check projections.
- Updated dependencies [4502474]
- Updated dependencies [1ea5e62]
  - @opengeni/contracts@0.38.2
  - @opengeni/db@0.27.9
  - @opengeni/runtime@0.18.11
  - @opengeni/config@0.10.12
  - @opengeni/documents@0.5.5
  - @opengeni/events@0.3.75
  - @opengeni/observability@0.4.15
  - @opengeni/storage@0.2.65

## 0.20.11

### Patch Changes

- dfa3aef: Preserve Steer priority through provider recovery and repair interrupted attempts durably.
- Updated dependencies [dfa3aef]
  - @opengeni/db@0.27.8
  - @opengeni/documents@0.5.4
  - @opengeni/events@0.3.74

## 0.20.10

### Patch Changes

- c29fd4c: Bound MCP OAuth callbacks through token exchange and persistence, return safe stage-specific failures to the capabilities UI, and replace incompatible dynamic client registrations with a compare-and-swap update.
- Updated dependencies [c29fd4c]
  - @opengeni/db@0.27.7
  - @opengeni/documents@0.5.3
  - @opengeni/events@0.3.73

## 0.20.9

### Patch Changes

- 664c1d8: Bound MCP OAuth setup with an absolute server deadline, abort stalled response streams, and preserve safe stage-specific API error details in SDK clients.
  - @opengeni/db@0.27.6
  - @opengeni/runtime@0.18.10
  - @opengeni/documents@0.5.2
  - @opengeni/events@0.3.72

## 0.20.8

### Patch Changes

- Updated dependencies [c9d8b69]
  - @opengeni/contracts@0.38.1
  - @opengeni/db@0.27.5
  - @opengeni/config@0.10.11
  - @opengeni/documents@0.5.1
  - @opengeni/events@0.3.71
  - @opengeni/observability@0.4.14
  - @opengeni/runtime@0.18.9
  - @opengeni/storage@0.2.64

## 0.20.7

### Patch Changes

- Updated dependencies [b6e39fc]
- Updated dependencies [bef5920]
  - @opengeni/db@0.27.4
  - @opengeni/config@0.10.10
  - @opengeni/contracts@0.38.0
  - @opengeni/documents@0.5.0
  - @opengeni/events@0.3.70
  - @opengeni/runtime@0.18.8
  - @opengeni/storage@0.2.63
  - @opengeni/observability@0.4.13

## 0.20.6

### Patch Changes

- 4976e1c: Fix DNS-pinned OAuth response streaming under Bun and expose X as a built-in workspace social capability.
- Updated dependencies [d5df927]
  - @opengeni/documents@0.4.1
  - @opengeni/db@0.27.3
  - @opengeni/runtime@0.18.7
  - @opengeni/events@0.3.69

## 0.20.5

### Patch Changes

- Updated dependencies [fd13ba9]
  - @opengeni/contracts@0.37.0
  - @opengeni/documents@0.4.0
  - @opengeni/config@0.10.9
  - @opengeni/db@0.27.2
  - @opengeni/events@0.3.68
  - @opengeni/observability@0.4.12
  - @opengeni/runtime@0.18.6
  - @opengeni/storage@0.2.62

## 0.20.4

### Patch Changes

- Updated dependencies [abe0de6]
  - @opengeni/config@0.10.8
  - @opengeni/contracts@0.36.1
  - @opengeni/db@0.27.1
  - @opengeni/documents@0.3.4
  - @opengeni/runtime@0.18.5
  - @opengeni/storage@0.2.61
  - @opengeni/events@0.3.67
  - @opengeni/observability@0.4.11

## 0.20.3

### Patch Changes

- Updated dependencies [00f7d3b]
  - @opengeni/contracts@0.36.0
  - @opengeni/db@0.27.0
  - @opengeni/config@0.10.7
  - @opengeni/documents@0.3.3
  - @opengeni/events@0.3.66
  - @opengeni/observability@0.4.10
  - @opengeni/runtime@0.18.4
  - @opengeni/storage@0.2.60

## 0.20.2

### Patch Changes

- Updated dependencies [b121e7c]
  - @opengeni/contracts@0.35.0
  - @opengeni/db@0.26.0
  - @opengeni/config@0.10.6
  - @opengeni/documents@0.3.2
  - @opengeni/events@0.3.65
  - @opengeni/observability@0.4.9
  - @opengeni/runtime@0.18.3
  - @opengeni/storage@0.2.59

## 0.20.1

### Patch Changes

- Updated dependencies [b83af7a]
  - @opengeni/contracts@0.34.0
  - @opengeni/db@0.25.0
  - @opengeni/config@0.10.5
  - @opengeni/documents@0.3.1
  - @opengeni/events@0.3.64
  - @opengeni/observability@0.4.8
  - @opengeni/runtime@0.18.2
  - @opengeni/storage@0.2.58

## 0.20.0

### Minor Changes

- d1f0c3d: Add immutable organization, workspace, and initiating-user personal authority to Documents and chunks; filter retrieval by exact account and authority before ranking; require exact account-admin authority for organization publication; and preserve authority through a drained API, worker, and indexing-workflow cutover.

### Patch Changes

- Updated dependencies [d1f0c3d]
- Updated dependencies [1d0f2ae]
- Updated dependencies [088d7cb]
- Updated dependencies [74bd3a5]
- Updated dependencies [3e4842d]
  - @opengeni/contracts@0.33.0
  - @opengeni/documents@0.3.0
  - @opengeni/db@0.24.0
  - @opengeni/config@0.10.4
  - @opengeni/runtime@0.18.1
  - @opengeni/events@0.3.63
  - @opengeni/observability@0.4.7
  - @opengeni/storage@0.2.57

## 0.19.0

### Minor Changes

- 13b961e: Add an atomic terminal session-subtree cancellation command that drains queued work, fences concurrent prompts and child creation, interrupts live attempts, durably reports cancelled children to surviving parents, and exposes the operation through the API/core/SDK control surface.
- e03397d: Freeze workspace instruction policies and structured preference descriptors at
  the accepted logical-turn boundary, add immutable per-session policy roles, and
  compose the resulting exact-attempt governance into agent and compaction prompts.

### Patch Changes

- Updated dependencies [13b961e]
- Updated dependencies [ecc4288]
- Updated dependencies [e03397d]
- Updated dependencies [4f15920]
- Updated dependencies [acfcf38]
- Updated dependencies [3baaebd]
  - @opengeni/contracts@0.32.0
  - @opengeni/db@0.23.0
  - @opengeni/runtime@0.18.0
  - @opengeni/codex@0.2.10
  - @opengeni/config@0.10.3
  - @opengeni/documents@0.2.72
  - @opengeni/events@0.3.62
  - @opengeni/observability@0.4.6
  - @opengeni/storage@0.2.56

## 0.18.2

### Patch Changes

- e62495f: Allow session creators to explicitly opt out of a workspace default rig, and make live release acceptance prove its fixture command completed before waiting for a workspace capture.
- Updated dependencies [e62495f]
- Updated dependencies [b4982fa]
- Updated dependencies [b4982fa]
- Updated dependencies [70e6d56]
  - @opengeni/contracts@0.31.2
  - @opengeni/config@0.10.2
  - @opengeni/runtime@0.17.2
  - @opengeni/db@0.22.3
  - @opengeni/documents@0.2.71
  - @opengeni/events@0.3.61
  - @opengeni/observability@0.4.5
  - @opengeni/storage@0.2.55

## 0.18.1

### Patch Changes

- 9c4d73d: Add curated OpenGeni-credit and workspace-key Vercel AI Gateway model paths for
  DeepSeek V4 Flash and Kimi K3, including exact provider routing, cache-aware
  pricing and metering, Responses tool continuity, provider-blind catalog UX, and
  stable remote-compaction cache prefixes.
- Updated dependencies [9c4d73d]
  - @opengeni/config@0.10.1
  - @opengeni/contracts@0.31.1
  - @opengeni/db@0.22.2
  - @opengeni/runtime@0.17.1
  - @opengeni/documents@0.2.70
  - @opengeni/storage@0.2.54
  - @opengeni/events@0.3.60
  - @opengeni/observability@0.4.4

## 0.18.0

### Minor Changes

- 8b3e46f: Allow a digest-pinned capability-pack sandbox image to bind an immutable Modal image ID. OpenGeni now preserves the logical OCI digest on the lease, starts the provider-native image through `ModalImageSelector.fromId`, records the actual ID in the Modal session envelope, clears lower-precedence IDs when a rig overrides the image, and keeps catalog image metadata aligned with the runtime manifest.

### Patch Changes

- Updated dependencies [8b3e46f]
  - @opengeni/config@0.10.0
  - @opengeni/contracts@0.31.0
  - @opengeni/runtime@0.17.0
  - @opengeni/db@0.22.1
  - @opengeni/documents@0.2.69
  - @opengeni/storage@0.2.53
  - @opengeni/events@0.3.59
  - @opengeni/observability@0.4.3

## 0.17.3

### Patch Changes

- c4a0031: Add a fail-closed, secret-redacted, byte-bounded Workspace Memory Slack
  publication policy and immutable projection contract, including deterministic
  denial for secret-bearing selectors, malformed projection input, and
  self-referential change lineage.
- Updated dependencies [e07eb52]
- Updated dependencies [4fcb6af]
  - @opengeni/db@0.22.0
  - @opengeni/runtime@0.16.3
  - @opengeni/documents@0.2.68
  - @opengeni/events@0.3.58

## 0.17.2

### Patch Changes

- Updated dependencies [6500589]
  - @opengeni/documents@0.2.67

## 0.17.1

### Patch Changes

- Updated dependencies [2321119]
  - @opengeni/contracts@0.30.0
  - @opengeni/db@0.21.0
  - @opengeni/config@0.9.3
  - @opengeni/documents@0.2.66
  - @opengeni/events@0.3.57
  - @opengeni/observability@0.4.2
  - @opengeni/runtime@0.16.2
  - @opengeni/storage@0.2.52

## 0.17.0

### Minor Changes

- dd71248: Make workspace-owned MCP OAuth connections the default, add explicit personal
  connection ownership, and preserve exact delegated personal authority across
  turns, child sessions, goals, schedules, retries, and recovery with safe
  tool-level degradation when a personal connection is unavailable.

### Patch Changes

- Updated dependencies [f4fa05c]
- Updated dependencies [dd71248]
- Updated dependencies [03ed7eb]
  - @opengeni/runtime@0.16.1
  - @opengeni/contracts@0.29.0
  - @opengeni/db@0.20.0
  - @opengeni/config@0.9.2
  - @opengeni/documents@0.2.65
  - @opengeni/events@0.3.56
  - @opengeni/observability@0.4.1
  - @opengeni/storage@0.2.51

## 0.16.3

### Patch Changes

- Updated dependencies [38ba6bc]
  - @opengeni/observability@0.4.0
  - @opengeni/runtime@0.16.0

## 0.16.2

### Patch Changes

- Updated dependencies [1a2d41f]
  - @opengeni/db@0.19.0
  - @opengeni/documents@0.2.64
  - @opengeni/events@0.3.55

## 0.16.1

### Patch Changes

- Updated dependencies [659b3ff]
  - @opengeni/contracts@0.28.1
  - @opengeni/db@0.18.1
  - @opengeni/config@0.9.1
  - @opengeni/documents@0.2.63
  - @opengeni/events@0.3.54
  - @opengeni/runtime@0.15.3
  - @opengeni/storage@0.2.50

## 0.16.0

### Minor Changes

- 5a4c559: Add first-party X and Reddit social connectors: OAuth connect flows (X PKCE
  S256, Reddit permanent grant) with encrypted token storage and just-in-time
  refresh, live first-party MCP tools (search, mentions, thread fetch, own-post
  sync, permission-gated reply publishing), a reddit provider in the marketing
  pack, operator config via OPENGENI_SOCIAL_OAUTH_CLIENTS_JSON, and SDK
  startSocialOAuth/listSocialConnections.

### Patch Changes

- Updated dependencies [d4d8960]
- Updated dependencies [ec0bc02]
- Updated dependencies [3b8d653]
- Updated dependencies [5a4c559]
  - @opengeni/contracts@0.28.0
  - @opengeni/db@0.18.0
  - @opengeni/config@0.9.0
  - @opengeni/runtime@0.15.2
  - @opengeni/documents@0.2.62
  - @opengeni/events@0.3.53
  - @opengeni/storage@0.2.49

## 0.15.1

### Patch Changes

- Updated dependencies [8243ffe]
  - @opengeni/config@0.8.1
  - @opengeni/db@0.17.1
  - @opengeni/documents@0.2.61
  - @opengeni/runtime@0.15.1
  - @opengeni/storage@0.2.48
  - @opengeni/events@0.3.52

## 0.15.0

### Minor Changes

- 1ec9912: Add generic, versioned workspace artifacts with content-addressed HTML storage, a static HTML/CSS renderer, rollback history, and first-party agent publishing tools. JavaScript and active or navigation-capable markup are removed from the initial renderer until executable artifacts have a stronger isolation boundary.

### Patch Changes

- dcc35c5: Add authenticated Slack mentions, commands, message shortcuts, atomically private bot-DM sessions, durable thread continuation, and globally bounded idempotent progress delivery.
- Updated dependencies [dcc35c5]
- Updated dependencies [1ec9912]
  - @opengeni/config@0.8.0
  - @opengeni/contracts@0.27.0
  - @opengeni/db@0.17.0
  - @opengeni/runtime@0.15.0
  - @opengeni/documents@0.2.60
  - @opengeni/storage@0.2.47
  - @opengeni/events@0.3.51

## 0.14.4

### Patch Changes

- Updated dependencies [cb4d78d]
  - @opengeni/runtime@0.14.16

## 0.14.3

### Patch Changes

- c52acc0: Ship Fast latency mode with turn-column inheritance, Codex ChatGPT honor-skip for response service_tier, and model picker UX polish.
- Updated dependencies [c52acc0]
  - @opengeni/codex@0.2.9
  - @opengeni/config@0.7.22
  - @opengeni/contracts@0.26.1
  - @opengeni/db@0.16.2
  - @opengeni/runtime@0.14.15
  - @opengeni/documents@0.2.59
  - @opengeni/storage@0.2.46
  - @opengeni/events@0.3.50

## 0.14.2

### Patch Changes

- Updated dependencies [11cdf20]
  - @opengeni/runtime@0.14.14

## 0.14.1

### Patch Changes

- Updated dependencies [02fb98c]
  - @opengeni/db@0.16.1
  - @opengeni/documents@0.2.58
  - @opengeni/events@0.3.49

## 0.14.0

### Minor Changes

- f413e6c: Add real Workspace Insights: durable `model_call_facts` after authoritative
  `agent.model.usage`, a `workspace:admin` insights API over usage_events + facts +
  live joins, SDK client, and a web console that drops mock rollups for honest
  UTC credit/token/cache/warm/caps reporting.

### Patch Changes

- Updated dependencies [b5175a8]
- Updated dependencies [f413e6c]
  - @opengeni/db@0.16.0
  - @opengeni/contracts@0.26.0
  - @opengeni/documents@0.2.57
  - @opengeni/events@0.3.48
  - @opengeni/config@0.7.21
  - @opengeni/runtime@0.14.13
  - @opengeni/storage@0.2.45

## 0.13.10

### Patch Changes

- 0199108: Harden the workspace Slack bot with one fail-closed scope policy, deterministic legacy connection selection, and durable replay-safe message deletion operation identities.
- 42428a2: Add per-session Codex remote compaction v2 (`remote_v2` / `portable`), with UI landmarks, Codex-only model locking, and opaque token accounting aligned to Codex CLI.
- Updated dependencies [0199108]
- Updated dependencies [42428a2]
- Updated dependencies [7b65614]
- Updated dependencies [b2e975f]
- Updated dependencies [9f3b931]
  - @opengeni/contracts@0.25.0
  - @opengeni/db@0.15.6
  - @opengeni/runtime@0.14.12
  - @opengeni/config@0.7.20
  - @opengeni/storage@0.2.44
  - @opengeni/documents@0.2.56
  - @opengeni/events@0.3.47

## Unreleased

### Minor Changes

- Add `TranscriptionService` / `TranscriptionProvider` port and optional
  `AppDependencies.transcription` for native workspace voice-input transcription.
- Allow `available({ workspaceId })` so providers can require a workspace-attached
  credential during selection (Codex subscription STT).

## 0.13.9

### Patch Changes

- 710b081: Keep sessions usable when a previously selected MCP capability is disconnected or removed. Unavailable historical refs remain visible in effective policy but are omitted from executable tools, and the agent receives a bounded turn-level warning not to claim access to the missing source.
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
  - @opengeni/db@0.15.5
  - @opengeni/runtime@0.14.11
  - @opengeni/documents@0.2.55
  - @opengeni/events@0.3.46
  - @opengeni/storage@0.2.43

## 0.13.8

### Patch Changes

- Updated dependencies [84fb671]
- Updated dependencies [96eb64b]
  - @opengeni/db@0.15.4
  - @opengeni/config@0.7.18
  - @opengeni/contracts@0.24.2
  - @opengeni/runtime@0.14.10
  - @opengeni/storage@0.2.42
  - @opengeni/documents@0.2.54
  - @opengeni/events@0.3.45

## 0.13.7

### Patch Changes

- Updated dependencies [510eae3]
  - @opengeni/db@0.15.3
  - @opengeni/documents@0.2.53
  - @opengeni/events@0.3.44

## 0.13.6

### Patch Changes

- Updated dependencies [3450ee5]
- Updated dependencies [ddff8db]
- Updated dependencies [0a9a6eb]
  - @opengeni/runtime@0.14.9
  - @opengeni/contracts@0.24.1
  - @opengeni/db@0.15.2
  - @opengeni/documents@0.2.52
  - @opengeni/config@0.7.17
  - @opengeni/storage@0.2.41
  - @opengeni/events@0.3.43

## 0.13.5

### Patch Changes

- Updated dependencies [6d167f4]
  - @opengeni/codex@0.2.8
  - @opengeni/db@0.15.1
  - @opengeni/config@0.7.16
  - @opengeni/runtime@0.14.8
  - @opengeni/documents@0.2.51
  - @opengeni/events@0.3.42
  - @opengeni/storage@0.2.40

## 0.13.4

### Patch Changes

- Updated dependencies [a19971e]
- Updated dependencies [1f6f13f]
  - @opengeni/config@0.7.15
  - @opengeni/contracts@0.24.0
  - @opengeni/db@0.15.0
  - @opengeni/runtime@0.14.7
  - @opengeni/documents@0.2.50
  - @opengeni/storage@0.2.39
  - @opengeni/events@0.3.41

## 0.13.3

### Patch Changes

- Updated dependencies [848287f]
- Updated dependencies [2a7900f]
- Updated dependencies [821f664]
  - @opengeni/db@0.14.7
  - @opengeni/runtime@0.14.6
  - @opengeni/documents@0.2.49
  - @opengeni/events@0.3.40

## 0.13.2

### Patch Changes

- Updated dependencies [2aca964]
  - @opengeni/db@0.14.6
  - @opengeni/documents@0.2.48
  - @opengeni/events@0.3.39

## 0.13.1

### Patch Changes

- Updated dependencies [ad0bdc3]
  - @opengeni/contracts@0.23.1
  - @opengeni/db@0.14.5
  - @opengeni/config@0.7.14
  - @opengeni/documents@0.2.47
  - @opengeni/events@0.3.38
  - @opengeni/runtime@0.14.5
  - @opengeni/storage@0.2.38

## 0.13.0

### Minor Changes

- 1973d2a: Treat provider-native web search as an always-on runtime capability whenever
  the selected provider supports it. Session MCP selection no longer disables
  native search.
- 8478e60: Default workspace-tracking sessions to every configured MCP server while
  preserving exact explicit API allow-lists. Keep OpenGeni's internal carrier and
  default-on Files surface out of the web picker's visible choices and counts.
  Settle provider-native web searches from their own terminal status, render each
  web action truthfully, keep completed searches before the answer they informed,
  and hide unresolved private citation handles from the human timeline.

### Patch Changes

- bcb50cf: Thread the configured Connected Machine control and exec deadlines through
  `run_on`, and return truthful typed timeout/deadline command receipts without
  replaying ambiguous execution.
- Updated dependencies [ea38a4c]
- Updated dependencies [39b1b84]
- Updated dependencies [bcb50cf]
  - @opengeni/db@0.14.4
  - @opengeni/runtime@0.14.4
  - @opengeni/documents@0.2.46
  - @opengeni/events@0.3.37

## 0.12.10

### Patch Changes

- Updated dependencies [33dc88f]
- Updated dependencies [36451c6]
  - @opengeni/contracts@0.23.0
  - @opengeni/config@0.7.13
  - @opengeni/runtime@0.14.3
  - @opengeni/db@0.14.3
  - @opengeni/documents@0.2.45
  - @opengeni/events@0.3.36
  - @opengeni/storage@0.2.37

## 0.12.9

### Patch Changes

- 47a0927: Authorize first-party MCP Pause, Resume, and Agent Steer commands exactly once at the canonical command boundary instead of repeating the embedding host authorization call before persistence.
- 1c4018e: Replace one-turn tool overrides with one durable session tool policy, expose
  OpenGeni-native tools in the same selection, default available tools on, and
  render delivered machine inputs as compact typed timeline updates instead of
  raw protocol JSON.
- Updated dependencies [1c4018e]
  - @opengeni/config@0.7.12
  - @opengeni/contracts@0.22.1
  - @opengeni/db@0.14.2
  - @opengeni/documents@0.2.44
  - @opengeni/runtime@0.14.2
  - @opengeni/storage@0.2.36
  - @opengeni/events@0.3.35

## 0.12.8

### Patch Changes

- Updated dependencies [6908a7a]
  - @opengeni/db@0.14.1
  - @opengeni/documents@0.2.43
  - @opengeni/events@0.3.34

## 0.12.7

### Patch Changes

- f2eebc8: Route Codex Apps through the durable per-session MCP tool policy so exact
  allowlists cannot be widened by a runtime credential overlay.

## 0.12.6

### Patch Changes

- dfc3235: Separate first-party MCP authorization from exact per-session tool visibility, add fail-closed registration policy, and isolate file download URLs on the files MCP surface.
- Updated dependencies [29ad09b]
- Updated dependencies [b2e23f3]
- Updated dependencies [dfc3235]
  - @opengeni/contracts@0.22.0
  - @opengeni/db@0.14.0
  - @opengeni/runtime@0.14.1
  - @opengeni/config@0.7.11
  - @opengeni/documents@0.2.42
  - @opengeni/events@0.3.33
  - @opengeni/storage@0.2.35

## 0.12.5

### Patch Changes

- 519d93c: Add validated inline per-session skills and discover skills directly from already-materialized repository resources.
- 7b962a6: Honor valid delegated worker access in local mode so signed session and turn metadata, along with narrowed permissions, reach first-party MCP tools.
- Updated dependencies [519d93c]
  - @opengeni/contracts@0.21.0
  - @opengeni/runtime@0.14.0
  - @opengeni/config@0.7.10
  - @opengeni/db@0.13.4
  - @opengeni/documents@0.2.41
  - @opengeni/events@0.3.32
  - @opengeni/storage@0.2.34

## 0.12.4

### Patch Changes

- 110bb77: Enforce exact-subject ownership for personal OAuth capabilities and add secure direct OAuth installation for the separate workspace OpenGeni Slack bot.
- Updated dependencies [110bb77]
  - @opengeni/config@0.7.9
  - @opengeni/contracts@0.20.2
  - @opengeni/db@0.13.3
  - @opengeni/runtime@0.13.14
  - @opengeni/documents@0.2.40
  - @opengeni/storage@0.2.33
  - @opengeni/events@0.3.31

## 0.12.3

### Patch Changes

- Updated dependencies [8b8545e]
  - @opengeni/db@0.13.2
  - @opengeni/documents@0.2.39
  - @opengeni/events@0.3.30

## 0.12.2

### Patch Changes

- Updated dependencies [f92af07]
  - @opengeni/runtime@0.13.13

## 0.12.1

### Patch Changes

- Updated dependencies [ffd246c]
  - @opengeni/contracts@0.20.1
  - @opengeni/runtime@0.13.12
  - @opengeni/config@0.7.8
  - @opengeni/db@0.13.1
  - @opengeni/documents@0.2.38
  - @opengeni/events@0.3.29
  - @opengeni/storage@0.2.32

## 0.12.0

### Minor Changes

- 5511c24: Add a secure workspace-shared OpenGeni Slack bot connection with schema-backed verified-install eligibility, immutable team/bot identity across reinstall, idempotent post-operation convergence, exact scope validation, first-party channel/history/user/post tools, explicit scheduled-task routing and rebinding, and install/reinstall/recovery UI and documentation.

### Patch Changes

- fd764e0: Route direct file, Git, and terminal calls to a machine-targeted session from the first request without creating a phantom provider lease, and make token-driven agent installation replace stale enrollment credentials.
- Updated dependencies [06a5801]
- Updated dependencies [9326255]
- Updated dependencies [5511c24]
  - @opengeni/contracts@0.20.0
  - @opengeni/db@0.13.0
  - @opengeni/config@0.7.7
  - @opengeni/documents@0.2.37
  - @opengeni/events@0.3.28
  - @opengeni/runtime@0.13.11
  - @opengeni/storage@0.2.31

## 0.11.8

### Patch Changes

- c135339: Persist safe new-session defaults after successful creates while preserving explicit tool-policy semantics and revalidating stale workspace resources before reuse.
- Updated dependencies [9a8f793]
- Updated dependencies [c135339]
- Updated dependencies [543bb26]
- Updated dependencies [8356146]
  - @opengeni/contracts@0.19.4
  - @opengeni/db@0.12.6
  - @opengeni/runtime@0.13.10
  - @opengeni/config@0.7.6
  - @opengeni/documents@0.2.36
  - @opengeni/events@0.3.27
  - @opengeni/storage@0.2.30

## 0.11.7

### Patch Changes

- Updated dependencies [a0f2442]
  - @opengeni/contracts@0.19.3
  - @opengeni/config@0.7.5
  - @opengeni/db@0.12.5
  - @opengeni/documents@0.2.35
  - @opengeni/events@0.3.26
  - @opengeni/runtime@0.13.9
  - @opengeni/storage@0.2.29

## 0.11.6

### Patch Changes

- 85cb323: Restore provider-native web search for workspace-default Codex sessions while preserving explicit
  tool narrowing, child policy ceilings, version-fenced policy adoption, and structured URL citations.
- Updated dependencies [85cb323]
  - @opengeni/config@0.7.4
  - @opengeni/contracts@0.19.2
  - @opengeni/db@0.12.4
  - @opengeni/documents@0.2.34
  - @opengeni/runtime@0.13.8
  - @opengeni/storage@0.2.28
  - @opengeni/events@0.3.25

## 0.11.5

### Patch Changes

- Updated dependencies [1386679]
- Updated dependencies [b7290a3]
- Updated dependencies [dcde939]
- Updated dependencies [5685f32]
- Updated dependencies [de20184]
  - @opengeni/db@0.12.3
  - @opengeni/runtime@0.13.7
  - @opengeni/config@0.7.3
  - @opengeni/contracts@0.19.1
  - @opengeni/documents@0.2.33
  - @opengeni/events@0.3.24
  - @opengeni/storage@0.2.27

## 0.11.4

### Patch Changes

- Updated dependencies [7c6aa7c]
  - @opengeni/config@0.7.2
  - @opengeni/db@0.12.2
  - @opengeni/documents@0.2.32
  - @opengeni/runtime@0.13.6
  - @opengeni/storage@0.2.26
  - @opengeni/events@0.3.23

## 0.11.3

### Patch Changes

- Updated dependencies [d03ee4b]
  - @opengeni/runtime@0.13.5

## 0.11.2

### Patch Changes

- Updated dependencies [55c6559]
- Updated dependencies [ac20b93]
  - @opengeni/config@0.7.1
  - @opengeni/runtime@0.13.4
  - @opengeni/db@0.12.1
  - @opengeni/documents@0.2.31
  - @opengeni/storage@0.2.25
  - @opengeni/events@0.3.22

## 0.11.1

### Patch Changes

- Updated dependencies [43e3503]
  - @opengeni/runtime@0.13.3

## 0.11.0

### Minor Changes

- 46bac05: Enforce a configurable inclusive nested-agent depth at the transactional
  session-creation boundary with a server default of three. Persist immutable
  lineage and policy snapshots, and return idempotent typed denial evidence without
  creating run, workflow, sandbox, usage, or billing artifacts.

### Patch Changes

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

- Updated dependencies [c549ed8]
- Updated dependencies [46bac05]
- Updated dependencies [860de22]
- Updated dependencies [5b57a2d]
  - @opengeni/contracts@0.19.0
  - @opengeni/db@0.12.0
  - @opengeni/config@0.7.0
  - @opengeni/runtime@0.13.2
  - @opengeni/documents@0.2.30
  - @opengeni/events@0.3.21
  - @opengeni/storage@0.2.24

## 0.10.1

### Patch Changes

- Updated dependencies [744a93d]
- Updated dependencies [0ed0f01]
- Updated dependencies [b32938f]
  - @opengeni/config@0.6.10
  - @opengeni/contracts@0.18.1
  - @opengeni/db@0.11.0
  - @opengeni/documents@0.2.29
  - @opengeni/runtime@0.13.1
  - @opengeni/storage@0.2.23
  - @opengeni/events@0.3.20

## 0.10.0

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

- Updated dependencies [0d60720]
- Updated dependencies [bdd531c]
  - @opengeni/config@0.6.9
  - @opengeni/contracts@0.18.0
  - @opengeni/db@0.10.7
  - @opengeni/runtime@0.13.0
  - @opengeni/codex@0.2.7
  - @opengeni/documents@0.2.28
  - @opengeni/storage@0.2.22
  - @opengeni/events@0.3.19

## 0.9.7

### Patch Changes

- 524599e: Normalize model, provider, upstream deployment, credential source, billing,
  capability, health, and pricing identity; expose a secret-safe authenticated
  workspace catalog with separate fail-closed credential readiness for federated
  providers; and persist the accepted model/reasoning execution policy on new
  logical turns.
- Updated dependencies [524599e]
  - @opengeni/config@0.6.8
  - @opengeni/contracts@0.17.3
  - @opengeni/db@0.10.6
  - @opengeni/runtime@0.12.6
  - @opengeni/documents@0.2.27
  - @opengeni/storage@0.2.21
  - @opengeni/events@0.3.18

## 0.9.6

### Patch Changes

- 229902b: Add trustworthy per-subscription Codex quota/reset-credit overview and allocator OCC controls, plus an owning-human managed-cookie-only reset redemption flow with durable ambiguity-safe provider idempotency.
- Updated dependencies [229902b]
  - @opengeni/codex@0.2.6
  - @opengeni/db@0.10.5
  - @opengeni/config@0.6.7
  - @opengeni/runtime@0.12.5
  - @opengeni/documents@0.2.26
  - @opengeni/events@0.3.17
  - @opengeni/storage@0.2.20

## 0.9.5

### Patch Changes

- Updated dependencies [4966649]
- Updated dependencies [cb188f9]
  - @opengeni/contracts@0.17.2
  - @opengeni/db@0.10.4
  - @opengeni/config@0.6.6
  - @opengeni/runtime@0.12.4
  - @opengeni/documents@0.2.25
  - @opengeni/events@0.3.16
  - @opengeni/storage@0.2.19

## 0.9.4

### Patch Changes

- Updated dependencies [2174006]
- Updated dependencies [4e16410]
  - @opengeni/runtime@0.12.3

## 0.9.3

### Patch Changes

- Updated dependencies [495c62c]
  - @opengeni/db@0.10.3
  - @opengeni/documents@0.2.24
  - @opengeni/events@0.3.15

## 0.9.2

### Patch Changes

- Updated dependencies [ff23da5]
  - @opengeni/contracts@0.17.1
  - @opengeni/db@0.10.2
  - @opengeni/events@0.3.14
  - @opengeni/storage@0.2.18
  - @opengeni/config@0.6.5
  - @opengeni/documents@0.2.23
  - @opengeni/runtime@0.12.2

## 0.9.1

### Patch Changes

- Updated dependencies [eed3438]
  - @opengeni/db@0.10.1
  - @opengeni/documents@0.2.22
  - @opengeni/events@0.3.13

## 0.9.0

### Minor Changes

- d1dee7a: Let embedding hosts read and update an existing session MCP server's approval
  policy through the public API, SDK, and React session hook. Each claimed
  attempt freezes its policy under the session lock, so updates affect the next
  attempt without reinterpreting work already running; model MCP and
  Toolspace/Code Mode consume the same exact snapshot. Toolspace tokens and
  side-effect receipts bind every proxied call to the exact active attempt, so
  Pause, Steer, recovery, and late outputs preserve one authoritative owner.

### Patch Changes

- Updated dependencies [d1dee7a]
  - @opengeni/contracts@0.17.0
  - @opengeni/config@0.6.4
  - @opengeni/db@0.10.0
  - @opengeni/documents@0.2.21
  - @opengeni/events@0.3.12
  - @opengeni/runtime@0.12.1
  - @opengeni/storage@0.2.17

## 0.8.1

### Patch Changes

- Updated dependencies [b9cec61]
- Updated dependencies [c978676]
  - @opengeni/contracts@0.16.0
  - @opengeni/runtime@0.12.0
  - @opengeni/config@0.6.3
  - @opengeni/db@0.9.4
  - @opengeni/documents@0.2.20
  - @opengeni/events@0.3.11
  - @opengeni/storage@0.2.16

## 0.8.0

### Minor Changes

- 9f84cc9: Add durable host-provided per-turn instructions, headless structured-input hooks, host-local queue
  focus, and reusable approval and human-input surfaces for embedded session consumers.

### Patch Changes

- Updated dependencies [9f84cc9]
  - @opengeni/contracts@0.15.0
  - @opengeni/db@0.9.3
  - @opengeni/runtime@0.11.0
  - @opengeni/config@0.6.2
  - @opengeni/documents@0.2.19
  - @opengeni/events@0.3.10
  - @opengeni/storage@0.2.15

## 0.7.0

### Minor Changes

- 136227e: Add an immutable, versioned curated skill library with explicit workspace selection and inspectable provenance, and preserve WCAG AA contrast for dark-theme primary actions.

### Patch Changes

- Updated dependencies [136227e]
- Updated dependencies [3aee519]
  - @opengeni/contracts@0.14.0
  - @opengeni/runtime@0.10.0
  - @opengeni/config@0.6.1
  - @opengeni/db@0.9.2
  - @opengeni/documents@0.2.18
  - @opengeni/events@0.3.9
  - @opengeni/storage@0.2.14

## 0.6.1

### Patch Changes

- 1f0ed18: Restore immutable concurrent-index migration history, stage populated-table migrations safely, and reject goal-bearing child sessions whose resulting first-party authority lacks `goals:manage`.
- Updated dependencies [1f0ed18]
- Updated dependencies [00e1cdc]
  - @opengeni/db@0.9.1
  - @opengeni/documents@0.2.17
  - @opengeni/events@0.3.8

## 0.6.0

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

- 32011f1: Add an optional durable host event and usage export for embedded deployments: source-transactional bounded snapshots, immutable turn attribution and session-root lineage, named at-least-once checkpoints, multi-replica leases, replay and retention controls, explicit poison-record disposition, an isolated exporter database role, and a worker delivery pump. Standalone deployments keep capture disabled until a host registers a sink.
- 4401ce7: Add a scope-checked host MCP credential resolver to the public embedding port and use it consistently for model-visible MCP tools and Toolspace/Code Mode while preserving the standalone connection broker as the default. Requests carry both the immediate session and its workspace-scoped lineage root so embedded hosts can authorize child sessions through one durable root binding. Provider-neutral bindings now carry a provider family, provider host, opaque host binding id, and exact selected-repository set; successful credentials must echo the complete binding before headers are accepted. Incompatible endpoint authentication and unenforceable resource containment surface as explicit unavailable states instead of starting a duplicate OpenGeni provider connection.
- 1f9305b: Add a host-owned session authorization port for embedded deployments. The port
  receives server-resolved root lineage and live agent-attempt authority, scopes
  session listing inside database queries, distinguishes exact from whole-tree
  projection access, gates HTTP/core/first-party MCP/Toolspace surfaces, and
  periodically reauthorizes idle SSE streams while standalone deployments retain
  their existing behavior when the port is unset.
- 8c66185: Let agent-created child sessions inherit omitted repository, MCP tool, and
  per-session MCP server context from their trusted immediate parent. Explicit
  arrays remain authoritative, mixed Git providers and multiple bindings are
  preserved, and credential headers are copied only as encrypted ciphertext.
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

- 3a2258b: Preserve narrowed first-party MCP capability boundaries by inheriting the creating session's effective permissions for child sessions that omit an explicit override.
- Updated dependencies [1fcd83d]
- Updated dependencies [32011f1]
- Updated dependencies [3983021]
- Updated dependencies [4401ce7]
- Updated dependencies [c389adc]
- Updated dependencies [1f9305b]
- Updated dependencies [8c66185]
- Updated dependencies [3ce795b]
- Updated dependencies [334b63f]
- Updated dependencies [d249403]
- Updated dependencies [a11a7fc]
- Updated dependencies [94f2580]
- Updated dependencies [b9d6e58]
- Updated dependencies [44ff327]
- Updated dependencies [dda6398]
- Updated dependencies [5529945]
- Updated dependencies [e8ca4f6]
- Updated dependencies [736f4fe]
  - @opengeni/contracts@0.13.0
  - @opengeni/runtime@0.9.0
  - @opengeni/config@0.6.0
  - @opengeni/db@0.9.0
  - @opengeni/documents@0.2.16
  - @opengeni/events@0.3.7
  - @opengeni/storage@0.2.13

## 0.5.0

### Minor Changes

- dbb6232: Support linking an existing GitHub App installation to multiple OpenGeni workspaces with independent repository allowlists.

  - Discover installations through GitHub App user OAuth, require repository-level administrator permission, and configure the OAuth callback in generated App manifests.
  - Persist workspace-scoped installation bindings and repository selections while retaining legacy `all` bindings for compatibility.
  - Enforce the current binding during repository listing, session admission, MCP token minting, and GitHub-authenticated worker turn startup.
  - Add SDK and web controls to link, rescope, and unlink a workspace without uninstalling the GitHub App or affecting another workspace.

### Patch Changes

- 77d65f9: Use one canonical lock order for session-event persistence and retry only idempotent database transactions after deadlock or serialization failures, including generic event appends and operation-keyed Agent commands.
- Updated dependencies [77d65f9]
- Updated dependencies
- Updated dependencies [dbb6232]
- Updated dependencies [3e65c23]
  - @opengeni/db@0.8.0
  - @opengeni/codex@0.2.5
  - @opengeni/config@0.5.3
  - @opengeni/contracts@0.12.0
  - @opengeni/events@0.3.6
  - @opengeni/runtime@0.8.2
  - @opengeni/documents@0.2.15
  - @opengeni/storage@0.2.12

## 0.4.12

### Patch Changes

- Updated dependencies [28290a0]
- Updated dependencies [9a7dec2]
  - @opengeni/db@0.7.5
  - @opengeni/runtime@0.8.1
  - @opengeni/documents@0.2.14
  - @opengeni/events@0.3.5

## 0.4.11

### Patch Changes

- Updated dependencies [14ce2e3]
- Updated dependencies [053c5df]
- Updated dependencies [ec0697a]
  - @opengeni/codex@0.2.4
  - @opengeni/config@0.5.2
  - @opengeni/db@0.7.4
  - @opengeni/runtime@0.8.0
  - @opengeni/contracts@0.11.0
  - @opengeni/documents@0.2.13
  - @opengeni/storage@0.2.11
  - @opengeni/events@0.3.4

## 0.4.10

### Patch Changes

- Updated dependencies [b9dbb63]
  - @opengeni/db@0.7.3
  - @opengeni/documents@0.2.12
  - @opengeni/events@0.3.3

## 0.4.9

### Patch Changes

- Updated dependencies [6882ff2]
  - @opengeni/codex@0.2.3
  - @opengeni/config@0.5.1
  - @opengeni/db@0.7.2
  - @opengeni/runtime@0.7.1
  - @opengeni/documents@0.2.11
  - @opengeni/storage@0.2.10
  - @opengeni/events@0.3.2

## 0.4.8

### Patch Changes

- Updated dependencies [ea52b39]
  - @opengeni/db@0.7.1
  - @opengeni/documents@0.2.10
  - @opengeni/events@0.3.1

## 0.4.7

### Patch Changes

- 332ac15: Add workspace-scoped operator session-revival admission helpers and pending-work guards for safe control-plane recovery tooling.
- 0805620: Make active-sandbox pointer swaps establishment-safe. A swap or create-time seed to a target no turn can establish (a non-group Modal sibling, or an unknown backend kind) is now rejected before the epoch-fenced pointer commit with a typed rejection `code`, leaving the pointer and epoch untouched. At turn start a persisted pointer whose target is structurally unestablishable (a deleted sandbox row, a Modal sibling, or an enrollment-less selfhosted row) is reset to the session home under the epoch fence and announced with a new `session.route.reconciled` event, honoring a concurrent higher-epoch swap rather than clobbering it. A null pointer resolves to the session home backend, and the routing proxy's per-op cache is keyed on the full `(activeEpoch, activeSandboxId)` tuple so a clear-to-null re-lands the next op on home rather than a stale swapped-to session. Adds the optional `SwapActiveSandboxResponse.code` discriminant and the `session.route.reconciled` session event type to the public contracts and SDK wire types.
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

- b804fd4: Add provider-neutral git credential contracts and runtime sandbox token-file seeding for GitHub, GitLab, and Azure DevOps. Sandboxes now provision `gh`, `glab`, and `az` wrappers that read current token files at invocation time without storing token values in manifests.
- 5942493: Repair missing file-upload usage records on idempotent finalize retries, reclaim abandoned direct-upload objects through a fenced Temporal cleanup schedule, and preserve accessible provider-backed image previews across reloads.
- a5f58f9: Make "stop" mean stop, and stop the child-completion flood from outrunning it.

  - **Stop drains the queue.** A non-steer interrupt now cancels the active turn AND all queued turns, emitting one `turn.queue_drained` summary event. Steer still promotes exactly one steered message.
  - **A user-paused goal is sacred.** A machine child-completion turn can no longer re-activate a goal the user paused (`goal_set` is refused for such callers), and the wake text drops the "resume it now" nudge when the manager's own goal is user-paused. The caller is classified by its own signed turn identity (a new `turnId` claim on the first-party MCP token), not the session's live active pointer — so the guard cannot be raced into refusing a legitimate human `goal_set`.
  - **Child-completion notifications coalesce.** N spawned workers reaching terminal states now fold into ONE queued digest turn (one model run) instead of N turns, so the flood can no longer outrun a human's stop button. Each worker still gets its own result card.
  - **Human messages preempt machine notifications.** A person's message jumps ahead of any queued child-completion notification turns (behind the running turn and earlier human turns) — it never waits behind a flood of "worker FAILED" notices.
  - **Child-completion suppression opt-in.** A new first-party `set_child_notifications_mode` tool lets a manager switch spawned-worker completions to `passive`: they appear as timeline cards only and never queue a turn or a model run. `digest` remains the default.
  - **Honest steering copy.** The composer no longer claims steer "injects this message now"; it cancels the current step and runs the message next while the goal continues, and the stop button says it clears queued messages and pauses the goal.

- 9d4283d: Per-workspace model/provider hard-block policy. A new `workspace_model_policies` table (NULL = unrestricted) lets a workspace strictly allowlist which providers and/or exact model ids may serve its turns. Enforced twice: a 422 at every API model choke point (user message, queued-turn update, scheduled task, and session creation — where the EFFECTIVE model, `payload.model ?? deployment default`, is vetted, since an omitted model stamps the deployment default onto the session), and authoritatively in the worker immediately after turn model resolution, where a blocked provider/model throws `WorkspaceModelPolicyBlockedError` before any model call — including the legacy null-resolution fallback to the built-in OpenAI/Azure client, which is attributed to the built-in's own provider id so blocking the built-in also closes that path. Goal continuations that inherit a blocked model recover to the session's allowed default or pause the goal visibly with a truthful rationale. New `GET/PUT /v1/workspaces/:workspaceId/model-policy` routes (read / admin) manage the policy. Workspaces without a policy row behave exactly as before. This exists so a codex-subscription workspace can be fail-closed to codex: a turn may wait or fail loud, but can never fall through to a paid provider.
- Updated dependencies [332ac15]
- Updated dependencies [ad4502a]
- Updated dependencies [ec508d4]
- Updated dependencies [58c78c6]
- Updated dependencies [477b2bb]
- Updated dependencies [477b2bb]
- Updated dependencies [04d7595]
- Updated dependencies [0805620]
- Updated dependencies [1132866]
- Updated dependencies [faf1487]
- Updated dependencies [13d0889]
- Updated dependencies [832f84c]
- Updated dependencies [b125213]
- Updated dependencies [b804fd4]
- Updated dependencies [37ade2c]
- Updated dependencies [4a25bfc]
- Updated dependencies [4a25bfc]
- Updated dependencies [3148404]
- Updated dependencies [a0cb58f]
- Updated dependencies [e4d3569]
- Updated dependencies [63f9113]
- Updated dependencies [f4a25d9]
- Updated dependencies [810542f]
- Updated dependencies [5942493]
- Updated dependencies [726cf2c]
- Updated dependencies [0f10413]
- Updated dependencies [3148404]
- Updated dependencies [1d57c33]
- Updated dependencies [a5f58f9]
- Updated dependencies [8fef500]
- Updated dependencies [27a114c]
- Updated dependencies [9d4283d]
  - @opengeni/db@0.7.0
  - @opengeni/config@0.5.0
  - @opengeni/runtime@0.7.0
  - @opengeni/codex@0.2.2
  - @opengeni/contracts@0.10.0
  - @opengeni/documents@0.2.9
  - @opengeni/events@0.3.0
  - @opengeni/storage@0.2.9

## 0.4.6

### Patch Changes

- ac924ca: Fix Modal private-registry sandbox image handling for embedded deployments and republish the observability API surface.

  Modal registry Secrets are resolved through the authenticated OpenGeni Modal client, and Modal private-registry images are now warmed at turn time for pack-scoped sandbox images, not only at worker boot for the deployment-global image ref.

  `@opengeni/observability` is minor-bumped so the already-source-shipped `setGauge`, `incrementCounter`, `observeHistogram`, and `debug` methods are available to external consumers. The published direct dependents are patch-bumped so their 0.x caret ranges resolve to the new observability minor in a coherent install.

- Updated dependencies [ac924ca]
  - @opengeni/observability@0.3.0
  - @opengeni/runtime@0.6.1

## 0.4.5

### Patch Changes

- Updated dependencies [1e7a243]
  - @opengeni/config@0.4.0
  - @opengeni/runtime@0.6.0
  - @opengeni/db@0.6.1
  - @opengeni/documents@0.2.8
  - @opengeni/storage@0.2.8
  - @opengeni/events@0.2.8

## 0.4.4

### Patch Changes

- b34b912: Toolspace: selfhosted parity + generic programmatic-calling agent instructions.

  Connected-machine (selfhosted) turns now receive the toolspace token like every other backend. The git-token skip does not transfer: the platform GitHub token is inert on a user machine, but the toolspace token is the machine's only path to programmatic tool calling. It is safe to deliver because it grants no more than the machine owner's own authority — `toolspace:call` only, bound to its own session, turn TTL, budgeted, approval-tools excluded. Delivery mirrors the docker path: the token is seeded to `$OPENGENI_TOOLSPACE_TOKEN_FILE` over the machine's exec channel, off-manifest, targeting the public sandbox-routable API URL; the platform setup hooks (repository clone, az login) still never run against the user's machine.

  When a toolspace token is minted for a turn (feature enabled, any backend), the agent's composed instructions carry a short, generic substrate note: every MCP tool is also callable programmatically from the sandbox via `ogtool` (or MCP JSON-RPC to `$OPENGENI_TOOLSPACE_URL` with the bearer from `$OPENGENI_TOOLSPACE_TOKEN_FILE`), prefer programmatic calls for loops/polling/bulk filtering because those results do not consume model context, and approval-required tools must still be invoked normally. The note composes after the workspace persona + CORE but before the per-session instructions. The `@opengeni/core` and `@opengeni/api-router` bumps are the dependent-closure patch for the runtime minor.

- Updated dependencies [b34b912]
  - @opengeni/runtime@0.5.0

## 0.4.3

### Patch Changes

- 602db89: Add Toolspace programmatic tool access for sandboxes.

  The new `toolspace:call` permission is an explicit, session-bound delegated grant for sandbox code. When `OPENGENI_TOOLSPACE_ENABLED=true`, worker turns mint a narrow `ogd_` token to a sandbox token file and expose `OPENGENI_TOOLSPACE_URL`; the first-party MCP route uses that token to compose the session's safe first-party, capability-backed, and per-session MCP tools, with approval-required tools denied as MCP `isError` results.

- Updated dependencies [602db89]
  - @opengeni/contracts@0.9.0
  - @opengeni/config@0.3.0
  - @opengeni/db@0.6.0
  - @opengeni/runtime@0.4.0
  - @opengeni/documents@0.2.7
  - @opengeni/events@0.2.7
  - @opengeni/storage@0.2.7

## 0.4.2

### Patch Changes

- Updated dependencies [7bfe593]
- Updated dependencies [550b055]
- Updated dependencies [db468cc]
  - @opengeni/contracts@0.8.0
  - @opengeni/db@0.5.0
  - @opengeni/events@0.2.6
  - @opengeni/config@0.2.6
  - @opengeni/documents@0.2.6
  - @opengeni/runtime@0.3.2
  - @opengeni/storage@0.2.6

## 0.4.1

### Patch Changes

- Updated dependencies [5ca067f]
  - @opengeni/contracts@0.7.0
  - @opengeni/config@0.2.5
  - @opengeni/db@0.4.1
  - @opengeni/documents@0.2.5
  - @opengeni/events@0.2.5
  - @opengeni/runtime@0.3.1
  - @opengeni/storage@0.2.5

## 0.4.0

### Minor Changes

- e513236: Add an optional per-session `instructions` field to `CreateSessionRequest`: a first-class, system-level agent persona lever composed AFTER the per-workspace `agentInstructions` (session-specific last, non-bypassable CORE preserved). It is org-visible session metadata (returned on the session record) but is never emitted as a timeline event, so hosts can deliver per-agent-type prompts without leaking prompt content into the user-visible timeline or weakening instruction authority. Absent ⇒ byte-identical to today's composition.

### Patch Changes

- Updated dependencies [dbe3a19]
- Updated dependencies [3c223ca]
- Updated dependencies [e513236]
  - @opengeni/config@0.2.4
  - @opengeni/runtime@0.3.0
  - @opengeni/contracts@0.6.0
  - @opengeni/db@0.4.0
  - @opengeni/documents@0.2.4
  - @opengeni/storage@0.2.4
  - @opengeni/events@0.2.4

## 0.3.0

### Minor Changes

- 15deca0: Add per-session third-party MCP servers with write-only encrypted headers, metadata-only responses/events, `mcp_servers:attach` permission gating, and per-message credential rotation.

### Patch Changes

- Updated dependencies [15deca0]
  - @opengeni/contracts@0.5.0
  - @opengeni/db@0.3.0
  - @opengeni/config@0.2.3
  - @opengeni/documents@0.2.3
  - @opengeni/events@0.2.3
  - @opengeni/runtime@0.2.3
  - @opengeni/storage@0.2.3

## 0.2.2

### Patch Changes

- 5962dd0: Republish the closure so published manifests reference `@opengeni/contracts@^0.4.0`. The previous `^0.3.0` ranges exclude 0.4.0 under 0.x caret semantics, causing consumers to nest a stale contracts copy that lacks the current export surface.
- Updated dependencies [5962dd0]
  - @opengeni/codex@0.2.1
  - @opengeni/config@0.2.2
  - @opengeni/db@0.2.2
  - @opengeni/documents@0.2.2
  - @opengeni/events@0.2.2
  - @opengeni/observability@0.2.1
  - @opengeni/runtime@0.2.2
  - @opengeni/storage@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [548e307]
  - @opengeni/contracts@0.4.0
  - @opengeni/config@0.2.1
  - @opengeni/db@0.2.1
  - @opengeni/documents@0.2.1
  - @opengeni/events@0.2.1
  - @opengeni/runtime@0.2.1
  - @opengeni/storage@0.2.1

## 0.2.0

### Minor Changes

- 2170732: Publish the full Stage C `@opengeni/*` runtime closure to npm so external hosts can consume OpenGeni from published packages instead of vendored workspace tarballs.

  The release pipeline now builds every publishable package, rewrites every published `workspace:*` dependency to a concrete semver range, rewrites source entry points to dist entry points for every publishable package, and leaves only leaf-only non-runtime packages ignored.

### Patch Changes

- Updated dependencies [2170732]
  - @opengeni/codex@0.2.0
  - @opengeni/config@0.2.0
  - @opengeni/db@0.2.0
  - @opengeni/documents@0.2.0
  - @opengeni/events@0.2.0
  - @opengeni/observability@0.2.0
  - @opengeni/runtime@0.2.0
  - @opengeni/storage@0.2.0
