import { AttemptToolApprovalRequiredError, type AttemptToolDefinition } from "@opengeni/codemode";
import type { Settings } from "@opengeni/config";
import {
  EDITABLE_EMAIL_TOOLS,
  type McpAccountRouteLabel,
  mcpAccountRouteReviewLabel,
  type ToolReviewEditedFields,
  toolPolicyActionName,
  toolReviewContextFromSchema,
  toolServerAddress,
} from "@opengeni/contracts";
import type { ToolGatewayCallLifecycle } from "@opengeni/tool-gateway";
import { approvedEmailArguments } from "../gmail-rest-mcp/approved-email";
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
  type ConnectorReadCall,
  type ToolReviewConfirmer,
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
  reviewConfirmers?: ReadonlyMap<string, ToolReviewConfirmer>,
): AttemptToolDefinition[] {
  const byIdentity = connectorActionBindingsByIdentity(bindings);
  // How a direct call of each tool is checked, so an update's paired read is
  // checked exactly as a call of the read tool would be.
  const directCalls = new Map<string, Map<string, ConnectorReadCall>>();
  const direct = (identity: AttemptToolDefinition["identity"], check: ConnectorReadCall) => {
    const calls = directCalls.get(identity.serverId) ?? new Map<string, ConnectorReadCall>();
    directCalls.set(identity.serverId, calls);
    calls.set(identity.toolName, check);
  };
  return definitions.map((definition) => {
    // The checks below hold these parts, never the definition itself, so its
    // copy from before this layer is freed.
    const { identity, modelName, title, inputSchema, approval } = definition;
    const binding = byIdentity.get(toolIdentityKey(identity));
    const config = registry.get(identity.serverId);
    const legacyMcpApproval = Boolean(config) && !config!.connectionRef && approval === "human";
    const workspaceConnectorPolicy = Boolean(
      connectorActionPolicy && config && connectorPolicyGoverns(config.id),
    );
    const governed =
      Boolean(binding) ||
      Boolean(config?.connectionRef) ||
      legacyMcpApproval ||
      workspaceConnectorPolicy;
    const asksForSomeCalls =
      !governed &&
      Boolean(config) &&
      connectorActionPolicy?.asksForSomeCalls?.(identity.serverId, identity.toolName) === true;
    if (!governed && !asksForSomeCalls) {
      // No ledger checks it: it runs unless it asks a person itself.
      if (approval === "none") direct(identity, () => "runs");
      return definition;
    }
    if (definition.lifecycle) {
      throw new Error(`Connector action tool already owns a lifecycle: ${modelName}`);
    }
    const onlyReads = bridgeListsOnlyReads?.(identity.serverId, identity.toolName)
      ? { onlyReads: true as const }
      : {};
    const call = binding
      ? binding.call
      : config!.connectionRef
        ? (approvalId: string, arguments_: unknown): ConnectorActionToolCall => {
            const connectionId = resolvedMcpConnectionId(config!, resolvedMcpConnectionIds);
            if (!connectionId) {
              throw new ConnectorActionExecutionError(
                "Connector action was not executed: missing its resolved connection identity",
                "not_executed",
              );
            }
            return {
              approvalId,
              connectionId,
              serverId: identity.serverId,
              toolName: identity.toolName,
              arguments: arguments_,
              actionName: toolPolicyActionName(identity.toolName, inputSchema, arguments_),
              defaultDecision: approval === "human" ? "ask" : "allow",
              ...onlyReads,
            };
          }
        : (approvalId: string, arguments_: unknown): ConnectorActionToolCall => ({
            approvalId,
            connectionId: sessionMcpApprovalConnectionId(config!.id, config!.url),
            serverId: identity.serverId,
            toolName: identity.toolName,
            arguments: arguments_,
            actionName: toolPolicyActionName(identity.toolName, inputSchema, arguments_),
            ...(legacyMcpApproval ? { approvalMode: "session_mcp" as const } : {}),
            defaultDecision: legacyMcpApproval ? "ask" : "allow",
            ...onlyReads,
          });
    direct(identity, call);
    return {
      ...definition,
      // Argument-sensitive preparation decides approval for every attempt transport.
      // A tool that asks for some calls only is listed as what most of them do: run.
      approval: connectorActionPolicy && !asksForSomeCalls ? "policy" : approval,
      lifecycle: connectorActionGatewayLifecycle({
        modelName,
        saysOnlyReads: onlyReadsFromAnnotations(definition),
        asksForSomeCalls,
        ...(reviewReaders?.get(identity.serverId)
          ? {
              readReview: reviewReaders.get(identity.serverId)!,
              readCall: (approvalId: string, name: string, args: Record<string, unknown>) =>
                directCalls.get(identity.serverId)?.get(name)?.(approvalId, args),
            }
          : {}),
        ...(reviewConfirmers?.get(identity.serverId)
          ? { confirmReviewed: reviewConfirmers.get(identity.serverId)! }
          : {}),
        call: (approvalId, arguments_) => ({
          ...call(approvalId, arguments_),
          reviewContext: toolReviewContextFromSchema(inputSchema, {
            kind:
              config && isOfficialGmailMcpConfig(config.url ?? "", config.connectionRef)
                ? "gmail"
                : "generic",
            server: toolServerAddress(config?.url),
            ...(title ? { title } : {}),
            ...(accountLabels?.get(identity.serverId)
              ? {
                  accountLabel: mcpAccountRouteReviewLabel(accountLabels.get(identity.serverId)!),
                }
              : {}),
          }),
        }),
        ...(binding?.resultOutcome
          ? { resultOutcome: binding.resultOutcome }
          : config && isOfficialGmailMcpConfig(config.url ?? "", config.connectionRef)
            ? { resultOutcome: gmailRestResultOutcome }
            : config && isOfficialGoogleCalendarMcpConfig(config.url ?? "", config.connectionRef)
              ? { resultOutcome: googleCalendarRestResultOutcome }
              : {}),
        ...(connectorActionPolicy ? { connectorActionPolicy } : {}),
      }),
    };
  });
}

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

