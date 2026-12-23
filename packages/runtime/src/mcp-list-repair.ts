import type { isSpecType as SdkIsSpecType } from "@modelcontextprotocol/client";

type ToolCheck = Pick<typeof SdkIsSpecType, "Tool">;
type PendingList = { modern: boolean; continued: boolean };

const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

/**
 * Keeps one malformed tool from costing a server its whole list. The SDK
 * validates a `tools/list` result as one value, so a single entry it does not
 * accept rejects every tool. This sees each result before that check and
 * removes only what the check would refuse:
 *
 * - a tool whose optional `outputSchema` alone is malformed keeps its place
 *   and loses that hint;
 * - any other malformed tool is left out, including one with malformed
 *   annotations, so a tool never loses its read/write classification.
 *
 * A list the SDK accepts is never touched. One with no valid tool at all still
 * fails as before, so a broken server is not mistaken for an empty one.
 */
export class McpToolListRepair {
  private readonly pending = new Map<unknown, PendingList>();

  constructor(private readonly specTypes: ToolCheck) {}

  /** Notes an outbound `tools/list` request, whose result is then checked. */
  sent(message: unknown): void {
    if (!isObject(message) || message.method !== "tools/list" || message.id === undefined) return;
    const params = isObject(message.params) ? message.params : {};
    this.pending.set(message.id, {
      modern: isObject(params._meta) && Object.hasOwn(params._meta, PROTOCOL_VERSION_META_KEY),
      continued: params.cursor !== undefined,
    });
  }

  /** Repairs the result of a noted request in place, before the SDK reads it. */
  received(message: unknown): void {
    if (this.pending.size === 0 || !isObject(message)) return;
    if (!("result" in message) && !("error" in message)) return;
    const request = this.pending.get(message.id);
    if (!request) return;
    this.pending.delete(message.id);
    const result = message.result;
    if (!isObject(result) || !Array.isArray(result.tools)) return;
    let withoutOutputSchema = 0;
    const kept: unknown[] = [];
    for (const tool of result.tools as unknown[]) {
      if (this.accepts(tool, request.modern)) {
        kept.push(tool);
        continue;
      }
      if (!isObject(tool)) continue;
      const { outputSchema: _malformed, ...rest } = tool;
      if (!this.accepts(rest, request.modern)) continue;
      withoutOutputSchema += 1;
      kept.push(rest);
    }
    const dropped = result.tools.length - kept.length;
    if (dropped === 0 && withoutOutputSchema === 0) return;
    if (kept.length === 0 && !request.continued && result.nextCursor === undefined) return;
    result.tools = kept;
    // Counts only: a malformed entry's fields are the remote server's content.
    console.warn("[mcp] server listed malformed tools; keeping the valid ones", {
      event: "mcp_tools_list_malformed_tools",
      dropped,
      withoutOutputSchema,
    });
  }

  /** Exactly the SDK's own answer for one tool in the negotiated protocol era. */
  private accepts(tool: unknown, modern: boolean): boolean {
    if (!isObject(tool)) return false;
    const { outputSchema, ...rest } = tool;
    if (!modern) {
      // The 2025 wire check gives both schemas one shape. The exported type
      // check is looser about outputSchema, so it is checked as an input.
      return (
        this.specTypes.Tool(rest) &&
        (outputSchema === undefined ||
          this.specTypes.Tool({ name: "output", inputSchema: outputSchema }))
      );
    }
    // The 2026 wire check ignores `execution` and, beyond the top-level type,
    // leaves schema contents to whoever compiles them.
    const { inputSchema, execution: _ignored, ...fields } = rest;
    return (
      isLooseSchema(inputSchema) &&
      inputSchema.type === "object" &&
      this.specTypes.Tool({ ...fields, inputSchema: { type: "object" } }) &&
      (outputSchema === undefined || isLooseSchema(outputSchema))
    );
  }
}

function isLooseSchema(value: unknown): value is Record<string, unknown> {
  return isObject(value) && (value.$schema === undefined || typeof value.$schema === "string");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
