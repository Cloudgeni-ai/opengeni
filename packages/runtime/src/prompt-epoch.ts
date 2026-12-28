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
  /**
   * The function tool's other fields a provider request carries, as last sent.
   * Absent on epochs stored before they were recorded.
   */
  settings?: PromptEpochToolSettings;
};

/** The serialized function-tool fields besides its name and text that reach a provider. */
const TOOL_SETTING_KEYS = [
  "strict",
  "deferLoading",
  "allowedCallers",
  "outputSchema",
  "namespace",
  "namespaceDescription",
] as const;
export type PromptEpochToolSettings = Partial<Record<(typeof TOOL_SETTING_KEYS)[number], unknown>>;

/**
 * The most tools a request may hold with tools it only keeps for the cache:
 * OpenAI refuses a request with more functions.
 */
export const PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT = 128;

/** What a call to a tool the request only keeps for the cache returns. Nothing runs. */
export function unavailableToolResult(toolName: string): string {
  return `${toolName} is not available in this chat right now, so nothing was run. Continue without it or use another tool.`;
}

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

function toolSettings(record: Record<string, unknown>): PromptEpochToolSettings {
  const settings: PromptEpochToolSettings = {};
  for (const key of TOOL_SETTING_KEYS) {
    if (record[key] !== undefined) settings[key] = record[key];
  }
  return settings;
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
          settings: toolSettings(record),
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
 * The keywords whose subschemas may widen: positions where a subschema that
 * accepts more makes the whole schema accept more (or the same), never less.
 * Each maps names to schemas, lists schemas, or holds one schema. Every other
 * keyword must be exactly equal, including `not`, `oneOf`, `if`, `contains`,
 * `$defs`, `definitions` and `$ref` (where a looser subschema can reject a
 * call the earlier one accepted) and any keyword not listed here. `then` and
 * `else` widen only beside an equal `if` (see `widens`).
 */
const WIDENING_SCHEMA_MAPS = new Set(["patternProperties", "dependentSchemas"]);
const WIDENING_SCHEMA_LISTS = new Set(["allOf", "anyOf", "prefixItems"]);
const WIDENING_SCHEMAS = new Set([
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "propertyNames",
  "then",
  "else",
]);
/** Bounds a later schema may raise (upper) or lower (lower) and still accept
 * every value the earlier one did. */
const UPPER_BOUND_KEYWORDS = new Set(["maxItems", "maxLength", "maxProperties", "maximum"]);
const LOWER_BOUND_KEYWORDS = new Set(["minItems", "minLength", "minProperties", "minimum"]);

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

/** Equal JSON data, whatever the key order. False for anything but plain JSON. */
function equalPlainJson(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let at = 0; at < left.length; at += 1) {
      if (!equalPlainJson(left[at], right[at])) return false;
    }
    return true;
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !equalPlainJson(left[key], right[key])) return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** `widens` on two lists of schemas, position by position. */
function widensEach(current: unknown, earlier: unknown): boolean {
  return (
    Array.isArray(current) &&
    Array.isArray(earlier) &&
    current.length === earlier.length &&
    current.every((entry, at) => widens(entry, earlier[at]))
  );
}

/**
 * Whether an object's named properties only widen: each earlier one is still
 * there and only widens, and the rest are new. A new one is optional, because
 * `required` can only shrink, so a call without it stays valid. It must not have
 * been an ordinary value before: an object that named no property, or that
 * described its other ones, took any name.
 */
function widensProperties(
  now: Record<string, unknown>,
  before: Record<string, unknown>,
  earlier: Record<string, unknown>,
): boolean {
  const names = Object.keys(before);
  if (!names.every((name) => Object.hasOwn(now, name) && widens(now[name], before[name]))) {
    return false;
  }
  const added = Object.keys(now).filter((name) => !Object.hasOwn(before, name));
  if (added.length === 0) return true;
  const required: unknown[] = Array.isArray(earlier.required) ? earlier.required : [];
  return (
    (names.length > 0 || earlier.additionalProperties === false) &&
    typeof (earlier.additionalProperties ?? true) === "boolean" &&
    typeof (earlier.unevaluatedProperties ?? true) === "boolean" &&
    earlier.patternProperties === undefined &&
    !added.some((name) => required.includes(name))
  );
}

