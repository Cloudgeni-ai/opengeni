// What a pending tool approval says to the person before they decide: a
// readable title, the account it acts on, its plain consequence and its
// fields, with the answer buttons in their words. Renderer-neutral, so the
// web approval card and the React Native one read the same; no DOM here.
import { toolReviewAction, toolReviewFields, type ToolActionReview } from "@opengeni/sdk";
import { decodeReviewArguments } from "@opengeni/contracts/tool-review-presentation";
import { dequal } from "dequal";
import { useEffect, useRef, useState } from "react";
import type { PendingApproval } from "./approvals";
import type { OpenGeniText } from "./messages/runtime";
import { toolDisplayName } from "./timeline/tool-display-name";
import { builtInToolStep } from "./timeline/tool-steps";
import { toolActionTitle, wordedToolActionReview } from "./tool-action-wording";

export { accessNeededWording } from "./auth-needed-presentation";

/** The tool a settings-through-chat action calls; its card asks a plain question. */
export const APP_ACTION_TOOL_NAME = "admin_action_call";

/** Fields that only identify the selection; the count, examples and details cover them. */
const SELECTION_PATHS = new Set([
  "/messageIds",
  "/messageId",
  "/threadId",
  "/addLabelIds",
  "/removeLabelIds",
  "/labelIds",
]);
/** Only shorten a review when the full set is one tap away in Details. */
export const VISIBLE_REVIEW_FIELDS = 6;
/** A card names at most this many of the records an action acts on. */
export const VISIBLE_REVIEW_SAMPLES = 3;
/** Long text on a card (a value, the consequence) shows this many lines, then "Show all". */
export const REVIEW_CLAMP_LINES = 6;
/** An email's text is what the person approves, so far more of it shows at once. */
const REVIEW_MESSAGE_CLAMP_LINES = 16;
/** How many lines a field's value shows before "Show all". */
export function reviewFieldLines(field: { path: string }): number {
  return ["/$email/textBody", "/$email/htmlBody", "/$event/description"].includes(field.path)
    ? REVIEW_MESSAGE_CLAMP_LINES
    : REVIEW_CLAMP_LINES;
}

/** The small icon beside each named record: chosen by what kind of records they are. */
export type ReviewSampleIcon = "mail" | "conversation" | "record";
/** The icon of the consequence line: a warning for some kinds, otherwise a plain note. */
export type ReviewConsequenceIcon = "irreversible" | "external" | "note";

export function reviewSampleIcon(
  review: Pick<ToolActionReview, "selectionKind">,
): ReviewSampleIcon {
  return review.selectionKind === "messages"
    ? "mail"
    : review.selectionKind === "threads"
      ? "conversation"
      : "record";
}

/**
 * A request that can only be declined does nothing, so its line is a plain
 * note whatever kind of action it was. One the account's owner decides can
 * still happen, and keeps its kind. The review's own `consequenceKind` is
 * untouched: it still keeps the action out of Approve all.
 */
export function reviewConsequenceIcon(
  review: Pick<ToolActionReview, "consequenceKind" | "availableActions" | "approvedBy">,
): ReviewConsequenceIcon {
  const declineOnly =
    review.availableActions.includes("reject") && !review.availableActions.includes("approve");
  if (declineOnly && review.approvedBy !== "account_owner") return "note";
  return review.consequenceKind ?? "note";
}

/**
 * The full arguments behind a card's details, indented for reading. Arguments
 * that arrive JSON-encoded are decoded once, so details never show an escaped
 * string; anything else is shown as it came.
 */
export function approvalArgumentsText(approval: PendingApproval): string {
  const value = approval.arguments ?? approval.raw ?? {};
  const decoded = decodeReviewArguments(value);
  if (decoded) return JSON.stringify(decoded, null, 2);
  return typeof value === "string" ? value : JSON.stringify(value, null, 2);
}

/**
 * The facts a review card lists, in the card's order: the records it acts on
 * (`samples`, with how many more the selection holds), the effects the title
 * does not already name, the fields shown and how many more aren't shown.
 * `selection` is the field behind a counted selection, which the card opens
 * as "View all"; the fields that only identify it are left out.
 */
