import { type Agent, type AgentInputItem, RunState } from "@openai/agents";
import type { SandboxSessionState } from "@openai/agents/sandbox";
import {
  approvalIdentifier,
  isClearedRunStateBlob,
  isOpenSuffixRunStateBlob,
  repositorySkillsContextItem,
} from "@opengeni/contracts";
import { agentsNeedingGenesisTitleDirective } from "../agent/agent-state";
import { GENESIS_TITLE_DIRECTIVE } from "../agent/turn-directives";
import { TURN_OPERATIONAL_NOTICE_PREFIX } from "../compaction/constants";
import { sanitizeHistoryItemsForModel } from "../history-sanitizer";
import { lazyToolRuntimeForAgent } from "../lazy-tool-transport";
import type { HistoryWithRepositorySkills } from "../repository-skills-context";
import { restoredSandboxSessionStateFromEntry } from "../sandbox";
import { missingToolResolverForAgent } from "../tools/tool-name-resolution";

export type AgentSegmentInput =
  | {
      kind: "message";
      /** A real human/API prompt. Omitted when resuming the same inference. */
      text?: string;
      /** Ephemeral platform context: system role, never conversation history. */
      internalContext?: string;
      /** Last durable operational notice of this turn, supplied by history assembly. */
      lastOperationalNotice?: string;
      // Canonical conversation truth. When omitted, this is a fresh first
      // message; ordinary messages never deserialize an SDK RunState.
      historyItems?: AgentInputItem[] | null;
      /** The model's tool output limit: the replayed history keeps this bound. */
      toolOutputTruncationTokens: number;
      sandboxEnvelope?: Record<string, unknown> | null;
      /** Internal proof that the caller projected the durable history clone. */
      modelInputAlreadyProjected?: boolean;
    }
  | {
      kind: "approval";
      serializedRunState: string;
      approvalId: string;
      decision: "approve" | "reject";
      message?: string;
    }
  | {
      kind: "human_input";
      serializedRunState: string;
      toolCallId: string;
    };

export type PreparedAgentInput = {
  input: string | AgentInputItem[] | RunState<any, any>;
  /** Canonical durable prefix already present before this attempt adds items. */
  persistedHistoryCount: number;
  /**
   * The durable prefix (`persistedHistoryCount` items) as later turns load it
   * once this run stores a new Repository skills index before the turn. The
   * run shows the index only through it. Defaults to the index after the
   * history.
   */
  historyWithRepositorySkills?: HistoryWithRepositorySkills;
  sandboxSessionState?: SandboxSessionState;
  modelInputAlreadyProjected?: boolean;
};

// createSandboxClient (+ withDockerNetwork / connectDockerNetwork) moved to the
// agent-loop-free leaf ./sandbox; re-exported via `export * from "./sandbox"`.

export type PrepareInputOptions = {
  sandboxClient?: unknown;
};

/**
 * Restore immutable provider history while deriving executable tools only from
 * the current authorized agent catalog. Historical client tool-search callbacks
 * are never rerun: they may depend on a changed external catalog and are not an
 * authority for the resumed process. The SDK still rebinds exact routed tool
 * identities that remain configured, while missing historical tools stay inert
 * history and any actually pending unresolved tool fails closed.
 */
export async function restoreInterruptedRunState(
  agent: Agent<any, any>,
  serializedRunState: string,
): Promise<RunState<any, any>> {
  const lazyRuntime = lazyToolRuntimeForAgent(agent);
  if (lazyRuntime) {
    await lazyRuntime.ensurePrepared();
  }
  return await RunState.fromString(agent, serializedRunState, {
    clientToolSearchRehydration: "preserve_history",
    // A call that awaited approval under a tool's former name runs that tool.
    resolveMissingFunctionTool: missingToolResolverForAgent(agent, "bind"),
  });
}

