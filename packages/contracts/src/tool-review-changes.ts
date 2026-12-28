import { scheduleSummary } from "./target-wording";
import { diffLines, diffStats } from "./text-diff";
import {
  secretFieldName,
  toolReviewFieldLabel,
  withoutTextSecrets,
} from "./tool-review-presentation";

/**
 * What an update's approval changes: each field it sets that differs from the
 * value the server read when the approval was prepared, as display text, so
 * every surface shows the same old → new and line diff. Values come from the
 * server's records ("before") and the call's arguments ("after"); nothing is
 * guessed. Fields whose names hold secrets are never read or shown.
 */
export type ToolReviewChange = {
  /** The argument name, so a host can word it. */
  key: string;
  label: string;
  /**
   * `text`: long or multi-line text, read as a line diff. `list`: one item
   * per line, read the same way. `value`: a short value, read as old → new.
   */
  format: "text" | "list" | "value";
  /** The value now; null when it has none. */
  before: string | null;
  /** The value the call sets; null when it clears it. */
  after: string | null;
};

/** What the server read before an update, saved with its approval. */
export type ToolReviewBefore = {
  values: Record<string, unknown>;
  /** The record's version when read, compared with the call's expected version. */
  revision?: string | undefined;
  /** Who it was read as. */
  subjectId?: string | undefined;
  /** Read with a paired read: only `subjectId` sees it again. */
  source?: "paired_read" | undefined;
};

/**
 * What fields read as after an update, where that isn't simply the value the
 * call sends: a patch merged into the current value, a list of changes
 * applied to it, items added to a list. Computed with `before` from the same
 * read. A key the call doesn't send names a result of several fields
 * ("layout"); `replaces` names the sent fields that result stands for, so
 * they aren't listed again as fields it also sets.
 */
export type ToolReviewAfter = {
  values: Record<string, unknown>;
  replaces?: string[] | undefined;
  /** Sent objects merged into the current value key by key, never replacing it. */
  merges?: string[] | undefined;
};

/** A value larger than this (as JSON) is not snapshotted; the sent value still shows. */
export const TOOL_REVIEW_BEFORE_VALUE_LIMIT = 65_536;
/** At most this many fields are snapshotted for one approval. */
export const TOOL_REVIEW_BEFORE_FIELDS_MAX = 32;
/** Each side of a change is cut to this many characters, so a review always loads. */
export const TOOL_REVIEW_CHANGE_TEXT_LIMIT = 65_536;
/** At most this many other fields are named. */
export const TOOL_REVIEW_OTHER_FIELDS_MAX = 16;
/** Text past this many characters (or with a line break) reads as a line diff. */
const SHORT_VALUE_LIMIT = 120;

// Bookkeeping the person never checks: the version check, ids, keys.
const BOOKKEEPING_KEY =
  /^(id|operationId|idempotencyKey|expectedVersion|expectedRevision|expectedEtag|expectedCurrentVersionId|expectedContentSha256|expectedObjectiveRevision)$|Ids?$/;
// What only guards the request; every other field, ids included, is something it sets.
const REQUEST_GUARD_KEY =
  /^(operationId|idempotencyKey|expectedVersion|expectedRevision|expectedEtag|expectedExecutionDigest|expectedCurrentVersionId|expectedContentSha256|expectedObjectiveRevision)$/;
/** The version a call expects, under the names calls use. */
const EXPECTED_VERSION_KEYS = [
  "expectedVersion",
  "expectedRevision",
  "expectedCurrentVersionId",
  "expectedContentSha256",
  "expectedObjectiveRevision",
] as const;

/** Names a person reads, where the argument name alone isn't one. */
const CHANGE_LABELS: Readonly<Record<string, string>> = {
  memoryEnabled: "Memory",
  toolPermissions: "Can use",
  editAccess: "Who can edit it",
  runMode: "Where it runs",
  overlapPolicy: "If the last run is still going",
  steersAnyTurn: "Interrupt whoever started the turn",
  "agentConfig.prompt": "Prompt",
  "agentConfigPatch.prompt": "Prompt",
  layout: "Sidebar",
  navigation: "Navigation",
  appsPlacement: "Apps",
  sessionsShowApps: "Apps in the Sessions list",
  hiddenNavEntries: "Hidden menu entries",
  navOrder: "Menu order",
  navSetup: "Folded menu entries",
  settingsMore: "Settings under More",
  replyTo: "Reply-to",
  tools: "Tools",
  defaultPermission: "Every tool by default",
  "sessionToolDefaults.inheritConnectedMcpServers": "Use connected tools automatically",
};

