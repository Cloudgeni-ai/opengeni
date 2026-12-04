import { secretFieldName, withoutTextSecrets } from "./tool-review-presentation";
import {
  TOOL_REVIEW_BEFORE_FIELDS_MAX,
  TOOL_REVIEW_BEFORE_VALUE_LIMIT,
  TOOL_REVIEW_HIDDEN,
  toolReviewBeforeValues,
  type ToolReviewAfter,
  type ToolReviewBefore,
} from "./tool-review-changes";

/**
 * Current values for an update's approval, read with a paired read: another
 * tool of the same server that only reads (a get-draft for an update-draft),
 * called with the update's own arguments under the same account, before the
 * person is asked. Its result, as the fields the update sets, is saved with
 * the approval as `before`, so the review shows what changes. One mechanism
 * for every server: Opengeni's own app actions pair with their GET action
 * (app-action-current-values.ts), a connector declares the read per tool in
 * the tool's `_meta` or its bridge, and the runtime declares well-known
 * connectors' reads. A declared read runs only when its tool says it only
 * reads. Without a read the review names the fields, as before.
 */

/** Tool `_meta` key under which a server declares an update tool's paired read. */
export const TOOL_REVIEW_CURRENT_VALUE_READ_META_KEY = "opengeni/currentValueRead";

/**
 * One argument of the read: one of the update's own arguments (left out
 * when `optional` and the call leaves it out), or a fixed value.
 */
export type ToolReviewReadArgument = { from: string; optional?: true } | { value: unknown };

/** What a call's fields read as now and after it, from one read's record. */
export type ToolReviewDerived = {
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  /**
   * The sent fields these results stand for: named apart only while every
   * result is kept (one dropped for its size names them all again).
   */
  replaces?: string[];
  /**
   * Sent fields whose current value isn't compared: the call names the
   * value another way than the record reads it (an id or "me" for a name).
   */
  omit?: string[];
};

/** How one update tool's current values are read: declared per tool. */
export type ToolReviewCurrentValueRead = {
  /** The read tool, on the same server. */
  tool: string;
  /** Its arguments. A `from` argument the call doesn't give means there's nothing to read (a create). */
  arguments: Readonly<Record<string, ToolReviewReadArgument>>;
  /** Where the record is in the read's result (a dot path); the whole result when absent. */
  at?: string;
  /** Where a field the call sets is in the record (a dot path), when not under its own name. */
  fields?: Readonly<Record<string, string>>;
  /** Where the record's version is, compared with the call's expectedVersion or expectedRevision. */
  revision?: string;
  /**
   * Fields merged into the current value one level down, as a JSON merge
   * patch (null removes): each key the patch sets is compared on its own.
   */
  merge?: readonly string[];
  /** The call writes the whole record: each field in `fields` it leaves out is cleared. */
  replacesAll?: boolean;
  /**
   * The words the service shows for a field's coded values, before and
   * after ({ priority: { "1": "Urgent", "2": "High" } }); a value without
   * one reads as it is.
   */
  labels?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Where the record's name is (a dot path), so the question can name what it updates. */
  name?: string;
  /** In-process declarations only: results the sent values alone don't show. */
  derive?: (
    record: Record<string, unknown>,
    sent: Record<string, unknown>,
  ) => ToolReviewDerived | undefined;
};

/** One read to make before an approval, and how its result becomes current values. */
export type ToolReviewReadPlan = {
  tool: string;
  arguments: Record<string, unknown>;
  /** The fields the call sets: an app action's body, any other tool's arguments. */
  sent: Record<string, unknown>;
  /** The call's arguments that name the record read, not something it sets. */
  names?: readonly string[];
  /** The record, from the read's parsed result; undefined when it isn't one. */
  record: (result: unknown) => Record<string, unknown> | undefined;
  read: ToolReviewCurrentValueRead;
};

/** What a paired read found, ready to save with the approval. */
export type ToolReviewCurrentValues = {
  before: ToolReviewBefore;
  after?: ToolReviewAfter;
  /** The record's name, when the read declares where it is. */
  subject?: string;
};

