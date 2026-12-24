import { boundModelToolOutputItem } from "@opengeni/codex";
import type { AttemptToolDefinition, AttemptToolExecutionContext } from "@opengeni/codemode";
import {
  SKILL_USE_META_KEY,
  skillDeclaredTools,
  SkillUse,
  type AttemptToolResult,
  type SkillReadKind,
  type SkillUseSource,
} from "@opengeni/contracts";
import {
  listSkillPaths,
  PORTABLE_SKILL_MAX_FILES,
  readSkillFilesReportingMissing,
  skillScriptIndex,
  SKILL_READ_MAX_PATHS,
  type SkillTextFile,
} from "@opengeni/runtime/skill-library";

export const SKILL_READ_TOOL_NAME = "skill_read";

type JsonValue = NonNullable<AttemptToolResult["_meta"]>[string];

/** Content-free provenance of a resolved Skill. The caller never receives it. */
export type SkillReadOrigin = Readonly<{
  id: string;
  source: SkillUseSource;
  /** Platform display label of a built-in; never user-authored text. */
  label?: string;
  /** Whole-artifact digest, for an artifact without a ledger revision. */
  contentSha256?: string;
}>;

export type SkillReadContent = Readonly<{
  files: readonly SkillTextFile[];
  skillId: string;
  revisionId: string;
  scopeVersion: number;
  installationVersion?: number;
  origin?: SkillReadOrigin;
}>;

/** A selected built-in or session artifact: no ledger identity, and none is synthesized. */
export type SelectedSkillReadContent = Readonly<{
  files: readonly SkillTextFile[];
  origin: SkillReadOrigin;
}>;

type SkillReadIdentity = Partial<
  Pick<SkillReadContent, "skillId" | "revisionId" | "scopeVersion" | "installationVersion">
>;

export type SkillReadObservation = Readonly<{
  caller: AttemptToolExecutionContext["caller"]["kind"];
  kind: SkillReadKind;
  /** Null when the read was refused before a Skill resolved. */
  source: SkillUseSource | null;
  /** The resolved Skill id, or the requested identifier when none resolved. */
  skill: string;
}>;

/**
 * Content-free read telemetry. It never changes what the caller receives: a
 * model result gains only MCP `_meta`, which the model never sees and which
 * only the tool-output event projection keeps.
 */
export type SkillReadTelemetry = Readonly<{
  /** Ids in the Skill index the model sees this turn; null until known. */
  indexedSkillIds: () => ReadonlySet<string> | null;
  /** Whether skill_search returned this id earlier in this turn attempt. */
  searched: (id: string) => boolean;
  observe: (observation: SkillReadObservation) => void;
}>;

export type SkillReadActiveHistory = Readonly<{
  /** Earlier skill_read results still in this session's active model history. */
  readResults: () => Promise<ReadonlyArray<Record<string, unknown>>>;
  /**
   * This turn's model tool-output bound. Rows are bounded when stored, but a
   * later model with a lower bound receives a shorter copy than the row holds.
   */
  toolOutputTruncationTokens: () => number;
  /** The lookup only saves tokens, so a failure returns the full text. */
  onLookupFailed?: (error: unknown) => void;
}>;

const IDENTITY_KEYS = ["skillId", "revisionId", "scopeVersion", "installationVersion"] as const;

export const SKILL_UNAVAILABLE_MESSAGE = "Skill is not available in this session.";
/** Bounds on the Skill list an unresolved identifier returns. */
export const SKILL_UNAVAILABLE_LIST_MAX_ENTRIES = 25;
export const SKILL_UNAVAILABLE_LIST_MAX_BYTES = 4 * 1024;
// A shorter shared edge is chance: random hex ids share 1-3 leading characters often.
const MIN_RESEMBLANCE = 4;

export type AvailableSkill = Readonly<{ id: string; name: string }>;

