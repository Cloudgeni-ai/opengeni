import type { ModelRequest } from "@openai/agents";
import { executableToolSchema } from "@opengeni/contracts";
import { ANTHROPIC_SYSTEM_SPLIT, type SystemSplit } from "./system-prompt-cache-prefix";

/**
 * Prompt epochs (see `docs/prompt-epochs.md`).
 *
 * A session keeps the exact system instructions and tool descriptions that
 * the first request of an epoch sent, until an event that already loses the
 * prompt cache starts the next epoch: the session's creation, a compaction or
 * context clear, or a model switch. Every later request of the epoch sends
 * those stored bytes in place of a fresh render, so neither a release that
 * edits prompt text nor a change of session state rewrites a prefix an
 * earlier request already sent. State changes reach the model as appended
 * history items instead.
 *
 * The host stores and reads epochs (`RunAgentStreamOptions.promptEpoch`); this
 * module only computes the prefix a request would freeze and applies a stored
 * prefix to a fresh request, at the one place every model request passes
 * after its tools are filtered and before it is remembered for compaction and
 * sent.
 */

/** One tool of an epoch: its identity, and for function tools the text the model reads. */
export type PromptEpochTool = {
  type: string;
  name: string;
  description?: string;
  parameters?: unknown;
};

/** What an epoch freezes: the system instructions (null: none) and the tool list. */
export type PromptEpochPrefix = {
  instructions: string | null;
  /** UTF-16 offset in instructions; zero means one block, absent on other wires and old epochs. */
  anthropicSystemSplit?: number;
  tools: PromptEpochTool[];
};

/**
 * Resolve the epoch a request belongs to. Receives the prefix the request
 * would send fresh; returns the epoch's stored prefix (which is that fresh
 * prefix when this request starts the epoch), or null to send the request as
 * rendered. A rejection sends the request as rendered: an epoch is a cache
 * optimisation and must never fail inference.
 */
export type PromptEpochResolver = (fresh: PromptEpochPrefix) => Promise<PromptEpochPrefix | null>;

