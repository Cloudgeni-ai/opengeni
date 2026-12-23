import { MCP_TOOL_RECOMMENDED_PERMISSION_META_KEY } from "@opengeni/contracts";
import type { MCPServer } from "@openai/agents";

/** A tool that reads or changes records in a business system. */
export type BusinessRecordTool = Awaited<ReturnType<MCPServer["listTools"]>>[number] & {
  annotations: Record<string, boolean>;
  _meta?: Record<string, unknown>;
};

/** Describes one tool of a business system, with hints that follow from what it does to the records. */
export function businessRecordTool(
  name: string,
  description: string,
  properties: Record<string, unknown>,
  required: string[],
  effect: "read" | "write" | "delete",
): BusinessRecordTool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: {
      readOnlyHint: effect === "read",
      destructiveHint: effect === "delete",
      idempotentHint: effect !== "write",
      openWorldHint: true,
    },
    // Changes to business records ask first unless the workspace chooses otherwise.
    ...(effect === "read" ? {} : { _meta: { [MCP_TOOL_RECOMMENDED_PERMISSION_META_KEY]: "ask" } }),
  } as BusinessRecordTool;
}
