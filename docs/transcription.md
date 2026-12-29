# Composer voice input

Native voice input turns browser-captured audio into editable composer text. It is
not a turn-model feature, does not authorize a coding model, and never sends a
message by itself.

## Product contract

- The ordinary composer presents **one microphone control** and **one editable
  draft**. Recording chrome exposes separate **Cancel** and **Stop** actions;
  provider preference is chosen in workspace settings; model, credentials, and region remain server-private.
- Each dictation is a recording with `purpose: "dictation"` (see
  [recordings.md](recordings.md#dictation)). The client saves one-second chunks
  on the device, uploads them straight to storage while the person speaks, and
  finalizes on Stop. The worker transcribes it with the workspace's voice input
  in pieces of at most 50 seconds and bills each piece as voice input. The
  client inserts the text into the draft and deletes the dictation; Send
  remains a separate user action. The worker deletes any dictation still kept
  a day after it is heard.
- `ClientConfig.voiceInput.resumable` advertises that the deployment can keep
  dictations (object storage, ffmpeg and a voice input provider are ready).
  Without it, or for a client with only `transcribeAudio`, dictation records in
  memory and uses the one-shot multipart path with its 25 MiB / 600 second
  client maximum.
- Closing the tab, killing the phone app, losing the connection or a failed
  transcription keeps the dictation. The next composer that opens in the
  workspace lists `purpose=dictation` recordings and offers the text; a failed
  one can be heard again with a new transcript version. Cancel or Escape keeps
  anything longer than three seconds. Taking the text deletes the dictation
  first, so two tabs never insert it twice.
- That lookup runs in the background and never fails the composer: a list
  request that fails, or a success answer that is not a recordings list (a
  host proxy or test double answering the route with another body), means
  nothing is offered this time, and the dictation stays saved for the next
  composer. `OpenGeniRecordingsClient.listRecordings` rejects such an answer
  with `OpenGeniApiError` code `invalid_response` instead of resolving it.

## Trust boundary and data flow

```text
Device recorder (1s chunks, IndexedDB or the phone's files)
  -> POST /v1/workspaces/:workspaceId/recordings { purpose: "dictation" }
  -> presigned PUTs straight to object storage, then finalize
  -> worker: ffmpeg pieces of <= 50 s -> workspace voice input provider
  -> transcript version (billed per piece to the dictating person)
  -> client reads the text, deletes the dictation, edits the draft
  -> ordinary user Send
```

When `voiceInput.resumable` is absent, the client sends one request:

```text
IndexedDB chunks
  -> one Blob
  -> OpenGeniClient.transcribeAudio
  -> POST /v1/workspaces/:workspaceId/transcriptions
  -> one server-selected provider
  -> { text, languages }
```

## Client capability

`GET /v1/config/client` projects only public limits:

```ts
voiceInput: {
  available: boolean;
  maxDurationSeconds: number;
  maxSizeBytes: number;
  acceptedMimeTypes: string[];
  resumable?: {
    maxDurationSeconds: number;
    maxSizeBytes: number;
    maxChunkSizeBytes: number;
    providerSegmentSeconds: number;
  };
}
```

The optional `resumable` member appears only when object storage, ffmpeg, and at
least one transcription provider are ready. Workspace settings store
`{ voiceInput: { enabled: boolean, preferredProvider?: string | null, fallbackEnabled?: boolean } }`. Legacy
`settings.transcription.enabled` maps forward for one compatibility release;
new writes use `voiceInput`.

Client config passes the account from its verified workspace grant into
`TranscriptionAvailabilityContext`. Subscription providers use that account
instead of hydrating the workspace again solely to discover its owner. Callers
without the optional account retain the existing workspace lookup. This is an
identity hint, not cached readiness or admission: each provider still checks its
current route, scoped pool and eligible connections. Audio submission keeps its
independent operation lease and credential checks.

The real-PostgreSQL test
`apps/api/test/transcription-readiness-scope-postgres.test.ts` checks empty,
active, revoked and maintenance pools, crossed-account/deleted-workspace refusal,
the authenticated HTTP context, and statement savings. Its opt-in diagnostic
(`OPENGENI_BENCH_VOICE_READINESS=1 bun test` on that file) alternates 20 measured
config-request pairs after five warmups for organization keys and external
actors. It removes only the optional hint for the baseline, exercising the
unchanged fallback on the same fixture. With both subscription providers enabled
and empty pools, responses are byte-identical and the hint saves 12 statements
and two transactions per request. This local result is not a production latency
claim; enabled providers, pool sizes and preference/fallback settings affect the
total request budget.

## Provider paths

| Provider | When selected | Notes |
| --- | --- | --- |
| `supergrok-subscription` | Enabled and an eligible SuperGrok account is connected. | xAI speech-to-text; subscription funding. |
| `codex-subscription` | Subscription routing is enabled and the workspace has an active attached Codex credential. | Undocumented ChatGPT `/backend-api/transcribe`; preferred by default when attached. |
| `openai` | A usable ordinary or voice-specific OpenAI key is configured. | `POST /v1/audio/transcriptions`, default model `gpt-transcribe`. |
| `azure-openai` | Azure endpoint, deployment, and key or AD token are configured. | Deployment-scoped `/openai/deployments/{deployment}/audio/transcriptions`. |

Selection uses `OPENGENI_VOICE_INPUT_PROVIDER_ORDER` (default
`supergrok-subscription,codex-subscription,openai,azure-openai`). Template placeholder values are
ignored. The workspace preference is tried first; automatic selection follows deployment
order. With fallback disabled, only the preferred (or first configured) provider
is eligible. Explicit pre-result rejection may advance the recording as described
above; network failures and timeouts never switch vendors. SuperGrok tokens are
refreshed before expiry, and the known 403 invalid-credential response triggers
one refresh/retry.

## Operator configuration

See `.env.example` for:

- one-shot limits:
  `OPENGENI_VOICE_INPUT_MAX_DURATION_SECONDS`,
  `OPENGENI_VOICE_INPUT_MAX_SIZE_BYTES`;
- resumable enablement, duration/size/chunk limits, and retention:
  `OPENGENI_VOICE_INPUT_RESUMABLE_*`;
- `OPENGENI_VOICE_INPUT_FFMPEG_PATH` (the API image installs ffmpeg; custom
  deployments must provide a compatible executable);
- `OPENGENI_VOICE_INPUT_PROVIDER_ORDER` and provider-specific OpenAI/Azure
  overrides;
- object-storage backend, bucket/container, and server-side credentials.

The resumable capability is hidden rather than degraded to memory-only behavior
when object storage or ffmpeg is unavailable. The one-shot endpoint may remain
available independently when a provider is ready.

### Finding a slow recording

`opengeni_recording_stage_duration_seconds` is a histogram across the API and
worker, labeled by `stage`, `purpose`, and `outcome`. To diagnose one recording,
filter `recording.*` spans and recording logs by `recordingKey` (the `rec_` prefix
and first 32 hex digits of SHA-256 of the lowercase recording ID). The
`recording processed` log includes that key and the audio duration. The key,
provider details, attempt, chunk size, and audio duration are diagnostic span
attributes, not metric labels. The provider region is the configured route's
claim, or `unknown` when it cannot be determined.

- `chunk_put` measures each confirmed presigned upload from the device, not
  the API's later object check. `stop_to_last_put` is zero if all uploads
  already finished when the person stopped. `client_finalize` is the HTTP
  round trip; `finalize` is the API's finalization work.
- `queue_wait` measures the first claim's wait after a version is created.
  `audio_prepare` includes retrieving chunks; `audio_normalize` measures the
  media processing itself. `provider_request` measures each provider attempt;
  `provider_retry_wait` records the wait for retries that actually ran.
- `transcript_long_poll_wait` is the intentional pending window. For API
  latency use `transcript_list_work`, which excludes deliberate sleeps; the
  generic HTTP timer still includes the full lifetime of the request.
- `client_transcript_wait` runs from starting the transcript lookup to having
  the text. For a fresh resumable dictation, `stop_to_transcript` and
  `stop_to_composer` use the client's monotonic clock; the latter is emitted
  only for automatic insertion. The worker's `capture_end_to_transcript` is
  a separate estimate from the stored capture timestamp, also for meetings.
  Client spans are placed relative to when reports arrive, not aligned to a
  device wall clock. Stages can overlap and should not be summed.

## Browser lifecycle requirements

1. Create the local manifest before microphone capture and negotiate MIME type in
   order: `webm/opus`, `mp4`, then `ogg/opus`.
2. Persist every chunk, sequence, timing range, size, codec, and SHA-256 before
   reporting it saved. Storage failure stops capture and fails closed.
3. Use resumable limits only when both the server capability and all resumable SDK
   methods exist; otherwise enforce the legacy one-shot limit.
4. On resumable retry, recreate/reconcile the same server recording, skip only
   already accepted contiguous chunks, finalize with exact durable totals, and
   poll/claim until complete or a typed failure is persisted.
5. Keep a reload-stable owner id behind a document Web Lock or BroadcastChannel
   handshake plus stale heartbeat. Another live tab cannot retry or discard local
   work, but any browser with the same authenticated server subject can discover
   and resume the server manifest through the SDK list/get methods.
6. Persist a successful transcript locally before draft mutation. Persist whether
   recovery is automatic or user-paused and whether handoff may append or requires
   explicit insertion. Any retry/reload forces explicit handoff: recovery may
   continue automatically, but an uncertain result never auto-appends.
7. Fence every permission, recorder-stop, persistence, upload, polling, handoff,
   and cleanup callback by workspace/generation/owner identity. Escape, unmount,
   or workspace replacement cannot restore or settle stale work.
8. Empty or whitespace-only transcripts do not change the draft. Workspace policy
   disablement and missing deployment readiness hide or block the mic without
   exposing provider controls.
9. Retry only idempotent chunk-reservation/completion database transactions on
   PostgreSQL serialization/deadlock failures. Exhausted persistence failures and
   retryable storage failures cross the ordinary typed API error envelope with a
   correlation id; unexpected failures propagate to HTTP failure observability
   rather than being converted into anonymous successful-route 500 responses.
10. Prove chunk ingestion through the real Bun HTTP listener, not only Hono's
    in-memory `app.request()` path. The bounded reader owns one complete read and
    must not assume the runtime exposes an optional stream-lock release method.

## Canonical implementation

| Concern | Canonical source |
| --- | --- |
| Public contracts and limits | `packages/contracts/src/recordings.ts`, `packages/contracts/src/voice/transcription.ts` |
| Runtime configuration | `packages/config/src/settings/voice-fields.ts`, `.env.example` |
| Service and segmenter ports | `packages/core/src/transcription.ts` |
| The ffmpeg segmenter | `packages/core/src/transcription-service/segmenter.ts` |
| SDK one-shot and resumable methods | `packages/sdk/src/client/realtime.ts`, `packages/sdk/src/types/client-config.ts` |
| Dictation recordings (API, worker) | `apps/api/src/routes/recordings.ts`, `apps/worker/src/activities/recordings/` |
| Web and phone dictation | `packages/react/src/hooks/use-voice-input.ts`, `packages/react-native/src/recordings/dictation.ts` |
| Global provider-object reaper | `apps/worker/src/activities/file-upload-reaper.ts` |
| Product controls | `packages/react/src/components/composer-transcription-control.tsx`, `packages/react/src/app/components/transcription-settings.tsx` |

Deprecated host-adapter types remain exported from
`packages/sdk/src/transcription.ts` for one compatibility release.

## Deployment transcription and credit billing

`OPENGENI_VOICE_INPUT_PROVIDER_ORDER` selects the default before audio is sent.
For example, `codex-subscription,supergrok-subscription,azure-speech,azure-openai`
uses a workspace subscription when available, otherwise MAI. Swap the last two
entries to make GPT Transcribe the deployment default. A recording already
pinned to a provider keeps that provider. Workspace preferences still apply.

Dictation uses the same providers as meeting recordings (see
`docs/recordings.md`): after the providers in this order, it can use Azure
Speech, Amazon Transcribe (`docs/amazon-transcribe.md`) and ElevenLabs Scribe,
each with one dictation model. A workspace picks
one with `voiceInput.preferredProvider`. `OPENGENI_SPEECH_TO_TEXT_PINNED`
restricts dictation to the pinned model, with no fallback.

- `azure-openai` uses the versioned Azure OpenAI audio transcription API.
  Configure `OPENGENI_VOICE_INPUT_AZURE_ENDPOINT`, `DEPLOYMENT`, `API_VERSION`,
  and `API_KEY` (or `AD_TOKEN`), all with the same prefix. `MODEL` identifies
  the underlying model for pricing when the deployment has a custom name.
  Without a key or token, the deployment's own Microsoft Entra identity
  (`AZURE_TENANT_ID` and `AZURE_CLIENT_ID` with a federated token or secret)
  signs in to the endpoint named here. A gpt-4o-transcribe or
  gpt-4o-mini-transcribe deployment also streams the live transcript preview
  over the Realtime API (see `OPENGENI_RECORDING_LIVE_TRANSCRIPTION` in
  `docs/recordings.md`).
- `azure-speech` (formerly `azure-mai`, which is still accepted) uses Azure
  Speech's fast transcription API with MAI-Transcribe-2. It is the same
  provider meetings use: with `OPENGENI_RECORDING_AZURE_SPEECH_ENDPOINT` set
  it uses that account and its Entra ID or key. Otherwise
  `OPENGENI_VOICE_INPUT_MAI_ENDPOINT` and `API_KEY` configure it for
  dictation; `API_VERSION` defaults to `2025-10-15`. Audio the model does not
  accept is converted with ffmpeg first. This is file dictation, separate
  from realtime voice.
- `OPENGENI_VOICE_INPUT_{OPENAI,AZURE,MAI}_PRICING_JSON` accepts
  `microsPerMinute`, optional paired `inputMicrosPerMillionTokens` /
  `outputMicrosPerMillionTokens`, optional `audioInputMicrosPerMillionTokens`,
  and `marginBps`. Rates are integer USD micros; 500 basis points means 5%.
  MAI requires an explicit price because offers vary; MAI-Transcribe-2 lists at
  $0.10 per audio hour, so `{"microsPerMinute":1667,"marginBps":500}` (the
  same 5% margin as models). OpenAI/Azure have built-in prices for recognized
  transcription models; override contracted rates.

`OPENGENI_CREDIT_MARGIN_BPS_OVERRIDE` replaces the margin on all provider-rate
transcription prices, including custom entries that specify `marginBps`.
Leave it unset to preserve current margins; use `0` to bill at the configured
provider rates without an added margin. Direct fixed credit tariffs are not
affected.

When Stripe billing or managed usage limits are enabled, deployment-funded
providers require general credits. Connected subscriptions are never debited.
Malformed pricing never fails boot (API and workers share this config): the
affected provider is withheld and the API logs one error per issue at startup
(`voiceInputPricingIssues`), as it does for a provider with no known price.
Other configured providers keep serving. Admission checks credits,
workspace/member allowances and the monthly cost cap before sending audio.

Every deployment-funded call carries a duration the server measured from WAV
bytes it produced: the resumable segment, or the one-shot upload, which is
decoded through ffmpeg first with a hard `-t` ceiling one second past
`OPENGENI_VOICE_INPUT_MAX_DURATION_SECONDS` (longer audio is refused as
`too_large` before any provider call, never truncated). Provider usage bills
when the deployment can price it (tokens with token rates, or a reported
duration); otherwise that server duration bills. Client timing and maximum
recording limits are never billing quantities. Concurrent admitted calls may
finish after a balance is exhausted; settlement charges their actual usage.
The one exception is the meeting live transcript, whose audio never passes
through the server: it bills the recorder's reported streaming time, recorded
with basis `client_reported_duration` (see "Live transcripts charged in
credits" in `docs/recordings.md`).

Once the provider has returned text, the user always receives it. Settlement
runs after the transcript (a resumable segment's text commits first, on its
own) and never turns into an error response. It commits a `model.cost` usage
receipt, then the credit debit, both keyed by workspace + unit id. If the
debit fails, the receipt is the durable record: the next voice admission in
that workspace applies the same debit (same idempotency key) before reading the
balance. Any settlement failure is logged with both idempotency keys and
retried in-process (2 s, 15 s, 60 s); a failure before the receipt commits is
recoverable only from that log.

Credit/allowance refusals preserve the recording for manual retry, persist the
exact refusal code on it, and show a specific message. They do not trigger
automatic retries. A caller whose payer cannot be attributed is refused with
`policy_blocked`. Client availability honours the workspace's preferred
provider and fallback setting; `providers` lists every ready provider for the
settings picker. Both are scoped to the authorized workspace; unscoped
bootstrap cannot advertise a connected subscription belonging to another
workspace.


## Hosted realtime voice

Dictation configuration is independent of live voice. Set
`OPENGENI_AZURE_LIVE_ENDPOINT` to the bare URL of an Azure OpenAI or Foundry
resource to offer GPT Live as the hosted voice choice, in the voice
`OPENGENI_AZURE_LIVE_VOICE` (default `marin`). Existing connected subscriptions
and workspace Gateway choices remain available. Credentials stay in the API;
the browser negotiates WebRTC using the ordinary session owner proof.

### Signing in to Azure

- **With a key:** `OPENGENI_AZURE_LIVE_API_KEY`. It is always used when it is set.
- **Without a key:** the API signs in as the deployment's own Microsoft Entra
  identity, the one the Knowledge embedder and Azure transcription also use:
  `AZURE_TENANT_ID` and `AZURE_CLIENT_ID` with `AZURE_FEDERATED_TOKEN_FILE`
  (workload identity) or `AZURE_CLIENT_SECRET`. It asks for a token with the
  scope `https://cognitiveservices.azure.com/.default`. Give the identity the
  role **Cognitive Services OpenAI User** on the voice resource, which is
  Microsoft's role for calling models on Azure OpenAI. Without it Azure answers
  403 and the call doesn't start.
  Give the role before you set the endpoint: once hosted Azure voice counts as
  set up, it takes the place of the deployment's own Gateway voices in the list,
  also when its calls are refused.
- **With neither**, hosted Azure voice counts as not set up, and no model from it
  is offered.

A token Azure refuses (401) is replaced once and the call tried again. When no
token can be had, the API's log names Entra's error code; the caller only sees
that voice couldn't start. `azureLiveAuth` in
`packages/config/src/voice/azure-live.ts` is the one rule for all of this.

### Which versions a deployment offers

Azure serves a model under the deployment name you gave it, so each version has
its own setting and its own model id. Both use the same endpoint, sign-in, voice
and price (`OPENGENI_AZURE_LIVE_PRICING_JSON`).

| Model id | Azure deployment name |
| --- | --- |
| `opengeni-azure/gpt-live-1` | `OPENGENI_AZURE_LIVE_DEPLOYMENT` |
| `opengeni-azure/gpt-live-1.2` | `OPENGENI_AZURE_LIVE_1_2_DEPLOYMENT` |

- With neither set, version 1 is offered under the name `gpt-live-1`.
- With only the 1.2 setting, only 1.2 is offered. Set both to offer both.
- The model id is what call records, prices and the model list name, so put a
  1.2 deployment in the 1.2 setting.
- 1.2 is voice only on Azure for now: video, standby, reply timing and Instant
  Connect are not in Azure's API reference for it, and Azure refuses session
  fields it doesn't know.

**Older apps don't know the 1.2 id.** An app built with an SDK from before it
can't hold a call on it. The model list therefore keeps version 1 first when both
are offered, and the older `@opengeni/react-native` falls back to it. Update the
apps before you offer only 1.2 or make it the default model.

### Which model a call starts with

The web components and `@opengeni/react-native` use the same order, whether or
not the app shows a voice menu:

1. The person's own earlier pick, when they can still use it. A browser keeps it
   for each workspace; a phone app usually keeps it only while the screen is
   open.
2. The workspace's default (`realtimeDefaultModel` in the workspace settings).
3. The organization's default.
4. Codex Live, when the person has picked nothing.
5. The first model they can use.

A default that isn't available to the person is skipped. So an app that hides
its voice menu starts with the workspace's default, except for people who picked
another model there earlier. To keep voice calls off entirely, refuse the
realtime routes in the session proxy (see "Embedded defaults" in
[`embedding.md`](embedding.md#embedded-defaults)); hiding the button refuses nothing.

### Transcripts and billing

Azure's timed transcript fragments are grouped into application segments,
explicitly marked as such in ledger metadata; they are not reported as
provider-finalized turns. Delegation flushes the preceding transcript before
starting backend work. Stop and connection rotation drain output before sealing
or retiring the old ledger connection. Progress uses quiet context; final results
use speakable context on the current provider delegation ID. Results from a
previous provider connection become general context after rotation.

The transcription debit rules above apply to dictation only. Hosted live voice
is credit-gated and billed per started minute of server-observed connection time
with the same refusal codes; see the realtime section of
[`run-lifecycle.md`](run-lifecycle.md). Backend delegated model work retains
normal model billing.

Voice is credit-gated on general credits plus verified-signup trial credits.
Signup credits pay for dictation and live voice exactly like general credits:
admission counts their remainder, and each voice debit is allocated to them
first (oldest grant first) before general credit takes the rest. The rule is
decided at usage time from the grant's source (`verified_signup_trial`), so
already-issued signup grants are covered. Other model-scoped promotional
credits do not cover voice; an account holding only those is told so
("Promotional credits don't cover live voice") instead of "out of credits".

Live voice runs long-lived browser protocol code, so the stock web app checks
the deployment before every voice begin (`apps/web/src/lib/voice-deployment-guard.ts`).
A tab whose bundle predates the current deployment or API contract reloads once
onto the current build and resumes voice from the `?realtime=` launch
parameter; an unsent draft, upload, or mutation keeps the tab and shows the
update notice instead. A failed check never blocks voice.
