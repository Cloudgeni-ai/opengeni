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
- **Azure** (`opengeni-azure/gpt-live-1`): unchanged; its request body is
  byte-identical to before.
- **Codex subscription**: stays its own transport (WebRTC V3), unchanged.

`gpt-live-1` is not offered on the OpenAI API because OpenAI deprecated it.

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
region is. Updating `residencyRegions` is the single change when OpenAI adds
1.2.

## Deferred: media for the session agent

Forwarding what the caller showed or said (frames, last-turn audio) to the
session agent with a delegation is deliberately not built. It will be done
once it can be done fully correctly. Until then the handoff the session agent
receives is unchanged, and `delegationMedia` only records what a provider's
own `responses` delegation could attach.

## Not covered

No sideband WebSocket, no organization-level OpenAI key, no video on
WebSocket voice routes or on Azure, no `responses` delegation.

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
