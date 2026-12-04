import { secretFieldName } from "./tool-review-presentation";
import {
  TOOL_REVIEW_BEFORE_FIELDS_MAX,
  TOOL_REVIEW_BEFORE_VALUE_LIMIT,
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
 * the tool's `_meta` or its bridge, and well-known connectors are declared
 * below. Without a read the review names the fields, as before.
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
  /** The sent fields these results stand for. */
  replaces?: string[];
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
 * paths of a safe shape, nothing it can run. Undefined when it isn't one.
 */
export function parseToolReviewCurrentValueRead(
  value: unknown,
): ToolReviewCurrentValueRead | undefined {
  if (!plainObject(value) || typeof value.tool !== "string" || !NAME.test(value.tool))
    return undefined;
  if (!plainObject(value.arguments)) return undefined;
  const args: Record<string, ToolReviewReadArgument> = {};
  for (const [name, argument] of Object.entries(value.arguments).slice(0, 16)) {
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
    if (!plainObject(value.fields)) return undefined;
    fields = {};
    for (const [name, at] of Object.entries(value.fields).slice(0, 64)) {
      if (!NAME.test(name) || !path(at)) return undefined;
      fields[name] = at as string;
    }
  }
  const merge =
    Array.isArray(value.merge) && value.merge.every((name) => typeof name === "string")
      ? (value.merge as string[]).filter((name) => NAME.test(name)).slice(0, 32)
      : undefined;
  if (value.name !== undefined && !path(value.name)) return undefined;
  let labels: Record<string, Record<string, string>> | undefined;
  if (value.labels !== undefined) {
    if (!plainObject(value.labels)) return undefined;
    labels = {};
    for (const [name, words] of Object.entries(value.labels).slice(0, 32)) {
      if (!NAME.test(name) || !plainObject(words)) return undefined;
      const field: Record<string, string> = {};
      for (const [code, word] of Object.entries(words).slice(0, 64)) {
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
 * something), or the call sets nothing.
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
      if (typeof given === "string" && given.trim() === "") return undefined;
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
  // Writing the whole record clears what the call leaves out.
  if (read.replacesAll)
    for (const [key, path] of Object.entries(read.fields ?? {})) {
      if (Object.hasOwn(sent, key) || secretFieldName(key)) continue;
      const value = valueAtPath(record, path);
      if (value === undefined || value === null || value === "" || isEmptyList(value)) continue;
      if (Object.keys(values).length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) break;
      if (jsonSize(value) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) continue;
      values[key] = value;
      afterValues[key] = null;
    }
  let replaces: string[] | undefined;
  const derived = safely(() => read.derive?.(record, sent));
  if (derived) {
    for (const [key, value] of Object.entries(derived.before)) {
      if (!Object.hasOwn(derived.after, key) || secretFieldName(key)) continue;
      if (Object.keys(values).length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) break;
      if (jsonSize(value) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) continue;
      if (jsonSize(derived.after[key]) > TOOL_REVIEW_BEFORE_VALUE_LIMIT) continue;
      values[key] = withoutSecrets(value);
      afterValues[key] = withoutSecrets(derived.after[key]);
    }
    replaces = derived.replaces
      ?.filter((key) => Object.hasOwn(sent, key) && key.length <= 128)
      .slice(0, 32);
  }
  // The arguments naming the record aren't something the call sets either.
  const names = (plan.names ?? []).filter((key) => key.length <= 128);
  if (names.length > 0) replaces = [...names, ...(replaces ?? [])].slice(0, 32);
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
    const size =
      jsonSize(values[key]) + (Object.hasOwn(afterValues, key) ? jsonSize(afterValues[key]) : 0);
    if (!key || key.length > 256 || size > budget) {
      delete values[key];
      delete afterValues[key];
    } else budget -= size;
  }
  if (Object.keys(values).length === 0) return undefined;
  const mergedRead = merges.filter((key) =>
    Object.keys(values).some((name) => name.startsWith(`${key}.`)),
  );
  const revision = read.revision ? valueAtPath(record, read.revision) : undefined;
  const named = read.name ? valueAtPath(record, read.name) : undefined;
  const subject =
    (typeof named === "string" || typeof named === "number") &&
    !secretFieldName(lastStep(read.name!))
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

/** A copy without any field whose name holds a secret, at any depth. */
export function withoutSecrets(value: unknown, depth = 0): unknown {
  if (depth > 12) return null;
  if (Array.isArray(value)) return value.map((entry) => withoutSecrets(entry, depth + 1));
  if (!plainObject(value)) return value;
  const kept: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    if (!secretFieldName(key)) kept[key] = withoutSecrets(entry, depth + 1);
  return kept;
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

// ---------------------------------------------------------------------------
// Well-known connectors, by the provider domain of their connection.
// ---------------------------------------------------------------------------

/** Items of a list, as text, by their name (a label's name, a guest's email). */
function listNames(value: unknown, name = "name"): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    typeof entry === "string"
      ? [entry]
      : plainObject(entry) && typeof entry[name] === "string"
        ? [entry[name] as string]
        : [],
  );
}

const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : undefined;

/** A list after adding and removing entries, compared without case. */
function withAddedAndRemoved(
  current: readonly string[],
  add: readonly string[] = [],
  remove: readonly string[] = [],
): string[] {
  const gone = new Set(remove.map((entry) => entry.toLowerCase()));
  const next = current.filter((entry) => !gone.has(entry.toLowerCase()));
  for (const entry of add)
    if (!next.some((kept) => kept.toLowerCase() === entry.toLowerCase())) next.push(entry);
  return next;
}

/** Text with one exact match of `anchor`, or undefined. */
function onlyMatch(text: string, anchor: string): number | undefined {
  const at = text.indexOf(anchor);
  return at >= 0 && text.indexOf(anchor, at + 1) < 0 ? at : undefined;
}

/**
 * Linear's description patch applied to the current text, as Linear applies
 * it: in order, every anchor matching exactly once; undefined when one
 * wouldn't apply, since the save would then fail.
 */
export function applyLinearContentPatch(text: string, patch: unknown): string | undefined {
  if (!Array.isArray(patch) || patch.length === 0) return undefined;
  let next = text;
  for (const op of patch) {
    if (!plainObject(op)) return undefined;
    const str = (key: string) => (typeof op[key] === "string" ? (op[key] as string) : undefined);
    switch (op.op) {
      case "replace": {
        const old = str("old_string");
        const replacement = str("new_string");
        if (!old || replacement === undefined) return undefined;
        if (op.replace_all === true) {
          if (!next.includes(old)) return undefined;
          next = next.split(old).join(replacement);
        } else {
          const at = onlyMatch(next, old);
          if (at === undefined) return undefined;
          next = next.slice(0, at) + replacement + next.slice(at + old.length);
        }
        break;
      }
      case "insert_before":
      case "insert_after": {
        const anchor = str("anchor");
        const insert = str("text");
        if (!anchor || insert === undefined) return undefined;
        const at = onlyMatch(next, anchor);
        if (at === undefined) return undefined;
        const cut = op.op === "insert_before" ? at : at + anchor.length;
        next = next.slice(0, cut) + insert + next.slice(cut);
        break;
      }
      case "prepend":
      case "append": {
        const insert = str("text");
        if (insert === undefined) return undefined;
        next = op.op === "prepend" ? insert + next : next + insert;
        break;
      }
      case "replace_range": {
        const from = str("from");
        const to = str("to");
        const replacement = str("new_string");
        if (!from || !to || replacement === undefined) return undefined;
        const start = onlyMatch(next, from);
        if (start === undefined) return undefined;
        const end = next.indexOf(to, start + from.length);
        if (end < 0 || next.indexOf(to, end + 1) >= 0) return undefined;
        next = next.slice(0, start) + replacement + next.slice(end);
        break;
      }
      default:
        return undefined;
    }
  }
  return next;
}

/** Linear's save_issue, read with get_issue; only an update (with `id`) reads. */
const LINEAR_SAVE_ISSUE: ToolReviewCurrentValueRead = {
  tool: "get_issue",
  arguments: {
    id: { from: "id" },
    fields: {
      value: [
        "title",
        "description",
        "priority",
        "status",
        "assignee",
        "delegate",
        "labels",
        "dueDate",
        "estimate",
        "project",
        "projectMilestone",
        "parentId",
        "team",
      ],
    },
  },
  fields: {
    priority: "priority.value",
    state: "status",
    milestone: "projectMilestone",
  },
  // As Linear names them.
  labels: {
    priority: { "0": "No priority", "1": "Urgent", "2": "High", "3": "Medium", "4": "Low" },
  },
  name: "id",
  derive: (record, sent) => {
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const replaces: string[] = [];
    if (sent.patch !== undefined && typeof record.description === "string") {
      const next = applyLinearContentPatch(record.description, sent.patch);
      if (next !== undefined) {
        before.description = record.description;
        after.description = next;
        replaces.push("patch");
      }
    }
    if (
      sent.labels === undefined &&
      (sent.addLabels !== undefined || sent.removeLabels !== undefined)
    ) {
      const current = listNames(record.labels);
      const add = stringList(sent.addLabels);
      const remove = stringList(sent.removeLabels);
      if ((sent.addLabels === undefined || add) && (sent.removeLabels === undefined || remove)) {
        before.labels = current;
        after.labels = withAddedAndRemoved(current, add, remove);
        replaces.push("addLabels", "removeLabels");
      }
    }
    return Object.keys(before).length > 0 ? { before, after, replaces } : undefined;
  },
};

/**
 * Paired reads of connectors whose servers don't declare them, by the
 * provider domain of the connection and the update tool's name.
 */
export const KNOWN_TOOL_REVIEW_CURRENT_VALUE_READS: Readonly<
  Record<string, Readonly<Record<string, ToolReviewCurrentValueRead>>>
> = {
  "linear.app": { save_issue: LINEAR_SAVE_ISSUE },
};

/** A well-known connector's paired read for this tool, if one is declared. */
export function knownToolReviewCurrentValueRead(
  providerDomain: string | undefined,
  toolName: string,
): ToolReviewCurrentValueRead | undefined {
  if (!providerDomain) return undefined;
  const domain = providerDomain.toLowerCase().replace(/^www\./, "");
  const reads = Object.hasOwn(KNOWN_TOOL_REVIEW_CURRENT_VALUE_READS, domain)
    ? KNOWN_TOOL_REVIEW_CURRENT_VALUE_READS[domain]
    : undefined;
  return reads && Object.hasOwn(reads, toolName) ? reads[toolName] : undefined;
}

/** Gmail's update_draft, read with get_draft: it writes the whole draft. */
export const GMAIL_UPDATE_DRAFT_READ: ToolReviewCurrentValueRead = {
  tool: "get_draft",
  arguments: {
    draftId: { from: "draftId" },
    messageFormat: { value: "FULL_CONTENT" },
  },
  fields: {
    to: "toRecipients",
    cc: "ccRecipients",
    bcc: "bccRecipients",
    subject: "subject",
    body: "plaintextBody",
    htmlBody: "htmlBody",
  },
  replacesAll: true,
  name: "subject",
};

/** Google Calendar's update_event, read with get_event: fields left out stay. */
export const GOOGLE_CALENDAR_UPDATE_EVENT_READ: ToolReviewCurrentValueRead = {
  tool: "get_event",
  arguments: {
    eventId: { from: "eventId" },
    calendarId: { from: "calendarId", optional: true },
  },
  at: "event",
  name: "title",
  derive: (record, sent) => {
    if (sent.addAttendees === undefined && sent.removeAttendees === undefined) return undefined;
    const add = stringList(sent.addAttendees);
    const remove = stringList(sent.removeAttendees);
    if (
      (sent.addAttendees !== undefined && !add) ||
      (sent.removeAttendees !== undefined && !remove)
    )
      return undefined;
    const current = listNames(record.guests, "email");
    return {
      before: { guests: current },
      after: { guests: withAddedAndRemoved(current, add, remove) },
      replaces: ["addAttendees", "removeAttendees"],
    };
  },
};