/** What one approval saves of current values, before and after together, at most. */
export const TOOL_REVIEW_CURRENT_VALUES_MAX_BYTES = 524_288;
/** How long a paired read may take before the approval asks without it. */
export const TOOL_REVIEW_READ_TIMEOUT_MS = 2_500;
/** A larger read result is not used. */
export const TOOL_REVIEW_READ_RESULT_MAX_BYTES = 1_048_576;
/** A call's argument longer than this, or with a line break, never names what a read reads. */
export const TOOL_REVIEW_READ_ARGUMENT_MAX_CHARS = 256;

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const lastStep = (path: string) => path.slice(path.lastIndexOf(".") + 1);

const NAME = /^[A-Za-z_$][\w$-]{0,127}$/;
const PATH = /^[A-Za-z_$][\w$-]{0,127}(?:\.[A-Za-z_$][\w$-]{0,127}){0,5}$/;

/** The value at a dot path of an object; undefined when any step is missing. */
export function valueAtPath(value: unknown, path: string | undefined): unknown {
  if (path === undefined || path === "") return value;
  let at = value;
  for (const step of path.split(".")) {
    if (!plainObject(at) || !Object.hasOwn(at, step)) return undefined;
    at = at[step];
  }
  return at;
}

/**
 * A declaration from a tool's `_meta`, checked: plain data only, names and
 * paths of a safe shape, nothing it can run, within its limits. Undefined
 * when it isn't one: a declaration past a limit is refused whole, never cut.
 */
export function parseToolReviewCurrentValueRead(
  value: unknown,
): ToolReviewCurrentValueRead | undefined {
  if (!plainObject(value) || typeof value.tool !== "string" || !NAME.test(value.tool))
    return undefined;
  if (!plainObject(value.arguments)) return undefined;
  if (Object.keys(value.arguments).length > 16) return undefined;
  const args: Record<string, ToolReviewReadArgument> = {};
  for (const [name, argument] of Object.entries(value.arguments)) {
    if (!NAME.test(name) || !plainObject(argument)) return undefined;
    if (typeof argument.from === "string" && NAME.test(argument.from))
      args[name] = {
        from: argument.from,
        ...(argument.optional === true ? { optional: true } : {}),
      };
    else if (Object.hasOwn(argument, "value") && jsonSize(argument.value) <= 4_096)
      args[name] = { value: argument.value };
    else return undefined;
  }
  const path = (entry: unknown) => typeof entry === "string" && PATH.test(entry);
  if (value.at !== undefined && !path(value.at)) return undefined;
  if (value.revision !== undefined && !path(value.revision)) return undefined;
  let fields: Record<string, string> | undefined;
  if (value.fields !== undefined) {
    if (!plainObject(value.fields) || Object.keys(value.fields).length > 64) return undefined;
    fields = {};
    for (const [name, at] of Object.entries(value.fields)) {
      if (!NAME.test(name) || !path(at)) return undefined;
      fields[name] = at as string;
    }
  }
  let merge: string[] | undefined;
  if (value.merge !== undefined) {
    if (
      !Array.isArray(value.merge) ||
      value.merge.length > 32 ||
      !value.merge.every((name) => typeof name === "string" && NAME.test(name))
    )
      return undefined;
    merge = value.merge as string[];
  }
  if (value.name !== undefined && !path(value.name)) return undefined;
  let labels: Record<string, Record<string, string>> | undefined;
  if (value.labels !== undefined) {
    if (!plainObject(value.labels) || Object.keys(value.labels).length > 32) return undefined;
    labels = {};
    for (const [name, words] of Object.entries(value.labels)) {
      if (!NAME.test(name) || !plainObject(words) || Object.keys(words).length > 64)
        return undefined;
      const field: Record<string, string> = {};
      for (const [code, word] of Object.entries(words)) {
        if (code.length > 64 || typeof word !== "string" || word.length > 128) return undefined;
        field[code] = word;
      }
      labels[name] = field;
    }
  }
  return {
    tool: value.tool,
    arguments: args,
    ...(value.at !== undefined ? { at: value.at as string } : {}),
    ...(fields ? { fields } : {}),
    ...(value.revision !== undefined ? { revision: value.revision as string } : {}),
    ...(merge && merge.length > 0 ? { merge } : {}),
    ...(value.replacesAll === true ? { replacesAll: true } : {}),
    ...(labels ? { labels } : {}),
    ...(value.name !== undefined ? { name: value.name as string } : {}),
  };
}

