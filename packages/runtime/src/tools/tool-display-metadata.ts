import type { MCPServer } from "@openai/agents";
import type { ToolDisplayMetadata } from "@opengeni/contracts";
import { PrefixedMcpServer } from "../mcp/prefixed-mcp-server";
import { DeferredPreparedMcpServer } from "../mcp/server-lifecycle";

/** Read only already-prepared display facts; never trigger deferred connections
 * merely to render an unrelated intrinsic tool event. */
export function mcpToolDisplayMetadata(
  servers: readonly MCPServer[],
  name: string,
): ToolDisplayMetadata | undefined {
  for (const server of servers) {
    if (server instanceof PrefixedMcpServer || server instanceof DeferredPreparedMcpServer) {
      const display = server.toolDisplayMetadata(name);
      if (display) return display;
    }
  }
  return undefined;
}

/** Enrich an event copy only; never rename or modify the executable call. */
export function withMcpToolDisplayMetadata(
  servers: readonly MCPServer[],
  payload: unknown,
): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const item = payload as Record<string, unknown>;
  const raw =
    item.rawItem && typeof item.rawItem === "object"
      ? (item.rawItem as Record<string, unknown>)
      : {};
  const name = item.name ?? item.toolName ?? raw.name;
  if (typeof name !== "string") return payload;
  const display = mcpToolDisplayMetadata(servers, name);
  return display ? { ...item, display } : payload;
}
