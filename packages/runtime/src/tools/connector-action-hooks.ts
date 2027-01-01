import type { ToolReviewEditedFields } from "@opengeni/contracts";
import type { ToolReviewReadOptions } from "../tool-review-current-values";

export type ConnectorActionToolCall = {
  approvalId: string;
  connectionId?: string | null;
  serverId: string;
  toolName: string;
  arguments: unknown;
  reviewContext?: import("@opengeni/contracts").ToolReviewContext;
  approvalMode?: "session_mcp" | "connector_write";
  defaultDecision?: "allow" | "ask";
  actionName?: string;
  /**
   * Ask, or block, even when the connection's settings allow: an agent's Can
   * use rule. Never loosens a decision; added by the worker's policy hooks.
   */
  minimumDecision?: "ask" | "block";
  /**
   * The agent and Can use rule that set `minimumDecision`, so its record and
   * refusal name them. Absent when another floor set it.
   */
  minimumDecisionBy?: ConnectorActionAgentRule;
  /**
   * Opengeni's own in-process connector lists this tool as only reading
   * (a remote server's own hints never set it). An agent setup's first
   * look runs these without asking (see the worker's agent Can use).
   */
  onlyReads?: true;
  /**
   * This execution only tells the provider that the person declined the
   * question it asked mid-call (MCP elicitation); the ledger admits it once
   * after that rejection.
   */
  deliversDecline?: true;
  /**
   * The round of the mid-call question whose answer this execution carries
   * (MCP elicitation). A later attempt resumes such a call, so the ledger
   * records it even where a default Allow keeps no record.
   */
  answersInputRound?: number;
};

/** An agent's Can use rule that made a connector call ask or blocked it. */
export type ConnectorActionAgentRule = {
  agentId: string;
  agentName: string;
  connector: string;
  tool: string;
  permission: "ask" | "block";
};

/** The refusal a model reads for a blocked connector call. */
export function connectorActionBlockedMessage(agentRule?: ConnectorActionAgentRule | null): string {
  if (!agentRule || agentRule.permission !== "block") {
    return "Connector action was not executed: blocked";
  }
  const tool = agentRule.tool === "*" ? "all tools" : agentRule.tool;
  return `Connector action was not executed: blocked by the agent "${agentRule.agentName}" (its Can use rule blocks ${tool} of ${agentRule.connector})`;
}

export type ConnectorActionPolicyPreparation =
  | { managed: false; decision: "unmanaged" }
  | {
      managed: true;
      decision: "allow" | "ask" | "block";
      requestId?: string;
      actionFingerprint?: string;
      approvalStatus?: string;
      /** Set when an agent's Can use rule decided. */
      agentRule?: ConnectorActionAgentRule;
    };

export type ConnectorActionExecutionAdmission =
  | { allowed: true; managed: false }
  | {
      allowed: true;
      managed: true;
      requestId: string;
      /** What a person approved, when the call runs under their approval. */
      reviewed?: import("@opengeni/contracts").ToolReviewContext;
      /** What the person changed before approving: this version runs, not the call's. */
      approvedEdits?: ToolReviewEditedFields;
    }
  | {
      allowed: false;
      managed: true;
      requestId: string;
      reason:
        | "approval_required"
        | "blocked"
        | "rejected"
        | "already_executed"
        | "uncertain_retry"
        | "not_executed";
      /** With `blocked`, when an agent's Can use rule blocked it. */
      agentRule?: ConnectorActionAgentRule;
    };

