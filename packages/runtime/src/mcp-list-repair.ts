import type { isSpecType as SdkIsSpecType } from "@modelcontextprotocol/client";

type ToolCheck = Pick<typeof SdkIsSpecType, "Tool">;
/** What a list has shown before this page; absent once it has a valid tool. */
type NothingValidYet = { refused?: unknown };
type PendingList = { modern: boolean; soFar: NothingValidYet | undefined };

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
 * A list the SDK accepts is never touched. One with malformed tools and no
 * valid one, counted over all its pages, still fails as before, so a broken
 * server is not mistaken for an empty one.
 */
export class McpToolListRepair {
  private readonly pending = new Map<unknown, PendingList>();
  /** Lists still without a valid tool, by the cursor of their next page. */
  private readonly nothingValidYet = new Map<string, NothingValidYet>();

  constructor(private readonly specTypes: ToolCheck) {}

  /** Notes an outbound `tools/list` request, whose result is then checked. */
  sent(message: unknown): void {
    if (!isObject(message) || message.method !== "tools/list" || message.id === undefined) return;
    const params = isObject(message.params) ? message.params : {};
    let soFar: NothingValidYet | undefined = {};
    if (typeof params.cursor === "string") {
      soFar = this.nothingValidYet.get(params.cursor);
      this.nothingValidYet.delete(params.cursor);
    }
    this.pending.set(message.id, {
      modern: isObject(params._meta) && Object.hasOwn(params._meta, PROTOCOL_VERSION_META_KEY),
      soFar,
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
    let { soFar } = request;
    for (const tool of result.tools as unknown[]) {
      if (this.accepts(tool, request.modern)) {
        kept.push(tool);
        continue;
      }
      if (isObject(tool)) {
        const { outputSchema: _malformed, ...rest } = tool;
        if (this.accepts(rest, request.modern)) {
          withoutOutputSchema += 1;
          kept.push(rest);
          continue;
        }
      }
      if (soFar && !("refused" in soFar)) soFar = { refused: tool };
    }
    if (kept.length > 0) soFar = undefined;
    if (soFar && typeof result.nextCursor === "string") {
      this.nothingValidYet.set(result.nextCursor, soFar);
    } else if (soFar && "refused" in soFar) {
      // The last page, and nothing valid on any: let the SDK refuse the list,
      // even when the malformed entries were on an earlier page.
      if (result.tools.length === 0) result.tools = [soFar.refused];
      return;
    }
    const dropped = result.tools.length - kept.length;
    if (dropped === 0 && withoutOutputSchema === 0) return;
    result.tools = kept;
    // Counts only: a malformed entry's fields are the remote server's content.
    console.warn("[mcp] server listed malformed tools; keeping the valid ones", {
      event: "mcp_tools_list_malformed_tools",
      dropped,
      withoutOutputSchema,
    });
  }

  /** The SDK's own answer for one tool, where a check that throws is a refusal:
   * a schema nested too deeply overflows the validator, and over an event stream
   * the SDK swallows that error and waits until the request times out. */
  private accepts(tool: unknown, modern: boolean): boolean {
    try {
      return isObject(tool) && this.matches(tool, modern);
    } catch {
      return false;
    }
  }

  /** Exactly the SDK's check for the negotiated protocol era. */
  private matches(tool: Record<string, unknown>, modern: boolean): boolean {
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