/** Coded values in words. */
const CODED_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  visibility: { private: "Only me", workspace: "Workspace", organization: "Organization" },
  editAccess: { creator_and_admins: "Its creator and admins", everyone: "Everyone" },
  permission: { allow: "Allow", ask: "Ask", block: "Block" },
  defaultPermission: { allow: "Allow", ask: "Ask", block: "Block" },
  status: { active: "Active", paused: "Paused", archived: "Archived" },
  appsPlacement: {
    sessions: "In Sessions",
    section: "Own section",
    hidden: "Hidden",
  },
  runMode: {
    new_session_per_run: "A new chat each run",
    reusable_session: "The same chat each run",
    existing_session: "An existing chat",
  },
  overlapPolicy: {
    allow_concurrent: "Run alongside it",
    skip: "Skip the new run",
    buffer_one: "Run it after",
    steer: "Send it to the running chat",
  },
};

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function jsonBytes(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value) ?? "").length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/**
 * The fields a call sets, by name, and one level down by path
 * ("agentConfig.prompt"), in the order it sets them. A name with a dot in
 * it is never one: it could pose as a path the server reads.
 */
function sentFields(body: Record<string, unknown>): Array<[string, unknown]> {
  const fields: Array<[string, unknown]> = [];
  for (const [key, value] of Object.entries(body)) {
    if (key.includes(".")) continue;
    fields.push([key, value]);
    if (plainObject(value) && !secretFieldName(key))
      for (const [name, entry] of Object.entries(value))
        if (!name.includes(".")) fields.push([`${key}.${name}`, entry]);
  }
  return fields;
}

const lastName = (path: string) => path.slice(path.lastIndexOf(".") + 1);

/**
 * The current values of exactly the fields `body` sets, from `current` (what
 * the server read): never a secret, never bookkeeping, never a field the
 * server didn't read, and never an oversized value.
 */
export function toolReviewBeforeValues(
  body: unknown,
  current: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  if (!plainObject(body)) return values;
  for (const [key] of sentFields(body)) {
    if (Object.keys(values).length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) break;
    const name = lastName(key);
    if (!Object.hasOwn(current, key) || BOOKKEEPING_KEY.test(name) || secretFieldName(name))
      continue;
    const value = current[key] === undefined ? null : current[key];
    if (jsonBytes(value) <= TOOL_REVIEW_BEFORE_VALUE_LIMIT) values[key] = value;
  }
  return values;
}

function scalarText(value: unknown, key: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const coded = Object.hasOwn(CODED_VALUES, key) ? CODED_VALUES[key] : undefined;
    return coded && Object.hasOwn(coded, value) ? coded[value]! : value;
  }
  if (typeof value === "boolean")
    return key === "memoryEnabled" ? (value ? "On" : "Off") : value ? "Yes" : "No";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return null;
}

/** One item of a list, or a small object, on one line. */
function itemText(value: unknown, key = ""): string {
  const scalar = scalarText(value, key);
  if (scalar !== null) return scalar;
  if (Array.isArray(value)) return value.map((entry) => itemText(entry)).join(", ");
  if (!plainObject(value)) return "";
  // A Can use rule reads as what it covers and the choice; a rule without
  // a tool covers every tool, as the API saves it.
  if (
    typeof value.connector === "string" &&
    (value.tool === undefined || typeof value.tool === "string") &&
    typeof value.permission === "string"
  ) {
    const tool = value.tool === undefined || value.tool === "*" ? "every tool" : value.tool;
    const connector = value.connector === "*" ? "Every connection" : value.connector;
    return `${connector} · ${tool}: ${scalarText(value.permission, "permission")}`;
  }
  // An emoji picture reads as its emoji.
  if (value.kind === "emoji" && typeof value.emoji === "string") return value.emoji;
  const named = typeof value.name === "string" ? value.name : undefined;
  if (named !== undefined && Object.keys(value).length === 1) return named;
  return Object.entries(value)
    .filter(([name, entry]) => entry !== null && entry !== undefined && !secretFieldName(name))
    .map(([name, entry]) => `${label(name)}: ${itemText(entry, name)}`)
    .join(", ");
}