/**
 * The read to make for this call, or undefined when there is none: an
 * argument the read takes from the call is missing (the call creates
 * something) or isn't a short one-line name, or the call sets nothing.
 */
export function toolReviewReadPlan(
  read: ToolReviewCurrentValueRead,
  args: unknown,
  options: {
    /** The fields the call sets, when not its arguments (an app action's body). */
    sent?: Record<string, unknown>;
    /** The record inside the read's parsed result, when the server wraps it. */
    unwrap?: (result: unknown) => unknown;
  } = {},
): ToolReviewReadPlan | undefined {
  if (!plainObject(args)) return undefined;
  const readArgs: Record<string, unknown> = {};
  const keys = new Set<string>();
  for (const [name, argument] of Object.entries(read.arguments)) {
    if ("from" in argument) {
      const given = args[argument.from];
      if (given === undefined && argument.optional) continue;
      if (typeof given !== "string" && typeof given !== "number") return undefined;
      // An id or a name, never content the call carries (a draft's body).
      if (
        typeof given === "string" &&
        (given.trim() === "" ||
          given.length > TOOL_REVIEW_READ_ARGUMENT_MAX_CHARS ||
          /[\r\n]/.test(given))
      )
        return undefined;
      readArgs[name] = given;
      keys.add(argument.from);
    } else readArgs[name] = structuredClone(argument.value);
  }
  // The fields that name the record are what it reads, not what it changes.
  const sent =
    options.sent ?? Object.fromEntries(Object.entries(args).filter(([key]) => !keys.has(key)));
  if (!plainObject(sent) || Object.keys(sent).length === 0) return undefined;
  return {
    tool: read.tool,
    arguments: readArgs,
    sent,
    ...(options.sent ? {} : { names: [...keys] }),
    read,
    record: (result) => {
      const found = valueAtPath(options.unwrap ? options.unwrap(result) : result, read.at);
      return plainObject(found) ? found : undefined;
    },
  };
}

/**
 * The current values of the fields the call sets, from the read's parsed
 * result, and what the computed ones read as after it; undefined when the
 * result holds none. Never a secret, never an oversized value.
 */