export function reviewFacts(review: ToolActionReview) {
  const selection =
    review.selectionCount === undefined
      ? undefined
      : review.fields.find((field) =>
          ["/messageIds", "/messageId", "/threadId"].includes(field.path),
        );
  const fields = selection
    ? review.fields.filter((field) => !SELECTION_PATHS.has(field.path))
    : review.fields;
  // Every part of an email or event is what the person approves: none waits in Details.
  const shown = review.detailsAvailable
    ? fields.filter(
        (field, index) => index < VISIBLE_REVIEW_FIELDS || /^\/\$(email|event)\//.test(field.path),
      )
    : fields;
  const samples = (review.samples ?? []).slice(0, VISIBLE_REVIEW_SAMPLES);
  return {
    selection,
    samples,
    /** Records the selection holds beyond the named ones ("and 12 more"). */
    moreSamples:
      samples.length > 0 ? Math.max(0, (review.selectionCount ?? 0) - samples.length) : 0,
    sampleIcon: reviewSampleIcon(review),
    shown,
    hiddenFields: fields.length - shown.length + review.moreFields,
    // The title already names the main effect; list only the remaining ones.
    effects: review.effects.filter(
      (effect) => effect !== review.approveLabel && !review.title.startsWith(effect),
    ),
  };
}

/** What one read of an approval's review settled to, as its card shows it. */
export type ApprovalReviewOutcome =
  | { kind: "review"; review: ToolActionReview }
  | { kind: "legacy" }
  | { kind: "denied" }
  | { kind: "failed" };

/** One thing a waiting action does, as an inbox row names it ("To: kari@example.com"). */
export type ApprovalSummaryLine = { label?: string | undefined; value: string };

/**
 * What a waiting action would do, for a surface that shows a row instead of a
 * card: the records it acts on and the fields its card shows. Approving from a
 * row then approves something the person has seen.
 */
export function approvalSummary(t: OpenGeniText, review: ToolActionReview): ApprovalSummaryLine[] {
  const facts = reviewFacts(review);
  return [
    ...facts.samples.map((sample) => ({
      value: [sample.title, sample.subtitle].filter(Boolean).join(" · "),
    })),
    ...(facts.moreSamples > 0
      ? [
          {
            value: `${t("toolActionReview.and")} ${facts.moreSamples.toLocaleString(t.locale)} ${t("toolActionReview.more")}`,
          },
        ]
      : []),
    ...facts.effects.map((effect) => ({ value: effect })),
    ...facts.shown.map((field) => ({
      label: field.label,
      value: field.protected ? t("toolActionReview.hidden") : field.preview.trim(),
    })),
  ].filter((line) => line.value !== "");
}

/** What an inbox row shows of a waiting action before it is read whole in its chat. */
const ROW_LINES = 8;
const ROW_VALUE_CHARS = 280;
const ROW_VALUE_LINES = 6;

/**
 * `approvalSummary` cut to a row's size. `cut` says that something the person
 * would approve isn't in these lines: the row says so, and its Approve opens
 * the chat, where all of it can be read.
 */
export function approvalRowSummary(
  t: OpenGeniText,
  review: ToolActionReview,
): { lines: ApprovalSummaryLine[]; cut: boolean } {
  const whole = approvalSummary(t, review);
  const facts = reviewFacts(review);
  // What the review itself left out: text the server shortened, or fields it only counts.
  let cut =
    whole.length > ROW_LINES ||
    facts.hiddenFields > 0 ||
    // Someone it reaches may be missing from what the review could load.
    !approvalReach(review, t).complete ||
    facts.shown.some((field) => field.truncated && !field.protected);
  const lines = whole.slice(0, ROW_LINES).map((line) => {
    const start = line.value.split("\n").slice(0, ROW_VALUE_LINES).join("\n");
    const letters = [...start];
    if (start === line.value && letters.length <= ROW_VALUE_CHARS) return line;
    cut = true;
    return { ...line, value: `${letters.slice(0, ROW_VALUE_CHARS).join("").trimEnd()}…` };
  });
  return { lines, cut };
}

/** An approval listed outside its chat: the listed row's id and where its review is. */
export type ListedApproval = {
  id: string;
  workspaceId: string;
  sessionId: string;
  approvalId: string;
};

/**
 * The reviews of approvals listed outside their chats (the inbox), by row id,
 * each read once. A row whose review can't be read, or has none, stays
 * absent: it still names the action and opens its chat.
 */