function connectorActionGatewayLifecycle(input: {
  modelName: string;
  /** The server lists the tool as only reading, so running it twice changes nothing. */
  saysOnlyReads: boolean;
  /** A call the policy leaves unmanaged runs as if this layer weren't there. */
  asksForSomeCalls: boolean;
  readReview?: ToolReviewReader;
  readCall?: (
    approvalId: string,
    toolName: string,
    args: Record<string, unknown>,
  ) => ConnectorActionToolCall | "runs" | undefined;
  confirmReviewed?: ToolReviewConfirmer;
  call: AttemptConnectorActionBinding["call"];
  resultOutcome?: AttemptConnectorActionBinding["resultOutcome"];
  connectorActionPolicy?: ConnectorActionPolicyHooks;
}): ToolGatewayCallLifecycle {
  return {
    prepare: async ({ call, context }) => {
      if (!input.connectorActionPolicy) {
        throw new ConnectorActionExecutionError(
          "Connector action was not executed: durable execution policy is unavailable",
          "not_executed",
        );
      }
      const modelInvocation =
        call.caller.kind === "model" ? activeModelToolInvocation(input.modelName) : null;
      // Telling the server the person declined its question runs the call once
      // more under that rejection; the ledger admits exactly that delivery.
      const answered = modelInvocation?.mcpInput?.answered;
      const deliversDecline = answered?.action === "decline";
      let connectorCall: ConnectorActionToolCall;
      try {
        connectorCall = input.call(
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
        input.connectorActionPolicy.preview
          ? await input.connectorActionPolicy.preview(connectorCall)
          : await prepareConnectorReview(
              connectorCall,
              input.connectorActionPolicy,
              input.readReview,
              input.readCall,
            ));
      if (input.asksForSomeCalls && !preparation.managed) return {};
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
      const approvedVersion = (edits: ToolReviewEditedFields) =>
        approvedEmailArguments(connectorCall.toolName, call.arguments, edits);
      const readApprovedEdits = Object.hasOwn(EDITABLE_EMAIL_TOOLS, connectorCall.toolName)
        ? input.connectorActionPolicy.approvedEdits
        : undefined;
      return {
        ...(readApprovedEdits
          ? {
              approvedArguments: async () => {
                const edits = await readApprovedEdits(connectorCall);
                return edits ? approvedVersion(edits) : undefined;
              },
            }
          : {}),
        begin: async () => {
          const admission = await input.connectorActionPolicy!.begin(connectorCall);
          if (!admission.allowed) {
            throw new ConnectorActionExecutionError(
              admission.reason === "blocked"
                ? connectorActionBlockedMessage(admission.agentRule)
                : `Connector action was not executed: ${admission.reason}`,
              "not_executed",
            );
          }
          if (
            admission.managed &&
            admission.reviewed?.affected?.sha256 !== undefined &&
            input.confirmReviewed
          ) {
            const refusal = await reviewedTargetRefusal(
              input.confirmReviewed,
              connectorCall,
              admission.reviewed,
              context.signal,
            );
            if (refusal) {
              // A failed save leaves the action uncertain; it never runs either way.
              await input
                .connectorActionPolicy!.complete({
                  requestId: admission.requestId,
                  outcome: "not_executed",
                })
                .catch(() => undefined);
              throw new ConnectorActionExecutionError(refusal, "not_executed");
            }
          }
          requestId = admission.managed ? admission.requestId : null;
          if (admission.managed && admission.approvedEdits) {
            return { approvedArguments: approvedVersion(admission.approvedEdits) };
          }
        },
        complete: async (settlement) => {
          if (settlement.outcome === "failed" && !settlement.notStarted) {
            const { error } = settlement;
            const outcome = connectorActionOutcome(error);
            if (outcome === "uncertain" && !input.saysOnlyReads && mcpCallMayHaveRun(error)) {
              markConnectorActionUncertain(error);
            }
          }
          if (!requestId) return;
          const asking = modelInvocation?.mcpInput;
          if (asking?.requested) {
            try {
              await input.connectorActionPolicy!.complete({ requestId, outcome: "input_required" });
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
              await input.connectorActionPolicy!.complete({ requestId: requestId!, outcome });
            } catch {
              // Reported by the host.
            }
          };
          if (settlement.outcome === "failed") {
            const outcome = settlement.notStarted
              ? "not_executed"
              : connectorActionOutcome(settlement.error);
            await save(outcome);
            return;
          }
          // A provider-declared error is not evidence that no side effect occurred.
          // Only a trusted in-process adapter can prove nonexecution. The ledger
          // records that judgement; the caller always receives the provider's
          // own result, so its error text is never replaced or discarded.
          const returnedOutcome =
            input.resultOutcome?.(settlement.result) ??
            (settlement.result !== null &&
            typeof settlement.result === "object" &&
            "isError" in settlement.result &&
            settlement.result.isError === true
              ? "uncertain"
              : null);
          await save(returnedOutcome ?? "completed");
        },
      };
    },
  };
}

/** Why an approved call must not run: what it reaches is no longer what was approved. */
async function reviewedTargetRefusal(
  confirm: ToolReviewConfirmer,
  call: ConnectorActionToolCall,
  reviewed: import("@opengeni/contracts").ToolReviewContext,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  const stopped = Promise.withResolvers<"stopped">();
  const stop = () => stopped.resolve("stopped");
  signal?.addEventListener("abort", stop, { once: true });
  let state: Awaited<ReturnType<ToolReviewConfirmer>> | "stopped" = "stopped";
  if (!signal?.aborted) {
    const confirming = confirm(
      call.toolName,
      (call.arguments ?? {}) as Record<string, unknown>,
      reviewed,
    ).catch(() => "unread" as const);
    state = await Promise.race([confirming, stopped.promise]);
  }
  signal?.removeEventListener("abort", stop);
  if (state === "stopped" || signal?.aborted)
    return "Connector action was not executed: it was stopped before it ran. Nothing was sent or changed.";
  if (state === "unchanged") return null;
  return state === "changed"
    ? "Connector action was not executed: what it affects changed after the person approved it. Nothing was sent or changed. Read it again, then call the tool again so they can approve the current version."
    : "Connector action was not executed: what it affects could not be read again to check that it is still what the person approved. Nothing was sent or changed. Call the tool again to ask for approval.";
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