/** Whether every property that must be given had to be given before. */
function requiresNoMore(now: unknown, before: unknown): boolean {
  if (sameJson(now, before)) return true;
  return (
    Array.isArray(before) &&
    (now === undefined || (Array.isArray(now) && now.every((name) => before.includes(name))))
  );
}

/** `widenedSchema` on two annotation-free schemas. */
function widens(current: unknown, earlier: unknown): boolean {
  if (!isRecord(current) || !isRecord(earlier)) return sameJson(current, earlier);
  if (!requiresNoMore(current.required, earlier.required)) return false;
  const keys = Object.keys(current).filter((key) => key !== "required");
  if (keys.length !== Object.keys(earlier).filter((key) => key !== "required").length) return false;
  const sameCondition = sameJson(current.if, earlier.if);
  return keys.every((key) => {
    if (!Object.hasOwn(earlier, key)) return false;
    const now = current[key];
    const before = earlier[key];
    if (key === "enum") {
      return (
        Array.isArray(now) &&
        Array.isArray(before) &&
        before.every((value) => now.some((candidate) => sameJson(candidate, value)))
      );
    }
    if (UPPER_BOUND_KEYWORDS.has(key) || LOWER_BOUND_KEYWORDS.has(key)) {
      if (typeof now !== "number" || typeof before !== "number") return sameJson(now, before);
      return UPPER_BOUND_KEYWORDS.has(key) ? now >= before : now <= before;
    }
    if (key === "properties" && isRecord(now) && isRecord(before)) {
      return widensProperties(now, before, earlier);
    }
    if (WIDENING_SCHEMA_MAPS.has(key) && isRecord(now) && isRecord(before)) {
      const names = Object.keys(now);
      return (
        names.length === Object.keys(before).length &&
        names.every((name) => Object.hasOwn(before, name) && widens(now[name], before[name]))
      );
    }
    // Draft 7: a dependency is a list of property names or a schema.
    if (key === "dependencies" && isRecord(now) && isRecord(before)) {
      const names = Object.keys(now);
      return (
        names.length === Object.keys(before).length &&
        names.every(
          (name) =>
            Object.hasOwn(before, name) &&
            (Array.isArray(now[name]) || Array.isArray(before[name])
              ? sameJson(now[name], before[name])
              : widens(now[name], before[name])),
        )
      );
    }
    if (WIDENING_SCHEMA_LISTS.has(key)) return widensEach(now, before);
    // `items` holds one schema, or (draft 7) one per position.
    if (key === "items") {
      return Array.isArray(now) || Array.isArray(before)
        ? widensEach(now, before)
        : widens(now, before);
    }
    if (WIDENING_SCHEMAS.has(key)) {
      // A looser `then` or `else` accepts more only for the same condition.
      if ((key === "then" || key === "else") && !sameCondition) return sameJson(now, before);
      return widens(now, before);
    }
    return sameJson(now, before);
  });
}

/**
 * Whether `current` only widens `earlier`: the same schema without its
 * annotations, except that an `enum` may list more values, a length, count or
 * numeric bound may be looser and an object may have new optional properties
 * and fewer required ones,
 * at the top or inside `properties`, the subschemas of `WIDENING_SCHEMA_MAPS`,
 * `WIDENING_SCHEMA_LISTS`, `WIDENING_SCHEMAS`, `items` and draft-7
 * `dependencies` (`then` and `else` only beside an equal `if`). Every other
 * keyword must be exactly equal, so every call `earlier` allows is a call the
 * current tool accepts. Anything else, such as a new required property, a
 * removed value, a changed type or a looser schema under `not`, `oneOf`, `if`,
 * `contains` or `$defs`, is a changed shape.
 */
export function widenedPromptEpochSchema(current: unknown, earlier: unknown): boolean {
  // Almost every request sends the schemas its epoch froze, so equality is
  // answered before either schema is rebuilt without its annotations.
  if (equalPlainJson(current, earlier)) return true;
  return widens(executableToolSchema(current), executableToolSchema(earlier));
}

/**
 * Whether a request sends `frozen`'s description and parameters for a tool
 * with `parameters`: they have the epoch's shape, or only widen it (a release
 * added an enum value or an optional argument, for example). A widened tool keeps the epoch's text
 * and narrower parameters until the next epoch, since every call they allow
 * is one the current tool accepts, and the model learns the new values then.
 */