export function useListedApprovalReviews(
  client: {
    getToolActionReview?:
      | ((workspaceId: string, sessionId: string, approvalId: string) => Promise<ToolActionReview>)
      | undefined;
  },
  approvals: readonly ListedApproval[],
): Readonly<Record<string, ToolActionReview>> {
  const [held, setHeld] = useState<{
    client: unknown;
    reviews: Readonly<Record<string, ToolActionReview>>;
  }>({ client, reviews: {} });
  const asked = useRef<{ client: unknown; ids: Set<string> }>({ client, ids: new Set() });
  useEffect(() => {
    if (asked.current.client !== client) asked.current = { client, ids: new Set() };
    const { ids } = asked.current;
    for (const approval of approvals) {
      if (!client.getToolActionReview || ids.has(approval.id)) continue;
      ids.add(approval.id);
      client
        .getToolActionReview(approval.workspaceId, approval.sessionId, approval.approvalId)
        .then((review) => {
          // A reused call id can return an earlier turn's review, which no longer waits.
          if (asked.current.client !== client || review.status !== "pending") return;
          setHeld((current) => ({
            client,
            reviews: {
              ...(current.client === client ? current.reviews : {}),
              [approval.id]: review,
            },
          }));
        })
        .catch(() => undefined);
    }
  }, [client, approvals]);
  return held.client === client ? held.reviews : NO_REVIEWS;
}

const NO_REVIEWS: Readonly<Record<string, ToolActionReview>> = {};

/** What reading an approval's review came to: the review, or the status it failed with. */
export function approvalReviewOutcome(
  approvalId: string,
  settled: { review: ToolActionReview | null | undefined } | { status: number | undefined },
): ApprovalReviewOutcome {
  if ("status" in settled) {
    if (settled.status === 404) return { kind: "legacy" };
    if (settled.status === 401 || settled.status === 403) return { kind: "denied" };
    return { kind: "failed" };
  }
  const { review } = settled;
  if (review === null || review === undefined) return { kind: "legacy" };
  return review.id === approvalId ? { kind: "review", review } : { kind: "failed" };
}

/** Still waiting, but its review offers no decision yet: worth reading again. */
export function reviewUndecidable(
  review: ToolActionReview | undefined,
): review is ToolActionReview {
  return (
    review?.status === "pending" &&
    !review.availableActions.includes("approve") &&
    !review.availableActions.includes("reject")
  );
}

const PERSON_SUFFIX = "(e?mails?|address(es)?|e?mailaddress(es)?|recipients?|list|ids?|userids?)?";
/** A field naming who gets the action, whatever a tool calls it: "to", "toRecipients", "attendees". */
const MAIN_PEOPLE_FIELD = new RegExp(
  `^((send|e?mail)?to|(add|remove|optional|required|additional|to|e?mail)?(recipient|attendee|invitee|guest|participant|signer)s?)${PERSON_SUFFIX}$`,
);
/** A field naming who gets a copy or the answer. It never says who the action is for. */
const OTHER_PEOPLE_FIELD = new RegExp(
  `^(add|remove|e?mail)?(cc|bcc|replyto)(recipient)?s?${PERSON_SUFFIX}$`,
);
const EMAIL_FIELD = /^e?mail(address(es)?|s)?$/;
const CHANNEL_FIELDS = new Set(["channel", "channelid", "channelname"]);
/** A "channel" that says how a message goes, not where. */
const DELIVERY_KIND = /^(e?mail|sms|text|push|whatsapp|voice|in[ _-]?app|none)$/i;
/** Where a message goes when its tool names a chat or a user instead of an address. */
const DESTINATION_FIELD =
  /^((to)?(chat|space|room|conversation|session|user|phone|phonenumber)(id|name)?s?|tonumbers?|(to)?receive(r|rid|id)s?)$/;
/** Who a file or record is shared with, and what they may do with it. */
const SHARE_FIELD = /^(type|roles?|scope|domain|allowfilediscovery)$/;
/** What a public reply says and answers. */
const PUBLIC_REPLY_FIELD = /^(text|inreplytoid)$/;
/** What the people named are sent or invited to. */
const SUBJECT_FIELDS = new Set(["subject", "title", "start", "end"]);
const SENDER_FIELD =
  "(from|sender|mailfrom|sendas|onbehalfof|account|mailbox|inbox)(id|name|user|e?mail|address|e?mailaddress)?|phonenumberid";
const SENDER = new RegExp(`^(${SENDER_FIELD})$`);
/**
 * Fields of a sending tool that name nobody it reaches: its sender, its text,
 * its files and what it answers. Every other field is shown, so an unusual
 * name for a recipient is never left out without a word.
 */
