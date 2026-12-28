import type { ToolActionReview } from "@opengeni/sdk";
import type { OpenGeniText, ToolActionMessageKey } from "./messages/runtime";
import { localTimes } from "./tool-review-local-times";
import { formatWrittenTime } from "./ui/time-format";

type ToolReviewReasonCode = NonNullable<ToolActionReview["reasonCode"]>;
type ToolReviewField = ToolActionReview["fields"][number];
type ToolReviewSample = NonNullable<ToolActionReview["samples"]>[number];

/** A host message without an English default: an unset key comes back as itself. */
function hostText(t: OpenGeniText, key: ToolActionMessageKey): string | undefined {
  const value = (t as unknown as (key: string) => string)(key).trim();
  return value && value !== key ? value : undefined;
}

/** A tool's name without its server prefix (`server__create_event` → `create_event`). */
function leaf(toolName: string): string {
  const boundary = toolName.indexOf("__");
  return boundary >= 0 ? toolName.slice(boundary + 2) : toolName;
}

/** The host's title for a tool action (`toolAction.<toolName>.title`), when it set one. */
export function toolActionTitle(t: OpenGeniText, toolName: string | undefined): string | undefined {
  return toolName ? hostText(t, `toolAction.${leaf(toolName)}.title`) : undefined;
}

/**
 * The catalog's words for the titles the server writes for Gmail's actions
 * (`toolReviewAction` in contracts), by the exact title. Saved chats hold
 * those titles too, so a reader's own language reaches them as well.
 */
const WRITTEN_TITLES = {
  "Send email": "toolActionReview.title.sendEmail",
  "Send draft": "toolActionReview.title.sendDraft",
  "Create email draft": "toolActionReview.title.createDraft",
  "Update email draft": "toolActionReview.title.updateDraft",
  "Delete email draft": "toolActionReview.title.deleteDraft",
  "Create label": "toolActionReview.title.createLabel",
  "Update label": "toolActionReview.title.updateLabel",
  "Delete label": "toolActionReview.title.deleteLabel",
  "Move messages to Trash": "toolActionReview.title.trashMessages",
  "Move conversations to Trash": "toolActionReview.title.trashConversations",
  "Remove messages from Trash": "toolActionReview.title.restoreMessages",
  "Remove conversations from Trash": "toolActionReview.title.restoreConversations",
  "Update messages": "toolActionReview.title.updateMessages",
  "Update conversations": "toolActionReview.title.updateConversations",
} as const;

const COUNTED_TITLES = {
  "Move message to Trash": "toolActionReview.title.trashMessageCount",
  "Move conversation to Trash": "toolActionReview.title.trashConversationCount",
  "Remove message from Trash": "toolActionReview.title.restoreMessageCount",
  "Remove conversation from Trash": "toolActionReview.title.restoreConversationCount",
  "Update message": "toolActionReview.title.updateMessageCount",
  "Update conversation": "toolActionReview.title.updateConversationCount",
} as const;

const COUNTED_TITLE =
  /^(Move|Remove|Update) ([\d,]+) (message|conversation)s?( (?:to|from) Trash)?$/;

/** Gmail's tools with a title about emails; another service's messages can be chat messages. */
const EMAIL_TOOL =
  /^(batch_modify_messages|(modify|label|unlabel|trash|restore)_(message|thread))$/;

function writtenTitle(
  t: OpenGeniText,
  toolName: string | undefined,
  title: string,
): string | undefined {
  if (toolName && / (messages?|conversations?)\b/.test(title) && !EMAIL_TOOL.test(leaf(toolName)))
    return undefined;
  if (Object.hasOwn(WRITTEN_TITLES, title))
    return t(WRITTEN_TITLES[title as keyof typeof WRITTEN_TITLES]);
  const counted = COUNTED_TITLE.exec(title);
  if (!counted) return undefined;
  const [, verb, digits, noun, place = ""] = counted;
  const action = `${verb} ${noun}${place}`;
  if (!Object.hasOwn(COUNTED_TITLES, action)) return undefined;
  const count = Number(digits!.replaceAll(",", ""));
  return t(COUNTED_TITLES[action as keyof typeof COUNTED_TITLES], {
    count,
    number: count.toLocaleString(t.locale),
  });
}

/**
 * What an action is called where a person reads it: the host's own title,
 * else the catalog's words for a title the server is known to write, else
 * the title as it was saved.
 */
export function toolActionTitleInWords(
  t: OpenGeniText,
  toolName: string | undefined,
  title: string,
): string;
export function toolActionTitleInWords(
  t: OpenGeniText,
  toolName: string | undefined,
  title: string | undefined,
): string | undefined;
export function toolActionTitleInWords(
  t: OpenGeniText,
  toolName: string | undefined,
  title: string | undefined,
): string | undefined {
  return toolActionTitle(t, toolName) ?? (title && writtenTitle(t, toolName, title)) ?? title;
}

/**
 * The host's label for one argument of a tool action: that action's own
 * (`toolAction.<toolName>.field.<argument>`), else the one for every tool
 * (`toolField.<argument>`).
 */