/**
 * The error for an identifier that resolves to no Skill. It lists available
 * Skills by id and name only, the descriptors the Skill index and skill_search
 * already show the model, so the caller can retry instead of rediscovering
 * the work from scratch. Entries resembling the requested identifier (shared
 * prefix, suffix, or containment) come first, so a mistyped or spliced id
 * keeps its likely targets inside the bound. The requested identifier is
 * never echoed.
 */
export function unavailableSkillError(
  requested: string,
  available: readonly AvailableSkill[],
): Error {
  const byId = new Map<string, AvailableSkill>();
  for (const entry of available) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  const wanted = requested.toLowerCase();
  const ranked = [...byId.values()]
    .map((entry) => ({ entry, score: resemblance(wanted, entry) }))
    .sort(
      (a, b) =>
        b.score - a.score || compare(a.entry.name, b.entry.name) || compare(a.entry.id, b.entry.id),
    );
  const header = [
    SKILL_UNAVAILABLE_MESSAGE,
    ...(wanted.startsWith("repository:")
      ? ["Repository Skills are read with repository_skill_read."]
      : []),
    ranked.length === 0
      ? "No configured Skills are available in this session."
      : "Retry with an exact id from these available Skills:",
  ].join("\n");
  const lines = [header];
  // Reserve room for the omission notice so the whole message stays bounded.
  const budget = SKILL_UNAVAILABLE_LIST_MAX_BYTES - 128;
  let bytes = Buffer.byteLength(header, "utf8");
  let listed = 0;
  for (const { entry } of ranked) {
    const line = `- ${JSON.stringify({ id: entry.id, name: entry.name })}`;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    if (listed >= SKILL_UNAVAILABLE_LIST_MAX_ENTRIES || bytes + lineBytes > budget) continue;
    lines.push(line);
    bytes += lineBytes;
    listed += 1;
  }
  const omitted = ranked.length - listed;
  if (omitted > 0)
    lines.push(`${omitted} more available Skills are not listed. Use skill_search to find them.`);
  return new Error(lines.join("\n"));
}