const QUIET_FIELD = new RegExp(
  [
    SENDER_FIELD,
    "usergooglee?mail",
    "(e?mail|message|text|html|plain|rich)?(message|text|body|content|html|markdown|comment)(text|html|type|format|plain)?",
    "(attachment|file|image|block)s?(ids?)?",
    "(message|thread|draft|inreplyto|replyto(message)?|parent)(id|ts)",
    "caption|references|(dynamic)?template(model|data|variables)",
    "inreplyto|savetosentitems|unfurl(links|media)|parsemode|format|timezone",
    "(is)?html|priority|importance|templateid|idempotencykey|track(opens|clicks)|(send|scheduled)at",
  ]
    .map((part) => `^(${part})$`)
    .join("|"),
);
/** What a tool can send that is no message to anyone. */
const NOT_A_MESSAGE =
  /^(webhooks?|inputs?|keys?|keystrokes?|characters?|terminal|commands?|events?|signals?|transactions?|query|http)$/;
/** "send request", "send http request": a request to a server, unlike a signature or friend request. */
const SERVER_REQUEST =
  /(^| )(re)?send( (https?|api|raw|rest|rpc|graphql|web|get|post|custom|json|tcp))* requests?$/;
/** "undo send email", "cancel send message": the opposite of sending. */
const TAKES_BACK = /(^| )(undo|cancel|stop|abort) (re)?send( |$)/;
/** "draft reply", "create reply draft", "delete message reply": works on an answer without sending it. */
const KEEPS_ANSWER =
  /(^| )drafts?( |$)|(^| )(update|edit|delete|remove|save|get|list|read|search)( .*)? (reply|forward)( |$)/;

/** "push text message", "create message": sends under another verb, unlike "create message template". */
const MESSAGE_VERB = /^(push|broadcast|post|create)$/;
const ABOUT_MESSAGES = /^(templates?|rules?|filters?|folders?|commit|drafts?|queues?|schemas?)$/;
/** "create notification channel", "create message batch": sets something up without sending it. */
const SETS_UP =
  /(^| )create alert notifications?$|(^| )create( .*)? (message|sms|dm)s? (thread|batch|campaign)(e?s)?$|(^| )notifications? (channel|polic(y|ie)|subscription|setting|preference|config(uration)?)s?$/;
/** The values a template is filled with. They're content, even when one is an address. */
const TEMPLATE = /^(dynamic)?template(model|data|variables)$/;

/** Microsoft Graph's "chats_createmessages": posts at once, unlike "me_createmessages", which saves a draft. */
const POSTS_TO_CHAT = /(^| )(chats|channels)( .*)? create(messages|replies)$/;
/** Microsoft Graph's sharing of a file: "drives_…_createlink", "drives_…_invite". */
const SHARES_FILE = /(^| )drives .*(createlink|create link|invite)$/;

type ToolReach = {
  sends: boolean;
  invites: boolean;
  shares: boolean;
  postsReply: boolean;
  replies: boolean;
  repliesToAll: boolean;
};

/** Whether a tool sends something to someone or invites them, read from its own name. */
function toolReach(toolName: string): ToolReach {
  const words = toolName
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  const has = (pattern: RegExp) => words.some((word) => pattern.test(word));
  const message = has(/^(g?mail|e?mail|message|draft|invit(e|ation)|sms|dm|whatsapp)s?$/);
  const phrase = words.join(" ");
  const send = has(/^(re)?send$/) && !TAKES_BACK.test(phrase);
  const answers = send || has(/^and$/) || !KEEPS_ANSWER.test(phrase);
  const repliesToAll = answers && (has(/^replyall$/) || /(^| )reply all( |$)/.test(phrase));
  const replies = repliesToAll || (answers && message && has(/^reply$/));
  return {
    sends:
      replies ||
      has(/^sendmail$/) ||
      POSTS_TO_CHAT.test(phrase) ||
      (answers && message && has(/^forward$/)) ||
      (has(/^(message|sms|dm|notification)s?$/) &&
        has(MESSAGE_VERB) &&
        !has(ABOUT_MESSAGES) &&
        !SETS_UP.test(phrase) &&
        !has(/^(update|edit|delete|remove|get|list|read|search)$/)) ||
      (send && (message || !(has(NOT_A_MESSAGE) || SERVER_REQUEST.test(phrase)))),
    invites: has(/^(invite|event|meeting|calendar)s?$/),
    shares: has(/^(permission|share|sharing|collaborator)s?$/) || SHARES_FILE.test(phrase),
    postsReply: /(^| )post reply( |$)/.test(phrase),
    replies,
    repliesToAll,
  };
}

/** One line of who an action reaches: people one by one, or plain text. */
export type ApprovalReachFact = {
  path: string;
  label: string;
  /** Everyone the field names, or its text as one value. */
  values: string[];
  people: boolean;
};

