import type { WorkspaceWebhookEventType } from "@opengeni/sdk";

export type WebhookEventOption = {
  type: WorkspaceWebhookEventType;
  label: string;
  /** What happened, for the picker. */
  description: string;
};

export type WebhookEventGroup = {
  label: string;
  events: readonly WebhookEventOption[];
  /** Usage events exist only for workspace webhooks. */
  workspaceOnly?: boolean;
};

export const WEBHOOK_EVENT_GROUPS: readonly WebhookEventGroup[] = [
  {
    label: "Work",
    events: [
      {
        type: "turn.completed",
        label: "Turn completed",
        description: "The agent finished replying to a message.",
      },
      {
        type: "turn.failed",
        label: "Turn failed",
        description: "A reply stopped with an error.",
      },
      {
        type: "turn.cancelled",
        label: "Turn cancelled",
        description: "Someone stopped a reply.",
      },
      {
        type: "turn.superseded",
        label: "Turn superseded",
        description: "A new message took over a reply before it finished.",
      },
      {
        type: "session.status.changed",
        label: "Status changed",
        description: "A chat started, finished or began waiting.",
      },
    ],
  },
  {
    label: "Needs someone",
    events: [
      {
        type: "session.requiresAction",
        label: "Needs approval",
        description: "The agent waits for someone to approve a tool.",
      },
      {
        type: "session.humanInput.requested",
        label: "Question for the user",
        description: "The agent asked a question and waits for the answer.",
      },
      {
        type: "session.notification.posted",
        label: "Notification posted",
        description:
          "An agent, or Opengeni itself, posted or updated a notification for the user's inbox. Its origin says which.",
      },
      {
        type: "session.notification.withdrawn",
        label: "Notification withdrawn",
        description: "A notification was taken back. Its origin is that of the notification.",
      },
    ],
  },
  {
    label: "Calls",
    workspaceOnly: true,
    events: [
      {
        type: "session.agentCall.ringing",
        label: "Agent calling",
        description: "An agent is ringing someone's phone, so your app can ring too.",
      },
      {
        type: "session.agentCall.settled",
        label: "Agent call ended",
        description: "The call was answered, declined, missed or cancelled.",
      },
    ],
  },
  {
    label: "Usage",
    workspaceOnly: true,
    events: [
      {
        type: "usage.threshold_reached",
        label: "Usage threshold reached",
        description: "An allowance passed one of its warning levels.",
      },
      {
        type: "usage.exhausted",
        label: "Usage used up",
        description: "An allowance ran out, so new work is refused.",
      },
      {
        type: "usage.period_reset",
        label: "Usage period reset",
        description: "An allowance started a new period.",
      },
    ],
  },
  {
    label: "Meetings",
    events: [
      {
        type: "recording.started",
        label: "Recording started",
        description: "Someone started recording a meeting.",
      },
      {
        type: "recording.finished",
        label: "Recording finished",
        description: "A recording stopped and all its audio was uploaded.",
      },
      {
        type: "recording.transcript.ready",
        label: "Transcript ready",
        description: "A transcript finished, including re-runs on another model.",
      },
      {
        type: "recording.transcript.failed",
        label: "Transcript failed",
        description: "A transcript could not be made.",
      },
      {
        type: "recording.transcript.current_changed",
        label: "Transcript version switched",
        description: "Someone chose a different transcript version to show.",
      },
      {
        type: "recording.speakers.updated",
        label: "Speakers edited",
        description: "Someone named, merged or moved speakers, or edited the text.",
      },
      {
        type: "recording.notes.updated",
        label: "Notes updated",
        description: "Someone, or an agent, saved the meeting's written-up notes.",
      },
      {
        type: "recording.images.updated",
        label: "Images changed",
        description: "Someone added a photo or screenshot to the meeting, or removed one.",
      },
      {
        type: "recording.deleted",
        label: "Recording deleted",
        description: "A recording and its audio and transcripts were deleted.",
      },
    ],
  },
  {
    label: "Apps",
    workspaceOnly: true,
    events: [
      {
        type: "app.record.added",
        label: "Record added",
        description: "A record was added to an app's collection.",
      },
      {
        type: "app.record.changed",
        label: "Record changed",
        description: "A record in an app's collection was changed.",
      },
      {
        type: "app.record.removed",
        label: "Record removed",
        description: "A record was removed from an app's collection.",
      },
      {
        type: "app.sql.changed",
        label: "App database changed",
        description: "Rows were written to an app's SQL database.",
      },
    ],
  },
];

const ALL_EVENTS = WEBHOOK_EVENT_GROUPS.flatMap((group) => group.events);

export const DEFAULT_WEBHOOK_EVENTS: readonly WorkspaceWebhookEventType[] = [
  "turn.completed",
  "turn.failed",
  "session.requiresAction",
  "session.humanInput.requested",
];

export function webhookEventLabel(type: string): string {
  if (type === "webhook.test") return "Test event";
  return ALL_EVENTS.find((event) => event.type === type)?.label ?? type;
}

/** "Turn completed, Turn failed and 2 more", for a row's one line. */
export function webhookEventsSummary(types: readonly string[], shown = 2): string {
  const labels = WEBHOOK_EVENT_GROUPS.flatMap((group) => group.events)
    .filter((event) => types.includes(event.type))
    .map((event) => event.label);
  const unknown = types.filter((type) => !ALL_EVENTS.some((event) => event.type === type));
  const all = [...labels, ...unknown];
  if (all.length <= shown + 1) return all.join(", ");
  return `${all.slice(0, shown).join(", ")} and ${all.length - shown} more`;
}
