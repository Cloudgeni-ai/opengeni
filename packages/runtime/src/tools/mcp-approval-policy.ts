import type { Agent, MCPServer } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import {
  type ToolDisplayMetadata,
  mcpToolRecommendsApproval,
  toolPolicyActionName,
  toolReviewContextFromSchema,
  toolServerAddress,
} from "@opengeni/contracts";
import { isOfficialGmailMcpConfig } from "../gmail-rest-mcp/tools";
import {
  type McpInputExchange,
  awaitingMcpInput,
  resumedMcpInputAnswer,
} from "../mcp-input-requests";
import { prefixedMcpToolName } from "../mcp-model-tool-name";
import type { RuntimeMcpTool } from "../mcp/connection-credentials";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { resolvedMcpConnectionId, sessionMcpApprovalConnectionId } from "../mcp/server-identity";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";
import {
  type ApprovalCapableAgent,
  NO_APPROVED_TOOL_CALLS,
  opengeniApprovalHook,
} from "./approval-hooks";
import { attemptToolSource } from "./attempt-tool-catalog";
import { connectorPolicyGoverns, prepareConnectorReview } from "./connector-action-gateway";
import {
  connectorActionWaitsResult,
  type ConnectorActionPolicyHooks,
  type ConnectorActionPolicyPreparation,
  type ConnectorActionToolCall,
  type ConnectorReadCall,
  type ToolReviewReader,
} from "./connector-action-hooks";
import { installMcpToolWrapper } from "./mcp-tool-wrappers";
import { type ModelToolInvocation, runWithModelToolInvocation } from "./tool-invocation";
import { warnMcpModelNameCollision } from "./tool-name-resolution";

export function mcpServerDefersModelSchemas(server: MCPServer): boolean {
  const candidate = server as MCPServer & {
    deferredPreparation?: unknown;
    modelToolSchemasAreDeferred?: () => boolean;
  };
  return (
    candidate.deferredPreparation === true || candidate.modelToolSchemasAreDeferred?.() === true
  );
}

/** True when the unprefixed tool `name` requires approval under `policy`. */
function mcpToolRequiresApproval(
  policy: boolean | ReadonlySet<string>,
  unprefixedName: string,
): boolean {
  return policy === true || (policy !== false && policy.has(unprefixedName));
}

/** Exact server policy. Prefix matching is only for legacy unwrapped servers. */
type McpApprovalPolicy = {
  prefix: string;
  serverId: string;
  /** How a person knows this server, e.g. in "Linear asks". */
  label: string;
  requireApproval: boolean | ReadonlySet<string>;
  connectorBacked: boolean;
  reviewKind: "generic" | "gmail";
  serverAddress: string | undefined;
  connectionId: () => string | null;
};

/** One listed MCP tool as its server knows it, frozen with the server's list. */
type ListedToolIdentity = {
  server: PrefixedMcpServer | DeferredPreparedMcpServer;
  toolName: string;
  descriptor: RuntimeMcpTool;
};

/**
 * The identity behind each listed model name. Servers freeze their list for
 * the attempt, so the index is rebuilt only when a server returns another one
 * (a deferred server that has become ready).
 */
function toolIdentityIndex(agent: ApprovalCapableAgent) {
  let lists: RuntimeMcpTool[][] = [];
  let identities = new Map<string, ListedToolIdentity>();
  return async (): Promise<ReadonlyMap<string, ListedToolIdentity>> => {
    const servers = (agent.mcpServers ?? []).filter(
      (server) =>
        server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer,
    );
    const current: RuntimeMcpTool[][] = [];
    for (const server of servers) current.push(await server.listTools());
    if (current.length === lists.length && current.every((list, index) => list === lists[index]))
      return identities;
    const next = new Map<string, ListedToolIdentity>();
    for (const [index, server] of servers.entries()) {
      for (const descriptor of current[index]!) {
        const taken = next.get(descriptor.name);
        if (taken) {
          warnMcpModelNameCollision(descriptor.name, taken.server.registryId, server.registryId);
          continue;
        }
        const toolName = await server.unprefixedToolName(descriptor.name);
        next.set(descriptor.name, { server, toolName, descriptor });
      }
    }
    lists = current;
    identities = next;
    return next;
  };
}