export function toolActionFieldLabel(
  t: OpenGeniText,
  toolName: string | undefined,
  argument: string | undefined,
): string | undefined {
  if (!argument) return undefined;
  return (
    (toolName ? hostText(t, `toolAction.${leaf(toolName)}.field.${argument}`) : undefined) ??
    hostText(t, `toolField.${argument}`)
  );
}

function reasonText(t: OpenGeniText, code: ToolReviewReasonCode): string {
  switch (code) {
    case "asks_by_setting":
      return t("toolActionReview.reason.asksBySetting");
    case "asks_by_default":
      return t("toolActionReview.reason.asksByDefault");
    case "blocked_by_setting":
      return t("toolActionReview.yourPermissionSettingsBlockThis");
    case "blocked_by_conflict":
      return t("toolActionReview.reason.blockedByConflict");
    case "blocked_by_default":
      return t("toolActionReview.reason.blockedByDefault");
  }
}

/** An event's start and end, as calendar tools name them: "/start", or Google's "/start/dateTime". */
const EVENT_TIME_PATH = /\/(start|end)(\/date(Time)?)?$/;

/** An event's start or end as a readable time in the event's own zone; other text as it is. */
function fieldText(
  field: ToolReviewField,
  fields: readonly ToolReviewField[],
  t: OpenGeniText,
): string {
  const parent = field.path.slice(0, field.path.lastIndexOf("/") + 1);
  if (!EVENT_TIME_PATH.test(field.path) || field.protected || field.truncated) return field.preview;
  const zone = fields.find(
    (other) =>
      other.path.startsWith(parent) &&
      /^time_?zone$/i.test(other.path.slice(parent.length)) &&
      // How a review writes a null argument.
      other.preview !== "None",
  );
  return formatWrittenTime(
    field.preview,
    zone && !zone.protected && !zone.truncated ? zone.preview : undefined,
    t,
  );
}

/** What stands in the place of an email or conversation that couldn't be read. */
function sampleInWords(sample: ToolReviewSample, review: ToolActionReview, t: OpenGeniText) {
  if (!sample.unread) return sample;
  const { subtitle: _, ...unread } = sample;
  return {
    ...unread,
    title: t(
      sample.unread === "conversation"
        ? "toolActionReview.unreadConversation"
        : "toolActionReview.unreadEmail",
    ),
    ...(review.detailsAvailable ? { subtitle: t("toolActionReview.unreadInDetails") } : {}),
  };
}

/** The list with each entry as `change` returns it; the same list when none changed. */
function mapped<T>(list: T[], change: (entry: T) => T): T[] {
  const next = list.map(change);
  return next.some((entry, index) => entry !== list[index]) ? next : list;
}

/**
 * A review in the host's words: its own title and field labels for the
 * action when it set them, and the catalog's text for the reason, plain
 * yes or no values, an event's times and the plain approve button. Times the
 * review knows exactly read in the reader's own zone. Wording only: what is
 * approved never changes. Wording it twice changes nothing more.
 */
export function wordedToolActionReview(
  review: ToolActionReview,
  t: OpenGeniText,
  /** Defaults to the reader's own. */
  timeZone?: string,
): ToolActionReview {
  const title = toolActionTitleInWords(t, review.toolName, review.title);
  const approveLabel =
    review.approveLabelCode === "approve_action"
      ? t("approvalSurface.approveAction")
      : review.approveLabelCode === "allow"
        ? t("approvalSurface.allow")
        : review.approveLabel;
  const local = localTimes(review.times, t, timeZone);
  const fields = mapped(review.fields, (field) => {
    const label = toolActionFieldLabel(t, review.toolName, field.key) ?? field.label;
    const own = field.protected ? field.preview : local(field.preview);
    const preview =
      field.booleanValue !== undefined
        ? t(field.booleanValue ? "toolActionReview.yes" : "toolActionReview.no")
        : own === field.preview
          ? fieldText(field, review.fields, t)
          : own;
    return label === field.label && preview === field.preview
      ? field
      : { ...field, label, preview };
  });
  const samples =
    review.samples &&
    mapped(review.samples, (saved) => {
      const sample = sampleInWords(saved, review, t);
      const subtitle = sample.subtitle && local(sample.subtitle);
      return subtitle === sample.subtitle ? sample : { ...sample, subtitle };
    });
  const changes =
    review.changes &&
    mapped(review.changes, (change) => {
      const before = change.before && local(change.before);
      const after = change.after && local(change.after);
      return before === change.before && after === change.after
        ? change
        : { ...change, before, after };
    });
  const reason = review.reasonCode ? reasonText(t, review.reasonCode) : review.reason;
  if (
    title === review.title &&
    approveLabel === review.approveLabel &&
    fields === review.fields &&
    samples === review.samples &&
    changes === review.changes &&
    reason === review.reason
  )
    return review;
  return {
    ...review,
    title,
    approveLabel,
    fields,
    ...(samples ? { samples } : {}),
    ...(changes ? { changes } : {}),
    reason,
  };
}