export function toolReviewCurrentValues(
  plan: ToolReviewReadPlan,
  result: unknown,
): ToolReviewCurrentValues | undefined {
  const found = plan.record(result);
  if (!found) return undefined;
  const record = withoutSecrets(found) as Record<string, unknown>;
  const { read, sent } = plan;
  const current: Record<string, unknown> = {};
  const afterValues: Record<string, unknown> = {};
  const mapped = (key: string) => read.fields?.[key] ?? key;
  const merges: string[] = [];
  for (const key of Object.keys(sent)) {
    if (key.includes(".")) continue;
    const value = valueAtPath(record, mapped(key));
    if (value === undefined) continue;
    const patch = sent[key];
    if (read.merge?.includes(key) && plainObject(patch)) {
      // As the patch is applied: key by key, so what it leaves alone isn't shown.
      const now = plainObject(value) ? value : {};
      for (const name of Object.keys(patch))
        if (!name.includes("."))
          current[`${key}.${name}`] = Object.hasOwn(now, name) ? now[name] : null;
      if (key.length <= 128) merges.push(key);
      continue;
    }
    current[key] = shapedLike(value, patch);
  }
  const values = toolReviewBeforeValues(sent, current);
  // A value it removes that can't be shown (too large, or carrying a
  // secret) still shows as removed, "Hidden → None": the call doesn't send
  // it, so nothing else would name it.
  const removed = (key: string) => {
    values[key] = TOOL_REVIEW_HIDDEN;
    afterValues[key] = null;
  };
  // Writing the whole record clears what the call leaves out.
  if (read.replacesAll)
    for (const [key, path] of Object.entries(read.fields ?? {})) {
      if (Object.hasOwn(sent, key) || secretFieldName(key)) continue;
      const value = valueAtPath(record, path);
      if (value === undefined || value === null || value === "" || isEmptyList(value)) continue;
      if (Object.keys(values).length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) break;
      if (jsonSize(value) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) {
        removed(key);
        continue;
      }
      values[key] = value;
      afterValues[key] = null;
    }
  let replaces: string[] | undefined;
  const derivedKeys: string[] = [];
  const derived = safely(() => read.derive?.(record, sent));
  if (derived) {
    for (const key of derived.omit ?? []) delete values[key];
    for (const [key, value] of Object.entries(derived.before)) {
      if (!Object.hasOwn(derived.after, key)) continue;
      // Counted first: a result held back for its name still keeps what it
      // stands for named, below.
      derivedKeys.push(key);
      if (secretFieldName(key)) continue;
      if (Object.keys(values).length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) continue;
      if (jsonSize(derived.after[key]) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) continue;
      if (jsonSize(value) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) {
        if (derived.after[key] === null) removed(key);
        continue;
      }
      values[key] = withoutSecrets(value);
      afterValues[key] = withoutSecrets(derived.after[key]);
    }
    // A result under a sent field's own name is that field's change, not a stand-in for it.
    replaces = derived.replaces
      ?.filter(
        (key) =>
          Object.hasOwn(sent, key) && !Object.hasOwn(derived.before, key) && key.length <= 128,
      )
      .slice(0, 32);
  }
  for (const key of Object.keys(afterValues))
    if (!Object.hasOwn(values, key)) delete afterValues[key];
  // Coded values in the service's own words, on both sides.
  for (const [key, words] of Object.entries(read.labels ?? {})) {
    const word = (value: unknown) =>
      (typeof value === "string" || typeof value === "number") &&
      Object.hasOwn(words, String(value))
        ? words[String(value)]
        : undefined;
    if (!Object.hasOwn(values, key)) continue;
    const now = word(values[key]);
    if (now !== undefined) values[key] = now;
    if (Object.hasOwn(afterValues, key)) {
      const next = word(afterValues[key]);
      if (next !== undefined) afterValues[key] = next;
    } else {
      const next = word(sent[key]);
      if (next !== undefined) afterValues[key] = next;
    }
  }
  // Saved with the approval: names it can hold, within one budget.
  let budget = TOOL_REVIEW_CURRENT_VALUES_MAX_BYTES;
  for (const key of Object.keys(values)) {
    if (!key || key.length > 256) {
      delete values[key];
      delete afterValues[key];
      continue;
    }
    const removes = Object.hasOwn(afterValues, key) && afterValues[key] === null;
    const size =
      jsonSize(values[key]) + (Object.hasOwn(afterValues, key) ? jsonSize(afterValues[key]) : 0);
    // A value carrying a secret in its text (a webhook URL's token) isn't
    // kept: the field is named, as without a read, or shown hidden when the
    // call removes it.
    if (
      size > budget ||
      carriesTextSecret(values[key]) ||
      (Object.hasOwn(afterValues, key) && carriesTextSecret(afterValues[key]))
    ) {
      if (removes && budget >= 64) {
        removed(key);
        budget -= 64;
      } else {
        delete values[key];
        delete afterValues[key];
      }
    } else budget -= size;
  }
  // Fields a derived result stands for are named apart only while all of
  // its results are kept; otherwise they're named, so nothing is hidden.
  if (derivedKeys.some((key) => !Object.hasOwn(values, key))) replaces = undefined;
  // The arguments naming the record aren't something the call sets either.
  const names = (plan.names ?? []).filter((key) => key.length <= 128);
  if (names.length > 0) replaces = [...names, ...(replaces ?? [])].slice(0, 32);
  if (Object.keys(values).length === 0) return undefined;
  const mergedRead = merges.filter((key) =>
    Object.keys(values).some((name) => name.startsWith(`${key}.`)),
  );
  const revision = read.revision ? valueAtPath(record, read.revision) : undefined;
  const named = read.name ? valueAtPath(record, read.name) : undefined;
  // The title every viewer sees names the record only by what the call
  // itself sends to name it (an issue key), never by a value the read found
  // (a draft's subject): read values show only to the person read as.
  const sentName = (value: string) =>
    Object.entries(read.arguments).some(([name, argument]) => {
      const given = "from" in argument ? plan.arguments[name] : undefined;
      return (typeof given === "string" || typeof given === "number") && String(given) === value;
    });
  const subject =
    (typeof named === "string" || typeof named === "number") &&
    !secretFieldName(lastStep(read.name!)) &&
    sentName(String(named)) &&
    !carriesTextSecret(String(named))
      ? String(named).replace(/\s+/g, " ").trim()
      : "";
  return {
    before: {
      values,
      ...((typeof revision === "string" || typeof revision === "number") &&
      String(revision).length <= 64
        ? { revision: String(revision) }
        : {}),
    },
    ...(subject && subject.length <= 80 ? { subject } : {}),
    ...(Object.keys(afterValues).length > 0 || (replaces?.length ?? 0) > 0 || mergedRead.length > 0
      ? {
          after: {
            values: afterValues,
            ...(replaces && replaces.length > 0 ? { replaces } : {}),
            ...(mergedRead.length > 0 ? { merges: mergedRead.slice(0, 32) } : {}),
          },
        }
      : {}),
  };
}

