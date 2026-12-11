import type { ToolReviewCurrentValueRead } from "@opengeni/contracts/tool-review-current-values";

/**
 * Paired reads of well-known connectors and of the Gmail bridge: how their
 * update tools' approvals read the current values. Service-specific, so
 * kept in the runtime; the declaration format and how a read's result
 * becomes current values are public (@opengeni/contracts).
 */

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Items of a list, as text, by their name (a label's name, a guest's email). */
export function listNames(value: unknown, name = "name"): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) =>
    typeof entry === "string"
      ? [entry]
      : plainObject(entry) && typeof entry[name] === "string"
        ? [entry[name] as string]
        : [],
  );
}

export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : undefined;

/** A list after adding and removing entries, compared without case. */
export function withAddedAndRemoved(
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Linear's workflow state types, which save_issue also takes for `state`. */
const LINEAR_STATE_TYPES = new Set([
  "triage",
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);

/**
 * The sent fields that name a value another way than get_issue reads it (an
 * id, "me", an email, a state type): compared with the name, each would
 * show a change that isn't, so their current value isn't shown.
 */
function linearAliases(sent: Record<string, unknown>): string[] {
  const aliased = (value: unknown, person = false) =>
    typeof value === "string" &&
    (UUID.test(value.trim()) ||
      (person && (value.trim().toLowerCase() === "me" || value.includes("@"))));
  const omit: string[] = [];
  if (aliased(sent.assignee, true)) omit.push("assignee");
  if (aliased(sent.delegate, true)) omit.push("delegate");
  if (
    aliased(sent.state) ||
    (typeof sent.state === "string" && LINEAR_STATE_TYPES.has(sent.state.trim().toLowerCase()))
  )
    omit.push("state");
  for (const key of ["project", "team", "milestone", "cycle"])
    if (aliased(sent[key])) omit.push(key);
  if (Array.isArray(sent.labels) && sent.labels.some((label) => aliased(label)))
    omit.push("labels");
  return omit;
}

/** Linear's save_issue, read with get_issue; only an update (with `id`) reads. */
export const LINEAR_SAVE_ISSUE_READ: ToolReviewCurrentValueRead = {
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
    const omit = linearAliases(sent);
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
      const add = stringList(sent.addLabels);
      const remove = stringList(sent.removeLabels);
      const byName = [...(add ?? []), ...(remove ?? [])].every((label) => !UUID.test(label));
      if (
        byName &&
        (sent.addLabels === undefined || add) &&
        (sent.removeLabels === undefined || remove)
      ) {
        const current = listNames(record.labels);
        before.labels = current;
        after.labels = withAddedAndRemoved(current, add, remove);
        replaces.push("addLabels", "removeLabels");
      }
    }
    return Object.keys(before).length > 0 || omit.length > 0
      ? { before, after, replaces, omit }
      : undefined;
  },
};

/** An address as Gmail compares it: `"Ann" <a@x.com>` and `a@x.com` alike. */
function addresses(value: unknown): string[] | undefined {
  const entries =
    typeof value === "string" ? [value] : Array.isArray(value) ? value : value == null ? [] : null;
  if (!entries) return undefined;
  const found: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") return undefined;
    // A display name may hold a comma; the address is what's in <…>.
    const bracketed = /<([^<>]+)>\s*$/.exec(entry.trim());
    const parts = bracketed ? [bracketed[1]!] : entry.split(",");
    for (const part of parts) {
      const address = part.trim().toLowerCase();
      if (address) found.push(address);
    }
  }
  return found;
}

const bodyText = (value: unknown) =>
  typeof value === "string" ? value.replace(/\r\n?/g, "\n").replace(/\n+$/, "") : null;
/** A body larger than this, as saved, isn't compared line by line (an approval saves at most 64 KB a value). */
const BODY_COMPARED_MAX_BYTES = 60_000;
/** What a body too long to compare reads as when the update removes it. */
export const GMAIL_BODY_NOT_SHOWN = "Long text, not shown";

/** A header's value from get_draft's headers. */
function header(record: Record<string, unknown>, name: string): string | undefined {
  if (!Array.isArray(record.headers)) return undefined;
  const found = record.headers.find(
    (entry) =>
      plainObject(entry) &&
      typeof entry.name === "string" &&
      entry.name.toLowerCase() === name.toLowerCase(),
  );
  return plainObject(found) && typeof found.value === "string" ? found.value : undefined;
}

