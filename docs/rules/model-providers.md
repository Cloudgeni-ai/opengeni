# Model providers and subscriptions: rules

Read this before you change this area. Background: `docs/model-providers.md`.

## Choosing a model

- **New work that names no model resolves its default server-side, once.** `packages/core/src/default-session-model.ts` owns the precedence: the own model of the agent the work is with (a chat's `agentId`, an automation's `agentConfig.agentId`) while whoever the work runs as can select it, then the saved workspace default, then a usable connected subscription (the caller's own authority, or a scheduled task's frozen snapshot, never another member's), then a credits-billed model funded by the organization's current general or eligible promotional balance, then the deployment default. That agent's own reasoning level, when it has one, goes with whichever of these matched, fitted to that model. A funded credits-billed deployment default is preserved; otherwise prefer `OPENGENI_CREDITS_DEFAULT_MODEL`, then the first funded selectable model. A stale frozen SuperGrok snapshot means "SuperGrok not ready", never a failed occurrence. An explicit model (request, scheduled task, child inheritance, or a new-chat draft with `modelProvided: true`) never passes through it; the result is frozen like any explicit choice and changes no billing or credit admission. See `docs/model-providers.md` and `docs/scoped-promotional-credits.md`.

Accepted model policies may tolerate additive latency modes and input modalities
only by reconstructing the exact historical subset digest. Preserve the frozen
mode/request tier, all retained declarations, and every other executable field;
never ignore `definitionVersion` globally or compose unrelated digest migrations.

- Typed decision models are separate from conversational models. Tool discovery
  and code-search judgments share `@opengeni/decisions`; provider adapters must not
  silently fall back to chat completions or borrow a customer's credential. See
  `docs/decision-models.md` for configuration and verified provider boundaries.
  Public `/decisions` calls share chat-completions authority and canonical usage
  settlement, but use deployment funding without agent allowance admission.
  The API and worker share configured decision routing. Tenant labels are
  attribution only; receipts are written off-path. Keep unknown provider costs
  unknown. See `docs/model-inference.md`.

## Subscription accounts and capacity

The historical Claude activation at 0598 is followed by the shared-core
SuperGrok and Claude cutovers and the legacy-runtime retirement. Use the
codec-aware migrator with drained runtime roles and the existing environments
encryption key; never restart pre-cutover binaries. All three subscription
providers use `packages/db/src/subscription-core/` and small registered adapters.
Legacy repositories, synthetic pool/session subjects and routine twins are
stored history only, never runtime fallbacks. Account choice has one
transaction in `subscription-core/session-choice.ts`; retained provider APIs
only project their existing wire receipts. Never infer private authority from
a session creator or present browser user, or widen accepted work after an
account-choice change. Never rotate permission, suspension, safety or validation
failures. See docs/model-providers.md and docs/deployment.md.

The legacy per-provider runtimes are retired. Every organization runs on the
shared core; no application code reads the legacy subscription tables or the
per-organization cutover rows. Keep the reset-redemption live ledger and the Temporal names and
omitted-provider decoding. Design: docs/design/subscription-core-2026-10-07.md.

- **Codex plan entitlement is re-checked, model-scoped, and plan-bound.** An empty-body HTTP 400, an explicit plan refusal, or `usage_not_included` on the Codex transport (including the remote compaction request) is evidence, not a definitive refusal: failure settlement re-reads the serving account's current plan under the exact lease holder before deciding. The empty-400 decision uses the persisted plan change record (`plan_previous_type`), which observers of an unchanged plan never overwrite, so an earlier usage read or token refresh cannot consume the evidence. A proven loss writes a `plan_entitlement` exclusion for that model only (never status, cooldown, or user model policy), bounded by a 24-hour TTL, and walks the pool through the ordinary checkpointed failover; an unexplained rejection stays terminal as `codex_request_rejected`. Never retry the rejected request, keep the encrypted-content 400 and quota 429 paths ahead of it, let any later observation of a different plan retire the exclusion, and never put the account email in failure copy. A refusal of the presented client version ("requires a newer version of Codex") is never plan evidence, whatever code it carries: it fails the turn as `codex_client_version_rejected` and writes no account or model state. The live model catalog (read under that same client version) routes a turn to the accounts that list its model; when no fresh catalog lists it, home-provider placement runs on capacity and the provider's answer decides, so a model the backend hides from every account never strands turns behind another account's reset. See `docs/codex-subscription-rotation.md`.
- **All-exhausted Codex capacity is a durable same-turn wait, not queue or user-message recovery.** When no allocator-enabled subscription is available for an admitted Codex turn, the worker atomically closes only the exact attempt as `waiting_capacity`, preserves that nonterminal turn and the session's active-turn pointer, and persists one session waiter (with an optional active-goal version fence). The workflow waits on its next-check timer (a bounded recheck that re-reads `/wham/usage` for exhausted connections whose last reading is 30 minutes old, since OpenAI can reset a limit before its reported reset) or a revisioned capacity signal, plus a bounded patch-gated jitter (`session-capacity-wake-jitter-v1`: up to 60 s after a fired reset timer, up to 30 s after a wake or an already-due waiter; only Pause/Steer/Cancel cut it short, and a worker image must never roll back past the patch), reconstructs the wait after restart/`continueAsNew`, then moves that exact turn to `recovering` after row-locked allocator re-evaluation and claims it with a new attempt. A long wait (reset at least 15 minutes away, unknown, or needing a person; `capacityWaitAttention`) is announced in the arm commit: a worker's parent gets an immediate `child_waiting_capacity` with `resetsAt`, delivered by the worker right after the commit, and a top-level chat's person gets a `session.notification.posted` (`capacity-wait:<turn>`, withdrawn when the wait resumes, is superseded or released). A session model switch (`session_set_model`) or a session Pause releases the waiting turn in its own transaction (`releaseCapacityWaitingTurnInTransaction`): the waiter is deleted and the same logical turn becomes `recovering` (`turn.recovery.requested{reason: model_switch|session_pause, capacityWaitReleased}`); a model switch applies the new model's accepted policy so the turn continues on it now, and Pause parks it `idle` for Resume (a later model switch also moves a paused, released turn). A workspace pause still leaves the waiter for Resume. Steer, cancellation, and other semantic fence changes supersede it cleanly. An effective workspace/organization source transition is a hard cutover boundary: the source advisory lock fences it while any Codex turn is running, awaiting action, recovering, waiting for capacity, or still holds a live lease; same-source pointer/rotation/allocator mutations may wake and re-evaluate the immutable accepted snapshot. Lease renewal is fail-closed too: a heartbeat response that arrives after the prior worker-confirmed deadline is discarded, and expiry-sensitive SQL uses execution-time database time. It never creates a queue row or synthetic input, polls with model turns, duplicates inference, independently settles/requeues the blocked turn, or consumes a reset/boost entitlement. See [`docs/codex-subscription-rotation.md`](../codex-subscription-rotation.md).
- **SuperGrok/xAI authority is explicit and its capacity wait is the same durable protocol.** Workspace scope is the default shared pool; user scope is explicit/private and frozen on the exact accepted causal turn or scheduled task. Never infer it from the session creator, current browser user, worker, or another subject's active account, and never introduce a consent prompt or ambient-user fallback. Definitive marked 401/403/429 failures may quarantine only the exact leased credential and atomically preserve the same logical turn behind the provider-tagged waiter; HTTP 200 SSE capacity/rate-limit terminals (overload codes, or the observed Grok sentence "currently at capacity due to high demand") are the same marked-429 refusal and must enter that waiter instead of `turn.failed`. Isolated "high demand"/"overloaded" wording is not enough. Ambiguous 5xx/partial streams must not walk the pool. Other HTTP 200 SSE `error` / `response.failed` / `response.error` / `response.incomplete` terminals are intercepted in the SuperGrok transport: persist the bounded exact provider message on `turn.failed`, keep request lifecycle audit metadata-only, and do not put that text on stdout/OTEL. See [`docs/supergrok-subscription.md`](../supergrok-subscription.md).
- Codex rate-limit reset credits are never automatic agent capacity. Only the
  owning person redeems them (in the web app, or through an agent they signed
  in to the organization MCP acting as them), with durable provider
  idempotency; do not add a worker, scheduled, or allocator/rotation consume
  hook. See `docs/codex-subscription-rotation.md`.

## Retries and provider wire formats

Default automatic provider/MCP recovery remains five consecutive retries.
Only typed Claude overload (authoritative 529 or structured `overloaded_error`
with 5xx) selects the durable 15-retry, 15-minute exception; display keywords
never grant it. Check expiry after claim and at the literal pre-fetch boundary,
including after an awaited audit. Preserve the exact checkpoint count/delay
through DB recovery, true-progress resets and all control/attempt fences. See
`docs/run-lifecycle.md`; this never limits healthy turn length.

Claude Messages changes: read `docs/model-providers.md#native-claude-messages`
and `packages/runtime/src/anthropic-messages.ts`. Run the native adapter tests
(including its Agents SDK tool cycle), model admission tests, and real PostgreSQL
lifecycle tests when changing connection kinds. Keep subscription and API-key
credentials distinct; never copy captured credentials into fixtures or source.
Subscription wire identity is pinned in `packages/runtime/src/claude-code-identity.ts`.
Its tests use fake credentials and local transports; no live subscription probes
without explicit user approval. Account/device identity belongs in the encrypted
connection bundle, never in source or model-admission metadata.