/**
 * The JSON a tool result carries: its structured content, else its one text
 * part parsed as JSON; undefined for an error or anything else.
 */
export function toolResultJson(result: unknown): unknown {
  if (!plainObject(result) || result.isError === true) return undefined;
  if (plainObject(result.structuredContent)) return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content : [];
  const texts = content.filter(
    (part): part is { type: "text"; text: string } =>
      plainObject(part) && part.type === "text" && typeof part.text === "string",
  );
  if (texts.length !== 1) return undefined;
  const text = texts[0]!.text;
  if (text.length > TOOL_REVIEW_READ_RESULT_MAX_BYTES) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * A value read as the call will send it, so a value that only reads
 * differently isn't shown as a change: text with Windows line ends, a
 * comma-separated list for a list.
 */
function shapedLike(value: unknown, sent: unknown): unknown {
  if (typeof value !== "string") return value;
  const text = value.replace(/\r\n?/g, "\n");
  if (Array.isArray(sent))
    return text
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
  if (typeof sent === "string" && !sent.endsWith("\n")) return text.replace(/\n+$/, "");
  return text;
}

/**
 * A copy without any field whose name holds a secret, at any depth. Text
 * carrying a secret is dropped where values are saved (carriesTextSecret).
 */
export function withoutSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.map((entry) => withoutSecrets(entry, depth + 1));
  if (!plainObject(value)) return value;
  const kept: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    if (!secretFieldName(key)) kept[key] = withoutSecrets(entry, depth + 1);
  return kept;
}

/** Whether any text in a value carries a secret (a URL's token, a key, a password). */
function carriesTextSecret(value: unknown, depth = 0): boolean {
  if (depth > 12) return true;
  if (typeof value === "string") return withoutTextSecrets(value) !== value;
  if (Array.isArray(value)) return value.some((entry) => carriesTextSecret(entry, depth + 1));
  if (plainObject(value))
    return Object.values(value).some((entry) => carriesTextSecret(entry, depth + 1));
  return false;
}

const isEmptyList = (value: unknown) => Array.isArray(value) && value.length === 0;

function jsonSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function safely<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}
