import type { MCPServer, Tool } from "@openai/agents";

/** The subset of the agent surface the approval wrap needs — including `clone`. */
export type ApprovalCapableAgent = {
  getMcpTools: (runContext: unknown) => Promise<Tool<any>[]>;
  mcpServers?: MCPServer[];
  clone?: (config: unknown) => ApprovalCapableAgent;
};

/**
 * Dynamic approval hooks installed by Opengeni's own approval wrappers. Only
 * these run fallible preflight work (bindings, previews, policy prepare), so
 * only these are contained. Every other tool keeps its original approval
 * function identity: the SDK recognizes static policies by identity and
 * handles, for example, malformed JSON differently for dynamic ones.
 */
export const opengeniApprovalHooks = new WeakSet<object>();

export function opengeniApprovalHook<T extends object>(hook: T): T {
  opengeniApprovalHooks.add(hook);
  return hook;
}

/**
 * Install the canonical connector decision on each agent instance's MCP tools.
 * The SDK approval hook reflects that decision, while standalone adapters keep
 * their safe compatibility behavior. Prepared tools use their frozen model
 * name -> original server/tool map; legacy unwrapped servers retain longest-
 * prefix matching. Never infer account authority from a sanitized SDK name.
 *
 * CLONE SURVIVAL (also used by `installLazyToolRuntime`): the sandbox runtime
 * resolves tools not on the agent we build here but on a FRESH clone —
 * `prepareSandboxAgent` calls `agent.clone(...)`, and `SandboxAgent.clone`
 * reconstructs from a FIXED field list (name/tools/mcpServers/…), so an
 * instance-own `getMcpTools` override is dropped and approval would silently
 * bypass on every sandbox turn. We therefore also wrap `clone` to RE-INSTALL the
 * policy onto every clone, recursively — covering clone-of-clone and the resume
 * paths. The base (non-sandbox) `Agent.clone` spreads `...this` and would carry
 * the override, but re-installing is idempotent there and keeps one code path.
 */
export const NO_APPROVED_TOOL_CALLS: ReadonlySet<string> = new Set();

/** The open-suffix calls an agent build runs as approved, from either option. */
export function approvedToolCallIdsOf(options: {
  approvedToolCallId?: string;
  approvedToolCallIds?: readonly string[];
}): ReadonlySet<string> {
  const ids = [
    ...(options.approvedToolCallIds ?? []),
    ...(options.approvedToolCallId ? [options.approvedToolCallId] : []),
  ];
  return ids.length > 0 ? new Set(ids) : NO_APPROVED_TOOL_CALLS;
}
