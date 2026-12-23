import {
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  FIRST_PARTY_MCP_TOOL_NAMES,
  type FirstPartyMcpToolName,
  type ToolRef,
  currentAgentLearningToolSelection,
  renamedFirstPartyMcpToolSuccessor,
} from "@opengeni/contracts";
import { HTTPException } from "hono/http-exception";
import { mergeToolRefs } from "../resources";

/**
 * A session's effective first-party selection as a ceiling for narrowing:
 * the stored selection (or the deployment default for a legacy null) under
 * the deployment ceiling, with the resume counterpart of pause authority the
 * runtime already grants to existing sessions.
 */
export function effectiveFirstPartyMcpToolCeiling(
  stored: readonly FirstPartyMcpToolName[] | null | undefined,
  policy: {
    default: readonly FirstPartyMcpToolName[];
    allowed: readonly FirstPartyMcpToolName[];
  },
): Set<FirstPartyMcpToolName> {
  const allowed = new Set(currentAgentLearningToolSelection(policy.allowed));
  const ceiling = new Set(
    currentAgentLearningToolSelection(stored ?? policy.default).filter((tool) => allowed.has(tool)),
  );
  if (ceiling.has("goal_pause") && allowed.has("goal_resume")) ceiling.add("goal_resume");
  return ceiling;
}

/**
 * Resolve per-session first-party tool visibility without consulting
 * authorization. Top-level omission snapshots the complete runtime default;
 * child omission snapshots the parent's exact effective selection. Explicit
 * [] is authoritative and must never widen. An explicit child selection may
 * only narrow the parent's effective selection: a session that was handed a
 * reduced catalog cannot spawn a child that sees more than it does. A
 * top-level explicit selection keeps only the deployment ceiling (checked by
 * the caller) because there is no creator selection to narrow.
 */
export function resolveFirstPartyMcpToolsForCreate(
  requested: FirstPartyMcpToolName[] | undefined,
  parentStored: FirstPartyMcpToolName[] | null | undefined,
  policy: {
    default: readonly FirstPartyMcpToolName[];
    allowed: readonly FirstPartyMcpToolName[];
  } = {
    default: DEFAULT_FIRST_PARTY_MCP_TOOLS,
    allowed: FIRST_PARTY_MCP_TOOL_NAMES,
  },
): FirstPartyMcpToolName[] {
  if (requested !== undefined) {
    // Check the caller's own names, before legacy aliases expand them.
    requireDeploymentFirstPartyMcpTools(
      requested,
      policy.allowed,
      [],
      "Omit firstPartyMcpTools to inherit the effective selection.",
    );
    requested = currentAgentLearningToolSelection(requested);
    if (parentStored !== undefined) {
      const parentCeiling = effectiveFirstPartyMcpToolCeiling(parentStored, policy);
      const widened = requested.find((tool) => !parentCeiling.has(tool));
      if (widened) {
        throw new HTTPException(403, {
          message: `child first-party MCP tools may only narrow the parent session selection: ${widened}`,
        });
      }
    }
    return [...requested];
  }
  const allowed = new Set(currentAgentLearningToolSelection(policy.allowed));
  const inherited = parentStored === undefined ? policy.default : (parentStored ?? policy.default);
  return currentAgentLearningToolSelection(inherited).filter((tool) => allowed.has(tool));
}

/**
 * An explicit first-party tool selection is a promise, not a best-effort
 * default: a tool the deployment disables fails the request, naming every such
 * tool and the allowed set, instead of silently shrinking the selection.
 * `retained` names tools the caller may echo from its stored selection; those
 * stay deployment-filtered like any default, so a later policy change never
 * blocks an unrelated edit.
 * A tool's old name from before a one-to-one rename stands for its successor,
 * so clients built against an older contract keep working.
 */
export function requireDeploymentFirstPartyMcpTools(
  requested: readonly FirstPartyMcpToolName[],
  allowed: readonly FirstPartyMcpToolName[],
  retained: Iterable<FirstPartyMcpToolName> = [],
  hint = "",
): void {
  const permitted = new Set([...allowed, ...retained]);
  const disallowed = [
    ...new Set(
      requested.filter((tool) => {
        if (permitted.has(tool)) return false;
        const successor = renamedFirstPartyMcpToolSuccessor(tool);
        return successor === undefined || !permitted.has(successor);
      }),
    ),
  ];
  if (disallowed.length > 0) {
    throw new HTTPException(422, {
      message: `first-party MCP tools are disabled by deployment policy: ${disallowed.join(", ")}. Allowed tools: ${allowed.join(", ") || "(none)"}.${hint ? ` ${hint}` : ""}`,
    });
  }
}

export function withFirstPartyTools(
  tools: ToolRef[],
  runtimeSettings: { mcpServers: Array<{ id: string }> },
): ToolRef[] {
  if (!runtimeSettings.mcpServers.some((server) => server.id === "opengeni")) {
    return tools;
  }
  return mergeToolRefs(tools, [{ kind: "mcp", id: "opengeni" }]);
}
