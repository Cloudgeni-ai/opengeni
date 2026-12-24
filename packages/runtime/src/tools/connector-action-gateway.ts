import { AttemptToolApprovalRequiredError, type AttemptToolDefinition } from "@opengeni/codemode";
import type { Settings } from "@opengeni/config";
import {
  type McpAccountRouteLabel,
  mcpAccountRouteReviewLabel,
  toolPolicyActionName,
  toolReviewContextFromSchema,
} from "@opengeni/contracts";
import type {
  PreparedToolGatewayCallLifecycle,
  ToolGatewayCallLifecycle,
} from "@opengeni/tool-gateway";
import { gmailRestResultOutcome } from "../gmail-rest-mcp/errors";
import { isOfficialGmailMcpConfig } from "../gmail-rest-mcp/tools";
import {
  googleCalendarRestResultOutcome,
  isOfficialGoogleCalendarMcpConfig,
} from "../google-calendar-rest-mcp";
import { resolvedMcpConnectionId, sessionMcpApprovalConnectionId } from "../mcp/server-identity";
import { onlyReadsFromAnnotations } from "../mcp/tool-annotations";
import { mcpCallMayHaveRun } from "../mcp/tool-outcomes";
import { attemptToolSource } from "./attempt-tool-catalog";
import {
  type AttemptConnectorActionBinding,
  ConnectorActionBindingRejectedError,
  ConnectorActionExecutionError,
  type ConnectorActionPolicyHooks,
  type ConnectorActionToolCall,
  type ToolReviewReader,
  connectorActionBlockedMessage,
  markConnectorActionUncertain,
} from "./connector-action-hooks";
import {
  connectorActionBindingsByIdentity,
  connectorActionOutcome,
  toolIdentityKey,
} from "./connector-action-policy";
import { activeModelToolInvocation } from "./tool-invocation";

export function installAttemptConnectorActionGatewayLifecycle(
  definitions: readonly AttemptToolDefinition[],
  registry: ReadonlyMap<string, Settings["mcpServers"][number]>,
  resolvedMcpConnectionIds: ReadonlyMap<string, string>,
  bindings: readonly AttemptConnectorActionBinding[],
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  accountLabels?: ReadonlyMap<string, McpAccountRouteLabel>,
  reviewReaders?: ReadonlyMap<string, ToolReviewReader>,
  bridgeListsOnlyReads?: (serverId: string, toolName: string) => boolean,
): AttemptToolDefinition[] {
  const byIdentity = connectorActionBindingsByIdentity(bindings);
  const turn: TurnConnectorChecks = {
    resolvedMcpConnectionIds,
    directCalls: new Map(),
    ...(connectorActionPolicy ? { connectorActionPolicy } : {}),
    ...(accountLabels ? { accountLabels } : {}),
    ...(reviewReaders ? { reviewReaders } : {}),
  };
  const direct = (identity: AttemptToolDefinition["identity"], check: DirectCheck) => {
    const calls = turn.directCalls.get(identity.serverId) ?? new Map<string, DirectCheck>();
    turn.directCalls.set(identity.serverId, calls);
    calls.set(identity.toolName, check);
  };
  return definitions.map((definition) => {
    const { identity, modelName, approval } = definition;
    const binding = byIdentity.get(toolIdentityKey(identity));
    const config = registry.get(identity.serverId);
    const legacyMcpApproval = Boolean(config) && !config!.connectionRef && approval === "human";
    const workspaceConnectorPolicy = Boolean(
      connectorActionPolicy && config && connectorPolicyGoverns(config.id),
    );
    if (!binding && !config?.connectionRef && !legacyMcpApproval && !workspaceConnectorPolicy) {
      // No ledger checks it: it runs unless it asks a person itself.
      if (approval === "none") direct(identity, "runs");
      return definition;
    }
    if (definition.lifecycle) {
      throw new Error(`Connector action tool already owns a lifecycle: ${modelName}`);
    }
    const lifecycle = new ConnectorToolLifecycle(
      turn,
      definition,
      config,
      binding,
      legacyMcpApproval,
      bridgeListsOnlyReads?.(identity.serverId, identity.toolName) === true,
    );
    direct(identity, lifecycle);
    return {
      ...definition,
      // Argument-sensitive preparation decides approval for every attempt transport.
      approval: connectorActionPolicy ? "policy" : approval,
      lifecycle,
    };
  });
}

