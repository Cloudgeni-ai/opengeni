import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { CallToolRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY,
  boundedIgnoredToolArguments,
} from "@opengeni/contracts";
import type { Observability } from "@opengeni/observability";
import * as z4 from "zod/v4";

import { toolRefusalResult } from "./tool-refusal";

/** What a tool does with an argument its schema does not name. */
type Undeclared = "dropped" | "refused" | "kept";

/**
 * The argument names a tool's schema has, and what happens to any other. A
 * schema from `contractToolInput` parses as an open object, refuses unknown
 * names itself and publishes the names it has as metadata.
 */
export function declaredToolArguments(inputSchema: unknown): {
  names: ReadonlySet<string>;
  undeclared: Undeclared;
} {
  if (inputSchema === undefined) return { names: new Set(), undeclared: "dropped" };
  // The SDK builds its own object schema from a raw shape, so read what both
  // Zod builds share instead of matching a class.
  const schema = normalizeObjectSchema(inputSchema as never) as z4.core.$ZodObject | undefined;
  if (schema?._zod?.def.type !== "object") return { names: new Set(), undeclared: "kept" };
  const published = z4.globalRegistry.get(schema)?.properties;
  if (published && typeof published === "object")
    return { names: new Set(Object.keys(published)), undeclared: "refused" };
  const { shape, catchall } = schema._zod.def;
  return {
    names: new Set(Object.keys(shape)),
    undeclared: !catchall ? "dropped" : catchall._zod.def.type === "never" ? "refused" : "kept",
  };
}

/**
 * Tools that take a whole document as one argument, where a field in the wrong
 * place is as easy to write as a wrong argument.
 */
const NAMED_INSIDE_TOO: ReadonlySet<string> = new Set(["decision_card"]);

/** The fields below `value` that its schema drops, each once, by path without positions. */
function droppedInside(schema: unknown, value: unknown, path = ""): string[] {
  const def = (schema as z4.core.$ZodType | undefined)?._zod.def as
    | { type: string; innerType?: unknown; in?: unknown; element?: unknown }
    | undefined;
  if (!def || value === null || typeof value !== "object") return [];
  if (def.innerType) return droppedInside(def.innerType, value, path);
  if (def.type === "pipe") return droppedInside(def.in, value, path);
  if (def.type === "array") {
    if (!Array.isArray(value)) return [];
    return [...new Set(value.flatMap((each) => droppedInside(def.element, each, path)))];
  }
  if (def.type !== "object" || Array.isArray(value)) return [];
  const { shape, catchall } = def as unknown as z4.core.$ZodObjectDef;
  return Object.entries(value).flatMap(([name, inner]) => {
    const at = path ? `${path}.${name}` : name;
    if (Object.hasOwn(shape, name)) return droppedInside(shape[name], inner, at);
    // The tool's own arguments are named already.
    return catchall || !path ? [] : [at];
  });
}

/** These reach other workspaces, but name them in the action's own path. */
const APP_ACTION_TOOLS: ReadonlySet<string> = new Set([
  "admin_actions_search",
  "admin_action_describe",
  "admin_action_call",
]);

type CallHandler = (
  request: { params: { name: string; arguments?: Record<string, unknown> | undefined } },
  extra: unknown,
) => Promise<CallToolResult>;

/**
 * The SDK drops arguments a tool's schema does not name, and the tool runs as
 * if they had not been sent. An agent that asked for another workspace then
 * reads this one's answer as that workspace's. So, for every tool on `server`:
 *
 * - a `workspaceId` the tool does not have is refused before anything runs,
 *   unless it names this workspace: then the call does what was meant;
 * - other dropped names are listed in the result's `_meta`, never their
 *   values. The caller's side shows them (`ignoredToolArgumentsNote`), so the
 *   tool's own answer stays as it is.
 *
 * Of the tools in `NAMED_INSIDE_TOO`, dropped fields inside an argument are
 * listed as well, such as `card.suggestion.risk`.
 *
 * Both are counted per tool, without the names: a tool that keeps getting them
 * has a schema or description that misleads.
 */
export function accountForUndeclaredArguments(
  server: McpServer,
  workspaceId: string,
  metrics?: Partial<Pick<Observability, "incrementCounter">>,
): void {
  const count = (tool: string, outcome: "ignored" | "refused") =>
    metrics?.incrementCounter?.({
      name: "opengeni_mcp_undeclared_argument_calls_total",
      help: "First-party tool calls with arguments the tool does not have.",
      labels: { tool, outcome },
    });
  const sdk = server.server as unknown as {
    setRequestHandler(schema: unknown, handler: CallHandler): void;
  };
  const tools = server as unknown as { _registeredTools: Record<string, RegisteredTool> };
  const setRequestHandler = sdk.setRequestHandler.bind(sdk);
  sdk.setRequestHandler = (schema, handler) => {
    if (schema !== CallToolRequestSchema) return setRequestHandler(schema, handler);
    setRequestHandler(schema, async (request, extra) => {
      const { name, arguments: args } = request.params;
      const tool = tools._registeredTools[name];
      if (!args || !tool?.enabled) return await handler(request, extra);
      const { names, undeclared } = declaredToolArguments(tool.inputSchema);
      const unknown = Object.keys(args).filter((argument) => !names.has(argument));
      const inside = NAMED_INSIDE_TOO.has(name)
        ? droppedInside(normalizeObjectSchema(tool.inputSchema as never), args)
        : [];
      if ((unknown.length === 0 && inside.length === 0) || undeclared === "kept")
        return await handler(request, extra);

      const { workspaceId: named, ...rest } = args;
      const namesWorkspace =
        !names.has("workspaceId") && typeof named === "string" && named.trim() !== "";
      if (namesWorkspace && named.trim().toLowerCase() !== workspaceId.toLowerCase()) {
        count(name, "refused");
        return toolRefusalResult(
          new Error(
            APP_ACTION_TOOLS.has(name)
              ? `${name} has no workspaceId argument, so nothing was run. Name the workspace in admin_action_call's pathParameters.workspaceId.`
              : `${name} works only in this workspace and has no workspaceId argument, so nothing was run.`,
          ),
        );
      }
      const result = await handler(
        namesWorkspace ? { ...request, params: { ...request.params, arguments: rest } } : request,
        extra,
      );
      const ignored = [
        ...(namesWorkspace ? unknown.filter((argument) => argument !== "workspaceId") : unknown),
        ...inside,
      ];
      if (ignored.length === 0) return result;
      count(name, undeclared === "refused" ? "refused" : "ignored");
      // A tool that refuses unknown names says so itself.
      if (undeclared === "refused") return result;
      return {
        ...result,
        _meta: {
          ...result._meta,
          [FIRST_PARTY_TOOL_IGNORED_ARGUMENTS_META_KEY]: boundedIgnoredToolArguments(ignored),
        },
      };
    });
  };
}