/** The connector and account a person knows this tool's server by. */
function accountLabelOf(display: ToolDisplayMetadata | undefined): string | undefined {
  if (!display?.connector) return display?.accountLabel;
  return display.accountLabel
    ? `${display.connector} · ${display.accountLabel}`
    : display.connector;
}

function installMcpApprovalPolicy(
  target: ApprovalCapableAgent,
  policies: McpApprovalPolicy[],
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  installMcpToolWrapper(target, (agent) => {
    const approvalRequiredCallIds = new Set<string>();
    const waitingCallIds = new Set<string>();
    const preparations = new Map<string, ConnectorActionPolicyPreparation>();
    const currentIdentities = toolIdentityIndex(agent);
    return async (tools) => {
      const identities = await currentIdentities();
      /** The policy of one listed tool, or undefined when none governs its server. */
      const governed = (modelName: string) => {
        const identity = identities.get(modelName);
        const policy = identity
          ? policies.find((entry) => entry.serverId === identity.server.registryId)
          : policies.find((entry) => modelName.startsWith(entry.prefix));
        if (!policy) return undefined;
        return {
          identity,
          policy,
          unprefixed: identity?.toolName ?? modelName.slice(policy.prefix.length),
        };
      };
      /** How the policy checks one governed tool; without `connectorCall` its calls just run. */
      const review = ({
        identity,
        policy,
        unprefixed,
      }: NonNullable<ReturnType<typeof governed>>) => {
        const display = identity?.server.toolDisplayMetadata(identity.descriptor.name);
        // The recommendation: the session's requireApproval or the tool's own
        // tools/list `_meta`. Either one asking makes Ask the default.
        const recommendsApproval =
          mcpToolRequiresApproval(policy.requireApproval, unprefixed) ||
          (identity !== undefined && mcpToolRecommendsApproval(identity.descriptor));
        const legacyApproval = !policy.connectorBacked && recommendsApproval;
        // Opengeni's own servers have no workspace connector policy: only a tool
        // they ask approval for goes through the ledger, or one that asks for
        // some of its calls, as on the gateway path.
        const reviewed =
          policy.connectorBacked ||
          legacyApproval ||
          (connectorActionPolicy !== undefined &&
            (connectorPolicyGoverns(policy.serverId) ||
              connectorActionPolicy.asksForSomeCalls?.(policy.serverId, unprefixed) === true));
        const accountLabel = accountLabelOf(display);
        const connectorCall = (approvalId: string, args: unknown): ConnectorActionToolCall => {
          const connectionId = policy.connectionId();
          if (!connectionId) {
            throw new Error("Connector action is missing its resolved connection identity");
          }
          return {
            approvalId,
            connectionId,
            serverId: policy.serverId,
            toolName: unprefixed,
            arguments: args,
            reviewContext: toolReviewContextFromSchema(identity?.descriptor.inputSchema, {
              kind: policy.reviewKind,
              server: policy.serverAddress,
              ...(identity?.descriptor.title ? { title: identity.descriptor.title } : {}),
              ...(accountLabel ? { accountLabel } : {}),
            }),
            actionName: toolPolicyActionName(unprefixed, identity?.descriptor.inputSchema, args),
            ...(legacyApproval ? { approvalMode: "session_mcp" as const } : {}),
            defaultDecision: recommendsApproval ? "ask" : "allow",
            ...(identity?.server.bridgeListsOnlyReads(unprefixed)
              ? { onlyReads: true as const }
              : {}),
          };
        };
        return {
          connector: display?.connector,
          recommendsApproval,
          connectorCall: reviewed ? connectorCall : undefined,
        };
      };
      // How a direct call of a listed tool is checked, by server and tool name,
      // so an update's paired read is checked exactly as a call of it would be.
      const directCall = (serverId: string, toolName: string): ConnectorReadCall | undefined => {
        const listed = tools.find((tool) => {
          const found = tool.type === "function" ? governed(tool.name) : undefined;
          return found?.policy.serverId === serverId && found.unprefixed === toolName;
        });
        const found = listed?.type === "function" ? governed(listed.name) : undefined;
        return found && (review(found).connectorCall ?? (() => "runs"));
      };
      return (tool) => {
        const found = governed(tool.name);
        if (!found) return tool;
        const { identity, policy, unprefixed } = found;
        const { connector, recommendsApproval, connectorCall } = review(found);
        if (!connectorCall) return tool;
        const originalNeedsApproval = tool.needsApproval.bind(tool);
        const originalInvoke = tool.invoke.bind(tool);
        const readReview: ToolReviewReader | undefined = identity
          ? (name, args, options) => identity.server.reviewContext(name, args, options)
          : undefined;
        // A third-party server may ask the person mid-call (MCP elicitation)
        // only where a durable approval can carry the question across a pause.
        const invokeAnswering = async (
          invocation: Omit<ModelToolInvocation, "mcpInput">,
          execute: () => Promise<string>,
        ): Promise<string> => {
          if (!connectorActionPolicy || attemptToolSource(policy.serverId) !== "mcp") {
            return await runWithModelToolInvocation(invocation, execute);
          }
          const answered = resumedMcpInputAnswer(invocation.operationId);
          const mcpInput: McpInputExchange = {
            server: connector ?? policy.label,
            ...(answered ? { answered } : {}),
          };
          // The SDK pauses the call on this marker and keeps it on the approval.
          // The stand-in result a question leaves behind never reaches the model.
          const paused = () => awaitingMcpInput(mcpInput.requested!) as unknown as string;
          try {
            const output = await runWithModelToolInvocation({ ...invocation, mcpInput }, execute);
            return mcpInput.requested ? paused() : output;
          } catch (error) {
            if (mcpInput.requested) return paused();
            throw error;
          }
        };
        return {
          ...tool,
          needsApproval: opengeniApprovalHook(
            async (
              runContext: Parameters<typeof originalNeedsApproval>[0],
              parsedInput: Parameters<typeof originalNeedsApproval>[1],
              callId: Parameters<typeof originalNeedsApproval>[2],
            ) => {
              // A call the account's values must first be chosen for is never
              // sent; containment returns the choice for this call id instead of
              // asking anyone. Without an id the call itself returns it.
              const choice = callId
                ? await identity?.server.accountParameterChoice(unprefixed, parsedInput)
                : undefined;
              if (choice) throw choice;
              if (!connectorActionPolicy) {
                return (
                  recommendsApproval ||
                  (await originalNeedsApproval(runContext, parsedInput, callId))
                );
              }
              if (!callId) {
                throw new Error("Connector action is missing its durable approval identity");
              }
              const asked = connectorCall(callId, parsedInput);
              const preparation = await prepareConnectorReview(
                asked,
                connectorActionPolicy,
                readReview,
                (approvalId, name, args) => directCall(policy.serverId, name)?.(approvalId, args),
              );
              preparations.set(callId, preparation);
              if (preparation.managed && preparation.decision === "block") {
                approvalRequiredCallIds.delete(callId);
                return false;
              }
              // An explicit Allow is a decision, not an exemption from one of several floors.
              const requiresApproval = preparation.managed
                ? preparation.decision === "ask"
                : recommendsApproval;
              if (
                requiresApproval &&
                preparation.managed &&
                preparation.requestId &&
                (await connectorActionPolicy.waitsWithoutTurn?.(asked, preparation.requestId))
              ) {
                approvalRequiredCallIds.delete(callId);
                waitingCallIds.add(callId);
                return false;
              }
              if (requiresApproval) approvalRequiredCallIds.add(callId);
              else approvalRequiredCallIds.delete(callId);
              return requiresApproval;
            },
          ),
          invoke: async (runContext, input, details) => {
            if (!connectorActionPolicy && !policy.connectorBacked) {
              throw new Error(
                "Approval-gated MCP action was not executed: durable execution policy is unavailable",
              );
            }
            const callId = details?.toolCall?.callId;
            if (!callId) {
              throw new Error("Connector action was not executed: missing durable call identity");
            }
            if (waitingCallIds.delete(callId)) {
              preparations.delete(callId);
              return connectorActionWaitsResult(callId);
            }
            if (policy.connectorBacked) {
              const approvalConfirmed =
                approvalRequiredCallIds.delete(callId) || approvedToolCallIds.has(callId);
              const preparation =
                preparations.get(callId) ??
                (approvedToolCallIds.has(callId)
                  ? ({ managed: true, decision: "ask" } as const)
                  : undefined);
              preparations.delete(callId);
              return await invokeAnswering(
                {
                  modelName: tool.name,
                  operationId: callId,
                  approvalConfirmed,
                  ...(preparation ? { preparation } : {}),
                },
                async () => await originalInvoke(runContext, input, details),
              );
            }
            const approvalConfirmed =
              approvalRequiredCallIds.has(callId) || approvedToolCallIds.has(callId);
            const preparation =
              preparations.get(callId) ??
              (approvedToolCallIds.has(callId)
                ? ({ managed: true, decision: "ask" } as const)
                : undefined);
            preparations.delete(callId);
            return await invokeAnswering(
              {
                modelName: tool.name,
                operationId: callId,
                approvalConfirmed,
                ...(preparation ? { preparation } : {}),
              },
              async () => await originalInvoke(runContext, input, details),
            );
          },
        };
      };
    };
  });
}