type ReviewField = ToolActionReview["fields"][number];
const ADDRESS = /^([^@]*<[^\s@<>]+@[^\s@<>]+>|[^\s@]+@[^\s@]+\.[^\s@]+)$/;
/** Exactly one person: a name with a comma in it is quoted. */
const ONE_ADDRESS =
  /^(("([^"\\]|\\.)*"|[^",@<>]*)\s*<[^\s@<>]+@[^\s@<>]+>|[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+)$/;
/** Lists and objects of a message that never hold a recipient. */
const HARMLESS_LIST =
  /^((attachment|file|image|block|tag|label)s?(ids?)?|references|(dynamic)?template(model|data|variables))$/;

/** A list or object the review only counts ("9 items", "3 fields"), so its content isn't known. */
function unreadable(field: { preview: string; truncated: boolean }): boolean {
  return field.truncated && /^[1-9][\d,]* (item|field)s?$/.test(field.preview);
}

/**
 * Who an action reaches and about what, for a surface that shows less than
 * the full card (the inbox): email recipients and subject, a meeting's guests,
 * a message's channel. In the card's order and words. Empty for an action that
 * names nobody. `complete` is false when somebody may be missing from it, and
 * then the surface must not offer Approve. `unread` names what the review says
 * it couldn't load ("Event", "Recipients").
 */