function keepsFrozenText(frozen: PromptEpochTool, parameters: unknown): boolean {
  return (
    frozen.type === "function" &&
    typeof frozen.description === "string" &&
    frozen.parameters !== undefined &&
    widenedPromptEpochSchema(parameters, frozen.parameters)
  );
}

/**
 * The epoch's tool list grown by what a request sends fresh, or null when
 * the request sends nothing fresh:
 *
 * - a tool new since the epoch is appended, in the request's order;
 * - a tool whose frozen text the request cannot keep (its parameters changed
 *   shape) is replaced in place by the request's text;
 * - a kept tool's other settings are recorded as the request sends them, which
 *   also completes an epoch stored before they were recorded.
 *
 * Tools the request does not have stay: `applyPromptEpochPrefix` keeps
 * sending them, and a tool that returns is still in its place. Applied to the
 * same request, the grown list sends exactly the bytes the epoch's list does;
 * it only keeps later requests from rewording or reordering what this request
 * sent fresh.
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
    if (keepsFrozenText(frozen, tool.parameters)) {
      if (!tool.settings || sameJson(frozen.settings, tool.settings)) continue;
      tools[at] = { ...frozen, settings: tool.settings };
      changed = true;
      continue;
    }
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
 *   tool whose parameters have the epoch's shape, or only widen it, keeps
 *   the epoch's description and parameters, so a reworded tool text, an added
 *   enum value or an added optional argument waits for the next epoch;
 * - a tool whose parameters changed shape is sent as rendered (its calls must
 *   match the tool that runs them); tools new since the epoch follow in their
 *   rendered order;
 * - a function tool of the epoch the request no longer has is still sent, byte
 *   for byte and in its place, so losing it does not rewrite the prefix. It is
 *   text only: no tool is bound to it, so a call to it runs nothing and gets
 *   `unavailableToolResult`. Hosted tools, which the provider itself would
 *   run, are not kept.
 *
 * Only text and order ever come from the epoch, and parameters the current
 * ones only widen: what a tool accepts and does is always the current tool's.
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
  const kept = keptPromptEpochTools(request, epoch);
  const tools: ModelRequest["tools"] = [];
  const placed = new Set<string>();
  for (const frozen of epoch.tools) {
    const key = toolKey(frozen);
    const current = fresh.get(key);
    if (placed.has(key)) continue;
    if (!current) {
      if (!kept.has(frozen.name)) continue;
      placed.add(key);
      const { settings, ...text } = frozen;
      tools.push({ ...text, ...settings } as unknown as ModelRequest["tools"][number]);
      continue;
    }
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

/**
 * The epoch's function tools the request no longer has but still sends. None
 * when they would take the request past the most tools a provider accepts, and
 * never one whose name a current tool has, or whose settings the epoch does
 * not know.
 */
export function keptPromptEpochTools(
  request: Pick<ModelRequest, "tools">,
  epoch: PromptEpochPrefix,
): Set<string> {
  const current = new Set<unknown>(
    (request.tools ?? []).map((tool) => (tool as unknown as Record<string, unknown>).name),
  );
  const kept = new Set(
    epoch.tools
      .filter((tool) => tool.type === "function" && tool.settings && !current.has(tool.name))
      .map((tool) => tool.name),
  );
  return (request.tools ?? []).length + kept.size > PROMPT_EPOCH_MAX_TOOLS_WITH_KEPT
    ? new Set()
    : kept;
}

/** Resolve and apply the epoch; the request as rendered when there is none or it fails. */
export async function resolvePromptEpoch(
  request: ModelRequest,
  resolver: PromptEpochResolver | undefined,
  /** Receives the names the request sends without having the tools. */
  onKeptTools?: (names: ReadonlySet<string>) => void,
): Promise<ModelRequest> {
  onKeptTools?.(new Set());
  if (!resolver) return request;
  let epoch: PromptEpochPrefix | null;
  try {
    epoch = await resolver(promptEpochPrefix(request));
  } catch {
    return request;
  }
  if (!epoch) return request;
  onKeptTools?.(keptPromptEpochTools(request, epoch));
  return applyPromptEpochPrefix(request, epoch);
}
