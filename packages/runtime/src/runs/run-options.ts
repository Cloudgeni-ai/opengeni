import type { CallModelInputFilter, RunItem, run } from "@openai/agents";
import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { ProviderContextTokenSignal } from "../compaction/token-estimates";
import type {
  CodemodeTokenWriterSession,
  GitCredentialTokenWriterSession,
} from "../git/credential-seeds";
import type { SearchRecordForm } from "../hosted-search-evidence";
import type { ModelVisibleContextCapture } from "../model-context-inspector";
import type { AutomaticCompactionOptions, HistoryFootprintCompactionOptions } from "../model-input";
import type {
  ModelPreparationMeasurement,
  ModelTransportDispatchClock,
} from "../model-preparation-diagnostics";
import type { ModelCallLifecycle } from "../model-call-lifecycle";
import type { ModelRouteFallback } from "../model-route-fallback";
import type { NormalizedRuntimeEvent } from "../run-events";
import type { RunCredentialSessionReady } from "../sandbox";
import type { TurnToolCancellationFence } from "../sandbox/turn-tool-cancellation/types";
import type { AgentToolCallTimingEvent } from "./tool-call-timing";

export function beforeToolExecutionRunOption(
  overrides: RunAgentStreamOptions,
): Pick<NonNullable<Parameters<typeof run>[2]>, "beforeToolExecution"> {
  const gate = overrides.beforeToolExecution;
  return gate ? { beforeToolExecution: ({ items }) => gate(items) } : {};
}

