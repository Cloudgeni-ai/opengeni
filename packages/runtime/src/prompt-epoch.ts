import type { ModelRequest } from "@openai/agents";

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
  request: Pick<ModelRequest, "systemInstructions" | "tools">,
): PromptEpochPrefix {
  return {
    instructions:
      typeof request.systemInstructions === "string" ? request.systemInstructions : null,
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
 * A JSON value with every string `description` removed and object keys
 * sorted: two schemas with the same shape compare equal however their prose
 * reads. Descriptions are guidance; everything else decides what a call may
 * contain.
 */
function schemaShape(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(schemaShape);
  if (!isRecord(value)) return value;
  const shaped: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    if (key === "description" && typeof value[key] === "string") continue;
    shaped[key] = schemaShape(value[key]);
  }
  return shaped;
}

function sameSchemaShape(left: unknown, right: unknown): boolean {
  return JSON.stringify(schemaShape(left)) === JSON.stringify(schemaShape(right));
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
  request: ModelRequest,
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
    if (
      frozen.type === "function" &&
      typeof frozen.description === "string" &&
      frozen.parameters !== undefined &&
      sameSchemaShape(record.parameters, frozen.parameters)
    ) {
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