/** How a direct call of a tool is checked: by its lifecycle, or not at all. */
type DirectCheck = ConnectorToolLifecycle | "runs";

/** What every connector tool of one turn is checked with. */
type TurnConnectorChecks = {
  resolvedMcpConnectionIds: ReadonlyMap<string, string>;
  connectorActionPolicy?: ConnectorActionPolicyHooks;
  accountLabels?: ReadonlyMap<string, McpAccountRouteLabel>;
  reviewReaders?: ReadonlyMap<string, ToolReviewReader>;
  /**
   * By server id and tool name, so an update's paired read is checked exactly
   * as a direct call of the read tool would be.
   */
  directCalls: Map<string, Map<string, DirectCheck>>;
};

export async function prepareConnectorReview(
  call: ConnectorActionToolCall,
  policy: ConnectorActionPolicyHooks,
  readReview?: ToolReviewReader,
  /** How a direct call of another tool of this server is checked; none, it's never read. */
  readCall?: (
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => ConnectorActionToolCall | "runs" | undefined,
) {
  if (readReview && readCall && policy.preview) {
    const preview = await policy.preview(call);
    if (
      preview.managed &&
      preview.decision === "ask" &&
      !preview.requestId &&
      call.arguments &&
      typeof call.arguments === "object" &&
      !Array.isArray(call.arguments)
    ) {
      const asked = call;
      const extra = await readReview(call.toolName, call.arguments as Record<string, unknown>, {
        // A paired read runs only where a direct call of that tool would run
        // now without asking: checked exactly as that call, with its own
        // default and action name, Can use rules included.
        readAllowed: async (toolName, args) => {
          try {
            const direct = readCall(`${asked.approvalId}:current-values`, toolName, args);
            if (direct === "runs") return true;
            if (!direct || direct.serverId !== asked.serverId) return false;
            const read = await policy.preview!(direct);
            return read.managed
              ? read.decision === "allow"
              : direct.defaultDecision === "allow" && direct.approvalMode !== "session_mcp";
          } catch {
            return false;
          }
        },
      });
      call = { ...call, reviewContext: { kind: "generic", ...call.reviewContext, ...extra } };
    }
  }
  return await policy.prepare(call);
}

/**
 * One connector tool's checks. A turn prepares hundreds and calls a few, so
 * everything a call needs is a method here, and each tool holds only its own
 * parts: never the definition, whose copy from before this layer is freed.
 */
class ConnectorToolLifecycle implements ToolGatewayCallLifecycle {
  private readonly identity: AttemptToolDefinition["identity"];
  private readonly modelName: string;
  private readonly title: string | undefined;
  private readonly inputSchema: AttemptToolDefinition["inputSchema"];
  private readonly approval: AttemptToolDefinition["approval"];
  /** The server lists the tool as only reading, so running it twice changes nothing. */
  private readonly saysOnlyReads: boolean;

  constructor(
    private readonly turn: TurnConnectorChecks,
    definition: AttemptToolDefinition,
    private readonly config: Settings["mcpServers"][number] | undefined,
    private readonly binding: AttemptConnectorActionBinding | undefined,
    private readonly legacyMcpApproval: boolean,
    private readonly onlyReads: boolean,
  ) {
    this.identity = definition.identity;
    this.modelName = definition.modelName;
    this.title = definition.title;
    this.inputSchema = definition.inputSchema;
    this.approval = definition.approval;
    this.saysOnlyReads = onlyReadsFromAnnotations(definition);
  }

  /** The call as the ledger checks it, before anything is known for a review. */
  toolCall(approvalId: string, arguments_: unknown): ConnectorActionToolCall {
    if (this.binding) return this.binding.call(approvalId, arguments_);
    const config = this.config!;
    const { serverId, toolName } = this.identity;
    const actionName = toolPolicyActionName(toolName, this.inputSchema, arguments_);
    const onlyReads = this.onlyReads ? { onlyReads: true as const } : {};
    if (config.connectionRef) {
      const connectionId = resolvedMcpConnectionId(config, this.turn.resolvedMcpConnectionIds);
      if (!connectionId) {
        throw new ConnectorActionExecutionError(
          "Connector action was not executed: missing its resolved connection identity",
          "not_executed",
        );
      }
      return {
        approvalId,
        connectionId,
        serverId,
        toolName,
        arguments: arguments_,
        actionName,
        defaultDecision: this.approval === "human" ? "ask" : "allow",
        ...onlyReads,
      };
    }
    return {
      approvalId,
      connectionId: sessionMcpApprovalConnectionId(config.id, config.url),
      serverId,
      toolName,
      arguments: arguments_,
      actionName,
      ...(this.legacyMcpApproval ? { approvalMode: "session_mcp" as const } : {}),
      defaultDecision: this.legacyMcpApproval ? "ask" : "allow",
      ...onlyReads,
    };
  }

  private reviewedToolCall(approvalId: string, arguments_: unknown): ConnectorActionToolCall {
    const accountLabel = this.turn.accountLabels?.get(this.identity.serverId);
    return {
      ...this.toolCall(approvalId, arguments_),
      reviewContext: toolReviewContextFromSchema(this.inputSchema, {
        kind: this.isGmail() ? "gmail" : "generic",
        ...(this.title ? { title: this.title } : {}),
        ...(accountLabel ? { accountLabel: mcpAccountRouteReviewLabel(accountLabel) } : {}),
      }),
    };
  }

  private isGmail(): boolean {
    const { config } = this;
    return Boolean(config && isOfficialGmailMcpConfig(config.url ?? "", config.connectionRef));
  }

  private resultOutcome(
    result: Parameters<NonNullable<AttemptConnectorActionBinding["resultOutcome"]>>[0],
  ): ReturnType<NonNullable<AttemptConnectorActionBinding["resultOutcome"]>> | undefined {
    const { binding, config } = this;
    if (binding?.resultOutcome) return binding.resultOutcome(result);
    if (this.isGmail()) return gmailRestResultOutcome(result);
    if (config && isOfficialGoogleCalendarMcpConfig(config.url ?? "", config.connectionRef))
      return googleCalendarRestResultOutcome(result);
    return undefined;
  }

  private readCall(
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
  ): ConnectorActionToolCall | "runs" | undefined {
    const check = this.turn.directCalls.get(this.identity.serverId)?.get(toolName);
    return check === undefined || check === "runs" ? check : check.toolCall(approvalId, args);
  }

  async prepare({
    call,
    context,
  }: Parameters<
    ToolGatewayCallLifecycle["prepare"]
  >[0]): Promise<PreparedToolGatewayCallLifecycle> {
    const policy = this.turn.connectorActionPolicy;
    if (!policy) {
      throw new ConnectorActionExecutionError(
        "Connector action was not executed: durable execution policy is unavailable",
        "not_executed",
      );
    }
    const modelInvocation =
      call.caller.kind === "model" ? activeModelToolInvocation(this.modelName) : null;
    // Telling the server the person declined its question runs the call once
    // more under that rejection; the ledger admits exactly that delivery.
    const answered = modelInvocation?.mcpInput?.answered;
    const deliversDecline = answered?.action === "decline";
    let connectorCall: ConnectorActionToolCall;
    try {
      connectorCall = this.reviewedToolCall(
        modelInvocation?.operationId ?? call.operationId,
        call.arguments,
      );
    } catch (error) {
      if (!(error instanceof ConnectorActionBindingRejectedError)) throw error;
      throw new ConnectorActionExecutionError(
        "Connector action was not executed because its arguments are outside this turn's accepted authority.",
        "not_executed",
        { cause: error },
      );
    }
    if (answered) {
      connectorCall = { ...connectorCall, answersInputRound: answered.request.round };
    }
    if (deliversDecline) connectorCall = { ...connectorCall, deliversDecline: true };
    const preparation =
      modelInvocation?.preparation ??
      (call.caller.kind === "codemode" &&
      context.transportMeta?.durableApproval !== true &&
      policy.preview
        ? await policy.preview(connectorCall)
        : await prepareConnectorReview(
            connectorCall,
            policy,
            this.turn.reviewReaders?.get(this.identity.serverId),
            (approvalId, toolName, args) => this.readCall(approvalId, toolName, args),
          ));
    if (preparation.managed && preparation.decision === "block") {
      throw new ConnectorActionExecutionError(
        connectorActionBlockedMessage(preparation.agentRule),
        "not_executed",
      );
    }
    if (
      preparation.managed &&
      preparation.decision === "ask" &&
      modelInvocation?.approvalConfirmed !== true &&
      preparation.approvalStatus !== "approved" &&
      !deliversDecline
    ) {
      if (
        call.caller.kind === "codemode" &&
        context.transportMeta?.durableApproval === true &&
        preparation.requestId &&
        preparation.actionFingerprint &&
        (!preparation.approvalStatus || preparation.approvalStatus === "pending")
      ) {
        return {
          waitingForApproval: {
            requestId: preparation.requestId,
            actionFingerprint: preparation.actionFingerprint,
          },
        };
      }
      throw new AttemptToolApprovalRequiredError();
    }
    let requestId: string | null = null;
    return {
      begin: async () => {
        const admission = await policy.begin(connectorCall);
        if (!admission.allowed) {
          throw new ConnectorActionExecutionError(
            admission.reason === "blocked"
              ? connectorActionBlockedMessage(admission.agentRule)
              : `Connector action was not executed: ${admission.reason}`,
            "not_executed",
          );
        }
        requestId = admission.managed ? admission.requestId : null;
      },
      complete: async (settlement) => {
        const asking = modelInvocation?.mcpInput;
        if (settlement.outcome === "failed" && !asking?.requested) {
          const { error } = settlement;
          const outcome = connectorActionOutcome(error);
          if (outcome === "uncertain" && !this.saysOnlyReads && mcpCallMayHaveRun(error)) {
            markConnectorActionUncertain(error);
          }
        }
        if (!requestId) return;
        if (asking?.requested) {
          try {
            await policy.complete({ requestId, outcome: "input_required" });
          } catch (cause) {
            // No later call could deliver the answer, so nobody is asked.
            delete asking.requested;
            const unsaved = new ConnectorActionExecutionError(
              "The tool asked the person a question, but the question could not be saved, so they were not asked.",
              "uncertain",
              { cause },
            );
            markConnectorActionUncertain(unsaved);
            throw unsaved;
          }
          return;
        }
        // The action was sent, so the caller gets what the provider answered
        // even when the ledger cannot save it: an error about the save would
        // tell the agent to send again. The host reports the failed save.
        const save = async (outcome: "completed" | "not_executed" | "uncertain") => {
          try {
            await policy.complete({ requestId: requestId!, outcome });
          } catch {
            // Reported by the host.
          }
        };
        if (settlement.outcome === "failed") {
          await save(connectorActionOutcome(settlement.error));
          return;
        }
        // A provider-declared error is not evidence that no side effect occurred.
        // Only a trusted in-process adapter can prove nonexecution. The ledger
        // records that judgement; the caller always receives the provider's
        // own result, so its error text is never replaced or discarded.
        const returnedOutcome =
          this.resultOutcome(settlement.result) ??
          (settlement.result !== null &&
          typeof settlement.result === "object" &&
          "isError" in settlement.result &&
          settlement.result.isError === true
            ? "uncertain"
            : null);
        await save(returnedOutcome ?? "completed");
      },
    };
  }
}

/**
 * Whether a server's tool calls go through the workspace connector policy
 * (tool permissions, an agent's Can use, approvals): every third-party MCP
 * server, and the Codex Apps gateway, whose connectors are third-party too.
 * Codex Apps defaults to Allow, so only a person's or agent's rule changes it.
 */
export function connectorPolicyGoverns(serverId: string): boolean {
  const source = attemptToolSource(serverId);
  return source === "mcp" || source === "codex_apps";
}
