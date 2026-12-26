# Realtime model capabilities and GPT-Live on the OpenAI API

Sources: OpenAI's `guides/live`, `guides/live-delegation`,
`models/gpt-live-1.2`, `pricing` and `guides/data-residency` pages and the
Live API reference, read on 2026-12-19, plus one real `gpt-live-1.2` session
creation (see Verification).

## Problem

Live voice had grown one special case per provider: whether a model used
WebRTC, which fields its session took, how it was priced and whether it was
EU were decided by matching provider ids in the API, the catalog, billing
and the SDK. GPT-Live 1.2 adds live camera and screen video, standby, speech
eagerness and a delegation acknowledgement delay, and is also sold directly
on the OpenAI API (default or EU data residency host), next to the Azure
deployment and the Codex subscription routes Opengeni already had. Adding it
as more special cases would have made every later live provider (another
GPT-Live, a Gemini or Grok live API) harder.

## Capability descriptor

`packages/config/src/realtime-model-capabilities.ts` declares, once per
model, what a live voice model can do. `realtimeModelCapabilities(model)`
resolves any Opengeni realtime model id to its record.

| Field | Meaning |
| --- | --- |
| `transport` | `webrtc` or `websocket`: the connection the client opens. |
| `instantConnect` | A connection can be prepared before the caller starts (OpenAI Instant Connect), so starting makes no provider request. |
| `preNegotiatedDataChannel` | The offer may carry a pre-negotiated events data channel whose id the request sends as `transport.dcid` (WARP). |
| `videoInput` | The caller may share a send-only camera or screen track. |
| `standby` | The provider can pause inference while nobody speaks. |
| `speechEagerness` | How readily the model replies can be set at start. |
| `delegationModes` | `client` (Opengeni's session agent does the work) and/or `responses` (the provider runs its own backend model). Opengeni always uses `client`. |
| `acknowledgementDelay` | The automatic delegation acknowledgement delay can be set. |
| `delegationMedia` | Frames and last-turn audio a `responses` delegation attaches to the provider's own backend request. Data only (see Deferred). |
| `residencyRegions` | Residency hosts whose list names the model. |
| `listPrice` | Provider list prices per minute (active, video, standby) and the residency uplift, with their source. |

Readers: the workspace voice catalog (each item now carries
`capabilities {videoInput, standby}`), the WebRTC admission check in the
session routes (replacing provider-id matching), the session-config builder,
video admission and billing, and the residency rule. A new provider plugs in
by declaring a record and an endpoint profile; nothing else matches its id.

`gpt-live-1.2` declares video, standby, eagerness, both delegation modes, the
acknowledgement delay, up to 8 frames and 15 s of input audio for
`responses` delegation, no residency regions, and $0.05 active, $0.07 with
video and $0.02 standby per minute, plus 10% on residency hosts.
`gpt-live-1.1` and `gpt-live-1` declare the same without video and with EU
and US residency. Azure and the Codex subscription declare voice only:
nothing beyond voice is verified on them, so they get no new fields.
The GPT-Live records declare `instantConnect` and
`preNegotiatedDataChannel`; `openAiLiveRouteCapabilities` turns both off on
the EU host, where neither is documented or verified yet.

## Routes

- **OpenAI API, deployment key** (`opengeni-openai/gpt-live-1.2`,
  `opengeni-openai/gpt-live-1.1`): `OPENGENI_OPENAI_LIVE_API_KEY`, host from
  `OPENGENI_OPENAI_LIVE_REGION` (`us` is `api.openai.com`, `eu` is
  `eu.api.openai.com`), billed in credits from
  `OPENGENI_OPENAI_LIVE_PRICING_JSON`. Like Azure GPT-Live, a configured
  hosted GPT-Live replaces the managed Gateway entries in the catalog.
- **OpenAI API, workspace key** (`workspace-openai/...`): a workspace
  connection on `api.openai.com` with role `openai_live` holding the key and
  a `us` or `eu` region, set under Models › Voice. Paid by the workspace,
  never billed in credits. Keys are stored like other connection secrets and
  never logged; broker errors carry no request, header or provider body.
- **Azure** (`opengeni-azure/gpt-live-1` and `opengeni-azure/gpt-live-1.2`): the
  deployment's own resource, with its key or its Microsoft Entra identity, one
  Azure deployment per version. Both send the same voice-only request body
  (`model`, `instructions`, `audio.output.voice`, `delegation`). Settings:
  [`transcription.md`](../transcription.md#hosted-realtime-voice).
- **Codex subscription**: stays its own transport (WebRTC V3), unchanged.

`gpt-live-1` is not offered on the OpenAI API because OpenAI deprecated it.

| Route | Instant Connect | Pre-negotiated channel |
| --- | --- | --- |
| OpenAI API, `api.openai.com` | yes | yes (id 4) |
| OpenAI API, `eu.api.openai.com` | no | no |
| Azure | no | no |
| Codex subscription | no | no |

## Instant Connect and the pre-negotiated channel

OpenAI's Instant Connect (guides/voice-webrtc) exchanges the offer for an
answer before the call: `POST /v1/live/connections` with the `session` (so
the connection starts by itself, without a webhook or sideband) and
`transport {type: "webrtc", sdp, dcid?}` returns `201 {id, expires_at,
transport.sdp}`. Nothing runs or bills until ICE checks activate it, which
happens only once the answer is applied. `POST /v1/live/connections/{id}`
refreshes it: `200` keeps the answer, `201` replaces the connection with a
new answer for the same offer; either adopts the new `session`.

- Preparing and refreshing cost nothing (OpenAI bills from the session's
  start), so a connection is prepared eagerly: `useSessionRealtime` (web and
  React Native) keeps one prepared while it is mounted with a voice whose
  route has `instantConnect`, a call could start and the page or app is
  visible. Any host that renders the call control gets it; there are no
  host hooks. The controller's `prepare()` builds the local offer as before,
  waits up to 2 s for ICE gathering and calls
  `POST /v1/workspaces/:ws/sessions/:sid/realtime/webrtc/connections`. The
  microphone is still asked for only at Start.
- One ticket per controller. It is refreshed 60 s before it expires, and
  (debounced 1.5 s) when what the call would start with changes: a new
  user message or turn outcome, the language or the voice settings. After
  30 s hidden (`document.visibilityState`, or `AppState` on React Native) the
  preparation is released (`releasePreparation()`, which also closes the
  local peer connection) and prepared again when visible. Leaving the chat
  or changing the voice model closes the controller and its preparation.
- React Native: `NativeAgentCallProvider` mounts the call silently while a
  `SessionComposer` with `call.sessionId` is on screen (`prepareCall`), and
  pressing call keeps that same mounted call, so its preparation is used.
  Preparing shares the conversation with the voice provider, so with
  `beforeCall` (a host that asks permission first) it is off unless the host
  passes `prepareCalls`; the Opengeni app passes it once AI processing is
  allowed.
- A stale ticket never starts a call with old context: the server compares
  the ticket's session fingerprint with the current session at Start and
  refreshes first when they differ (below), whatever the client did.
- The server limits preparation per caller (account and subject) to a burst
  of 20, then one every 6 s (`429 rate_limited` with `retry-after`; per API
  process). The counter `opengeni_realtime_connection_tickets_total{event}`
  counts `prepared`, `refreshed`, `rate_limited` and `failed` preparations
  and, at Start, `used`, `used_after_refresh` and `not_used` tickets; unused
  preparations are `prepared` minus the two `used` outcomes. It is telemetry,
  not billing.
- The server builds the same session it would at start (one builder), runs
  the usual consent and billing admission checks, prepares the provider
  connection and returns a sealed ticket. The provider answer never reaches
  the client before the call starts, since applying it activates the
  connection: the ticket is AES-256-GCM encrypted under the deployment's
  first-party delegation secret, with the account, workspace, session,
  caller, model and host as associated data. It holds the connection id,
  expiry, answer, a hash of the offer, a fingerprint of the session and the
  channel id. Any API replica can open it; nothing is stored.
- On Start the call is begun and recorded as before, then the negotiation
  request carries the ticket and the exact SDP it was prepared for. If the
  ticket is for this caller, offer and channel and has more than 30 s left,
  the server answers with the prepared answer and makes no provider request.
  If the session changed since (new conversation, voice settings), it
  refreshes the connection with the current session first. Anything else
  (expired, another offer, refused refresh) negotiates with
  `/v1/live/sessions` as before; the unused connection expires unactivated.
- Billing still starts only when the call starts: preparing creates no
  realtime mode, connection or receipt.

WARP (guides/realtime-webrtc-warp): the events channel `oai-events` is
created with `{negotiated: true, id: 4}` and the id is sent as
`transport.dcid` in the JSON body (GPT-Live refuses query parameters), so
the channel opens with the connection instead of after an in-band open.
Full WARP also needs SPED/SNAP in the WebRTC stack, which browsers don't
offer yet; only the pre-negotiated channel applies.

Measured on `api.openai.com` with `gpt-live-1.2` (19 Dec 2026, a native
WebRTC client, a few short sessions): creating a connection took 250-620 ms
and a refresh 205-510 ms, with `expires_at` about 5 hours out. Today's start
spends 470-700 ms on `POST /v1/live/sessions` before the answer and
1.4-2.2 s from the request to `session.started`; with a ticket the answer is
immediate and `session.started` followed 1.0-1.25 s after applying it, so a
call starts roughly 0.4-1.1 s sooner (more on slow networks, since the
Opengeni API round trip to the provider also disappears). The
pre-negotiated channel made no measurable difference in that client
(1.1 s with an in-band channel).

## One session-config builder

`apps/api/src/gpt-live.ts` builds the `session` object of
`POST /live/sessions` for every route on that wire. An endpoint profile is
the only per-route part: URL, auth header, and model or deployment name.
Optional fields are sent only where the model declares them and only with
values the provider accepts: `speech_eagerness` (from the saved voice
settings' reply timing), `wake_policy: {type: "speech"}` with
`idle_timeout_s` 5-60, and `delegation.acknowledgement_delay_ms` 0-800.
Delegation is always `{type: "client"}`.

## Video in calls

Off by default. When the selected model declares `videoInput` (and, under
credit billing, has a video price), the SDK adds one send-only video
transceiver before the offer, so turning video on or off mid-call is a
`replaceTrack` with no renegotiation. The web control offers camera and
screen; the React Native call view offers the camera. A track the browser
ends (for example "Stop sharing") clears the source.

The voice model is told about a change with a new
`session.instructions.append` event, the mechanism OpenAI documents for
mid-session context. Its texts:

- start: "The caller is now sharing their camera. Use the newest frames for
  what is visible now. Don't announce this change." (or "screen");
- stop: "The caller stopped sharing video. Treat earlier images as history;
  if asked what is visible now, say you have no live view. Don't announce
  this change."

While the provider is in standby the announcement waits and the current
state is sent on resume. Nothing is sent on calls where video is never
shared, and the session instructions themselves are unchanged.

### Live self-view

While video is shared, the caller sees what they share in a rounded tile
that floats in a corner over the call, like a phone's self-view; the voice
orb or call bar stays visible. The controller's snapshot carries the shared
`track` with its `source`, so a host gets the tile by rendering the call
control.

- The tile rests in a corner (top right at first) and can be dragged; let
  go, it springs to the nearest corner. A press that moves less than
  `VIDEO_TILE_DRAG_SLOP` (6 px) is a tap and does nothing. The corner
  geometry (`videoTileOrigin`, `nearestVideoTileCorner`, `videoTileSize`) is
  shared by web and React Native through `@opengeni/react/session-realtime`.
- Its X stops sharing through the same path as the call bar's camera or
  screen button.
- A switch-camera button flips between front and back cameras. On the web
  it shows only for a camera whose track reports a `facingMode`; it opens
  the other camera, and where a device can't hold both open it stops the
  current one first and retries. If that fails the call stops sharing
  rather than keep a dead track. Phones start on the back camera for each
  call. The front camera's preview is mirrored; what is sent is not.
  Switching keeps the source as `camera`, so the model gets no new
  announcement.
- If camera permission is denied, the call stays on voice and a short
  inline notice says the camera isn't allowed.
- The web tile is portalled to the window, kept inside the visible area
  (without page scrollbars), sized from the track's aspect (cropped to
  between 9:16 and 16:9), and shows a shared screen the same way, without
  the flip button. React Native renders the track through the WebRTC
  adapter's optional `VideoView` (`RTCView` for `react-native-webrtc`) and
  places the tile in the space between the call header and its controls;
  without a `VideoView` the tile shows a camera placeholder.

## Billing

The controller sends `videoActive` on each heartbeat, immediately when it
changes. The server records when it first heard video on and off
(`session_realtime_connections.video_intervals`, at most 64 intervals,
oldest merged) and, at settlement, adds a video uplift receipt
(`voice.realtime_video:<connection>:<minute>`) for every started minute in
which video was shared: the configured `videoMicrosPerMinute` minus the
voice price, with the usual margin. A pricing entry's
`videoMicrosPerMinute` must be at least its `microsPerMinute`.

## Speech eagerness and standby

Speech eagerness reuses the existing reply-timing voice setting, now also
shown for GPT-Live models. Standby is opt-in per deployment
(`OPENGENI_OPENAI_LIVE_STANDBY_IDLE_SECONDS`): while paused, results from
the session agent wait until the caller speaks, and the call cannot open by
speaking first. The SDK handles `session.paused` and `session.resumed`.

## Residency

`realtime_voice.openai_live` is a code-owned route whose record depends on
the host and model: `eu.api.openai.com` is EU only for models OpenAI lists
for `/v1/live/sessions` there (as of 2026-12-19, `gpt-live-1` and
`gpt-live-1.1`), `api.openai.com` is US, anything else unknown. Under
EU-only inference `gpt-live-1.2` is therefore not offered on any route until
OpenAI lists it; `gpt-live-1.1` on an EU workspace key or EU deployment
region is. When OpenAI lists 1.2, a deployment sets
`OPENGENI_GPT_LIVE_RESIDENCY_JSON` (for example
`{"gpt-live-1.2":["eu","us"]}`), which overrides the code's
`residencyRegions` per model, with no release; an empty list withdraws a
listing. Boot rejects unknown models, regions or shapes. Updating the code
default follows in a later release.

## Media for the session agent: pulled, never pushed

A delegation still carries text only, and `delegationMedia` only records
what a provider's own `responses` delegation could attach. Pushing frames or
audio with every hand-off was rejected: nearly every hand-off doesn't need
them, and each would cost the chat money and context. Instead the call is a
recording (`purpose: "call"`, see [Voice calls](../recordings.md#voice-calls)),
the hand-off's transcript lines carry times on the call's clock (`[01:42]
user: …`, `<input at="01:42">`), and the session agent fetches exact
stretches with `recording_audio` and `recording_frames` when it decides they
matter ([Recordings for the chat's agent](../recordings.md#recordings-for-the-chats-agent)).
A chat that never fetches pays only for a one-line notice and a reference
line per hand-off. This is independent of the voice provider: any route
whose client runs the call recorder produces the same recording.

## Not covered

No sideband WebSocket, no organization-level OpenAI key, no video on
WebSocket voice routes or on Azure, no `responses` delegation, no Instant
Connect on the EU host, Azure or the Codex subscription.

## Verification

Unit tests cover the descriptor, the builder (including the provider's
limits), the broker, video intervals, the uplift settlement and the SDK
video lifecycle; a PostgreSQL test drives the catalog, an OpenAI
negotiation with video billing and the EU-only refusal through the real
routes. One real `gpt-live-1.2` session on `api.openai.com` was created
from this builder with an audio, send-only H.264 video and data-channel
offer: it accepted `speech_eagerness`, `wake_policy`, `idle_timeout_s` and
`acknowledgement_delay_ms: 800`, and answered video `recvonly` H.264. A
first try with 1500 ms was rejected (`integer_above_max_value`, maximum
800), which is why the builder now bounds it. Media never flowed: the test
host could not complete ICE.