function changeText(value: unknown, key: string): { text: string | null; list: boolean } {
  // An emptied text is no value, like one never set.
  if (value === null || value === undefined || value === "") return { text: null, list: false };
  // A schedule reads as when it runs ("Mondays at 08:00 (Europe/Oslo)").
  const schedule = key === "schedule" ? scheduleSummary(value) : undefined;
  if (schedule) return { text: schedule, list: false };
  if (Array.isArray(value))
    return {
      text: value.length === 0 ? null : value.map((entry) => itemText(entry)).join("\n"),
      list: true,
    };
  if (plainObject(value) && !(value.kind === "emoji" && typeof value.emoji === "string"))
    return {
      text:
        Object.entries(value)
          .filter(
            ([name, entry]) => entry !== null && entry !== undefined && !secretFieldName(name),
          )
          .map(([name, entry]) => `${label(name)}: ${itemText(entry, name)}`)
          .join("\n") || null,
      list: true,
    };
  return { text: itemText(value, key), list: false };
}

const label = (key: string) =>
  Object.hasOwn(CHANGE_LABELS, key) ? CHANGE_LABELS[key]! : toolReviewFieldLabel(lastName(key));

/** The label a change row under `key` reads with. */
export const toolReviewChangeLabel = (key: string): string => label(key);

const clipText = (text: string | null) =>
  text === null || text.length <= TOOL_REVIEW_CHANGE_TEXT_LIMIT
    ? text
    : `${text.slice(0, TOOL_REVIEW_CHANGE_TEXT_LIMIT - 1)}…`;

/**
 * Each field `body` sets whose value differs from `before`, in the order the
 * call sets them. Fields the server didn't read are left out: there is
 * nothing to compare them with; `toolReviewOtherFields` names them. Each
 * field once, at most `TOOL_REVIEW_BEFORE_FIELDS_MAX`, each side clipped.
 */
export function toolReviewChanges(
  body: unknown,
  before: ToolReviewBefore | undefined,
  after?: ToolReviewAfter | undefined,
): ToolReviewChange[] {
  if (!before || !plainObject(body) || !plainObject(before.values)) return [];
  const result = after && plainObject(after.values) ? after.values : {};
  const replaced = new Set(after?.replaces ?? []);
  const changes: ToolReviewChange[] = [];
  const seen = new Set<string>();
  // What the call sets, then what it results in where that's computed apart.
  const fields: Array<[string, unknown]> = [
    ...sentFields(body).filter(([key]) => !replaced.has(key)),
    ...Object.entries(result).filter(([key]) => !key.includes(".") && !Object.hasOwn(body, key)),
  ];
  for (const [key, sent] of fields) {
    if (changes.length >= TOOL_REVIEW_BEFORE_FIELDS_MAX) break;
    const name = lastName(key);
    if (
      seen.has(key) ||
      !Object.hasOwn(before.values, key) ||
      secretFieldName(name) ||
      BOOKKEEPING_KEY.test(name)
    )
      continue;
    seen.add(key);
    const now = changeText(before.values[key], name);
    const next = changeText(Object.hasOwn(result, key) ? result[key] : sent, name);
    if (now.text === next.text) continue;
    // Shown with any secret in the text hidden; a change only there reads as one.
    const shownNow = now.text === null ? null : withoutTextSecrets(now.text);
    const shownNext = next.text === null ? null : withoutTextSecrets(next.text);
    if (shownNow === shownNext) {
      changes.push({
        key,
        label: label(key),
        format: "value",
        before: TOOL_REVIEW_HIDDEN,
        after: TOOL_REVIEW_CHANGED,
      });
      continue;
    }
    const long = [now.text, next.text].some(
      (text) => text !== null && (text.includes("\n") || text.length > SHORT_VALUE_LIMIT),
    );
    changes.push({
      key,
      label: label(key),
      format: now.list || next.list ? "list" : long ? "text" : "value",
      before: clipText(shownNow),
      after: clipText(shownNext),
    });
  }
  return changes;
}

