// The words on an inbox row. The icon and the section say what kind of item it
// is, so the row itself doesn't; VoiceOver hears the kind, since it can't see
// the icon.
import type { OpenGeniText } from "@opengeni/react/messages";
import { formatRelativeTime } from "@opengeni/react/time-format";
import { formatRelativeTime as formatShortAge } from "@opengeni/react/timeline-model";
import type { InboxEntry } from "@opengeni/sdk";

/**
 * How long ago, or until when a snoozed item stays hidden. `short` is the
 * row's "9m" beside the title, like Mail, and a snoozed row's "08:00" or
 * "Thu 08:00" (its section already says it's snoozed); screen readers hear
 * "9 min ago" and "Until 08:00".
 */
export function inboxRowWhen(
  t: OpenGeniText,
  item: InboxEntry,
  { short = false, now = Date.now() }: { short?: boolean; now?: number } = {},
): string {
  if (item.snoozedUntil === null || Date.parse(item.snoozedUntil) <= now) {
    const updatedAt = Date.parse(item.updatedAt);
    if (Number.isNaN(updatedAt)) return "";
    if (short) return formatShortAge(t, item.updatedAt, new Date(now));
    // An item stamped a little ahead of this clock was just now.
    return formatRelativeTime(Math.min(updatedAt, now), { now, text: t });
  }
  const until = new Date(item.snoozedUntil);
  const time = until.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  const today = until.toDateString() === new Date(now).toDateString();
  const weekday = until.toLocaleDateString(undefined, { weekday: "short" });
  if (short) return today ? time : `${weekday} ${time}`;
  return today
    ? t("native.timeline.inbox.untilTime", { time })
    : t("native.timeline.inbox.untilLocaledatestringTime", { localeDateString: weekday, time });
}

/** Who sent it and where it comes from, under the title. Empty when nothing adds to the title. */
export function inboxRowMeta(t: OpenGeniText, item: InboxEntry, workspace?: string): string {
  const parts: string[] = [];
  // Another member's agent sent it: say who, first.
  if (item.sender) parts.push(t("native.timeline.inbox.fromLabel", { label: item.sender.label }));
  if (item.kind === "approval" && item.serverQuestion) {
    parts.push(t("native.timeline.inbox.serverAsks", { server: item.serverQuestion.server }));
  }
  if (item.kind === "notification" && item.urgency === "time_sensitive") {
    parts.push(t("native.timeline.inbox.timeSensitive"));
  }
  if (item.kind === "goal_paused") parts.push(t("native.timeline.inbox.goalPaused"));
  // An approval's title says what it does; its body says where ("Gmail").
  // A server question's meta already says who asks.
  if (item.kind === "approval" && !item.serverQuestion && item.body) parts.push(item.body);
  // A reply's title is usually the chat's own title; don't say it twice.
  if (item.sessionAvailable !== false && item.sessionTitle !== item.title) {
    parts.push(item.sessionTitle ?? t("native.timeline.inbox.untitledSession"));
  }
  if (workspace) parts.push(workspace);
  if (item.kind === "question" && item.body) parts.push(item.body);
  return parts.join(" · ");
}

/** What VoiceOver reads for a row: title, kind, details, meta and the long time. */
export function inboxRowSpokenLabel(
  t: OpenGeniText,
  item: InboxEntry,
  meta: string,
  when: string,
  /** Who an approval reaches, before where it comes from. */
  details: readonly string[] = [],
): string {
  const kind =
    item.kind === "question"
      ? t("native.timeline.inbox.question")
      : item.kind === "reply"
        ? t("native.timeline.inbox.reply")
        : item.kind === "approval"
          ? t("native.timeline.inbox.approval")
          : "";
  return [item.title, kind, ...details, meta, when].filter(Boolean).join(", ");
}
