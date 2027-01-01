import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import type {
  ToolActionReview,
  ToolReviewContext,
  ToolReviewDetailsPage,
  ToolReviewTime,
} from "./tool-action-review";
import { reviewInstant, reviewTime, reviewTimeZone } from "./tool-review-times";

const protectedName =
  /password|passwd|passphrase|secret|credential|authorization|cookie|(^|[_-])token($|[_-])|api[_-]?key|accessToken|refreshToken|privateKey/i;
const protectedReviewField = (key: string, fields: readonly string[] = []) =>
  protectedName.test(key) || fields.includes(key) || fields.includes("*");

const SECRET_LAST_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "secrets",
  "credential",
  "credentials",
  "cookie",
  "cookies",
  "token",
  "otp",
  "totp",
  "dsn",
  "authorization",
]);
// "code" alone is a sign-in code; "errorCode" or "countryCode" are not.
const SECRET_CODE_KINDS = new Set([
  "user",
  "auth",
  "authorization",
  "oauth",
  "verification",
  "setup",
  "recovery",
  "device",
  "otp",
]);
const SECRET_KEY_KINDS = new Set([
  "api",
  "private",
  "access",
  "secret",
  "signing",
  "encryption",
  "master",
  "license",
]);
// Flags and checks about a secret ("hasWebhookSecret", "expectedCredential…")
// say whether one exists, never what it is.
const SECRET_FLAG_FIRST_WORDS = new Set(["has", "is", "awaiting", "can", "needs", "expected"]);
// Facts about a secret ("credentialVersion", "secretName", "apiKeyPrefix")
// describe it without being it.
const SECRET_METADATA_LAST_WORDS = new Set([
  "version",
  "versions",
  "id",
  "ids",
  "count",
  "at",
  "name",
  "names",
  "label",
  "kind",
  "type",
  "status",
  "mode",
  "source",
  "ref",
  "refs",
  "reference",
  "references",
  "configured",
  "present",
  "set",
  "enabled",
  "required",
  "length",
  "prefix",
  "hint",
  "fingerprint",
  "scope",
  "scopes",
  "provider",
  "expiry",
  "expires",
  "suffix",
  "url",
  "uri",
  "epoch",
]);

function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\s-]+/g, " ")
    .toLowerCase()
    .split(" ")
    .filter(Boolean);
}

/**
 * Whether a field with this name carries a key, password, token, code or
 * other secret, judged by its last word: "apiKey", "clientSecret", "code",
 * "userCode" and "masterPassword" do; "credentialVersion", "credentialId",
 * "errorCode", "hasWebhookSecret" and "nextPageToken" don't. The app-action catalog
 * generator marks actions by it and an app action's card hides by it.
 */
export function secretFieldName(name: string): boolean {
  const words = nameWords(name);
  const last = words.at(-1);
  const before = words.at(-2);
  if (!last || SECRET_FLAG_FIRST_WORDS.has(words[0]!)) return false;
  if (last === "token" && before === "page") return false;
  if (SECRET_LAST_WORDS.has(last)) return true;
  if (last === "code") return before === undefined || SECRET_CODE_KINDS.has(before);
  if (last === "key" && before !== undefined && SECRET_KEY_KINDS.has(before)) return true;
  // A secret word earlier in the name ("secretValue", "privateKeyPem",
  // "passwordHash"), unless the name only describes the secret.
  return protectedName.test(name) && !SECRET_METADATA_LAST_WORDS.has(last);
}

// Hosts whose webhook URLs carry their secret in the path
// ("https://hooks.slack.com/services/T…/B…/<secret>"), including ones whose
// secret is too short to look random.
const SECRET_PATH_HOSTS =
  /^(hooks\.slack\.com|(\w+\.)?discord(app)?\.com|[\w-]+\.webhook\.office\.com|outlook\.office\.com|chat\.googleapis\.com|hooks\.zapier\.com)$/i;