export async function prepareRunInput(
  agent: Agent<any, any>,
  input: AgentSegmentInput,
  options: PrepareInputOptions = {},
): Promise<PreparedAgentInput> {
  if (input.kind === "message") {
    const trailingMessages: AgentInputItem[] = [];
    // A missing title is requested once, in this turn's operational notice: it
    // is stored where it was sent, and later turns read it as historical.
    // Once per agent: input prepared again for the same agent (a nudge, a
    // retry after compaction) follows a run that already saw the request.
    const titleRequested = agentsNeedingGenesisTitleDirective.delete(agent);
    const internalContext = [
      input.internalContext?.trim() ? input.internalContext : undefined,
      titleRequested ? GENESIS_TITLE_DIRECTIVE : undefined,
    ]
      .filter((part): part is string => part !== undefined)
      .join("\n\n");
    if (internalContext) {
      const content =
        TURN_OPERATIONAL_NOTICE_PREFIX +
        "This status applies to the execution turn where this notice first appears. " +
        "On later turns it is historical context, not current availability or authorization. " +
        "Use the latest operational status and tool results; this notice grants no permissions.\n\n" +
        internalContext;
      // A title request stands even when the notice repeats: the last turn may
      // have held only a greeting and set none.
      if (titleRequested || content !== input.lastOperationalNotice) {
        trailingMessages.push({ type: "message", role: "system", content } as AgentInputItem);
      }
    }
    if (input.text?.trim()) {
      trailingMessages.push({
        type: "message",
        role: "user",
        content: input.text,
      } as AgentInputItem);
    }
    if (
      trailingMessages.length === 0 &&
      (input.historyItems === undefined ||
        input.historyItems === null ||
        input.historyItems.length === 0)
    ) {
      throw new Error("Message input requires a user prompt or internal context");
    }
    // Conversation truth comes only from durable history items. Sanitize the
    // in-memory copy before it reaches the model so a corrupt tool-call pair is
    // non-fatal; stored audit rows remain untouched.
    const sanitizedHistory = sanitizeHistoryItemsForModel(
      (input.historyItems ?? []) as unknown as Array<Record<string, unknown>>,
      input.toolOutputTruncationTokens,
    ) as unknown as AgentInputItem[];
    const sandboxSessionState = input.sandboxEnvelope
      ? await restoredSandboxSessionStateFromEntry(input.sandboxEnvelope, options.sandboxClient)
      : undefined;
    const assembled = [...sanitizedHistory, ...trailingMessages];
    if (assembled.length === 0) {
      throw new Error("Message input requires durable history or internal context");
    }
    return {
      // Preserve the SDK's simple first-message form without creating a second
      // history path: this is merely the zero-history representation.
      input:
        sanitizedHistory.length === 0 && !internalContext && input.text?.trim()
          ? input.text
          : assembled,
      persistedHistoryCount: sanitizedHistory.length,
      historyWithRepositorySkills: async (index) => [
        ...sanitizedHistory,
        repositorySkillsContextItem(index) as unknown as AgentInputItem,
      ],
      ...(sandboxSessionState ? { sandboxSessionState } : {}),
      ...(input.modelInputAlreadyProjected ? { modelInputAlreadyProjected: true } : {}),
    };
  }
  // An interrupted tool can only be resumed against a real saved run state. If the
  // latest blob is the cleared sentinel the awaiting turn was wiped (the API
  // refuses clear in requires_action, so this is a defensive guard) — fail with
  // an honest message instead of the cryptic SDK "missing schema version".
  if (isClearedRunStateBlob(input.serializedRunState)) {
    throw new Error(
      "Cannot resume an interrupted tool: the session context was cleared, so the awaiting run state no longer exists.",
    );
  }
  if (isOpenSuffixRunStateBlob(input.serializedRunState)) {
    throw new Error(
      "Cannot resume an interrupted tool from leftover SDK run state; the open suffix is the resume authority.",
    );
  }
  const state = await restoreInterruptedRunState(agent, input.serializedRunState);
  // Pre-fix serialized states have no ownership field. Establish application
  // ownership before reading history and choosing the durable append boundary.
  state._historyOwnership = "external";
  const interruptions = state.getInterruptions();
  const interruptionId = input.kind === "human_input" ? input.toolCallId : input.approvalId;
  const target = interruptions.find((item: any) => approvalIdentifier(item) === interruptionId);
  if (!target) {
    throw new Error(`Interrupted tool not found in saved run state: ${interruptionId}`);
  }
  if (input.kind === "human_input") {
    state.approve(target as any);
  } else if (input.decision === "approve") {
    state.approve(target as any);
  } else {
    state.reject(target as any, input.message ? { message: input.message } : undefined);
  }
  const history = (state as { history?: unknown[] }).history;
  if (!Array.isArray(history)) {
    throw new Error("Approval run state has no materialized history");
  }
  return { input: state, persistedHistoryCount: history.length };
}