export type RunAgentStreamOptions = {
  /** Producer-side gate before calling any resolved model/provider. */
  beforeModelRequest?: ModelCallLifecycle["beforeModelRequest"];
  /** Register terminal response settlement before the next producer model request. */
  onModelResponse?: ModelCallLifecycle["onModelResponse"];
  /**
   * A provider request the provider bills ended without its usage reaching the
   * run: failed or incomplete with usage, or interrupted without any (see
   * UnsuccessfulModelResponse). Awaited before the request ends; a rejection
   * is ignored.
   */
  onUnsuccessfulModelResponse?: ModelCallLifecycle["onUnsuccessfulModelResponse"];
  /**
   * Awaited after a model response's items have been streamed and before any
   * of its tools, handoffs or approvals run. Hosts make the response's tool
   * calls durable here; a rejection fails the run before any tool starts.
   */
  beforeToolExecution?: (items: readonly RunItem[]) => Promise<void> | void;
  /**
   * Nonblocking: a tool call of the run started or ended (the runner's
   * `agent_tool_start` / `agent_tool_end`). An end carries the call's routed
   * sandbox time when it ran sandbox operations. Must not throw or block.
   */
  onToolCallTiming?: (event: AgentToolCallTimingEvent) => void;
  /**
   * Called when the run ends at a model-step boundary because the previous
   * response had no text and no tool call (see contentlessModelResponseGuard).
   * The run then finishes with an empty final output.
   */
  onContentlessModelResponse?: () => void;
  /** A response was cut off inside a tool call and the run continues (see `cut-off-tool-call.ts`). */
  onCutOffToolCall?: ModelCallLifecycle["onCutOffToolCall"];
  /** Lets a Steer cut the in-flight model request short (see streamWithPreemption). */
  modelPreemption?: ModelCallLifecycle["modelPreemption"];
  /**
   * The turn's route fallback (see `model-route-fallback.ts`): the agent's
   * model requests move to the next route when the chosen route's provider
   * account is exhausted. Absent or null: requests use the chosen route only.
   */
  modelRouteFallback?: ModelRouteFallback | null;
  /** Under a route fallback, each route a model request is sent on, right before it is sent. */
  onModelRoute?: ModelCallLifecycle["onModelRoute"];
  /**
   * The session's prompt epoch (see `prompt-epoch.ts`, `docs/prompt-epochs.md`):
   * every model request of the run sends the epoch's system instructions and
   * tool descriptions instead of a fresh render. Absent: requests go as rendered.
   */
  promptEpoch?: ModelCallLifecycle["promptEpoch"];
  /** Abort the provider/tool loop when the owning activity is cancelled. */
  signal?: AbortSignal;
  /** Nonblocking phase measurements for request preparation before provider I/O. */
  onModelPreparationPhase?: (measurement: ModelPreparationMeasurement) => void;
  /** Awaited at the generic provider's literal pre-fetch boundary. */
  onModelTransportStarted?: () => Promise<void> | void;
  /** Synchronous diagnostic after admission/audit, immediately before fetch. */
  onModelTransportDispatched?: (clock: ModelTransportDispatchClock) => void;
  /**
   * Wire fingerprint of every provider request this run sends, for
   * prompt-cache diagnostics. Resolves after dispatch; never delays it.
   */
  onPromptCacheFingerprint?: (
    fingerprint: Promise<import("@opengeni/contracts").PromptCacheRequestFingerprint | null>,
  ) => void;
  sandboxClient?: unknown;
  sandboxEnvironment?: Record<string, string>;
  onRuntimeEvent?: (event: NormalizedRuntimeEvent) => Promise<void> | void;
  /**
   * Called after a newly created/resumed SDK-owned sandbox has completed its
   * platform setup, but before the session is released to the first agent
   * operation. Hosts use this for durable, session-scoped artifact hydration.
   */
  onSandboxSessionReady?: (session: SandboxSessionLike) => Promise<void> | void;
  contextCompactionSignal?: () => ProviderContextTokenSignal | null | undefined;
  contextCompactionRequested?: () => boolean | Promise<boolean>;
  /** Drain completed SDK events before the host raises this compaction signal. */
  onCompactionHandover?: (error: import("../compaction/errors").CompactionNeededError) => void;
  /** Stored-size and per-request image compaction triggers. */
  contextHistoryFootprint?: HistoryFootprintCompactionOptions;
  /** Automatic token-threshold state kept across one turn attempt's streams. */
  contextAutomaticCompaction?: AutomaticCompactionOptions;
  // Host-managed git credential renewal registration. Called only after the
  // initial token-file seed completed on a real provisioned box. The worker
  // owns the multi-day timer and uses this pinned, un-proxied session to
  // atomically replace token files; runtime never mints credentials itself.
  onGitCredentialSessionReady?: (session: GitCredentialTokenWriterSession) => Promise<void> | void;
  // Opengeni-minted Codemode token renewal registration. Called only after the
  // initial token file reached the real sandbox session.
  onCodemodeTokenSessionReady?: (session: CodemodeTokenWriterSession) => Promise<void> | void;
  // Host-owned run material is seeded off-manifest before setup and every
  // agent-created process sources the active immutable generation. The worker
  // owns resolution/renewal/fencing; runtime owns sandbox transport.
  runCredentialSessionId?: string;
  onRunCredentialSessionReady?: RunCredentialSessionReady;
  // OWNERSHIP INVERSION (P1.2): an externally-owned, already-live sandbox
  // session resolved by the per-turn resume-by-id path. When present,
  // runAgentStream does NOT build (or resume, or discard) a client — it threads
  // these straight into runOptions.sandbox as a NON-OWNED session. The SDK
  // registers a provided session non-owned (manager.js) and NEVER reaps it on a
  // normal finish (proven by spikes/sdk-keystone) — that is the keystone: the
  // one box survives across turns. Mutually exclusive with the per-run
  // createSandboxClient path (the owned branch takes precedence when both set).
  // Agent-dependent decorators (file-downloads, lifecycle/repo-clone hooks) are
  // re-applied around the resumed client here; the live `session`/`sessionState`
  // carry the box, so no create()/resume() is re-invoked inside run().
  ownedSandbox?: {
    client: unknown; // built by the per-turn resume path (the raw provider client)
    session: unknown; // SandboxSessionLike — the live, NON-OWNED handle (never reaped)
    sessionState?: unknown; // SandboxSessionState the box was resumed from
    // The UN-PROXIED established box for platform setup (lifecycle hooks + file
    // resource materialization). `session` may be the mid-turn routing proxy whose
    // every exec re-reads the active pointer — platform-initiated setup must NOT
    // follow a swap onto a connected machine (the user's real computer), so it
    // runs against this pinned handle instead. Absent -> falls back to `session`.
    setupSession?: unknown;
    // True when the caller already ran file-resource materialization for this
    // provided session and threaded any failures into the model input.
    fileDownloadsMaterialized?: boolean;
    // Lazy sandbox provisioning injects a synthetic provided session at run start;
    // the real box does not exist until the first sandbox op. In that path the
    // worker provisioner runs runOwnedSandboxSetup against the un-proxied real box
    // after establish, so runAgentStream must not run it eagerly here.
    deferredSetup?: boolean;
  };
  /**
   * The attempt's authoritative physical sandbox-operation fence. Platform
   * lifecycle commands use its command runner too, so Steer/Pause can interrupt
   * repository clone, rig setup, file materialization, and credential seeding
   * before the attempt-quiesced receipt opens queue admission.
   */
  turnToolCancellationFence?: TurnToolCancellationFence;
  // A per-turn model-input filter chained AFTER the provider-item-id strip.
  // Used by the missing-title injection to prepend a hidden, NON-PERSISTED
  // directive: a callModelInputFilter mutates only `modelData.input` for each
  // model call and never touches `state.history`/`originalInput`, so the
  // reconcile dual-write never sees it.
  callModelInputFilter?: CallModelInputFilter;
  /**
   * How the session's hosted web searches reach the model (see
   * `SearchRecordForm`). The worker settles it before the run; it stays the
   * same for every model call of the run.
   */
  searchRecordForm?: SearchRecordForm;
  /**
   * Observes the exact model-visible prefix after every input filter. Must not
   * throw; capture failures are swallowed so they cannot change inference.
   */
  onModelVisibleContext?: (
    snapshot: import("@opengeni/contracts").ModelContextSnapshot,
    /** Provider-request captures only: the content-free breakdown of its context. */
    capture?: ModelVisibleContextCapture,
  ) => void | Promise<void>;
};