/** The fields update_draft writes; each is compared by the derive below or not at all. */
const GMAIL_DRAFT_FIELDS = [
  "to",
  "cc",
  "bcc",
  "subject",
  "body",
  "htmlBody",
  "attachments",
  "from",
  "replyTo",
];

/**
 * Gmail's update_draft, read with get_draft: it writes the whole draft, so
 * what it leaves out is removed (recipients, attachments, a reply-to, the
 * formatted version). Recipients compare by address. A body get_draft cut
 * short, or too long, isn't compared, but its removal still shows; the
 * sender is compared only when the call sets one, since Gmail fills in the
 * account's own.
 */
export const GMAIL_UPDATE_DRAFT_READ: ToolReviewCurrentValueRead = {
  tool: "get_draft",
  arguments: {
    draftId: { from: "draftId" },
    messageFormat: { value: "FULL_CONTENT" },
  },
  revision: "contentSha256",
  derive: (record, sent) => {
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    const compare = (key: string, now: unknown, next: unknown) => {
      before[key] = now;
      after[key] = next;
    };
    for (const [key, field] of [
      ["to", "toRecipients"],
      ["cc", "ccRecipients"],
      ["bcc", "bccRecipients"],
    ] as const) {
      const now = addresses(record[field]);
      const next = addresses(sent[key]);
      if (now && next && (now.length > 0 || next.length > 0)) compare(key, now, next);
    }
    const subject = typeof record.subject === "string" ? record.subject : null;
    const nextSubject = typeof sent.subject === "string" ? sent.subject : null;
    if (subject || nextSubject) compare("subject", subject, nextSubject);
    const cut = record.contentTruncated === true;
    const body = bodyText(record.plaintextBody);
    const nextBody = bodyText(sent.body);
    const comparable = (text: string | null) =>
      text === null ||
      new TextEncoder().encode(JSON.stringify(text)).length <= BODY_COMPARED_MAX_BYTES;
    if (!cut && comparable(body) && comparable(nextBody)) {
      if (body || nextBody) compare("body", body, nextBody);
    } else if (!nextBody && (cut || body)) {
      // Sent without a body, it removes one too long to show: said, not hidden.
      compare("body", GMAIL_BODY_NOT_SHOWN, null);
    }
    const html = typeof record.htmlBody === "string" && record.htmlBody.trim() !== "";
    if (sent.htmlBody !== undefined) {
      if (!cut) compare("htmlBody", record.htmlBody ?? null, sent.htmlBody);
    } else if (html) compare("format", "Formatted", "Plain text");
    const files = listNames(record.attachments, "filename");
    const nextFiles = Array.isArray(sent.attachments)
      ? sent.attachments.map((entry) =>
          plainObject(entry) && typeof entry.filename === "string" && entry.filename
            ? entry.filename
            : "Attachment",
        )
      : [];
    if (files.length > 0 || nextFiles.length > 0) compare("attachments", files, nextFiles);
    const replyTo = addresses(header(record, "Reply-To"));
    const nextReplyTo = addresses(sent.replyTo);
    if (replyTo && nextReplyTo && (replyTo.length > 0 || nextReplyTo.length > 0))
      compare("replyTo", replyTo, nextReplyTo);
    if (sent.from !== undefined) {
      const from = addresses(record.sender);
      const nextFrom = addresses(sent.from);
      if (from && nextFrom) compare("from", from.join(", ") || null, nextFrom.join(", ") || null);
    }
    return {
      before,
      after,
      replaces: GMAIL_DRAFT_FIELDS.filter((key) => Object.hasOwn(before, key)),
      // Nothing else is compared as get_draft reads it.
      omit: GMAIL_DRAFT_FIELDS,
    };
  },
};

/**
 * Paired reads of connectors whose servers don't declare them, by the
 * provider domain of the connection and the update tool's name.
 */
const KNOWN_READS: Readonly<Record<string, Readonly<Record<string, ToolReviewCurrentValueRead>>>> =
  {
    "linear.app": { save_issue: LINEAR_SAVE_ISSUE_READ },
  };

/** A well-known connector's paired read for this tool, if one is declared. */
export function knownToolReviewCurrentValueRead(
  providerDomain: string | undefined,
  toolName: string,
): ToolReviewCurrentValueRead | undefined {
  if (!providerDomain) return undefined;
  const domain = providerDomain.toLowerCase().replace(/^www\./, "");
  const reads = Object.hasOwn(KNOWN_READS, domain) ? KNOWN_READS[domain] : undefined;
  return reads && Object.hasOwn(reads, toolName) ? reads[toolName] : undefined;
}
