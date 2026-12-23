import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  type AnySchema,
  type ZodRawShapeCompat,
  normalizeObjectSchema,
  objectFromShape,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { toJsonSchemaCompat } from "@modelcontextprotocol/sdk/server/zod-json-schema-compat.js";
import { ListToolsRequestSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";

/**
 * A first-party MCP server is built for every request, and most requests call
 * one tool or list them all. The SDK turns every field list into a Zod object
 * when a tool is registered, and every Zod object into JSON Schema each time
 * the tools are listed. Both depend only on the schema, so a schema that is a
 * module constant is converted once per process. A schema made for one request
 * is held weakly and goes with it.
 */
type ToolSchema = AnySchema | ZodRawShapeCompat;
type JsonSchema = ListToolsResult["tools"][number]["inputSchema"];

const objects = new WeakMap<object, AnySchema>();
const published = {
  input: new WeakMap<object, JsonSchema>(),
  output: new WeakMap<object, JsonSchema>(),
};
const NO_FIELDS = objectFromShape({});
// What the SDK lists for a tool without an object schema.
const NO_INPUT: JsonSchema = freeze({ type: "object", properties: {} });

/** The object schema the SDK would build from a field list, the same one every time. */
export function sharedToolSchema<T extends ToolSchema | undefined>(schema: T): T {
  if (!schema || "_zod" in schema || "_def" in schema) return schema;
  let object = objects.get(schema);
  if (!object) {
    object = Object.keys(schema).length === 0 ? NO_FIELDS : normalizeObjectSchema(schema);
    // Not a field list after all: the SDK says so when the tool is registered.
    if (!object) return schema;
    objects.set(schema, object);
  }
  return object as T;
}

function publishedJsonSchema(
  schema: ToolSchema | undefined,
  direction: "input" | "output",
): JsonSchema | undefined {
  if (!schema) return undefined;
  const known = published[direction].get(schema);
  if (known) return known;
  const object = normalizeObjectSchema(schema);
  if (!object) return undefined;
  const json = freeze(
    toJsonSchemaCompat(object, { strictUnions: true, pipeStrategy: direction }) as JsonSchema,
  );
  published[direction].set(schema, json);
  return json;
}

/** Every list shares these objects, so a change to one would reach every caller. */
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

/**
 * Answer `tools/list` as the SDK does, field for field, from converted schemas.
 * `apps/api/test/published-tool-schemas.test.ts` compares the two, so an SDK
 * upgrade that changes the answer fails there.
 */
export function listToolsFromPublishedSchemas(server: McpServer): void {
  const tools = () =>
    Object.entries(
      (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools,
    );
  server.server.setRequestHandler(
    ListToolsRequestSchema,
    () =>
      ({
        tools: tools()
          .filter(([, tool]) => tool.enabled)
          .map(([name, tool]) => {
            const outputSchema = publishedJsonSchema(tool.outputSchema, "output");
            return {
              name,
              title: tool.title,
              description: tool.description,
              inputSchema: publishedJsonSchema(tool.inputSchema, "input") ?? NO_INPUT,
              annotations: tool.annotations,
              execution: tool.execution,
              _meta: tool._meta,
              ...(outputSchema ? { outputSchema } : {}),
            };
          }),
      }) as ListToolsResult,
  );
}