/** Secret-free persistence boundary supplied by the worker for one attempt. */
export type ConnectorActionPolicyHooks = {
  /**
   * One of Opengeni's own tools whose calls run without asking, except some
   * that depend on their arguments: `prepare` is asked about each call, and a
   * call it leaves unmanaged runs as if nothing had checked it. Read when an
   * attempt lists its tools, so the answer holds for the whole attempt.
   */
  asksForSomeCalls?: (serverId: string, toolName: string) => boolean;
  /** Side-effect-free policy projection for callers that cannot resume approval. */
  preview?: (call: ConnectorActionToolCall) => Promise<ConnectorActionPolicyPreparation>;
  prepare: (call: ConnectorActionToolCall) => Promise<ConnectorActionPolicyPreparation>;
  /**
   * Lets a model's call that asks a person go on without them: an email that
   * waits on its own, sent once they approve it. True when it does; the call
   * then returns {@link connectorActionWaitsResult} and runs nothing. Never
   * asked about a programmatic call, which has its own durable wait.
   */
  waitsWithoutTurn?: (call: ConnectorActionToolCall, requestId: string) => Promise<boolean>;
  /**
   * What the person changed before approving this call, read before it starts:
   * only the version that runs is put together.
   */
  approvedEdits?: (call: ConnectorActionToolCall) => Promise<ToolReviewEditedFields | null>;
  begin: (call: ConnectorActionToolCall) => Promise<ConnectorActionExecutionAdmission>;
  complete: (input: {
    requestId: string;
    /**
     * `input_required`: the provider stopped before finishing to ask the
     * person (MCP elicitation); the request waits for their answer again.
     */
    outcome: "completed" | "not_executed" | "uncertain" | "input_required";
  }) => Promise<void>;
};

/** What the agent reads in place of a result when its email waits for the person. */
export const connectorActionWaitsResult = (callId: string): string =>
  `Not sent yet: the email is waiting for the person's approval on a card. They may change it, approve it or decline it. Carry on with other work; don't wait for it and don't call this tool again for the same email. When they decide, Opengeni sends the approved version itself and tells you what happened. Until then, don't say that it was sent. If it should no longer be sent, or you write a new version, take this one back first: decision_card with action withdraw and cardId ${callId}.`;

/** Expected rejection when model arguments do not match an attempt's frozen connector authority. */
export class ConnectorActionBindingRejectedError extends Error {
  override readonly name = "ConnectorActionBindingRejectedError";
}

/** Typed connector settlement distinguishing proven nonexecution from an uncertain effect. */
export class ConnectorActionExecutionError extends Error {
  override readonly name = "ConnectorActionExecutionError";
  readonly connectorActionOutcome: "not_executed" | "uncertain";

  constructor(message: string, outcome: "not_executed" | "uncertain", options: ErrorOptions = {}) {
    super(message, options);
    this.connectorActionOutcome = outcome;
  }
}

const uncertainFailures = new WeakSet<object>();

/** Remembers that a connector action may have taken effect although its call failed with this error. */
export function markConnectorActionUncertain(error: unknown): void {
  if (typeof error === "object" && error !== null) uncertainFailures.add(error);
}

/** Whether an error was marked by `markConnectorActionUncertain`. */
export function isUncertainConnectorActionError(error: unknown): boolean {
  return typeof error === "object" && error !== null && uncertainFailures.has(error);
}

/**
 * Exact private binding for one attempt-local model tool backed by a connector
 * action, keyed by the tool's stable identity rather than its model name.
 */
export type AttemptConnectorActionBinding = {
  identity: { serverId: string; toolName: string };
  call: (approvalId: string, arguments_: unknown) => ConnectorActionToolCall;
  /** Trusted in-process result classifier; remote connectors must not set this. */
  resultOutcome?: (output: unknown) => "not_executed" | "uncertain" | null;
};

export type ToolReviewReader = (
  toolName: string,
  args: Record<string, unknown>,
  options?: ToolReviewReadOptions,
) => Promise<Partial<import("@opengeni/contracts").ToolReviewContext>>;

/**
 * Reads what an approved call reaches once more, right before it runs, and
 * says whether it is still what the person was shown.
 */
export type ToolReviewConfirmer = (
  toolName: string,
  args: Record<string, unknown>,
  reviewed: import("@opengeni/contracts").ToolReviewContext,
) => Promise<"unchanged" | "changed" | "unread">;

/**
 * A direct call of a server's tool, as its policy would check it: "runs"
 * when nothing checks it (it runs without asking).
 */
export type ConnectorReadCall = (
  approvalId: string,
  args: unknown,
) => ConnectorActionToolCall | "runs";