// A scheme of at most 32 characters, so a long run of letters is scanned once, not once per letter.
const URL_IN_TEXT = /[a-z][a-z0-9+.-]{0,31}:\/\/[^\s"'<>]+/gi;
// "Server=db;User Id=app;Password=…" and similar key=value connection strings.
const CONNECTION_STRING_SECRET =
  /((?:^|;)\s*(?:password|pwd|user ?password|account ?key|shared ?access ?key|shared ?access ?signature|access ?key|secret|token|sig)\s*=)[^;]*/gi;
const AUTHORIZATION_VALUE = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g;
// Bare tokens with a well-known shape: OpenAI/Anthropic and Stripe keys,
// GitHub tokens, Slack tokens, AWS access key IDs and JWTs.
const KEY_SHAPES =
  "sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}";
const KEY_TOKENS = new RegExp(`\\b(?:${KEY_SHAPES})`, "g");
// What starts like a JWT is matched even without its other two parts, so a
// long run of such starts is read once, not once per start.
const TOKEN_SHAPES = new RegExp(
  `\\b(?:${KEY_SHAPES}|(eyJ[A-Za-z0-9_-]{10,})(\\.[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,})?)`,
  "g",
);

/**
 * Whether one URL path segment looks like a random secret rather than a
 * readable name: a long run of letters and digits mixed, or a long opaque
 * token. Slugs ("getting-started") and dates stay readable.
 */
function secretLookingPathSegment(segment: string): boolean {
  if (/^[A-Za-z0-9_-]{32,}$/.test(segment)) return true;
  return segment
    .split(/[-_.~]/)
    .some((chunk) => chunk.length >= 12 && /\d/.test(chunk) && /[A-Za-z]/.test(chunk));
}

/**
 * One URL with its sign-in parts and query removed, and its path too for
 * webhook hosts that keep the secret there:
 * "postgres://app:pw@db:5432/x" → "postgres://db:5432/x",
 * "https://hooks.example.com/in?token=…" → "https://hooks.example.com/in",
 * "https://hooks.slack.com/services/…" → "https://hooks.slack.com/…",
 * and any random-looking path segment hidden:
 * "https://example.com/hooks/a1b2c3d4e5f6g7h8" → "https://example.com/hooks/…".
 */
function withoutUrlSecret(url: string): string {
  const scheme = url.slice(0, url.indexOf("://") + 3);
  const rest = url.slice(scheme.length).split(/[?#]/, 1)[0]!;
  // The last "@" ends the sign-in part even when an unencoded password holds
  // a "/"; a path with an "@" in it only loses its start.
  const address = rest.slice(rest.lastIndexOf("@") + 1);
  const host = address.split("/", 1)[0]!;
  const hostname = host.replace(/:\d+$/, "");
  if (SECRET_PATH_HOSTS.test(hostname) && address.length > host.length + 1) {
    return `${scheme}${host}/…`;
  }
  const path = address
    .slice(host.length)
    .split("/")
    .map((segment) => (secretLookingPathSegment(segment) ? "…" : segment))
    .join("/");
  return `${scheme}${host}${path}`;
}

/**
 * Text with the secrets it may carry removed: the sign-in parts, query and
 * webhook paths of every URL in it, password-like parts of a connection
 * string, bearer or basic credentials, and bare tokens of a well-known shape.
 */
export function withoutTextSecrets(text: string): string {
  return text
    .replace(URL_IN_TEXT, withoutUrlSecret)
    .replace(CONNECTION_STRING_SECRET, "$1[Protected value]")
    .replace(AUTHORIZATION_VALUE, "$1 [Protected value]")
    .replace(TOKEN_SHAPES, (token: string, start?: string, rest?: string) =>
      // Only the start of a JWT is no token, but may hold one.
      start !== undefined && rest === undefined
        ? token.replace(KEY_TOKENS, "[Protected value]")
        : "[Protected value]",
    );
}
const bound = (value: string, limit: number) =>
  value.length > limit ? `${value.slice(0, limit)}…` : value;
/** Cut between words, unless the last one would take much of what is shown. */
function boundWords(value: string, limit: number): string {
  if (value.length <= limit) return value;
  const shown = value.slice(0, limit + 1);
  const end = shown.search(/\s\S*$/u);
  const cut = end > limit / 2 ? shown.slice(0, end) : shown.slice(0, limit);
  // Never half an emoji.
  return `${cut.replace(/[\ud800-\udbff]$/u, "").trimEnd()}…`;
}
export function toolReviewFieldLabel(key: string): string {
  const label = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\bids?\b/gi, (word) => (word.length === 3 ? "IDs" : "ID"))
    .replace(
      /\b(api|url|uri|http|https|ip|sql|json|html)(s?)\b/gi,
      (_word, name: string, plural: string) => `${name.toUpperCase()}${plural}`,
    )
    // Sentence case, keeping acronyms: "Working Directory" → "Working directory".
    .replace(
      /(?<=\S\s+)([A-Z])([a-z]+)\b/g,
      (_word, first: string, rest: string) => `${first.toLowerCase()}${rest}`,
    )
    .trim();
  return label.charAt(0).toUpperCase() + label.slice(1);
}
export function decodeReviewArguments(value: unknown): Record<string, unknown> | null {
  // Historical SDK entries sometimes wrapped arguments in JSON. Decode only once.
  let decoded = value;
  if (typeof decoded === "string") {
    try {
      decoded = JSON.parse(decoded);
    } catch {
      return null;
    }
  }
  return decoded && typeof decoded === "object" && !Array.isArray(decoded)
    ? (decoded as Record<string, unknown>)
    : null;
}
export function safeReviewValue(
  value: unknown,
  key = "",
  protectedFields: readonly string[] = [],
  depth = 0,
): unknown {
  if (protectedReviewField(key, protectedFields)) return "[Protected value]";
  if (depth > 20) return "[Nested value; open this field for details]";
  if (Array.isArray(value))
    return value.map((entry) => safeReviewValue(entry, "", protectedFields, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [
        name,
        safeReviewValue(entry, name, protectedFields, depth + 1),
      ]),
    );
  return value;
}
function valueText(value: unknown): string {
  return typeof value === "string"
    ? value
    : value === null
      ? "None"
      : typeof value === "boolean"
        ? value
          ? "Yes"
          : "No"
        : (JSON.stringify(value) ?? "Unavailable");
}
const pointer = (name: string) => `/${name.replaceAll("~", "~0").replaceAll("/", "~1")}`;
// Long arbitrary property names remain readable without placing them in every
// preview or URL. An indexed segment opens their saved name and value together.
const fieldPointer = (key: string, index: number, parent = "") =>
  pointer(key).length > 256 || parent.length + pointer(key).length > 1024
    ? `/~2${index}`
    : pointer(key);

/** "idempotencyKey", "idempotency_key", "Idempotency-Key", "X-Idempotency-Key". */
const IDEMPOTENCY_KEY = /^x?idempotencykey$/i;

/**
 * Paths of a call's idempotency keys, at the top or inside its own objects (an
 * API request's `header`). Such a key only keeps a repeated call from running
 * twice: it says nothing about what a person approves. A value that reads as
 * more than a key (a sentence, a long text) isn't taken for one.
 */
export function toolReviewIdempotencyKeys(argumentsValue: unknown): string[] {
  const found = (value: unknown, parent: string, depth: number): string[] =>
    plainObject(value)
      ? Object.entries(value).flatMap(([key, entry], index) => {
          const path = `${parent}${fieldPointer(key, index, parent)}`;
          return IDEMPOTENCY_KEY.test(key.replace(/[-_\s]/g, ""))
            ? (typeof entry === "string" && /^\S{0,256}$/.test(entry)) || typeof entry === "number"
              ? [path]
              : []
            : depth < 2
              ? found(entry, path, depth + 1)
              : [];
        })
      : [];
  return found(decodeReviewArguments(argumentsValue), "", 0);
}

/** At most this many plain values of a nested argument object show on the card. */
const INLINE_OBJECT_LEAVES = 4;

/** The argument name a field stands for, so a host can name it; long names stay unnamed. */
const reviewFieldKey = (key: string): { key?: string } =>
  key.length > 0 && key.length <= 256 ? { key } : {};

export function toolReviewFields(
  argumentsValue: unknown,
  context?: ToolReviewContext,
  toolName?: string,
  /** How many rows a review keeps; a check of the whole call reads them all. */
  rowLimit = 16,
): { fields: ToolActionReview["fields"]; moreFields: number } {
  // An app action's card lists what it changes, as the server found it, and
  // says what it does in one plain line (its consequence); its raw arguments
  // (action id, path, body) stay in Details.
  // Any other call whose review states its target facts (the repository an
  // attach adds, the channel a bot message goes to) lists those facts the
  // same way, so the app card and Slack show what the approval does.
  if (toolName === APP_ACTION_REVIEW_TOOL || (context?.targetFacts?.length ?? 0) > 0)
    return {
      fields: [
        ...(context?.targetFacts ?? []).map((fact, index) => ({
          path: `/$target/${index}`,
          label: fact.label,
          preview: bound(fact.value, 240),
          truncated: false,
        })),
        ...(toolName === APP_ACTION_REVIEW_TOOL ? firstMessageField(argumentsValue) : []),
      ],
      moreFields: 0,
    };
  const affected = affectedReviewFields(context?.affected);
  if (affected.length > 0) {
    const rest = toolReviewFields(
      argumentsValue,
      { ...context!, affected: undefined },
      toolName,
      rowLimit,
    );
    // An event's card says which event it is before whom it reaches.
    const event = rest.fields.filter((field) => field.path.startsWith("/$event/"));
    const others = rest.fields.filter((field) => !event.includes(field));
    const fields = [...event, ...affected, ...others];
    return {
      fields: fields.slice(0, rowLimit),
      moreFields: rest.moreFields + Math.max(0, fields.length - rowLimit),
    };
  }
  const args = decodeReviewArguments(argumentsValue);
  if (!args) return { fields: [], moreFields: 0 };
  const entries = Object.entries(args);
  if (context?.email) {
    const email = emailReviewFields(context.email);
    // A call that names its request path carries the message as an object in
    // `body`; its text and attachments show as rows of their own.
    const { body, ...outsideBody } = args;
    const parts = (
      plainObject(body) && typeof args.path === "string" ? [{ body }, outsideBody] : [args]
    ).map((part) => toolReviewFields(part, { ...context, email: undefined }, undefined, rowLimit));
    const original = {
      fields: parts.flatMap((part) => part.fields),
      moreFields: parts.reduce((total, part) => total + part.moreFields, 0),
    };
    const fields = [
      ...email,
      ...original.fields.filter(
        (field) =>
          // A `body` that is an object also holds the call's own message.
          (field.path === "/body" && plainObject(body)) ||
          (!EMAIL_ARGUMENT_PATHS.has(field.path) &&
            // A review saved before the prepared email named it still shows the call's own.
            (!["/replyTo", "/body/message/replyTo"].includes(field.path) ||
              !context.email?.replyTo?.trim())),
      ),
    ];
    return {
      fields: fields.slice(0, rowLimit),
      moreFields: original.moreFields + Math.max(0, fields.length - rowLimit),
    };
  }
  // The label a call changes or deletes, by its name instead of its id.
  const labelled = typeof args.labelId === "string" ? labelName(context, args.labelId) : undefined;
  if (labelled !== undefined) {
    const original = toolReviewFields(
      args,
      { ...context!, labelNames: undefined },
      toolName,
      rowLimit,
    );
    return {
      ...original,
      fields: original.fields.map((field) =>
        field.path === "/labelId" ? { ...field, label: "Label", preview: labelled } : field,
      ),
    };
  }
  if (context?.event) {
    const event = eventReviewFields(context.event, args, toolName);
    const original = toolReviewFields(args, { ...context, event: undefined }, undefined, rowLimit);
    // A time the calendar would refuse has no plain reading: it shows as sent.
    const unread = toolName === "update_event" && context.event.movesTo === undefined;
    const fields = [
      ...event,
      ...original.fields
        .filter(
          (field) =>
            (!EVENT_ARGUMENT_PATHS.has(field.path) ||
              (unread && ["/start", "/end"].includes(field.path) && field.preview !== "")) &&
            !(field.path === "/calendarId" && field.preview === "primary"),
        )
        .map((field) => (field.path === "/calendarId" ? { ...field, label: "Calendar" } : field)),
    ];
    return {
      fields: fields.slice(0, rowLimit),
      moreFields: original.moreFields + Math.max(0, fields.length - rowLimit),
    };
  }
  const api = apiEnvelopeReviewFields(args, context, rowLimit);
  if (api) return api;
  const labelFor = (key: string) =>
    (context?.fieldLabels && Object.hasOwn(context.fieldLabels, key)
      ? context.fieldLabels[key]
      : undefined) ?? toolReviewFieldLabel(key);
  // A small object of plain values (an update's `record`, a `changes` map)
  // shows each value on the card, so a person sees what they approve
  // without opening Details; anything larger stays one counted row.
  const rows: { key: string; value: unknown; path: string; label: string; nested?: true }[] = [];
  // An argument naming the record that the title already names ("Update
  // ENG-123 in Linear") would only repeat it; Details still shows it.
  // Only the title the runtime words from that argument counts, never one a
  // server words itself.
  const title = context?.title;
  const namedInTitle = (key: string, value: unknown) => {
    if (title === undefined || typeof value !== "string" || value.length > 128) return false;
    if (!(context?.after?.replaces ?? []).includes(key)) return false;
    const named = /\s/.test(value) ? `“${value}”` : value;
    return title === `Update ${named}` || title.startsWith(`Update ${named} in `);
  };
  const detailsOnly = new Set(context?.detailsOnly);
  entries.forEach(([key, value], index) => {
    const path = fieldPointer(key, index);
    if (detailsOnly.has(path) || namedInTitle(key, value)) return;
    const label = labelFor(key);
    const leaves = plainObject(value) ? Object.entries(value) : [];
    if (
      !protectedReviewField(key, context?.protectedFields) &&
      leaves.length > 0 &&
      leaves.length <= INLINE_OBJECT_LEAVES &&
      leaves.every(
        ([, leaf]) => leaf === null || ["string", "number", "boolean"].includes(typeof leaf),
      )
    ) {
      leaves.forEach(([leafKey, leaf], position) => {
        const leafPath = `${path}${fieldPointer(leafKey, position, path)}`;
        if (detailsOnly.has(leafPath)) return;
        rows.push({
          key: leafKey,
          value: leaf,
          path: leafPath,
          label: `${label} · ${toolReviewFieldLabel(leafKey)}`,
          nested: true,
        });
      });
      return;
    }
    rows.push({ key, value, path, label });
  });
  return {
    moreFields: Math.max(0, rows.length - rowLimit),
    fields: rows.slice(0, rowLimit).map(({ key, value, path, label, nested }) => {
      const hidden = protectedReviewField(key, context?.protectedFields);
      const safe = hidden ? "[Protected value]" : value;
      const count = !hidden && Array.isArray(value) ? value.length : undefined;
      const compactList =
        !hidden &&
        Array.isArray(value) &&
        value.length > 0 &&
        value.length <= 4 &&
        value.every(
          (entry) =>
            typeof entry === "string" || typeof entry === "number" || typeof entry === "boolean",
        )
          ? value.map(valueText).join(", ")
          : undefined;
      const text =
        compactList !== undefined
          ? compactList
          : count !== undefined
            ? `${count.toLocaleString("en-US")} item${count === 1 ? "" : "s"}`
            : safe && typeof safe === "object"
              ? `${Object.keys(safe).length} field${Object.keys(safe).length === 1 ? "" : "s"}`
              : valueText(safe);
      return {
        path,
        ...(nested ? {} : reviewFieldKey(key)),
        label: bound(label, 256),
        preview: bound(text, 240),
        ...(!hidden && typeof value === "boolean" ? { booleanValue: value } : {}),
        ...(count !== undefined ? { count } : {}),
        truncated:
          !hidden &&
          (text.length > 240 ||
            (compactList === undefined && typeof value === "object" && value !== null)),
        ...(hidden ? { protected: true } : {}),
      };
    }),
  };
}

/** Who and what a call with only identifiers reaches, above its own arguments. */
function affectedReviewFields(affected: ToolReviewContext["affected"]): ToolActionReview["fields"] {
  if (!affected) return [];
  return [
    ...affected.facts.map((fact, index) => ({
      path: `/$target/${index}`,
      label: fact.label,
      preview: fact.value,
      truncated: false,
    })),
    ...(affected.unread ?? []).map((label, index) => ({
      path: `/$unread/${index}`,
      label,
      preview: "Couldn't be loaded",
      truncated: false,
    })),
  ];
}

/** The tool that runs an app action as the person (see @opengeni/contracts/app-actions). */
const APP_ACTION_REVIEW_TOOL = "admin_action_call";

/* ---- API integration requests ------------------------------------------- */

// An API integration tool's arguments are its HTTP request: `path`, `query`,
// `header` and `cookie` parameters plus a `body`. That envelope is transport.
// A person approving "Save a draft email" wants the recipients, subject and
// text, so the card lifts the request's own fields and reads common shapes
// (recipients, rich text, date and time, named places) as one plain value.
// The exact structure stays one click away in Details.
const API_ENVELOPE_KEYS = new Set(["path", "query", "header", "cookie", "body", "contentType"]);
// In the order a person checks them: who, what, when, where, the text, then
// the rest of the addressing.
const API_LEADING_LABELS: Readonly<Record<string, string>> = {
  toRecipients: "To",
  subject: "Subject",
  start: "Starts",
  end: "Ends",
  location: "Location",
  body: "Message",
  comment: "Message",
  ccRecipients: "Cc",
  bccRecipients: "Bcc",
  from: "From",
  replyTo: "Reply to",
  attendees: "Attendees",
};
const API_FIELD_ORDER = Object.keys(API_LEADING_LABELS);
/** Longer than other previews: the text of a message is what a person checks. */
const API_TEXT_PREVIEW = 1000;

type ApiEntry = { key: string; value: unknown; path: string; parameter: boolean };

const plainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function apiEnvelopeEntries(args: Record<string, unknown>): ApiEntry[] | null {
  const keys = Object.keys(args);
  if (keys.length === 0 || !keys.every((key) => API_ENVELOPE_KEYS.has(key))) return null;
  if (!keys.some((key) => key === "path" || key === "query" || key === "body")) return null;
  for (const key of ["path", "query", "header", "cookie"])
    if (args[key] !== undefined && !plainObject(args[key])) return null;
  const children = (parent: string, parameter: boolean): ApiEntry[] =>
    plainObject(args[parent])
      ? Object.entries(args[parent]).map(([key, value]) => ({
          key,
          value,
          path: `${pointer(parent)}${pointer(key)}`,
          parameter,
        }))
      : [];
  // A message wrapped in the body ({ message: {...}, comment }) reads as the message itself.
  const body: ApiEntry[] = plainObject(args.body)
    ? children("body", false).flatMap((entry) =>
        entry.key === "message" && plainObject(entry.value)
          ? Object.entries(entry.value).map(([key, value]) => ({
              key,
              value,
              path: `${entry.path}${pointer(key)}`,
              parameter: false,
            }))
          : [entry],
      )
    : args.body === undefined
      ? []
      : [{ key: "content", value: args.body, path: "/body", parameter: false }];
  const entries = [
    ...body,
    ...children("path", true),
    ...children("query", true),
    ...children("header", true),
    ...children("cookie", true),
    ...(args.contentType === undefined
      ? []
      : [{ key: "contentType", value: args.contentType, path: "/contentType", parameter: true }]),
  ];
  return entries.every((entry) => entry.path.length <= 1024) ? entries : null;
}

/** Longest list of link targets a message preview shows before pointing to Details. */
const API_LINKS_PREVIEW = 4000;
// Placeholders for line breaks while text is collected, so that the breaks of
// nested and adjacent blocks merge the way a browser lays them out.
const LINE_BREAK = "\u0000";
const BLOCK_BREAK = "\u0001";
const PARAGRAPH_BREAK = "\u0002";
const BREAK_RUN = /[ \u0000-\u0002]*[\u0000-\u0002][ \u0000-\u0002]*/g;
// Characters that change nothing a person reads.
const INVISIBLE = /[\u00ad\u200b-\u200d\u2060\ufeff]/g;

// Comments end at "-->", "--!>", or at once for "<!-->" and "<!--->".
const HTML_COMMENT = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))/y;
// Doctypes, processing instructions and "</ >" are skipped like comments.
const HTML_BOGUS = /<(?:!|\?|\/(?![a-z]))[^>]*(?:>|$)/iy;
// Their content is never shown; they end at the first literal closing tag.
const HTML_RAW_TEXT = /^(script|style|title)$/;
// Their content is shown as written, tags and all, up to the literal closing tag.
const HTML_LITERAL_TEXT = /^(textarea|xmp)$/;
// Some mail apps show their content and some don't, but none reads it past the
// literal closing tag.
const HTML_FALLBACK = /^(noscript|iframe|noembed|noframes)$/;
// Inside these a browser reads what other elements hold as ordinary markup.
const HTML_OTHER_RULES = /^(svg|math|select)$/;
const HTML_SPACE = /[\t\n\f\r ]/;
const HTML_TAG_NAME = /<(\/?)([a-z][^\t\n\f\r />]*)/iy;
const HTML_ATTRIBUTE_NAME = /[^\t\n\f\r />][^\t\n\f\r />=]*/y;
const HTML_UNQUOTED_VALUE = /[^\t\n\f\r >]*/y;
// Any link target or form destination anywhere in the raw HTML, for the
// fail-safe below.
const HTML_ANY_TARGET =
  /(?:^|[\s"'/<])(?:(?:xlink:)?href|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*))/gi;
/** Enough HTML for the text a card previews; the full value stays in Details. */
const HTML_READ_LIMIT = 200_000;
const PARTS_NOT_SHOWN =
  "This email has pictures or parts that only some mail apps show. They are not shown here.";

type HtmlTag = {
  /** Where the tag ends, after its ">". */
  end: number;
  closing: boolean;
  name: string;
  /** Lowercase names with their raw values, quotes removed. */
  attributes: Array<[name: string, value: string]>;
  /** Written so that it may be text a person meant to show ("a <b "c" > d"). */
  odd: boolean;
};

/**
 * The tag that starts at `index`, read the way a browser tokenizes it: quoted
 * values may hold ">" or "<!--", and an unquoted value may hold a stray quote.
 * "text" when no tag starts there ("a < b"), "unfinished" when it never ends.
 * Each character is read once, so no input is slow.
 */
function readTag(html: string, index: number): HtmlTag | "text" | "unfinished" {
  HTML_TAG_NAME.lastIndex = index;
  const start = HTML_TAG_NAME.exec(html);
  if (!start) return "text";
  const attributes: HtmlTag["attributes"] = [];
  let odd = false;
  let quoteEnd = -1;
  let at = HTML_TAG_NAME.lastIndex;
  const skipSpace = () => {
    while (at < html.length && HTML_SPACE.test(html[at]!)) at += 1;
  };
  for (;;) {
    while (html[at] === "/" || (at < html.length && HTML_SPACE.test(html[at]!))) at += 1;
    if (at >= html.length) return "unfinished";
    if (html[at] === ">")
      return {
        end: at + 1,
        closing: start[1] === "/",
        name: start[2]!.toLowerCase(),
        attributes,
        odd,
      };
    HTML_ATTRIBUTE_NAME.lastIndex = at;
    const name = HTML_ATTRIBUTE_NAME.exec(html)![0];
    // Quotes right after a quoted value are a common slip: width="600"".
    if ((at === quoteEnd ? /<|^=/ : /["'<]|^=/).test(name)) odd = true;
    at += name.length;
    skipSpace();
    let value = "";
    if (html[at] === "=") {
      at += 1;
      skipSpace();
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const end = html.indexOf(quote, at + 1);
        if (end < 0) return "unfinished";
        value = html.slice(at + 1, end);
        at = quoteEnd = end + 1;
      } else {
        HTML_UNQUOTED_VALUE.lastIndex = at;
        value = HTML_UNQUOTED_VALUE.exec(html)![0];
        if (value.includes("<")) odd = true;
        at += value.length;
      }
    }
    attributes.push([name.toLowerCase(), value]);
  }
}

/**
 * Finds the first literal closing tag of an element at or after a position,
 * for positions asked in order. Each stretch of the HTML is searched once.
 */
function closingTags(html: string): (name: string, from: number) => number | undefined {
  const found = new Map<string, number>();
  return (name, from) => {
    let at = found.get(name) ?? -1;
    if (at < from) {
      const close = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "ig");
      close.lastIndex = from;
      at = close.exec(html)?.index ?? Infinity;
      found.set(name, at);
    }
    return at === Infinity ? undefined : at;
  };
}

/** Where reading goes on after the closing tag at `index`. */
function afterTag(html: string, index: number): number {
  const tag = readTag(html, index);
  return typeof tag === "string" ? index : tag.end;
}

/** A link target as the browser reads it, or undefined when it goes nowhere.
 * Decoded exactly as an attribute value, so the shown address is the real one. */
function linkTarget(raw: string): string | undefined {
  const target = decodeHTMLAttribute(raw)
    .trim()
    .replace(/^mailto:/i, "");
  return target && !target.startsWith("#") ? target : undefined;
}

/**
 * The text a person reads in an HTML message. A link whose target differs from
 * its text shows both, "our portal (https://pay.example.net)", because where a
 * link goes is what a person checks before sending. That holds for a link that
 * is never closed too: mail clients keep it a link to the end of its text.
 * Text and link targets are decoded exactly once, the way a browser decodes
 * them. The text is cut to a preview, and every link target or form
 * destination the shown preview doesn't show in full is listed first: one
 * after the cut, one in markup the reader misjudges, one past the read limit.
 * However long the message, a person never approves a link they can't see.
 * `spaceCells` also keeps the words of side-by-side table cells apart.
 */
function plainText(
  content: string,
  contentType: unknown,
  spaceCells = false,
  limit = API_TEXT_PREVIEW,
): ApiReading {
  if (typeof contentType !== "string" || contentType.toLowerCase() !== "html")
    return { text: content };
  const shownTargets = new Set<string>();
  // Text is collected raw and decoded per piece, so nothing decodes twice.
  const pieces: string[] = [];
  let out = "";
  let link: { target: string | undefined; continued: boolean } | undefined;
  let repeated = 0;
  let unread = false;
  const flush = () => {
    pieces.push(decodeHTML(out).replace(/[\u0000-\u0002]/g, ""));
    out = "";
  };
  // Everything collected since a link opened is its text.
  const closeLink = () => {
    if (!link) return;
    const { target, continued } = link;
    link = undefined;
    flush();
    const text = pieces.pop()!;
    const shown = text.trim();
    if (!target) return void pieces.push(text);
    shownTargets.add(target);
    if (continued && shown) repeated += target.length;
    // Repeating a target past what any preview holds only costs memory.
    if (shown === target || repeated > HTML_READ_LIMIT) pieces.push(text);
    else if (shown) {
      // The target follows the words, before any space after them.
      const words = text.trimEnd();
      pieces.push(`${words} (${target})${text.slice(words.length)}`);
    } else pieces.push(continued ? text : `${text}${target} `);
  };
  const block = (separator: string) => {
    // A link still open across a paragraph keeps going in the next one.
    const open = link;
    closeLink();
    flush();
    pieces.push(separator);
    if (open) link = { target: open.target, continued: true };
  };
  // Shown as written: an "&amp;" in it is not decoded.
  const literal = (text: string) => {
    out += text.replaceAll("&", "&amp;");
  };
  // Where one of those elements ends depends on the reader, so what follows it
  // is shown under both rules or brings up the notice.
  const otherRules = new Set<string>();
  // `fallback` is the content of an element some mail apps ignore: what is left
  // open in it goes on after it there.
  const read = (html: string, fallback = false) => {
    const closingTag = closingTags(html);
    let index = 0;
    while (index < html.length) {
      const next = html.indexOf("<", index);
      if (next < 0) break;
      out += html.slice(index, next);
      index = next;
      if (otherRules.size > 0 && html.startsWith("<![CDATA[", next)) {
        unread = true;
        const end = html.indexOf("]]>", next);
        literal(html.slice(next + 9, end < 0 ? undefined : end));
        index = end < 0 ? html.length : end + 3;
        continue;
      }
      HTML_COMMENT.lastIndex = HTML_BOGUS.lastIndex = next;
      const comment = HTML_COMMENT.exec(html) ?? HTML_BOGUS.exec(html);
      if (comment) {
        index = next + comment[0].length;
        if (fallback && !(comment[0].startsWith("<!--") ? /--!?>$/ : />$/).test(comment[0]))
          unread = true;
        continue;
      }
      const tag = readTag(html, next);
      if (tag === "text") {
        // Not a tag: a "<" in the text.
        out += "<";
        index = next + 1;
        continue;
      }
      // What follows would be lost in a browser, so it shows as written.
      if (tag === "unfinished") {
        if (fallback) unread = true;
        break;
      }
      index = tag.end;
      const { closing, name, odd } = tag;
      // Shown whole, so nothing inside it is taken for a tag or a comment.
      if (odd) out += html.slice(next, tag.end);
      if (!closing && HTML_OTHER_RULES.test(name)) otherRules.add(name);
      if (
        !closing &&
        (name === "plaintext" ||
          HTML_LITERAL_TEXT.test(name) ||
          HTML_RAW_TEXT.test(name) ||
          HTML_FALLBACK.test(name))
      ) {
        const end = name === "plaintext" ? undefined : closingTag(name, index);
        const raw = HTML_RAW_TEXT.test(name);
        if (end === undefined && (raw || fallback)) unread = true;
        if (name === "iframe") unread = true;
        if (end === undefined && (HTML_FALLBACK.test(name) || (raw && otherRules.size > 0))) {
          if (otherRules.size > 0) unread = true;
          continue;
        }
        const inside = html.slice(index, end);
        // What fallback content leaves open is checked as it is read.
        if (otherRules.size > 0 && inside.includes("<") && !HTML_FALLBACK.test(name)) unread = true;
        // A list of choices shows even a title's plain words, and a drawing
        // shows what follows a self-closed "<title/>".
        const wordsShow = otherRules.has("select") || html[index - 2] === "/";
        if (raw && otherRules.size > 0 && wordsShow && inside.trim()) unread = true;
        if (name === "textarea") out += inside;
        else if (HTML_FALLBACK.test(name)) read(inside, true);
        else if (!raw || odd || (otherRules.size > 0 && /<\/?[a-z]/i.test(inside))) literal(inside);
        index = end === undefined ? html.length : afterTag(html, end);
      } else if (odd) continue;
      else if (name === "a") {
        closeLink();
        const href = closing
          ? undefined
          : tag.attributes.find(([key]) => key === "href" || key === "xlink:href");
        if (href) {
          flush();
          link = { target: linkTarget(href[1]), continued: false };
        }
      } else if (/^(p|h[1-6]|blockquote)$/.test(name)) block(PARAGRAPH_BREAK);
      else if (!closing && name === "br") block(LINE_BREAK);
      else if (/^(div|li|tr|ul|ol|table|section|article|header|footer)$/.test(name))
        block(BLOCK_BREAK);
      else if (spaceCells && /^(td|th|dt|dd|dl|hr|pre|center)$/.test(name)) out += " ";
    }
    out += html.slice(index);
  };
  read(content.slice(0, HTML_READ_LIMIT));
  closeLink();
  flush();
  const text = pieces
    .join("")
    .replace(INVISIBLE, "")
    // Source line breaks and runs of spaces read as one space, as in a browser.
    .replace(/\s+/g, " ")
    // A paragraph leaves a blank line, a block or a line break one line;
    // several line breaks in a row keep their count, up to a blank line.
    .replace(BREAK_RUN, (run) => {
      const lines = run.includes(PARAGRAPH_BREAK)
        ? 2
        : Math.max(run.includes(BLOCK_BREAK) ? 1 : 0, run.split(LINE_BREAK).length - 1);
      return "\n".repeat(Math.min(2, lines));
    })
    .trim();
  const preview = bound(text, limit);
  // Every target in the whole message, in order, including any the reader missed.
  const targets = new Set<string>();
  for (const match of content.matchAll(HTML_ANY_TARGET)) {
    const target = linkTarget(match[1] ?? match[2] ?? match[3] ?? "");
    if (target) targets.add(target);
  }
  for (const target of shownTargets) targets.add(target);
  const unseen = [...targets].filter((target) => !showsTarget(preview, target));
  let listed = "";
  let count = 0;
  for (const target of unseen) {
    const next = `${listed}${count ? ", " : ""}${bound(target, API_TEXT_PREVIEW)}`;
    if (count && next.length > API_LINKS_PREVIEW) break;
    listed = next;
    count += 1;
  }
  const more = unseen.length - count;
  const links = count
    ? `Links: ${listed}${more ? `, and ${more.toLocaleString("en-US")} more. Details lists every link.` : ""}\n\n`
    : "";
  return {
    text: `${links}${preview}`,
    fitted: true,
    truncated: preview !== text || more > 0,
    targets: [...targets],
    whole: text,
    unread,
  };
}

// Markup that only lays words out. Anything else (pictures, style sheets, form
// fields, hidden or struck text, comments that some mail apps show) can make a
// message read differently from its words.
const PLAIN_HTML_TAG =
  /^(html|head|body|meta|p|div|span|br|hr|a|b|strong|i|em|u|h[1-6]|ul|ol|li|dl|dt|dd|blockquote|pre|code|table|thead|tbody|tfoot|tr|td|th|font|center|small)$/;
const PLAIN_HTML_ATTRIBUTE = /^(href|target|rel|lang|class|id|align|valign|charset|role)$/;
const PLAIN_HTML_NUMBER = /^(border|cellpadding|cellspacing|colspan|rowspan)$/;
const PLAIN_KEYWORD_STYLE = /^(font-weight|font-style|text-align|vertical-align|border-collapse)$/;
const PLAIN_LENGTH_STYLE = /^(margin|padding)(-(top|right|bottom|left))?$/;
// A negative or large length can move text out of sight or over other text.
const SMALL_LENGTH =
  /^(auto|0|\d{1,2}(\.\d{1,4})?(px|pt)|[0-4]?(\.\d{1,4})?(em|rem|ex)|\d(\.\d{1,4})?%)$/i;
// Fonts that show letters as letters; others may show them as symbols.
const PLAIN_FONT =
  /^(-apple-system|aptos|arial|arial black|blinkmacsystemfont|calibri|cambria|consolas|courier|courier new|garamond|georgia|google sans|helvetica|helvetica neue|inherit|inter|lato|menlo|monaco|monospace|open sans|roboto|sans-serif|segoe ui|serif|system-ui|tahoma|times|times new roman|trebuchet ms|ui-monospace|ui-sans-serif|ui-serif|verdana)$/i;
const HTML_DOCTYPE = /<!doctype html>/iy;

function plainFonts(value: string): boolean {
  return value.split(",").every((font) =>
    PLAIN_FONT.test(
      font
        .trim()
        .replace(/^(["'])(.*)\1$/, "$2")
        .trim(),
    ),
  );
}

/** Whether a style declaration only spaces words or picks an ordinary font. */
function plainStyle(declaration: string): boolean {
  const colon = declaration.indexOf(":");
  const property = declaration.slice(0, Math.max(0, colon)).trim().toLowerCase();
  const value = declaration.slice(colon + 1).trim();
  if (property === "font-family") return plainFonts(value);
  if (PLAIN_KEYWORD_STYLE.test(property)) return /^([a-z-]+|[1-9]00)$/i.test(value);
  return (
    PLAIN_LENGTH_STYLE.test(property) &&
    value.split(/\s+/).every((length) => SMALL_LENGTH.test(length))
  );
}

/** Whether nothing but the words of an HTML message decides how it reads. */
function plainHtml(html: string): boolean {
  for (let index = html.indexOf("<"); index >= 0; index = html.indexOf("<", index)) {
    HTML_DOCTYPE.lastIndex = index;
    const doctype = HTML_DOCTYPE.exec(html);
    if (doctype) {
      index += doctype[0].length;
      continue;
    }
    const tag = readTag(html, index);
    if (typeof tag === "string" || tag.odd || !PLAIN_HTML_TAG.test(tag.name)) return false;
    index = tag.end;
    for (const [name, value] of tag.attributes) {
      if (name === "style") {
        const declarations = decodeHTMLAttribute(value)
          .split(";")
          .map((declaration) => declaration.trim())
          .filter(Boolean);
        if (!declarations.every(plainStyle)) return false;
      } else if (name === "face") {
        if (!plainFonts(decodeHTMLAttribute(value))) return false;
      } else if (PLAIN_HTML_NUMBER.test(name)) {
        if (!/^\d{0,2}$/.test(value)) return false;
      } else if (name === "dir" ? !/^(ltr|auto)$/i.test(value) : !PLAIN_HTML_ATTRIBUTE.test(name))
        return false;
    }
  }
  return true;
}

const HTML_PICTURE = /^(?:(?:img|image|picture|svg|video|object|embed|iframe)$|v:)/;
// A style that loads something. "url(#...)" only points inside the message.
const STYLE_LOADS = /\burl\s*\((?!["'\s]*#)/i;
const HTML_CONDITION_START = /<!(?:--)?\s*\[if\b/iy;
// "<!--[if mso]>" hides what follows from other mail apps. "<![if x]>",
// "<!--[if x]-->" and "<!--[if x]><!-->" leave it readable to them.
const HTML_CONDITION = /<!(--)?\s*\[if\b([^\]>]*)\]\s*(?:(-->)|>(<!-->|<!--\s*-->)?)/iy;
const HTML_CONDITION_END = /<!(?:--)?\s*(?:<!)?\[endif\b(\]\s*--!?>)?/gi;
// Office settings, which no mail app shows.
const OFFICE_SETTINGS = /<xml(?:\s[^<>]*)?>(?:[^<]|<\/?[a-z]+:[^<>]*>)*<\/xml>/gi;

function saysAnything(html: string): boolean {
  const { whole, unread } = plainText(html, "html");
  return Boolean(whole || unread);
}

/**
 * Whether an HTML message has pictures, or words only some mail apps show,
 * that its reading leaves out. Read from its markup, so words and links that
 * merely mention these don't count, and neither does ordinary styling.
 */
function htmlBeyondWords(html: string): boolean {
  const closingTag = closingTags(html);
  // Nothing after the last ">" is a whole tag.
  const last = html.lastIndexOf(">");
  for (
    let index = html.indexOf("<");
    index >= 0 && index < last;
    index = html.indexOf("<", index)
  ) {
    HTML_CONDITION_START.lastIndex = HTML_CONDITION.lastIndex = index;
    if (HTML_CONDITION_START.test(html)) {
      const condition = HTML_CONDITION.exec(html);
      if (!condition) return true;
      index += condition[0].length;
      const readable = !condition[1] || condition[3] || condition[4];
      // Word's own list numbers, which the reading includes.
      if (readable && /^\s*!\s*supportLists\s*$/i.test(condition[2]!)) continue;
      HTML_CONDITION_END.lastIndex = index;
      const end = HTML_CONDITION_END.exec(html);
      if (!end) return true;
      const inside = html.slice(index, end.index);
      if (
        inside.length > HTML_READ_LIMIT ||
        /\[if\b/i.test(inside) ||
        // A hidden part is one comment: it must end where its condition does.
        (!readable && (!end[1] || /--!?>/.test(inside))) ||
        htmlBeyondWords(inside) ||
        saysAnything(inside.replace(OFFICE_SETTINGS, ""))
      )
        return true;
      index = end.index;
      continue;
    }
    HTML_COMMENT.lastIndex = HTML_BOGUS.lastIndex = index;
    const comment = HTML_COMMENT.exec(html) ?? HTML_BOGUS.exec(html);
    if (comment) {
      index += comment[0].length;
      continue;
    }
    const tag = readTag(html, index);
    if (tag === "text") {
      index += 1;
      continue;
    }
    // The reading shows the rest as written.
    if (tag === "unfinished") return false;
    index = tag.end;
    const { name } = tag;
    if (tag.closing) continue;
    if (HTML_PICTURE.test(name)) return true;
    for (const [attribute, value] of tag.attributes) {
      if (attribute === "background" && value.trim()) return true;
      if (attribute === "style" && STYLE_LOADS.test(decodeHTMLAttribute(value))) return true;
    }
    if (name === "plaintext") return false;
    const hidden = HTML_RAW_TEXT.test(name);
    const fallback = HTML_FALLBACK.test(name);
    if (!hidden && !fallback && !HTML_LITERAL_TEXT.test(name)) continue;
    const end = closingTag(name, index);
    const inside = html.slice(index, end);
    if (name === "style" && STYLE_LOADS.test(inside)) return true;
    if (end === undefined) {
      if (fallback) continue;
      // Everything after it is hidden here, but maybe not in every mail app.
      return hidden;
    }
    if (fallback && htmlBeyondWords(inside)) return true;
    index = afterTag(html, end);
  }
  return false;
}

/**
 * What an email's HTML part says, unless it surely reads like its plain text
 * part. Most mail apps show the HTML part, so a person approving the email
 * must see it; a link whose address the plain text leaves out counts as a
 * difference, and so does markup that can change how the same words read.
 */
function differingHtmlMessage(email: {
  textBody: string;
  htmlBody: string;
}): { preview: string; truncated: boolean } | undefined {
  if (!email.htmlBody.trim()) return undefined;
  const reading = plainText(email.htmlBody, "html", true, EMAIL_TEXT_PREVIEW);
  const words = (value: string) => value.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
  const sameWords =
    email.htmlBody.length <= HTML_READ_LIMIT &&
    words(reading.whole ?? "") === words(email.textBody) &&
    (reading.targets ?? []).every((target) => showsTarget(email.textBody, target));
  if (sameWords && plainHtml(email.htmlBody)) return undefined;
  const text = reading.text || "No readable text";
  // Without a plain text part there is nothing to compare the words with.
  if (!email.textBody.trim())
    return {
      preview:
        reading.unread || htmlBeyondWords(email.htmlBody) ? `${PARTS_NOT_SHOWN}\n\n${text}` : text,
      truncated: reading.truncated === true || email.htmlBody.length > HTML_READ_LIMIT,
    };
  return {
    // Said first, because the words alone would look like a repeat.
    preview: sameWords
      ? `Same words, but pictures, styling or hidden parts can make it look different.\n\n${text}`
      : reading.unread
        ? `${PARTS_NOT_SHOWN}\n\n${text}`
        : text,
    truncated: reading.truncated === true || email.htmlBody.length > HTML_READ_LIMIT,
  };
}

type ReviewEmail = NonNullable<ToolReviewContext["email"]>;

/** Everything an HTML message says as plain text, or undefined when it can't be read whole. */
export function emailMessageText(html: string): string | undefined {
  if (html.length > HTML_READ_LIMIT) return undefined;
  const reading = plainText(html, "html", true, HTML_READ_LIMIT);
  return reading.truncated || reading.unread ? undefined : reading.text;
}

/** Enough for almost any email whole: its text is what a person approves. */
const EMAIL_TEXT_PREVIEW = 20_000;
/** Everyone who gets the email, not only the first few. */
const EMAIL_HEADER_PREVIEW = 4000;
/**
 * The call's own arguments the prepared email already shows, and ids that mean
 * nothing to a person (which draft, which message is answered). Details lists them.
 */
const EMAIL_ARGUMENT_PATHS = new Set([
  "/raw",
  "/expectedContentSha256",
  "/from",
  "/to",
  "/cc",
  "/bcc",
  "/subject",
  "/body",
  "/textBody",
  "/htmlBody",
  "/attachments",
  "/draftId",
  "/replyToMessageId",
  "/body/message/from",
  "/body/message/toRecipients",
  "/body/message/ccRecipients",
  "/body/message/bccRecipients",
  "/body/message/subject",
]);

/** "248 KB", as a mail program shows an attachment's size. */
function fileSizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

/**
 * An email's card, in the order a mail program shows one. The order is given
 * here and never read from the saved object: the database keeps its keys sorted
 * by length, which would put Cc before To. A part the email doesn't have is
 * left out.
 */
function emailReviewFields(email: ReviewEmail): ToolActionReview["fields"] {
  const html = differingHtmlMessage(email);
  const answered = email.inReplyTo;
  const field = (key: string, label: string, text: string, limit = EMAIL_HEADER_PREVIEW) =>
    text.trim() === ""
      ? []
      : [
          {
            path: `/$email/${key}`,
            ...(key === "inReplyTo" ? {} : { key }),
            label,
            preview: bound(text, limit),
            truncated: text.length > limit,
          },
        ];
  return [
    ...field("from", "From", email.from),
    ...field("to", "To", email.to),
    ...field("cc", "Cc", email.cc),
    ...field("bcc", "Bcc", email.bcc),
    ...field("replyTo", "Reply to", email.replyTo ?? ""),
    ...field("subject", "Subject", email.subject),
    ...field(
      "inReplyTo",
      "In reply to",
      answered ? [answered.from, answered.subject].filter((part) => part.trim()).join(" · ") : "",
    ),
    ...field("textBody", "Message", email.textBody, EMAIL_TEXT_PREVIEW),
    ...(html
      ? [
          {
            path: "/$email/htmlBody",
            key: "htmlBody",
            // Without a plain text part the HTML is simply the message.
            label: email.textBody.trim() ? "HTML message" : "Message",
            preview: html.preview,
            truncated: html.truncated,
          },
        ]
      : []),
    ...field(
      "attachments",
      "Attachments",
      email.attachments
        // 0 also stands for a size the provider didn't give.
        .map(({ name, bytes }) => (bytes > 0 ? `${name} (${fileSizeText(bytes)})` : name))
        .join("\n"),
    ).map((entry) => ({ ...entry, count: email.attachments.length })),
  ];
}

type ReviewEvent = NonNullable<ToolReviewContext["event"]>;

/** The call's own arguments an event's card words itself. Details lists them as sent. */
const EVENT_ARGUMENT_PATHS = new Set([
  "/eventId",
  "/title",
  "/start",
  "/end",
  "/timeZone",
  "/location",
  "/description",
  "/attendees",
  "/addAttendees",
  "/removeAttendees",
  "/sendUpdates",
]);

const EVENT_EMAILS: Readonly<Record<NonNullable<ReviewEvent["emails"]>, string>> = {
  none: "No",
  all: "Yes, to every guest",
  externalOnly: "Only to guests outside the organization",
};

/**
 * An event's card. A new or deleted event shows the whole event; a change
 * shows which event it is, then each thing the call sets.
 */
function eventReviewFields(
  event: ReviewEvent,
  args: Record<string, unknown>,
  toolName?: string,
): ToolActionReview["fields"] {
  const changes = toolName === "update_event";
  const field = (key: string, label: string, value: unknown, limit = EMAIL_HEADER_PREVIEW) => {
    const text = Array.isArray(value)
      ? value.filter((entry) => typeof entry === "string").join(", ")
      : typeof value === "string"
        ? value
        : "";
    // A change that empties a field is said, not left out.
    const cleared = changes && value === "" && (key === "location" || key === "description");
    return text.trim() === "" && !cleared
      ? []
      : [
          {
            path: `/$event/${key}`,
            key,
            label,
            preview: cleared ? "None" : bound(text, limit),
            truncated: text.length > limit,
          },
        ];
  };
  const repeats =
    event.repeats === undefined
      ? []
      : field(
          "repeats",
          "Repeating event",
          event.repeats === "every" ? "Every occurrence" : "Only this occurrence",
        );
  const emails = event.emails
    ? field("sendUpdates", "Email to guests", EVENT_EMAILS[event.emails])
    : [];
  if (changes)
    return [
      ...field("event", "Event", [event.title, event.when].filter(Boolean).join(" · ")),
      ...repeats,
      ...field("title", "Title", args.title),
      ...field("when", "When", event.movesTo),
      ...field("location", "Where", args.location),
      ...field("addAttendees", "Add guests", args.addAttendees),
      ...field("removeAttendees", "Remove guests", args.removeAttendees),
      ...field("description", "Description", args.description, EMAIL_TEXT_PREVIEW),
      ...emails,
    ];
  return [
    ...field("title", "Event", event.title),
    ...field("when", "When", event.when),
    ...repeats,
    ...field("location", "Where", event.where),
    ...field("guests", "Guests", event.guests),
    ...emails,
    ...field("description", "Description", event.description, EMAIL_TEXT_PREVIEW),
  ];
}

/** Whether a preview shows a whole link target, not just the start of a longer address. */
function showsTarget(preview: string, target: string): boolean {
  let tries = 0;
  for (let at = preview.indexOf(target); at >= 0; at = preview.indexOf(target, at + 1)) {
    // Text that repeats part of an address over and over; the address is listed instead.
    if ((tries += 1) > 1000) return false;
    const before = preview[at - 1] ?? " ";
    const end = at + target.length;
    const after = preview[end] ?? " ";
    // "visit https://example.com." ends a sentence, not the address.
    const sentenceEnd = after === "." && /\s/.test(preview[end + 1] ?? " ");
    if (/[\s(]/.test(before) && (/[\s),]/.test(after) || sentenceEnd)) return true;
  }
  return false;
}

/** "Anna Berg <anna@example.com>" for a recipient-like value, else undefined. */
function recipientText(value: unknown): string | undefined {
  if (typeof value === "string") return value.includes("@") ? value : undefined;
  if (!plainObject(value)) return undefined;
  const inner = plainObject(value.emailAddress) ? value.emailAddress : value;
  const address = [inner.address, inner.email].find(
    (entry): entry is string => typeof entry === "string" && entry.includes("@"),
  );
  if (!address) return undefined;
  const name = [inner.name, inner.displayName].find(
    (entry): entry is string => typeof entry === "string" && entry.trim() !== "",
  );
  const text = name && name !== address ? `${name} <${address}>` : address;
  // A meeting attendee says when coming is optional.
  return typeof value.type === "string" && value.type.toLowerCase() === "optional"
    ? `${text} (optional)`
    : text;
}

/** "2026-10-28 10:00 (Europe/Oslo)": seconds only when they matter. */
function dateTimeText(dateTime: string, timeZone: unknown): string {
  const parsed =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      dateTime.trim(),
    );
  const text = parsed
    ? `${parsed[1]} ${parsed[2]}:${parsed[3]}${parsed[4] && parsed[4] !== "00" ? `:${parsed[4]}` : ""}${
        parsed[5] ? (parsed[5].toUpperCase() === "Z" ? " UTC" : ` ${parsed[5]}`) : ""
      }`
    : dateTime;
  const zone = typeof timeZone === "string" ? timeZone.trim() : "";
  // "23:30 UTC" already says its zone.
  return zone && !(text.endsWith(" UTC") && /^(utc|z|etc\/utc)$/i.test(zone))
    ? `${text} (${zone})`
    : text;
}

/**
 * The exact start and end an API call sets, as its rows word them. An all-day
 * event, and any time at midnight, which may be one, keeps the date it was
 * sent with.
 */
export function toolReviewArgumentTimes(argumentsValue: unknown): ToolReviewTime[] {
  const body = decodeReviewArguments(argumentsValue)?.body;
  if (!plainObject(body) || body.isAllDay === true) return [];
  const sent = [body.start, body.end].filter(
    (value): value is { dateTime: string; timeZone?: unknown } =>
      plainObject(value) && typeof value.dateTime === "string",
  );
  if (sent.some(({ dateTime }) => /[T ]00:00(:00(\.0+)?)?(?![\d:.])/.test(dateTime))) return [];
  return sent.flatMap(({ dateTime, timeZone }) => {
    const text = dateTimeText(dateTime, timeZone);
    const zone = reviewTimeZone(timeZone ?? (/z$/i.test(dateTime.trim()) ? "UTC" : undefined));
    // A time with an offset of its own beside another zone could mean either.
    if (!zone || (zone !== "UTC" && /(z|[+-]\d{2}:?\d{2})$/i.test(dateTime.trim()))) return [];
    const start = reviewInstant(dateTime, zone);
    return start === undefined || text.length > 256
      ? []
      : [{ text, start: new Date(start).toISOString(), zone }];
  });
}

/** One plain reading of a structured value, or undefined to fall back to its size. */
function apiValueText(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    const recipients = value.map(recipientText);
    if (recipients.every((entry) => entry !== undefined)) return recipients.join(", ");
    // Attachments and other named items read as their names.
    const names = value.map((item) =>
      plainObject(item) && typeof item.name === "string" && item.name.trim()
        ? item.name.trim()
        : undefined,
    );
    return names.every((entry) => entry !== undefined) ? names.join(", ") : undefined;
  }
  if (!plainObject(value)) return undefined;
  const recipient = recipientText(value);
  if (recipient) return recipient;
  const keys = Object.keys(value);
  if (
    typeof value.dateTime === "string" &&
    keys.every((key) => ["dateTime", "timeZone"].includes(key))
  )
    return dateTimeText(value.dateTime, value.timeZone);
  if (typeof value.displayName === "string" && value.displayName.trim()) return value.displayName;
  return undefined;
}

/**
 * A plain reading of a value. A message's text comes already fitted to its
 * preview (`fitted`), because its link list must survive the cut.
 */
type ApiReading = {
  text: string;
  fitted?: boolean;
  truncated?: boolean;
  /** Every link target in an HTML message, in order. */
  targets?: string[];
  /** An HTML message's text before it was cut to its preview. */
  whole?: string;
  /** Mail apps can disagree on what an HTML message says, so its text may leave some out. */
  unread?: boolean;
};

/** A message body: its text and how it is written ({ content, contentType }). */
function messageContent(value: unknown): { content: string; contentType: unknown } | undefined {
  return plainObject(value) &&
    typeof value.content === "string" &&
    Object.keys(value).every((key) => ["content", "contentType"].includes(key))
    ? { content: value.content, contentType: value.contentType }
    : undefined;
}

function apiValueReading(value: unknown): ApiReading | undefined {
  const message = messageContent(value);
  if (message) {
    const reading = plainText(message.content, message.contentType);
    return reading.unread
      ? { ...reading, text: `${PARTS_NOT_SHOWN.replace("email", "message")}\n\n${reading.text}` }
      : reading;
  }
  const text = apiValueText(value);
  return text === undefined ? undefined : { text };
}

function apiEnvelopeReviewFields(
  args: Record<string, unknown>,
  context: ToolReviewContext | undefined,
  rowLimit: number,
): { fields: ToolActionReview["fields"]; moreFields: number } | null {
  // Only an API integration's arguments are an HTTP request; another tool's
  // `body` or `query` argument means what that tool says it means.
  if (context?.kind !== "api" || context.protectedFields?.includes("*")) return null;
  const entries = apiEnvelopeEntries(args);
  if (!entries) return null;
  const rank = (entry: ApiEntry) => {
    const index = API_FIELD_ORDER.indexOf(entry.key);
    return entry.parameter
      ? API_FIELD_ORDER.length + 1
      : index < 0
        ? API_FIELD_ORDER.length
        : index;
  };
  // An empty list or object says nothing at a glance; Details still lists it.
  const empty = (value: unknown) =>
    (Array.isArray(value) && value.length === 0) ||
    (plainObject(value) && Object.keys(value).length === 0);
  const ordered = entries
    .filter((entry) => !empty(entry.value) && !context.detailsOnly?.includes(entry.path))
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => rank(a.entry) - rank(b.entry) || a.index - b.index)
    .map(({ entry }) => entry);
  const used = new Set<string>();
  const fields = ordered.map((entry): ToolActionReview["fields"][number] => {
    const segments = entry.path.slice(1).split("/");
    const hidden = segments.some((segment) =>
      protectedReviewField(
        segment.replaceAll("~1", "/").replaceAll("~0", "~"),
        context?.protectedFields,
      ),
    );
    const leading =
      Object.hasOwn(API_LEADING_LABELS, entry.key) && !entry.parameter
        ? API_LEADING_LABELS[entry.key]
        : undefined;
    const label = leading && !used.has(leading) ? leading : toolReviewFieldLabel(entry.key);
    used.add(label);
    if (hidden)
      return {
        path: entry.path,
        ...reviewFieldKey(entry.key),
        label,
        preview: "[Protected value]",
        truncated: false,
        protected: true,
      };
    const { value } = entry;
    const structured = value !== null && typeof value === "object";
    const reading = structured ? apiValueReading(value) : undefined;
    const read = reading?.text;
    const count = Array.isArray(value) ? value.length : undefined;
    const compactList =
      Array.isArray(value) &&
      value.length > 0 &&
      value.length <= 4 &&
      value.every((item) => ["string", "number", "boolean"].includes(typeof item))
        ? value.map(valueText).join(", ")
        : undefined;
    const text =
      read ??
      compactList ??
      (count !== undefined
        ? `${count.toLocaleString("en-US")} item${count === 1 ? "" : "s"}`
        : structured
          ? `${Object.keys(value).length} field${Object.keys(value).length === 1 ? "" : "s"}`
          : valueText(value));
    const limit = read !== undefined || typeof value === "string" ? API_TEXT_PREVIEW : 240;
    return {
      path: entry.path,
      ...reviewFieldKey(entry.key),
      label: bound(label, 256),
      preview: reading?.fitted ? text : bound(text, limit),
      ...(typeof value === "boolean" ? { booleanValue: value } : {}),
      ...(count !== undefined ? { count } : {}),
      // A plain reading is the value a person checks, shown as text; its exact
      // structure stays in Details. A bare size ("3 fields") opens it here.
      truncated: reading?.fitted
        ? reading.truncated === true
        : text.length > limit || (structured && read === undefined && compactList === undefined),
    };
  });
  return {
    fields: fields.slice(0, rowLimit),
    moreFields: Math.max(0, fields.length - rowLimit),
  };
}
// Bookkeeping and opaque identifiers say nothing a person can check.
const APP_ACTION_UNREADABLE_KEY =
  /^(id|operationId|idempotencyKey|expiresAt|expectedVersion|expectedRevision|expectedEtag)$|Ids?$/;

/** Request fields whose values are codes: the card says them in words. */
const APP_ACTION_CODED_FIELDS: Readonly<
  Record<string, { label: string; values: Readonly<Record<string, string>> }>
> = {
  fundingSource: {
    label: "Paid with",
    values: {
      opengeni_credits: "Opengeni credits",
      workspace_gateway: "The workspace's Vercel AI Gateway",
      supergrok_subscription: "A connected SuperGrok account",
      antigravity_subscription: "Your connected Antigravity account",
      cursor_subscription: "Your connected Cursor account",
    },
  },
};

/** Sent text as one line: no line breaks, controls or invisible format characters (joiners stay). */
const oneLine = (text: string) =>
  text
    .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
    .replace(/[\s\p{Cc}\u2028\u2029]+/gu, " ")
    .trim();
const sentLabel = (key: string) => oneLine(toolReviewFieldLabel(key));

/** Where a review shows the first message of a chat the agent asks to start. */
export const TOOL_REVIEW_FIRST_MESSAGE_PATH = "/body/initialMessage";
/** Slack offers no answer to a review with a line longer than 2,800 characters. */
const FIRST_MESSAGE_PREVIEW = 2000;

/** What the agent writes to a chat it asks to start, without secrets; empty for any other action. */
function firstMessage(argumentsValue: unknown): string {
  const args = decodeReviewArguments(argumentsValue);
  const sent = args?.id === "createSession" && plainObject(args.body) && args.body.initialMessage;
  if (typeof sent !== "string") return "";
  return (
    withoutTextSecrets(sent)
      // Invisible format characters could turn the text around; joiners stay.
      .replace(/(?![\u200c\u200d])\p{Cf}/gu, "")
      .replace(/\r\n?/g, "\n")
      .replace(/(?![\n\t])\p{Cc}/gu, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

/** The start of that message on one line, as a list has room for it. */
export const firstMessageLine = (argumentsValue: unknown, limit: number): string =>
  boundWords(oneLine(firstMessage(argumentsValue)), limit);

/** The same message as a row of its own, said to be the agent's. */
function firstMessageField(argumentsValue: unknown): ToolActionReview["fields"] {
  const text = firstMessage(argumentsValue);
  if (!text) return [];
  return [
    {
      path: TOOL_REVIEW_FIRST_MESSAGE_PATH,
      label: "First message, written by the agent",
      preview: boundWords(text, FIRST_MESSAGE_PREVIEW),
      truncated: text.length > FIRST_MESSAGE_PREVIEW,
    },
  ];
}

/** How that row starts, with its label, for a surface that shows no rows. */
export function reviewFirstMessageLine(
  review: Pick<ToolActionReview, "fields">,
  limit: number,
): string | undefined {
  const field = review.fields.find(({ path }) => path === TOOL_REVIEW_FIRST_MESSAGE_PATH);
  return field && `${field.label}: ${boundWords(oneLine(field.preview), limit)}`;
}

/**
 * One short readable line of an app action's key values, for example
 * "Email: anna@example.com · Role: admin", taken from its body and query.
 * Values are shown as labelled data, never as the question itself. Secrets
 * (by field name), and the secrets text can carry (URL sign-in parts, queries
 * and webhook paths, connection string passwords, bearer credentials), are
 * never shown.
 */
export function appActionReviewSummary(argumentsValue: unknown): string | undefined {
  const args = decodeReviewArguments(argumentsValue);
  if (!args) return undefined;
  const parts: string[] = [];
  const ownRow = firstMessage(args) !== "";
  const visit = (key: string, value: unknown, depth: number) => {
    if (parts.length >= 4 || APP_ACTION_UNREADABLE_KEY.test(key)) return;
    // It has a row of its own.
    if (ownRow && depth === 0 && key === "initialMessage") return;
    if (secretFieldName(key)) {
      parts.push(`${sentLabel(key)}: [Protected value]`);
      return;
    }
    const coded = Object.hasOwn(APP_ACTION_CODED_FIELDS, key)
      ? APP_ACTION_CODED_FIELDS[key]!
      : undefined;
    if (coded && typeof value === "string" && Object.hasOwn(coded.values, value)) {
      parts.push(`${coded.label}: ${coded.values[value]}`);
      return;
    }
    if (value && typeof value === "object" && !Array.isArray(value)) {
      if (depth < 2)
        for (const [name, entry] of Object.entries(value)) visit(name, entry, depth + 1);
      return;
    }
    const scalar = (entry: unknown) =>
      entry === null || ["string", "number", "boolean"].includes(typeof entry);
    const shown = (entry: unknown) =>
      valueText(typeof entry === "string" ? withoutTextSecrets(entry.trim()) : entry);
    const text = Array.isArray(value)
      ? value.length > 0 && value.length <= 4 && value.every(scalar)
        ? value.map(shown).join(", ")
        : ""
      : scalar(value)
        ? shown(value)
        : "";
    const line = oneLine(text);
    if (line) parts.push(`${sentLabel(key)}: ${boundWords(line, 80)}`);
  };
  for (const source of [args.body, args.query]) {
    if (source && typeof source === "object" && !Array.isArray(source))
      for (const [name, entry] of Object.entries(source)) visit(name, entry, 0);
  }
  return parts.length > 0 ? boundWords(parts.join(" · "), 240) : undefined;
}

const labelName = (context: ToolReviewContext | undefined, id: string): string | undefined =>
  context?.labelNames && Object.hasOwn(context.labelNames, id) ? context.labelNames[id] : undefined;

/** Deterministic consequences from the reviewed bytes. Unknown fields remain visible. */
export function toolReviewAction(
  toolName: string,
  argumentsValue: unknown,
  context?: ToolReviewContext,
): Pick<
  ToolActionReview,
  | "title"
  | "approveLabel"
  | "approveLabelCode"
  | "effects"
  | "consequence"
  | "selectionCount"
  | "selectionKind"
> {
  const fallback = {
    title:
      context?.title ??
      bound(
        toolReviewFieldLabel(
          toolName.replace(/^mcp_[^_]+__/, "").replace(/^batch[_-](?=[a-z])/i, ""),
        ),
        256,
      ),
    // An app action's card asks the person a plain question ("Invite … to
    // your organization?"), so its button answers it.
    approveLabel: toolName === APP_ACTION_REVIEW_TOOL ? "Allow" : "Approve action",
    approveLabelCode:
      toolName === APP_ACTION_REVIEW_TOOL ? ("allow" as const) : ("approve_action" as const),
    effects: [] as string[],
  };
  if (toolName === APP_ACTION_REVIEW_TOOL) {
    // Its values are the agent's, so they never read as what the server
    // found: labelled as sent, and left to Details beside the server's facts.
    const summary = context?.targetFacts?.length
      ? undefined
      : appActionReviewSummary(argumentsValue);
    return summary ? { ...fallback, consequence: `Sent by the agent: ${summary}` } : fallback;
  }
  if (context?.event) {
    // The card says which event; the button says what happens to it.
    const action = toolReviewFieldLabel(toolName.replace(/^mcp_[^_]+__/, ""));
    return { title: action, approveLabel: action, effects: [] };
  }
  if (context?.kind !== "gmail") return fallback;
  const args = decodeReviewArguments(argumentsValue);
  if (!args) return fallback;
  const thread = toolName.endsWith("_thread");
  const selectionKind = thread ? ("threads" as const) : ("messages" as const);
  const ids =
    thread && typeof args.threadId === "string"
      ? [args.threadId]
      : Array.isArray(args.messageIds)
        ? args.messageIds
        : typeof args.messageId === "string"
          ? [args.messageId]
          : null;
  const selectionCount = ids?.every((id) => typeof id === "string") ? new Set(ids).size : undefined;
  const noun =
    selectionCount === undefined
      ? thread
        ? "conversations"
        : "messages"
      : `${selectionCount.toLocaleString("en-US")} ${thread ? "conversation" : "message"}${selectionCount === 1 ? "" : "s"}`;
  const addValues = toolName.startsWith("label_") ? args.labelIds : args.addLabelIds;
  const adds = Array.isArray(addValues)
    ? addValues.filter((v): v is string => typeof v === "string")
    : [];
  const removeValues = toolName.startsWith("unlabel_") ? args.labelIds : args.removeLabelIds;
  const removes = Array.isArray(removeValues)
    ? removeValues.filter((v): v is string => typeof v === "string")
    : [];
  const labelEffect = (label: string, adding: boolean): string => {
    const known: Record<string, [string, string]> = {
      TRASH: ["Move to Trash", "Remove from Trash"],
      INBOX: ["Move to Inbox", "Remove from Inbox"],
      UNREAD: ["Mark as unread", "Mark as read"],
      STARRED: ["Add star", "Remove star"],
      SPAM: ["Mark as spam", "Remove from Spam"],
      IMPORTANT: ["Mark as important", "Remove importance"],
    };
    return (
      (Object.hasOwn(known, label) ? known[label]?.[adding ? 0 : 1] : undefined) ??
      `${adding ? "Add" : "Remove"} label ${bound(labelName(context, label) ?? label, 120)}`
    );
  };
  const effects = [
    ...adds.map((id) => labelEffect(id, true)),
    ...removes.map((id) => labelEffect(id, false)),
  ];
  if (
    [
      "batch_modify_messages",
      "modify_message",
      "modify_thread",
      "label_message",
      "label_thread",
      "unlabel_message",
      "unlabel_thread",
    ].includes(toolName)
  ) {
    const trash = adds.includes("TRASH");
    return {
      title: trash ? `Move ${noun} to Trash` : `Update ${noun}`,
      approveLabel: trash ? "Move to Trash" : "Apply changes",
      effects,
      ...(selectionCount === undefined ? {} : { selectionCount, selectionKind }),
      ...(trash
        ? { consequence: "Messages stay recoverable in Trash until Gmail deletes them." }
        : thread
          ? { consequence: "Applies to every message in the conversation." }
          : {}),
    };
  }
  if (["trash_message", "restore_message", "trash_thread", "restore_thread"].includes(toolName))
    return {
      title: toolName.startsWith("trash_") ? `Move ${noun} to Trash` : `Remove ${noun} from Trash`,
      approveLabel: toolName.startsWith("trash_") ? "Move to Trash" : "Remove from Trash",
      effects,
      ...(selectionCount === undefined ? {} : { selectionCount, selectionKind }),
    };
  const named: Record<string, [string, string]> = {
    send_message: ["Send email", "Send email"],
    send_draft: ["Send draft", "Send draft"],
    create_draft: ["Create email draft", "Create draft"],
    update_draft: ["Update email draft", "Update draft"],
    delete_draft: ["Delete email draft", "Delete draft"],
    create_label: ["Create label", "Create label"],
    update_label: ["Update label", "Update label"],
    delete_label: ["Delete label", "Delete label"],
  };
  const action = Object.hasOwn(named, toolName) ? named[toolName] : undefined;
  return action ? { title: action[0], approveLabel: action[1], effects } : fallback;
}

/** A bounded slice of the immutable saved arguments; never evaluates a fresh provider query. */
export function toolReviewDetails(
  argumentsValue: unknown,
  context: ToolReviewContext | undefined,
  path: string,
  offset: number,
  limit = 25,
  toolName?: string,
  /** The app action catalog has this id, so its name is the server's words. */
  knownAppAction?: (id: string) => boolean,
): Omit<ToolReviewDetailsPage, "id" | "actionDigest" | "version"> {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50
  )
    throw new Error("Invalid review page");
  const args = decodeReviewArguments(argumentsValue);
  let value: unknown = context?.email
    ? { ...args, $email: context.email }
    : context?.event
      ? { ...args, $event: context.event }
      : args;
  if (path !== "") {
    if (!path.startsWith("/")) throw new Error("Invalid review field");
    for (const escaped of path.slice(1).split("/")) {
      if (/^~2\d+$/.test(escaped)) {
        if (!value || typeof value !== "object" || Array.isArray(value))
          throw new Error("Review field not found");
        const selected = Object.entries(value)[Number(escaped.slice(2))];
        if (!selected) throw new Error("Review field not found");
        value = {
          fieldName: selected[0],
          value: protectedReviewField(selected[0], context?.protectedFields)
            ? "[Protected value]"
            : selected[1],
        };
        continue;
      }
      const key = escaped.replaceAll("~1", "/").replaceAll("~0", "~");
      if (protectedReviewField(key, context?.protectedFields)) {
        value = "[Protected value]";
        break;
      }
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key))
        throw new Error("Review field not found");
      value = (value as Record<string, unknown>)[key];
    }
  }
  type DetailItem = ToolReviewDetailsPage["items"][number];
  const preview = (
    entry: unknown,
    key: string,
    childPath: string,
  ): Pick<DetailItem, "value" | "truncated" | "path"> => {
    const hidden = protectedReviewField(key, context?.protectedFields);
    if (!hidden && entry !== null && typeof entry === "object") {
      const count = Array.isArray(entry) ? entry.length : Object.keys(entry).length;
      return {
        value: `${count.toLocaleString("en-US")} ${Array.isArray(entry) ? (count === 1 ? "item" : "items") : count === 1 ? "field" : "fields"}`,
        path: childPath,
        truncated: true,
      };
    }
    const text = valueText(safeReviewValue(entry, key, context?.protectedFields));
    return {
      value: bound(text, 4000),
      ...(hidden ? {} : { path: childPath }),
      truncated: !hidden && text.length > 4000,
    };
  };
  // Selected messages read as subject and sender rather than bare provider ids.
  const labels =
    (path === "/messageIds" || path === "/messageId") && context?.selectionLabels?.length
      ? new Map(context.selectionLabels.map((label) => [label.id, label]))
      : undefined;
  const labelled = (entry: unknown): Pick<DetailItem, "value" | "detail"> | undefined => {
    const label = typeof entry === "string" ? labels?.get(entry) : undefined;
    return label && typeof entry === "string"
      ? {
          value: label.title,
          detail: [label.subtitle, arrived(label)?.text, entry].filter(Boolean).join(" · "),
        }
      : undefined;
  };
  const arrived = (label: { at?: string | undefined } | undefined): ToolReviewTime | undefined =>
    label?.at === undefined ? undefined : reviewTime(Date.parse(label.at));
  let total: number;
  let items: DetailItem[];
  if (toolName === APP_ACTION_REVIEW_TOOL && path === "" && args) {
    // An app action's Details read as the action and what it changes, as
    // the server found it, then each value the agent sent under a plain
    // label, set apart so a sent value never passes for a server fact.
    const all: DetailItem[] = [];
    // Only an action the catalog knows is named up here; any other id is
    // the agent's text and is listed with what it sent.
    const action =
      typeof args.id === "string" && knownAppAction?.(args.id) === true ? args.id : undefined;
    if (action)
      all.push({
        label: "Action",
        value: bound(
          /^[a-z][A-Za-z0-9]*$/.test(action.trim())
            ? toolReviewFieldLabel(action.trim())
            : action.trim().replace(/\s+/g, " "),
          4000,
        ),
        truncated: false,
      });
    for (const fact of context?.targetFacts ?? [])
      all.push({ label: fact.label, value: fact.value, truncated: false });
    const sentFrom = all.length;
    Object.entries(args).forEach(([key, entry], index) => {
      if (key === "id" && action !== undefined) return;
      const parentPath = fieldPointer(key, index);
      if (
        ["pathParameters", "query", "body"].includes(key) &&
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry)
      ) {
        Object.entries(entry).forEach(([name, item], position) =>
          all.push({
            label: bound(sentLabel(name), 256),
            ...preview(item, name, `${parentPath}${fieldPointer(name, position, parentPath)}`),
          }),
        );
        return;
      }
      all.push({
        label: bound(sentLabel(key), 256),
        ...preview(entry, key, parentPath),
      });
    });
    if (all.length > sentFrom)
      all.splice(sentFrom, 0, {
        label: "Sent by the agent",
        value: "The values below, as written",
        truncated: false,
      });
    total = all.length;
    items = all.slice(offset, offset + limit);
  } else if (Array.isArray(value)) {
    total = value.length;
    items = value.slice(offset, offset + limit).map((entry, index) => ({
      label: `${offset + index + 1}`,
      ...preview(entry, "", `${path}/${offset + index}`),
      ...labelled(entry),
    }));
  } else if (offset === 0 && labelled(value)) {
    total = 1;
    items = [{ label: "Message", ...labelled(value)! }];
  } else if (value && typeof value === "object") {
    const entries = Object.entries(value);
    // A message's Details lead with every link target it holds, so the card's
    // "Details lists every link" is true however many there are.
    const message = messageContent(value);
    const links = message ? (plainText(message.content, message.contentType).targets ?? []) : [];
    total = links.length + entries.length;
    const linkItems = links.slice(offset, offset + limit).map((target, index) => ({
      label: `Link ${offset + index + 1}`,
      value: bound(target, 4000),
    }));
    const start = Math.max(0, offset - links.length);
    const fieldItems = entries
      .slice(start, start + limit - linkItems.length)
      .map(([key, entry], position) => ({
        label: bound(
          (context?.fieldLabels && Object.hasOwn(context.fieldLabels, key)
            ? context.fieldLabels[key]
            : undefined) ?? toolReviewFieldLabel(key),
          256,
        ),
        ...preview(entry, key, `${path}${fieldPointer(key, start + position, path)}`),
      }));
    items = [...linkItems, ...fieldItems];
  } else {
    const text = valueText(value);
    total = Math.max(1, Math.ceil(text.length / 4000));
    items = Array.from({ length: Math.max(0, Math.min(limit, total - offset)) }, (_, index) => ({
      label: `Part ${offset + index + 1}`,
      value: text.slice((offset + index) * 4000, (offset + index + 1) * 4000),
    }));
  }
  const times = labels
    ? (Array.isArray(value) ? value.slice(offset, offset + limit) : [value]).flatMap(
        (entry) => arrived(labels.get(String(entry))) ?? [],
      )
    : [];
  return {
    path,
    items,
    ...(times.length > 0 ? { times } : {}),
    total,
    nextOffset: offset + limit < total ? offset + limit : null,
  };
}