function toolKey(tool: { type: string; name: string }): string {
  return `${tool.type}\u0000${tool.name}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The prefix a request would freeze if it started an epoch. */
export function promptEpochPrefix(
  request: Pick<ModelRequest, "systemInstructions" | "tools"> & SystemSplit,
): PromptEpochPrefix {
  return {
    instructions:
      typeof request.systemInstructions === "string" ? request.systemInstructions : null,
    ...(request[ANTHROPIC_SYSTEM_SPLIT] !== undefined
      ? { anthropicSystemSplit: request[ANTHROPIC_SYSTEM_SPLIT] }
      : {}),
    tools: (request.tools ?? []).flatMap((tool): PromptEpochTool[] => {
      const record = tool as unknown as Record<string, unknown>;
      if (typeof record.type !== "string" || typeof record.name !== "string") return [];
      if (record.type !== "function") return [{ type: record.type, name: record.name }];
      return [
        {
          type: record.type,
          name: record.name,
          ...(typeof record.description === "string" ? { description: record.description } : {}),
          ...(record.parameters !== undefined ? { parameters: record.parameters } : {}),
        },
      ];
    }),
  };
}

/**
 * A JSON value with object keys sorted, so that key order never decides
 * equality.
 */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (!isRecord(value)) return value;
  const shaped: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) shaped[key] = canonicalJson(value[key]);
  return shaped;
}

/**
 * Two parameter schemas have the same shape when they are equal without
 * their annotations (descriptions, titles, examples and comments, removed
 * only where a schema sits, never inside literal values such as `const`,
 * `enum` or `default`). Annotations are guidance; everything else decides
 * what a call may contain.
 */
export function samePromptEpochSchemaShape(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(canonicalJson(executableToolSchema(left))) ===
    JSON.stringify(canonicalJson(executableToolSchema(right)))
  );
}

/** Whether a request sends `frozen`'s description and parameters for a tool with `parameters`. */
function keepsFrozenText(frozen: PromptEpochTool, parameters: unknown): boolean {
  return (
    frozen.type === "function" &&
    typeof frozen.description === "string" &&
    frozen.parameters !== undefined &&
    samePromptEpochSchemaShape(parameters, frozen.parameters)
  );
}

/**
 * The epoch's tool list grown by what a request sends fresh, or null when
 * the request sends nothing fresh:
 *
 * - a tool new since the epoch is appended, in the request's order;
 * - a tool whose frozen text the request cannot keep (its parameters changed
 *   shape) is replaced in place by the request's text.
 *
 * Tools the request does not send stay, so a tool that returns takes its old
 * place. Applied to the same request, the grown list sends exactly the bytes
 * the epoch's list does; it only keeps later requests from rewording or
 * reordering what this request sent fresh.
 */
export function extendPromptEpochTools(
  epochTools: readonly PromptEpochTool[],
  freshTools: readonly PromptEpochTool[],
): PromptEpochTool[] | null {
  const tools = [...epochTools];
  const index = new Map<string, number>();
  tools.forEach((tool, at) => {
    const key = toolKey(tool);
    if (!index.has(key)) index.set(key, at);
  });
  let changed = false;
  for (const tool of freshTools) {
    const key = toolKey(tool);
    const at = index.get(key);
    if (at === undefined) {
      index.set(key, tools.length);
      tools.push(tool);
      changed = true;
      continue;
    }
    const frozen = tools[at]!;
    if (keepsFrozenText(frozen, tool.parameters)) continue;
    if (JSON.stringify(frozen) === JSON.stringify(tool)) continue;
    tools[at] = tool;
    changed = true;
  }
  return changed ? tools : null;
}

/**
 * The request with the epoch's prefix:
 *
 * - the epoch's system instructions replace the fresh ones (a request
 *   rendered without instructions keeps none);
 * - tools the epoch holds come first, in the epoch's order, and a function
 *   tool whose parameters have the epoch's shape keeps the epoch's
 *   description and parameter descriptions, so a reworded tool text waits
 *   for the next epoch;
 * - a tool whose parameters changed shape is sent as rendered (its calls must
 *   match the tool that runs them); tools new since the epoch follow in their
 *   rendered order; tools that are gone are not sent.
 *
 * Only descriptions and order ever come from the epoch: what a tool accepts
 * and does is always the current tool's.
 */
export function applyPromptEpochPrefix(
  request: ModelRequest & SystemSplit,
  epoch: PromptEpochPrefix,
): ModelRequest {
  const fresh = new Map<string, ModelRequest["tools"][number]>();
  for (const tool of request.tools ?? []) {
    const record = tool as unknown as Record<string, unknown>;
    if (typeof record.type === "string" && typeof record.name === "string")
      fresh.set(toolKey({ type: record.type, name: record.name }), tool);
  }
  const tools: ModelRequest["tools"] = [];
  const placed = new Set<string>();
  for (const frozen of epoch.tools) {
    const key = toolKey(frozen);
    const current = fresh.get(key);
    if (!current || placed.has(key)) continue;
    placed.add(key);
    const record = current as unknown as Record<string, unknown>;
    if (keepsFrozenText(frozen, record.parameters)) {
      tools.push({
        ...record,
        description: frozen.description,
        parameters: frozen.parameters,
      } as unknown as ModelRequest["tools"][number]);
    } else {
      tools.push(current);
    }
  }
  for (const tool of request.tools ?? []) {
    const record = tool as unknown as Record<string, unknown>;
    const key =
      typeof record.type === "string" && typeof record.name === "string"
        ? toolKey({ type: record.type, name: record.name })
        : null;
    if (key !== null && placed.has(key)) continue;
    if (key !== null) placed.add(key);
    tools.push(tool);
  }
  return {
    ...request,
    ...(typeof request.systemInstructions === "string" && epoch.instructions !== null
      ? { systemInstructions: epoch.instructions }
      : {}),
    // A fresh offset never belongs to a different, legacy instruction string.
    ...(epoch.anthropicSystemSplit !== undefined || request[ANTHROPIC_SYSTEM_SPLIT] !== undefined
      ? { [ANTHROPIC_SYSTEM_SPLIT]: epoch.anthropicSystemSplit ?? 0 }
      : {}),
    tools,
  };
}

/** Resolve and apply the epoch; the request as rendered when there is none or it fails. */
export async function resolvePromptEpoch(
  request: ModelRequest,
  resolver: PromptEpochResolver | undefined,
): Promise<ModelRequest> {
  if (!resolver) return request;
  let epoch: PromptEpochPrefix | null;
  try {
    epoch = await resolver(promptEpochPrefix(request));
  } catch {
    return request;
  }
  return epoch ? applyPromptEpochPrefix(request, epoch) : request;
}
