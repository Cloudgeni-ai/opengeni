import { z } from "zod";
import { DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS, DEFAULT_GOAL_IDLE_BACKOFF_MS } from "../defaults";
import { EnvBoolean, EnvGoalIdleBackoffMs } from "./env-values";

export const agentRunFields = {
  // Session goal guard rails. Goals are designed for runs that legitimately
  // span days, so length is bounded by explicit completion/pause and budget
  // exhaustion, never by count. goalMaxAutoContinuations is therefore UNSET
  // by default (no cap); deployments may configure one, and it then acts as a
  // hard ceiling that per-goal overrides can only lower.
  goalMaxAutoContinuations: z.coerce.number().int().positive().optional(),
  // Idle backoff between CONSECUTIVE no-input goal continuations. This is
  // pacing, not a cap: the first continuation after a turn that consumed any
  // external input is immediate, the n-th consecutive no-input continuation
  // waits schedule[min(n - 1, last)] ms after the previous one finished, and
  // any new input (machine input, human/API prompt, Steer) wakes the session
  // immediately. The delay never exceeds goalIdleBackoffMaxMs.
  goalIdleBackoffMs: EnvGoalIdleBackoffMs.default(DEFAULT_GOAL_IDLE_BACKOFF_MS),
  goalIdleBackoffMaxMs: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_GOAL_IDLE_BACKOFF_MAX_MS),
  // Child lifecycle notices: a child session's requires_action freeze, its
  // resolution, a direct Pause, a provider-capacity wait, and goal progress
  // become typed `session_system_updates` rows for the parent (in addition to
  // `child_terminal_result`). Rolling hazard: a pre-notice worker throws on an
  // unknown update kind, so enable only once the whole fleet runs an image
  // that understands the new kinds. Once the flag has produced rows, a
  // pre-notice image must never restart while any new-kind row is still
  // pending (session_system_updates or session_system_update_outbox); turning
  // the flag back off stops production but does not drain already committed
  // rows. Default on since every supported image understands these kinds
  // (they shipped in August 2026); set it to false to stop producing them. The
  // API and both workers install the validated value into @opengeni/db once
  // at boot.
  // Env: OPENGENI_CHILD_LIFECYCLE_NOTICES_ENABLED.
  childLifecycleNoticesEnabled: EnvBoolean.default(true),
  // Saved secret values in stored command output (docs/secrets.md, "Secret
  // values in tool output"): when on, `sandbox.command.output.delta` events
  // are stored with saved secret values replaced. Tool results the model and
  // the timeline receive are redacted either way. Off by default for one
  // release: an image from before redaction rejects a replayed frame that a
  // newer image stored redacted ("retry changed the captured chunk"), so
  // enable it only once no such image can run or be rolled back to. The API
  // and both workers install the value into @opengeni/db once at boot.
  // Env: OPENGENI_STORED_COMMAND_OUTPUT_REDACTION_ENABLED.
  storedCommandOutputRedactionEnabled: EnvBoolean.default(false),
  // Per-task (root session) API-equivalent usage limits: producer
  // flag only. Off (default) rejects NEW non-null limits on create and on the
  // usage-limit route and hides the editor; limits already persisted are still
  // metered and enforced, and clearing stays allowed. Metering and enforcement
  // never depend on this flag. Enable only after every API, worker, web, SDK
  // and embedded host consumer runs an image that understands the
  // `session_usage_limit` stop and goal reason.
  // Env: OPENGENI_SESSION_USAGE_LIMITS_ENABLED.
  sessionUsageLimitsEnabled: EnvBoolean.default(false),
  // Per-channel and per-DM Slack workspace routing. Default ON. A channel does
  // not count a personal workspace as a candidate, so an organization with one
  // shared workspace resolves it as the sole candidate and never asks; the
  // visible change is confined to organizations that genuinely have more than
  // one - plus one case worth knowing before an upgrade: a person who has lost
  // live authority now receives a posted refusal where the pre-routing code
  // failed silently. Set the env var to `false` to restore the short-circuit
  // to the installation's own workspace.
  // Env: OPENGENI_SLACK_WORKSPACE_ROUTING_ENABLED.
  slackWorkspaceRoutingEnabled: EnvBoolean.default(true),
  // Event triggers for automations: event sources (webhook endpoints, apps,
  // MCP servers), the public webhook intake and event runs. Off (default)
  // refuses new sources and event triggers, answers the intake with 404 and
  // pauses event dispatch; stored sources, triggers and events are kept.
  // Env: OPENGENI_EVENT_TRIGGERS_ENABLED.
  eventTriggersEnabled: EnvBoolean.default(false),
  // The deepest chain of automations waking each other through Opengeni's own
  // events: a run is one level deeper than the deepest event it carries, and
  // events that would start a deeper run are left out. It stops accidental
  // loops; it is not meant to be tuned.
  // Env: OPENGENI_AUTOMATION_MAX_CHAIN_DEPTH.
  automationMaxChainDepth: z.coerce.number().int().min(1).max(100).default(3),
  // Per-segment ceiling on agent loop turns (model calls) within a single
  // session turn. Effectively unbounded by default for the same reason as
  // above; the graceful max-turns valve (idle + goal continuation, never a
  // session failure) remains as inert safety should a deployment set a cap.
  agentMaxModelCallsPerTurn: z.coerce.number().int().positive().default(1_000_000),
  // Deployment fallback for models that do not declare their own window.
  // Built-in billed GPT-5.6 Sol/Terra/Luna pin Codex's 272k catalog instead.
  // Opengeni always performs one durable, portable plaintext compaction
  // transition; there is no provider/server/off mode ladder.
  contextWindowTokens: z.coerce.number().int().positive().default(1_050_000),
  // Optional model-catalog effective input ceiling. Codex and billed GPT-5.6
  // models expose this as raw context_window * effective_context_window_percent;
  // when absent, retain the deployment-level window-minus-reserved-output
  // behavior.
  contextEffectiveWindowTokens: z.coerce.number().int().positive().optional(),
  // Env: OPENGENI_IDLE_CONTEXT_COMPACTION_ENABLED. When a human/API turn in a
  // root session ends at its automatic compaction threshold, request the
  // checkpoint right away (labeled proactive) so it runs while the person is
  // away instead of in front of their next message. Off restores compaction
  // only at the next model boundary.
  idleContextCompactionEnabled: EnvBoolean.default(true),
  // Proactive compaction threshold as a ratio of the model context window.
  // Defaults to 90%: compact as late as possible — retained context beats early
  // headroom now that per-model windows are declared honestly (input-effective,
  // empirically measured), and the fail-closed reactive compact-on-reject path
  // absorbs any overshoot as one retried call rather than a dead session.
  // Clamped to [0.3, 0.9] so deployments can tune the trigger without
  // accidentally disabling compaction.
  contextCompactionThresholdRatio: z.coerce
    .number()
    .default(0.9)
    .transform((value) => {
      if (!Number.isFinite(value)) {
        return 0.9;
      }
      return Math.min(0.9, Math.max(0.3, value));
    }),
  // Tokens reserved for model output; subtracted from the window to get the
  // usable input budget B = contextWindowTokens - contextReservedOutputTokens.
  contextReservedOutputTokens: z.coerce.number().int().nonnegative().default(128_000),
  // Model-catalog auto-compact limit. When present it is clamped to
  // 90% of the raw window, matching Codex core's auto_compact_token_limit().
  contextAutoCompactThresholdTokens: z.coerce.number().int().positive().optional(),
  // Provider-neutral fallback for how much tool-result text one result shows
  // inline: 25k approximate tokens, 100,000 UTF-8 bytes (Claude Code's default
  // MCP output limit). A larger result is stored whole and the model reads the
  // rest by offset. The request-time safety truncation adds Codex's 1.2x
  // serialization allowance on top, so it never cuts a result within this.
  modelToolOutputTruncationTokens: z.coerce.number().int().positive().default(25_000),
};