/**
 * The fields `body` sets that can't be compared, because the server didn't
 * read their current value (all of them when `before` is undefined), by
 * label, so an approval never hides part of what it does. A field holding a
 * secret is named, never shown. One level down for an object the server read
 * part of ("agentConfigPatch.model").
 */
export function toolReviewOtherFields(
  body: unknown,
  before: ToolReviewBefore | undefined,
  after?: ToolReviewAfter | undefined,
): string[] {
  if (!plainObject(body)) return [];
  const read = before && plainObject(before.values) ? before.values : {};
  const shownApart = new Set(after?.replaces ?? []);
  const merged = new Set(after?.merges ?? []);
  const labels: string[] = [];
  const add = (key: string, replaced = false) => {
    const text = clip(replaced ? `${label(key)} (replaced)` : label(key), 64);
    if (!labels.includes(text) && labels.length < TOOL_REVIEW_OTHER_FIELDS_MAX) labels.push(text);
  };
  for (const [key, value] of Object.entries(body)) {
    if (key.includes(".") || REQUEST_GUARD_KEY.test(key) || value === undefined) continue;
    if (Object.hasOwn(read, key) || shownApart.has(key)) continue;
    const nested = plainObject(value) && !secretFieldName(key) ? Object.keys(value) : [];
    const readInside = nested.some((name) => Object.hasOwn(read, `${key}.${name}`));
    if (!readInside) {
      add(key);
      continue;
    }
    // A whole object sent in place of a patch replaces it: what it leaves
    // out is cleared, and nothing compares that.
    if (!key.endsWith("Patch") && !merged.has(key)) add(key, true);
    for (const name of nested)
      if (
        !name.includes(".") &&
        !REQUEST_GUARD_KEY.test(name) &&
        !Object.hasOwn(read, `${key}.${name}`)
      )
        add(`${key}.${name}`);
  }
  return labels;
}

/**
 * Field labels as one line of at most `limit` characters: as many as fit,
 * then how many more ("Vault policy, Pinned accounts and 3 more").
 */
export function toolReviewFieldList(labels: readonly string[], limit = 256): string {
  const all = labels.join(", ");
  if (all.length <= limit) return all;
  for (let shown = labels.length - 1; shown > 0; shown -= 1) {
    const text = `${labels.slice(0, shown).join(", ")} and ${labels.length - shown} more`;
    if (text.length <= limit) return text;
  }
  return `${labels.length} fields`;
}