export function approvalReach(
  review: ToolActionReview,
  t: OpenGeniText,
): { facts: ApprovalReachFact[]; complete: boolean; unread: string[] } {
  const worded = wordedToolActionReview(review, t);
  const { toolName, moreFields } = worded;
  // An app action's title already asks its whole question.
  if (toolName === APP_ACTION_TOOL_NAME) return { facts: [], complete: true, unread: [] };
  const isUnread = (field: ReviewField) => field.path.startsWith("/$unread/");
  const unread = worded.fields.filter(isUnread).map((field) => field.label);
  const fields = worded.fields.filter((field) => !isUnread(field));
  const plain = (part: string) => part.toLowerCase().replace(/[^a-z]/g, "");
  const name = (field: { path: string; key?: string | undefined }) =>
    plain(field.key ?? field.path.split("/").pop() ?? "");
  const within = (field: ReviewField, pattern: RegExp) =>
    field.path
      .split("/")
      .slice(0, -1)
      .some((part) => pattern.test(plain(part)));
  // "account_id" says who sends, but not inside a "bcc".
  const quiet = (field: ReviewField) =>
    within(field, SENDER) ||
    within(field, TEMPLATE) ||
    (QUIET_FIELD.test(name(field)) &&
      !within(field, MAIN_PEOPLE_FIELD) &&
      !within(field, OTHER_PEOPLE_FIELD));
  const email = fields.some((field) => field.path.startsWith("/$email/"));
  const target = fields.some((field) => field.path.startsWith("/$target/"));
  const reach = toolReach(toolName ?? "");
  // A prepared email and stated target facts already say who the action reaches.
  const sends = reach.sends && !email && !target;
  // An empty value names nobody and hides nobody.
  const empty = (field: ReviewField) =>
    field.count === 0 || /^(None|0 fields)?$/.test(field.preview.trim());
  const namesPeople = (field: ReviewField) => {
    const key = name(field);
    if (field.booleanValue !== undefined || field.path.startsWith("/$target/")) return false;
    if (within(field, TEMPLATE)) return false;
    if (MAIN_PEOPLE_FIELD.test(key) || OTHER_PEOPLE_FIELD.test(key)) return true;
    if (within(field, SENDER)) return false;
    return (
      EMAIL_FIELD.test(key) ||
      (!quiet(field) &&
        !SUBJECT_FIELDS.has(key) &&
        !DESTINATION_FIELD.test(key) &&
        field.preview.includes("@") &&
        splitRecipients(field.preview).every((entry) => ADDRESS.test(entry)))
    );
  };
  // Elsewhere an address is only worth showing: a contact's email reaches nobody.
  const reaches = (field: ReviewField) =>
    sends ||
    reach.invites ||
    reach.shares ||
    MAIN_PEOPLE_FIELD.test(name(field)) ||
    OTHER_PEOPLE_FIELD.test(name(field));
  const isChannel = (field: ReviewField) =>
    CHANNEL_FIELDS.has(name(field)) && !empty(field) && !DELIVERY_KIND.test(field.preview.trim());
  const isDestination = (field: ReviewField) =>
    isChannel(field) ||
    (sends &&
      DESTINATION_FIELD.test(name(field)) &&
      !quiet(field) &&
      !empty(field) &&
      // "me" and an account's own address say who sends it.
      !/^(me|primary|default)$|@/i.test(field.preview.trim()));
  const channel = fields.some(isChannel);
  const people = fields.some((field) => namesPeople(field) && !empty(field));
  let complete = unread.length === 0;
  const facts = fields.flatMap((field): ApprovalReachFact[] => {
    const key = name(field);
    const text = { path: field.path, label: field.label, values: [field.preview], people: false };
    if (field.path.startsWith("/$target/")) {
      // A guest list reads like any other recipients; "3 guests" stays as it is.
      const listed = splitRecipients(field.preview);
      return [
        listed.length > 1 && listed.every((entry) => ONE_ADDRESS.test(entry))
          ? { ...text, values: listed, people: true }
          : text,
      ];
    }
    if (namesPeople(field)) {
      if (empty(field)) return [];
      const listed = splitRecipients(field.preview);
      if (field.protected || field.truncated) {
        if (reaches(field)) complete = false;
        // "9 items": the review keeps only how many there are.
        if (field.protected || unreadable(field)) return [text];
        // Cut text ends inside its last recipient, who is better left out than half named.
        const whole = listed.slice(0, -1);
        return whole.length > 0 ? [{ ...text, values: whole, people: true }] : [];
      }
      // A list the split read differently than the tool sends it is shown whole.
      const values =
        field.count !== undefined && field.count !== listed.length ? [field.preview] : listed;
      return values.length > 0 ? [{ ...text, values, people: true }] : [];
    }
    if (reach.shares && SHARE_FIELD.test(key) && !empty(field)) return [text];
    if (reach.postsReply && PUBLIC_REPLY_FIELD.test(key)) return [text];
    if (isDestination(field)) {
      if (field.truncated) complete = false;
      return [text];
    }
    if (people && SUBJECT_FIELDS.has(key)) return [text];
    if (channel && !people && (key === "message" || key === "text")) return [text];
    if (!sends || empty(field)) return [];
    if (field.booleanValue !== undefined) {
      // "Reply all" reaches people the call doesn't name.
      if (field.booleanValue && /all$/.test(key)) complete = false;
      // "Notify everyone" does say who gets it.
      return field.booleanValue && !quiet(field) ? [text] : [];
    }
    if (quiet(field)) {
      if (unreadable(field) && !HARMLESS_LIST.test(key) && !within(field, TEMPLATE))
        complete = false;
      return [];
    }
    // A cut subject still hides nobody; any other cut field may.
    if (field.truncated && !SUBJECT_FIELDS.has(key) && !HARMLESS_LIST.test(key)) complete = false;
    return [text];
  });
  // Any call but a prepared email, which lists its recipients first, may name
  // somebody in the fields the review leaves out. Target facts only say who an
  // event or chat reaches now, not whom the call adds.
  if (
    !email &&
    (sends ||
      (target && reach.invites) ||
      fields.some((field) => namesPeople(field) && !empty(field) && reaches(field))) &&
    moreFields > 0
  )
    complete = false;
  if (sends) {
    const destination = fields.some(isDestination);
    const main = fields.some(
      (field) =>
        namesPeople(field) &&
        !empty(field) &&
        (MAIN_PEOPLE_FIELD.test(name(field)) || EMAIL_FIELD.test(name(field))),
    );
    if (!main && !destination) complete = false;
    // A reply also goes to whoever wrote the message, which only its ID says.
    const answers = fields.some((field) => /^(message|thread|e?mail)id$/.test(name(field)));
    if (reach.repliesToAll || (reach.replies && answers && !destination)) complete = false;
  }
  return { facts, complete, unread };
}

/**
 * "Kari <kari@example.com>, "Berg, Ola" <ola@example.com>" → one entry each.
 * Nothing is dropped: text that can't be told apart stays in one entry.
 */