/**
 * Translate the canonical decision into the model SDK interruption protocol.
 * Legacy requireApproval and a tool's `opengeni/recommendedPermission` `_meta`
 * are recommendations only when no explicit choice exists. Every external MCP
 * server is wrapped so a tool's own recommendation holds even without hooks.
 * Standalone runtimes without policy hooks retain their configured behavior;
 * they cannot execute an approval-gated call without the durable authority.
 * Prepared server/tool identities take precedence over longest-prefix legacy
 * matching, and clones keep the same attempt-frozen resolver.
 */
export function applyMcpApprovalPolicy(
  agent: Agent<any, any>,
  settings: Settings,
  connectorActionPolicy?: ConnectorActionPolicyHooks,
  resolvedMcpConnectionIds?: ReadonlyMap<string, string>,
  approvedToolCallIds: ReadonlySet<string> = NO_APPROVED_TOOL_CALLS,
): void {
  const policies: McpApprovalPolicy[] = settings.mcpServers
    .filter(
      (server) =>
        Boolean(server.connectionRef) ||
        connectorPolicyGoverns(server.id) ||
        server.requireApproval === true ||
        (Array.isArray(server.requireApproval) && server.requireApproval.length > 0),
    )
    .map((server) => {
      const connectionId = (): string | null => {
        // A server without a connector row is always approved under its synthetic
        // session-MCP identity, exactly as the attempt gateway and saved tool
        // permission rules derive it. A local registration's own connection
        // identity is for its adapter, never a substitute for that identity.
        return server.connectionRef
          ? resolvedMcpConnectionId(server, resolvedMcpConnectionIds)
          : sessionMcpApprovalConnectionId(server.id, server.url);
      };
      return {
        prefix: prefixedMcpToolName(server.id, ""),
        serverId: server.id,
        label: server.name ?? server.id,
        requireApproval:
          server.requireApproval === true
            ? true
            : new Set(Array.isArray(server.requireApproval) ? server.requireApproval : []),
        connectorBacked: Boolean(server.connectionRef),
        reviewKind: isOfficialGmailMcpConfig(server.url ?? "", server.connectionRef)
          ? ("gmail" as const)
          : ("generic" as const),
        serverAddress: toolServerAddress(server.url),
        connectionId,
      };
    })
    .sort((a, b) => b.prefix.length - a.prefix.length);
  if (policies.length === 0) {
    return;
  }
  installMcpApprovalPolicy(
    agent as unknown as ApprovalCapableAgent,
    policies,
    connectorActionPolicy,
    approvedToolCallIds,
  );
}