const plural = (count: number, one: string, many: string) =>
  `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

function clip(text: string, limit: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  let cut = "";
  for (const point of line) {
    if (cut.length + point.length > limit - 1) break;
    cut += point;
  }
  return `${cut.trimEnd()}…`;
}

/**
 * One short line saying how a field changes: "+6 −2 lines" for text,
 * "+1 item" for a list, "Off → On" for a short value.
 */
export function toolReviewChangeSummary(change: ToolReviewChange): string {
  if (change.format === "value")
    return `${clip(change.before ?? "None", 110)} → ${clip(change.after ?? "None", 110)}`;
  const { added, removed } = diffStats(diffLines(change.before ?? "", change.after ?? ""));
  const [one, many] = change.format === "list" ? ["item", "items"] : ["line", "lines"];
  const parts = [
    ...(added > 0 ? [`+${plural(added, one, many)}`] : []),
    ...(removed > 0 ? [`−${plural(removed, one, many)}`] : []),
  ];
  if (parts.length === 0) return "Changed";
  // "+6 −2 lines", "+1 −1 lines": the unit once, after the last count, and
  // plural, since it counts both.
  return parts.length === 2
    ? `+${added.toLocaleString("en-US")} −${removed.toLocaleString("en-US")} ${many}`
    : parts[0]!;
}

/** A short value's card line saved with the approval, before anyone's access is known. */
export const TOOL_REVIEW_CHANGED = "Changed";
/** What a value whose change is only in a secret part of it reads as before. */
export const TOOL_REVIEW_HIDDEN = "Hidden";

/** At most this many added, and as many removed, addresses are named on a card. */
const NAMED_ADDRESSES_MAX = 10;
// Characters nobody sees, or that turn text around, could disguise an address.
const ONE_ADDRESS =
  /^[^\s\p{C}\p{Default_Ignorable_Code_Point}\u2800@,<>…]{1,128}@[^\s\p{C}\p{Default_Ignorable_Code_Point}\u2800@,<>…]{1,255}$/u;

/**
 * Whom a list of addresses gains and loses, one per line so each reads on its
 * own wherever the text is split ("Added ann@x.com"). Undefined when the
 * change isn't only about addresses, or is too long to read whole. For the
 * viewer who may see the change; it never belongs in a saved line.
 */
export function toolReviewAddressChange(change: ToolReviewChange): string | undefined {
  if (change.format !== "list") return undefined;
  // Cut text ends inside its last address.
  if (change.before?.endsWith("…") || change.after?.endsWith("…")) return undefined;
  // Two different masked addresses can read the same.
  if (`${change.before}\n${change.after}`.includes("[Protected value]")) return undefined;
  const entries = (text: string | null) => new Set(text ? text.split("\n") : []);
  const before = entries(change.before);
  const after = entries(change.after);
  const added = [...after].filter((entry) => !before.has(entry));
  const removed = [...before].filter((entry) => !after.has(entry));
  if (added.length + removed.length === 0) return undefined;
  if (![...added, ...removed].every((entry) => ONE_ADDRESS.test(entry))) return undefined;
  const lines = (verb: string, all: string[]) => {
    // Never "1 more" where that one would fit.
    const shown = all.length > NAMED_ADDRESSES_MAX + 1 ? all.slice(0, NAMED_ADDRESSES_MAX) : all;
    return [
      ...shown.map((entry) => `${verb} ${entry}`),
      ...(shown.length < all.length
        ? [`${verb} ${(all.length - shown.length).toLocaleString("en-US")} more`]
        : []),
    ];
  };
  return [...lines("Added", added), ...lines("Removed", removed)].join("\n");
}

/**
 * The card's lines for the changes: at most `limit`, the rest counted.
 * `values: false` keeps short values out ("Changed"), for lines saved where
 * every reader of the chat sees them; the review fills them in for a viewer
 * who may see the record.
 */
export function toolReviewChangeFacts(
  changes: readonly ToolReviewChange[],
  limit = 6,
  options: { values?: boolean } = {},
): Array<{ label: string; value: string }> {
  const shown = changes.length > limit ? changes.slice(0, limit - 1) : changes;
  const facts = shown.map((change) => ({
    label: clip(change.label, 64),
    value:
      options.values === false && change.format === "value"
        ? TOOL_REVIEW_CHANGED
        : toolReviewChangeSummary(change),
  }));
  if (shown.length < changes.length)
    facts.push({
      label: "More",
      value: `${plural(changes.length - shown.length, "more change", "more changes")} in Details`,
    });
  return facts;
}

/**
 * Whether the record moved on from the version the call expects: when the
 * approval was prepared (`before.revision`) or now (`liveRevision`). Allowing
 * it then fails its version check, and the diff may not match what it
 * replaces. Unknown when the call names no version.
 */
export function toolReviewChangedSinceRequested(
  body: unknown,
  before: ToolReviewBefore | undefined,
  liveRevision?: string | undefined,
): boolean {
  if (!plainObject(body) || !before?.revision) return false;
  const expected = EXPECTED_VERSION_KEYS.map((key) => body[key]).find(
    (value) => value !== undefined && value !== null,
  );
  if (typeof expected !== "number" && typeof expected !== "string") return false;
  const want = String(expected);
  return want !== before.revision || (liveRevision !== undefined && liveRevision !== want);
}