export function splitRecipients(text: string): string[] {
  const parts: string[] = [];
  let part = "";
  let quoted = false;
  let address = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted && char === "\\") {
      part += char + (text[index + 1] ?? "");
      index += 1;
      continue;
    }
    if (char === '"' && !address) quoted = !quoted;
    else if (char === "<" && !quoted) address = true;
    else if (char === ">" && !quoted) address = false;
    // A line break separates people too, unless it only wraps one before their address.
    const newLine = char === "\n" && !/^\s*</.test(text.slice(index + 1));
    if ((char === "," || char === ";" || newLine) && !quoted && !address) {
      parts.push(part);
      part = "";
    } else part += char;
  }
  if (quoted || address) return [text.trim()].filter(Boolean);
  parts.push(part);
  const entries = parts.map((entry) => entry.trim()).filter(Boolean);
  if (!entries.some((entry) => entry.includes("@"))) return entries;
  // "Berg, Ola <ola@example.com>" without quotes is one person, not two.
  const people: string[] = [];
  let pending = "";
  for (const entry of entries) {
    pending = pending ? `${pending}, ${entry}` : entry;
    if (!entry.includes("@")) continue;
    people.push(pending);
    pending = "";
  }
  if (pending) people.push(pending);
  return people;
}

/** Access an action's account lacks, which approving asks its provider for first. */
export type ApprovalAccessNeeded = NonNullable<ToolActionReview["accessNeeded"]>;

/**
 * The access an action's account still lacks, read before a surface without
 * the provider's consent step (the inbox) approves it: approving such an
 * action would use the decision up on a call that is sure to fail. Null when
 * nothing is missing, or when the server keeps no review of the action.
 */
export async function approvalAccessMissing(
  client: {
    getToolActionReview: (
      workspaceId: string,
      sessionId: string,
      approvalId: string,
    ) => Promise<ToolActionReview>;
  },
  approval: { workspaceId: string; sessionId: string; approvalId: string },
): Promise<ApprovalAccessNeeded | null> {
  try {
    const review = await client.getToolActionReview(
      approval.workspaceId,
      approval.sessionId,
      approval.approvalId,
    );
    return review.accessNeeded ?? null;
  } catch (error) {
    if ((error as { status?: unknown } | null)?.status === 404) return null;
    throw error;
  }
}

/**
 * Whether access a review asked for was since allowed on the same account. A
 * review is read once, so after the first consent the other waiting actions
 * on that account no longer ask the provider again.
 */
export function accessAlreadyAllowed(
  access: ApprovalAccessNeeded,
  allowed: Readonly<Record<string, readonly string[]>>,
): boolean {
  const scopes = allowed[access.connectionId];
  return scopes !== undefined && access.scopes.every((scope) => scopes.includes(scope));
}

/**
 * Which bulk decisions include an approval: exactly the buttons its own card
 * offers without asking for anything more. `outcome` is undefined while its
 * review is still being read, which includes it in neither.
 */
export function bulkApprovalDecisions(
  approval: PendingApproval,
  review: { loader: boolean; outcome?: ApprovalReviewOutcome | undefined },
  /** Access the person already allowed here since the review was read. */
  accessAllowed: (access: ApprovalAccessNeeded) => boolean = () => false,
): { approve: boolean; reject: boolean } {
  // A server's question is answered on its own card; it can only be declined in bulk.
  if (approval.elicitation) return { approve: false, reject: true };
  const recoverable = approval.arguments !== undefined;
  if (!review.loader) return { approve: recoverable, reject: true };
  const outcome = review.outcome;
  if (!outcome || outcome.kind === "denied") return { approve: false, reject: false };
  if (outcome.kind === "legacy") return { approve: recoverable, reject: true };
  if (outcome.kind === "failed") return { approve: false, reject: true };
  const saved = outcome.review;
  if (saved.status !== "pending") return { approve: false, reject: false };
  return {
    // Access its account lacks is asked for on the action's own card.
    approve:
      saved.availableActions.includes("approve") &&
      (!saved.accessNeeded || accessAllowed(saved.accessNeeded)),
    reject: saved.availableActions.includes("reject"),
  };
}

/**
 * Whether a stack of waiting actions offers Approve all. Never while any of
 * their reviews says its action can't be undone or reaches outside
 * (`consequenceKind`): each of those is approved on its own card. A host's
 * `allowApproveAll` can only hide it further (`false` hides it always).
 * Decline all is unaffected.
 */
export function approveAllOffered(
  outcomes: Iterable<ApprovalReviewOutcome | undefined>,
  allowApproveAll = true,
): boolean {
  if (!allowApproveAll) return false;
  for (const outcome of outcomes) {
    if (outcome?.kind === "review" && outcome.review.consequenceKind !== undefined) return false;
  }
  return true;
}

/**
 * The action a bulk run decides next, as the person saw it when they pressed
 * Approve all or Decline all: `undefined` once it has gone from `waiting` or
 * changed in any way since (its arguments, its question), so a run never
 * decides something nobody reviewed.
 */