function resemblance(wanted: string, entry: AvailableSkill): number {
  let best = 0;
  for (const key of [entry.id.toLowerCase(), entry.name.toLowerCase()]) {
    const contained =
      wanted.includes(key) || key.includes(wanted) ? Math.min(wanted.length, key.length) : 0;
    let prefix = 0;
    while (prefix < wanted.length && prefix < key.length && wanted[prefix] === key[prefix])
      prefix += 1;
    let suffix = 0;
    while (
      suffix < wanted.length &&
      suffix < key.length &&
      wanted[wanted.length - 1 - suffix] === key[key.length - 1 - suffix]
    )
      suffix += 1;
    best = Math.max(best, contained, prefix, suffix);
  }
  return best >= MIN_RESEMBLANCE ? best : 0;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** A first-party gateway definition, not a sandbox capability or second backend. */
export function createSkillReadAttemptToolDefinition<Reader>(input: {
  /** Proves the live attempt for this one call; what it answers is whose private Skills the call may read. */
  authorize: () => Promise<Reader>;
  load: (
    skill: string,
    reader: Reader,
  ) => Promise<readonly SkillTextFile[] | SkillReadContent | SelectedSkillReadContent>;
  /** Without it every read returns full text. */
  activeHistory?: SkillReadActiveHistory;
  telemetry?: SkillReadTelemetry;
  /**
   * UTF-8 bytes of text one tool result may show this turn's model. A model
   * read of several files returns whole files within it and names the rest;
   * without it every requested file is returned.
   */
  inlineMaxBytes?: () => number;
}): AttemptToolDefinition {
  return {
    identity: { serverId: "opengeni", toolName: SKILL_READ_TOOL_NAME },
    modelName: SKILL_READ_TOOL_NAME,
    codemodePath: ["opengeni", SKILL_READ_TOOL_NAME],
    title: "Read Skill files",
    description:
      "Read Skill text without starting a sandbox. Omit paths to read SKILL.md; provide relative paths to read exactly those files, never implicitly adding SKILL.md. Set listFiles:true without paths to list relative paths and available revision identity only, with no file bodies. Use an id or name from the Skill index or skill_search. Management tools are lazy; when listed, skill-management explains how to use them.",
    inputSchema: {
      type: "object",
      properties: {
        skill: { type: "string", minLength: 1, maxLength: 512 },
        listFiles: { type: "boolean" },
        paths: {
          type: "array",
          minItems: 1,
          maxItems: SKILL_READ_MAX_PATHS,
          uniqueItems: true,
          items: { type: "string", minLength: 1, maxLength: 1024 },
        },
      },
      required: ["skill"],
      additionalProperties: false,
    },
    annotations: {
      title: "Read Skill files",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    source: "opengeni",
    approval: "none",
    // A full read (no paths, no listing) loads the tools the Skill's
    // frontmatter declares, like a tool_search load of those names.
    discloses: async (args) => {
      if (typeof args.skill !== "string" || !args.skill) return [];
      if (args.paths !== undefined || args.listFiles === true) return [];
      const loaded = await input.load(args.skill, await input.authorize());
      const files = "files" in loaded ? loaded.files : loaded;
      const skillMd = files.find((file) => file.path === "SKILL.md");
      return skillMd ? skillDeclaredTools(skillMd.content) : [];
    },
    execute: async (args, context) => {
      if (
        typeof args.skill !== "string" ||
        !args.skill ||
        (args.listFiles !== undefined && typeof args.listFiles !== "boolean") ||
        (args.paths !== undefined &&
          (!Array.isArray(args.paths) || args.paths.some((path) => typeof path !== "string")))
      ) {
        throw new Error("skill_read requires a Skill identifier and optional relative paths.");
      }
      if (args.listFiles === true && args.paths !== undefined) {
        throw new Error("skill_read listFiles:true cannot be combined with paths.");
      }
      const reader = await input.authorize();
      const skill = args.skill;
      let origin: SkillReadOrigin | undefined;
      let identity: SkillReadIdentity = {};
      let read: { kind: Exclude<SkillReadKind, "refused">; result: AttemptToolResult };
      try {
        const loaded = await input.load(skill, reader);
        const content = "files" in loaded ? loaded : { files: loaded };
        origin = "origin" in content ? content.origin : undefined;
        if ("skillId" in content) {
          identity = {
            skillId: content.skillId,
            revisionId: content.revisionId,
            scopeVersion: content.scopeVersion,
            ...(content.installationVersion !== undefined
              ? { installationVersion: content.installationVersion }
              : {}),
          };
        }
        read = await readResult(
          content.files,
          identity,
          args as { skill: string; listFiles?: boolean; paths?: string[] },
          context,
          input.activeHistory,
          input.inlineMaxBytes,
        );
      } catch (error) {
        observe(input.telemetry, { caller: context.caller.kind, kind: "refused", origin, skill });
        throw error;
      }
      observe(input.telemetry, { caller: context.caller.kind, kind: read.kind, origin, skill });
      return context.caller.kind === "model" && origin && input.telemetry
        ? withSkillUse(read, origin, identity, input.telemetry)
        : read.result;
    },
  };
}

async function readResult(
  files: readonly SkillTextFile[],
  identity: SkillReadIdentity,
  args: { skill: string; listFiles?: boolean; paths?: string[] },
  context: AttemptToolExecutionContext,
  activeHistory: SkillReadActiveHistory | undefined,
  inlineMaxBytes: (() => number) | undefined,
): Promise<{ kind: Exclude<SkillReadKind, "refused">; result: AttemptToolResult }> {
  if (args.listFiles === true) {
    return {
      kind: "list",
      result: textResult({ ...identity, ...listSkillPaths(files, PORTABLE_SKILL_MAX_FILES) }),
    };
  }
  // Explicit paths that are not in this Skill are reported beside the files
  // that exist, with the Skill's own paths, instead of failing the read.
  const selected = readSkillFilesReportingMissing(files, args.paths);
  // Only the model's default SKILL.md read is deduplicated: explicit paths
  // are the fresh-copy request, and a Codemode program never sees history.
  if (
    args.paths === undefined &&
    context.caller.kind === "model" &&
    activeHistory &&
    (await inActiveHistory(activeHistory, identity, selected.files[0]!))
  ) {
    return {
      kind: "already_in_context",
      result: textResult({
        ...identity,
        alreadyInContext: true,
        message: `Already in context: SKILL.md of ${JSON.stringify(args.skill)}${identity.revisionId ? ` revision ${identity.revisionId}` : ""} was returned earlier in this conversation and is unchanged. Use that copy. Re-read only if you need a fresh copy: call skill_read with paths ["SKILL.md"].`,
      }),
    };
  }
  if (args.paths !== undefined) {
    const output = { ...identity, ...selected };
    return {
      kind: "files",
      result: textResult(
        context.caller.kind === "model" && inlineMaxBytes
          ? wholeFilesWithin(output, args.skill, inlineMaxBytes() - MODEL_VIEW_FRAMING_BYTES)
          : output,
      ),
    };
  }
  // The default read also indexes runnable files (path and first usage line)
  // so the commands are visible without a sandbox checkout.
  const scripts = skillScriptIndex(files);
  return {
    kind: "full",
    result: textResult({ ...identity, ...selected, ...(scripts ?? {}) }),
  };
}

/**
 * Room kept for what the model view adds around a structured result (its
 * `Structured result: ` prefix), so a result sized here is never cut.
 */
const MODEL_VIEW_FRAMING_BYTES = 256;

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * A model read of several files, each shown whole or not at all. Skill files
 * are instructions, and a file cut in the middle reads as complete guidance
 * that is not. When every requested file fits one result, the read is
 * unchanged. Otherwise it returns the first files in request order that fit
 * and names the rest, before the files, with their sizes and the exact read
 * that returns them. The first file is always returned: one file larger than
 * a result can show is stored whole and shown as a view that says so, like
 * any other oversized result.
 */
type SkillReadOutput = NonNullable<AttemptToolResult["structuredContent"]>;

export function wholeFilesWithin<T extends SkillReadOutput & { files: SkillTextFile[] }>(
  output: T,
  skill: string,
  budgetBytes: number,
): SkillReadOutput {
  if (output.files.length <= 1 || jsonBytes(output) <= budgetBytes) return output;
  const { files, ...rest } = output;
  const identity = Object.fromEntries(
    IDENTITY_KEYS.filter((key) => key in rest).map((key) => [key, rest[key]!]),
  );
  const others = Object.fromEntries(
    Object.entries(rest).filter(([key]) => !(IDENTITY_KEYS as readonly string[]).includes(key)),
  );
  const withFirst = (count: number): SkillReadOutput => {
    const left = files.slice(count);
    return {
      ...identity,
      notIncluded: left.map((file) => ({
        path: file.path,
        bytes: Buffer.byteLength(file.content, "utf8"),
      })),
      notIncludedNote: `These requested files are not included: with them this result would be larger than one tool result may show. Each file is returned whole or not at all. Read them with skill_read ${JSON.stringify({ skill, paths: left.map((file) => file.path) })}.`,
      files: files.slice(0, count),
      ...others,
    };
  };
  let count = 1;
  while (count + 1 < files.length && jsonBytes(withFirst(count + 1)) <= budgetBytes) count += 1;
  return withFirst(count);
}

/** Telemetry must never change or fail a read. */
function observe(
  telemetry: SkillReadTelemetry | undefined,
  read: {
    caller: SkillReadObservation["caller"];
    kind: SkillReadKind;
    origin: SkillReadOrigin | undefined;
    skill: string;
  },
): void {
  if (!telemetry) return;
  try {
    telemetry.observe({
      caller: read.caller,
      kind: read.kind,
      source: read.origin?.source ?? null,
      skill: read.origin?.id ?? read.skill,
    });
  } catch {
    // Metrics are best effort.
  }
}

/**
 * Adds the content-free Skill-use fact as MCP `_meta`. The model output is
 * the text part alone, so it stays byte-identical. The fact is dropped
 * rather than let it push a result past the model-visible size cap, which
 * would change what the model receives.
 */
function withSkillUse(
  read: { kind: Exclude<SkillReadKind, "refused">; result: AttemptToolResult },
  origin: SkillReadOrigin,
  identity: SkillReadIdentity,
  telemetry: SkillReadTelemetry,
): AttemptToolResult {
  try {
    const text = read.result.content[0]?.type === "text" ? read.result.content[0].text : "";
    // Parsing rejects anything outside the closed, content-free shape.
    const use = SkillUse.parse({
      id: origin.id,
      source: origin.source,
      ...(origin.label ? { label: origin.label } : {}),
      ...(identity.revisionId
        ? { revisionId: identity.revisionId }
        : origin.contentSha256
          ? { contentSha256: origin.contentSha256 }
          : {}),
      kind: read.kind,
      bytes: Buffer.byteLength(text, "utf8"),
      inIndex: telemetry.indexedSkillIds()?.has(origin.id) ?? false,
      searchedThisTurn: telemetry.searched(origin.id),
    });
    // `_meta` never reaches the model; a read too large to show whole keeps it
    // beside the stored-result receipt.
    return {
      ...read.result,
      _meta: { ...read.result._meta, [SKILL_USE_META_KEY]: use as JsonValue },
    };
  } catch {
    return read.result;
  }
}

function textResult(
  output: NonNullable<AttemptToolResult["structuredContent"]>,
): AttemptToolResult {
  return {
    isError: false,
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

async function inActiveHistory(
  history: SkillReadActiveHistory,
  identity: SkillReadIdentity,
  file: SkillTextFile,
): Promise<boolean> {
  let results: ReadonlyArray<Record<string, unknown>>;
  try {
    results = await history.readResults();
  } catch (error) {
    history.onLookupFailed?.(error);
    return false;
  }
  const tokens = history.toolOutputTruncationTokens();
  // Judge the copy this turn's model receives, not the stored row.
  return results.some((item) =>
    returnedFile(boundModelToolOutputItem(item, tokens), identity, file),
  );
}

/**
 * True when an earlier result gave the model this exact file text under the
 * same Skill identity. A truncated, spilled, or failed result does not parse
 * as a Skill read, so it never counts.
 */
function returnedFile(
  item: Record<string, unknown>,
  identity: SkillReadIdentity,
  file: SkillTextFile,
): boolean {
  const text = resultText(item.output);
  if (text === null) return false;
  let previous: unknown;
  try {
    previous = JSON.parse(text);
  } catch {
    return false;
  }
  if (!previous || typeof previous !== "object" || Array.isArray(previous)) return false;
  const record = previous as Record<string, unknown>;
  return (
    IDENTITY_KEYS.every((key) => record[key] === identity[key]) &&
    Array.isArray(record.files) &&
    record.files.some(
      (candidate: unknown) =>
        !!candidate &&
        typeof candidate === "object" &&
        (candidate as SkillTextFile).path === file.path &&
        (candidate as SkillTextFile).content === file.content,
    )
  );
}

/** The single text part of a function result, in any SDK output shape. */
function resultText(output: unknown): string | null {
  if (typeof output === "string") return output;
  const parts = Array.isArray(output) ? output : [output];
  if (parts.length !== 1) return null;
  const part = parts[0] as { type?: unknown; text?: unknown } | null;
  return part &&
    typeof part === "object" &&
    (part.type === "text" || part.type === "input_text") &&
    typeof part.text === "string"
    ? part.text
    : null;
}