export function unchangedApproval(
  seen: PendingApproval,
  waiting: readonly PendingApproval[],
): PendingApproval | undefined {
  const current = waiting.find((approval) => approval.id === seen.id);
  return current && dequal(current, seen) ? current : undefined;
}

/** A tool's readable name: "batch_modify_messages" → "Modify messages". */
export function formatApprovalToolName(t: OpenGeniText, name: string): string {
  return name.includes("__") || /^[a-f0-9]{64}$/.test(name) || builtInToolStep(name)
    ? toolDisplayName(t, name, undefined, "running")
    : humanToolName(name.replaceAll("_", " ").replaceAll(".", " › "));
}

/** "batch modify messages" → "Modify messages": how a call is grouped is not what it does. */
function humanToolName(name: string): string {
  const phrase = name.replace(/^batch\s+/i, "").trim();
  return phrase ? phrase.charAt(0).toUpperCase() + phrase.slice(1) : name;
}

/** The tool the approval is for, as the runtime displays it. */
export function approvalToolName(approval: PendingApproval): string {
  return approval.display?.toolName ?? approval.name;
}

/**
 * An app action's card asks the person a plain question ("Invite … to your
 * organization?"), so its buttons answer it: Allow or Cancel. Null for other
 * tools, which keep the host's approve and decline words.
 */
export function approvalAnswerLabels(
  t: OpenGeniText,
  toolName: string,
): { approve: string; reject: string } | null {
  return toolName === APP_ACTION_TOOL_NAME
    ? { approve: t("approvalSurface.allow"), reject: t("approvalSurface.cancel") }
    : null;
}

/**
 * The facts the server read about what an app action changes, carried beside
 * the approval's display (`targetFacts`), bounded as the review saves them.
 */
function approvalTargetFacts(approval: PendingApproval): {
  targetFacts?: Array<{ label: string; value: string }>;
} {
  const raw = approval.raw;
  const list =
    raw && typeof raw === "object" && Array.isArray((raw as { targetFacts?: unknown }).targetFacts)
      ? ((raw as { targetFacts: unknown[] }).targetFacts as unknown[])
      : [];
  const targetFacts = list.slice(0, 12).flatMap((fact) => {
    const { label, value } = (fact ?? {}) as { label?: unknown; value?: unknown };
    return typeof label === "string" &&
      typeof value === "string" &&
      label.trim() &&
      value.trim() &&
      label.length <= 64 &&
      value.length <= 256
      ? [{ label: label.trim(), value: value.trim() }]
      : [];
  });
  return targetFacts.length > 0 ? { targetFacts } : {};
}

/**
 * The review a pending approval shows from its own arguments, before (or
 * without) the server's versioned review. It never changes what is approved.
 */
export function pendingApprovalReview(
  approval: PendingApproval,
  options: {
    formatToolName: (name: string) => string;
    approveLabel: string;
    /** While loading, use the host's words and account without deriving facts from the call. */
    titleOnly?: { t: OpenGeniText; hasHostFormatter: boolean } | undefined;
  },
): ToolActionReview {
  const toolName = approvalToolName(approval);
  const { titleOnly, formatToolName } = options;
  const args = titleOnly ? undefined : approval.arguments;
  // A host formatter can localize a supplied title. The SDK's default humanizer
  // cannot, so it must not replace a title the runtime already supplied.
  const hostTitle =
    titleOnly &&
    (toolActionTitle(titleOnly.t, toolName) ??
      (titleOnly.hasHostFormatter ? formatToolName(toolName).trim() : undefined));
  const context = {
    kind: "generic" as const,
    title:
      hostTitle ||
      (approval.display?.title ??
        (titleOnly ? formatApprovalToolName(titleOnly.t, toolName) : formatToolName(toolName))),
    ...(!titleOnly && approvalTargetFacts(approval)),
  };
  // The host's approve word is given here, so the plain default's code is not kept.
  const { approveLabelCode: _plainDefault, ...action } = toolReviewAction(toolName, args, context);
  return {
    version: 1,
    id: approval.id,
    actionDigest: "",
    revision: "legacy",
    status: "pending",
    ...action,
    toolName,
    ...(approval.display?.accountLabel ? { accountLabel: approval.display.accountLabel } : {}),
    ...toolReviewFields(args, context, toolName),
    reason: "",
    createdAt: "",
    updatedAt: "",
    approveLabel: options.approveLabel,
    availableActions: approval.arguments === undefined ? [] : ["approve", "reject"],
    detailsAvailable: args !== undefined,
  };
}
