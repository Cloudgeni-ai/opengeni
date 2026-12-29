import {
  EVENT_TYPE_NAMES,
  WORKSPACE_WEBHOOK_EVENT_TYPES,
  type EventTypeDescriptor,
  type RecordingEventData,
  type RecordingEventType,
} from "@opengeni/contracts";
import type { EventFieldKind, EventSourceShapes, EventTypeShape } from "./event-data-shapes";
import { oneLine, type NormalizedEventInput } from "./normalize";

/**
 * Things that happen in Opengeni itself as automation events, for the
 * "This workspace" source: the types workspace webhooks send, by the same
 * names, apart from the few listed in NOT_OFFERED.
 *
 * Meeting recording facts carry what a webhook receives (ids, states and
 * counts, never transcript text) plus the recording's title, which the
 * reading person may see, and whether that person recorded it. A browser
 * recording is one an agent made, and notes an agent saved name its chat, so
 * those events count as Opengeni's own.
 *
 * Chat and usage facts come from workspace_activity_events (migration 1105):
 * a chat finished, failed, was stopped, waits for an approval, asked a
 * question or sent a notification, and usage thresholds. A chat event counts
 * as Opengeni's own when an automation run caused it, and carries that run's
 * chain depth. App data changes (migration 1519) come from the same table:
 * records added, changed or removed in an App's collection and App SQL
 * writes, with the same causation and chain depth.
 *
 * Every event says in `data.visibility` whether everyone in the workspace may
 * see what it is about (`workspace`) or only the source's owner may
 * (`private`: their private meeting or chat, an Only me App, a member's
 * usage). A run caused by a private event is an Only me chat for the
 * automation's owner, whatever the automation's own visibility, and the run
 * history hides what it was about from everyone else (event-triggers.ts in
 * @opengeni/db, `ownerOnly`).
 */

/** One recording fact as the feed keeps it in a delivery body. */
export type WorkspaceRecordingFact = {
  id: string;
  recordingId: string;
  type: string;
  data: Record<string, unknown>;
  occurredAt: string;
  title: string | null;
  purpose: string | null;
  /** Absent in bodies stored before it existed: then `data.visibility` decides. */
  sharedWithWorkspace?: boolean | undefined;
  /** A credential limited to selected workspaces caused it; absent when none did. */
  limitedCredential?: boolean;
};

type CatalogEntry = { description: string };

/** "Meeting transcript ready": an event's summary opens with the name people pick it by. */
function workspaceEventName(type: string): string {
  const names = EVENT_TYPE_NAMES.workspace;
  return Object.hasOwn(names, type) ? names[type]! : type;
}

type WorkspaceEventType = (typeof WORKSPACE_WEBHOOK_EVENT_TYPES)[number];

/**
 * Webhook types a trigger can't listen for, and why. Every webhook type is a
 * recording type, an activity type or listed here, so a new one is a
 * conscious decision.
 */
const NOT_OFFERED = {
  "session.status.changed": "Too frequent; the turn types cover what it means",
  "session.notification.withdrawn": "Only bookkeeping",
  "session.agentCall.ringing": "A call is for the phone it rings, not for automations",
  "session.agentCall.settled": "Its outcome goes back to the chat that called",
  "turn.superseded": "The new message's turn carries on the chat's work",
} as const satisfies Partial<Record<WorkspaceEventType, string>>;

type ActivityEventType = Exclude<WorkspaceEventType, RecordingEventType | keyof typeof NOT_OFFERED>;

/**
 * Every `data` field an activity event carries, and its kind. An event
 * carries no others (migration 1105 and app-activity-events.ts in
 * @opengeni/db write them), so a trigger condition on any other field is
 * refused: it could never match. A new field goes here first.
 */
const ACTIVITY_DATA_KINDS = {
  "data.visibility": "text",
  "data.sessionId": "text",
  "data.turnId": "text",
  "data.chatTitle": "text",
  "data.startedByYou": "boolean",
  "data.automationId": "text",
  "data.automationRunId": "text",
  "data.answerExcerpt": "text",
  "data.error.code": "text",
  "data.error.message": "text",
  "data.reason": "text",
  "data.tools": "list",
  "data.questions": "list",
  "data.title": "text",
  "data.bodyExcerpt": "text",
  "data.recipientSubjectId": "text",
  "data.forYou": "boolean",
  "data.scope": "text",
  "data.usedCredits": "number",
  "data.limitCredits": "number",
  "data.period": "text",
  "data.periodEnd": "text",
  "data.threshold": "number",
  "data.appId": "text",
  "data.appTitle": "text",
  "data.writtenByYou": "boolean",
  "data.writer": "text",
  "data.collection": "text",
  "data.change": "text",
  "data.recordId": "text",
  "data.recordKey": "text",
  "data.version": "number",
  "data.recordOwnerSubjectId": "text",
  "data.record": "object",
  "data.recordTruncated": "boolean",
  "data.query": "text",
  "data.rowsWritten": "number",
} as const satisfies Record<string, EventFieldKind>;

type ActivityField = keyof typeof ACTIVITY_DATA_KINDS;

type Field = [ActivityField, string];

const VISIBILITY_FIELD: Field = [
  "data.visibility",
  "workspace when everyone in the workspace may see it, otherwise private; a private event runs in an Only me chat",
];

const CHAT_FIELDS: Field[] = [
  VISIBILITY_FIELD,
  ["data.sessionId", "The chat, for the chat tools"],
  ["data.turnId", "The turn in that chat"],
  ["data.chatTitle", "The chat's title"],
  [
    "data.startedByYou",
    "true when it ran for you: your own message, your agent or your own automation",
  ],
  ["data.automationId", "The automation whose run caused it; absent when a person's work did"],
  ["data.automationRunId", "That automation's run"],
];

const USAGE_FIELDS: Field[] = [
  VISIBILITY_FIELD,
  ["data.scope", "workspace for the workspace's limit, member for one member's"],
  ["data.forYou", "true when it is about your own limit"],
  ["data.usedCredits", "Credits used in this period"],
  ["data.limitCredits", "The limit, in credits"],
  ["data.period", "The usage period"],
  ["data.periodEnd", "When the usage period ends"],
];

const THRESHOLD_FIELD: Field = [
  "data.threshold",
  "The share of the limit reached, such as 0.8; 1 is the whole limit",
];

const APP_FIELDS: Field[] = [
  VISIBILITY_FIELD,
  ["data.appId", "The app, for the app tools"],
  ["data.appTitle", "The app's title"],
  [
    "data.writtenByYou",
    "true when the change was made for you: by you, your agent or your own automation",
  ],
  ["data.writer", "Who wrote it: user, guest, agent, schedule, service or other"],
  ["data.automationId", "The automation whose run made the change; absent when a person did"],
  ["data.automationRunId", "That automation's run"],
];

const APP_RECORD_FIELDS: Field[] = [
  ...APP_FIELDS,
  ["data.collection", "The collection the record is in"],
  ["data.recordId", "The record's id"],
  ["data.recordKey", "The record's key, if it has one"],
  ["data.version", "The record's version after the change"],
  ["data.recordOwnerSubjectId", "The person who owns the record, when a person does"],
  ["data.record", "The record's data (up to 4 KB; larger records set data.recordTruncated)"],
];

const APP_RECORD_ALSO_CARRIES: ActivityField[] = ["data.change", "data.recordTruncated"];

/** An activity type: its description, the fields worth matching, and any others it carries. */
type ActivityEntry = CatalogEntry & { fields: Field[]; alsoCarries?: ActivityField[] };

const ACTIVITY_TYPES: Record<ActivityEventType, ActivityEntry> = {
  "turn.completed": {
    description: "A chat finished its work",
    fields: [
      ...CHAT_FIELDS,
      ["data.answerExcerpt", "The first 1,000 characters of the final answer"],
    ],
  },
  "turn.failed": {
    description: "A chat stopped with an error",
    fields: [
      ...CHAT_FIELDS,
      ["data.error.code", "The error's code, if it has one"],
      ["data.error.message", "A short description of the error"],
    ],
  },
  "turn.cancelled": {
    description: "Someone stopped a chat",
    fields: [...CHAT_FIELDS, ["data.reason", "Why it was stopped, if known"]],
  },
  "session.requiresAction": {
    description: "A chat is waiting for a tool approval",
    fields: [...CHAT_FIELDS, ["data.tools", "The tools waiting for approval, at most 10"]],
  },
  "session.humanInput.requested": {
    description: "A chat asked a person a question",
    fields: [...CHAT_FIELDS, ["data.questions", "The questions asked, at most 5"]],
  },
  "session.notification.posted": {
    description: "An agent sent someone a notification",
    fields: [
      ...CHAT_FIELDS,
      ["data.title", "The notification's title"],
      ["data.bodyExcerpt", "The start of its text"],
      ["data.forYou", "true when it was sent to you"],
    ],
    alsoCarries: ["data.recipientSubjectId"],
  },
  "usage.threshold_reached": {
    description: "Usage passed a configured share of a usage limit",
    fields: [...USAGE_FIELDS, THRESHOLD_FIELD],
  },
  "usage.exhausted": {
    description: "A usage limit was used up",
    fields: [...USAGE_FIELDS, THRESHOLD_FIELD],
  },
  "usage.period_reset": {
    description: "A new usage period started",
    fields: USAGE_FIELDS,
  },
  "app.record.added": {
    description: "A record was added to an app's collection",
    fields: APP_RECORD_FIELDS,
    alsoCarries: APP_RECORD_ALSO_CARRIES,
  },
  "app.record.changed": {
    description: "A record in an app's collection was changed",
    fields: APP_RECORD_FIELDS,
    alsoCarries: APP_RECORD_ALSO_CARRIES,
  },
  "app.record.removed": {
    description: "A record was removed from an app's collection",
    fields: APP_RECORD_FIELDS,
    alsoCarries: APP_RECORD_ALSO_CARRIES,
  },
  "app.sql.changed": {
    description: "Rows were written to an app's SQL database",
    fields: [
      ...APP_FIELDS,
      ["data.query", "The saved query that wrote, if one did"],
      ["data.rowsWritten", "How many rows were written"],
    ],
  },
};

/** Every recording event type, so a new one can't be left out of the source. */
const RECORDING_TYPES: Record<RecordingEventType, CatalogEntry> = {
  "recording.started": { description: "A meeting recording started" },
  "recording.finished": {
    description: "A meeting recording finished",
  },
  "recording.transcript.ready": {
    description: "A meeting's transcript is ready to read",
  },
  "recording.transcript.failed": {
    description:
      "A meeting's transcript could not be made, or a newer one replaced it first (errorCode superseded)",
  },
  "recording.transcript.current_changed": {
    description: "A meeting's current transcript was replaced",
  },
  "recording.speakers.updated": {
    description: "Who spoke in a meeting was changed",
  },
  "recording.notes.updated": {
    description: "A meeting's notes were saved, by a person or an agent",
  },
  "recording.images.updated": {
    description: "An image was added to a meeting or removed from it",
  },
  "recording.deleted": {
    description: "A meeting recording was deleted",
  },
};

/**
 * Every `data` field a recording event carries, and its kind: what the
 * database writes (RecordingEventData, which every event is written as) and
 * what the event adds for the person whose source reads it.
 */
const RECORDING_DATA_KINDS = {
  recordingId: "text",
  ownerSubjectId: "text",
  visibility: "text",
  externalRef: "text",
  purpose: "text",
  state: "text",
  startedAt: "text",
  trackCount: "number",
  durationMilliseconds: "number",
  versionId: "text",
  interrupted: "boolean",
  versionNumber: "number",
  providerId: "text",
  model: "text",
  segmentCount: "number",
  languages: "list",
  errorCode: "text",
  previousVersionId: "text",
  noteKind: "text",
  noteRevision: "number",
  sessionId: "text",
  imageId: "text",
  imageChange: "text",
  imageCount: "number",
  title: "text",
  recordedByYou: "boolean",
} as const satisfies Record<keyof RecordingEventData | "title" | "recordedByYou", EventFieldKind>;

type RecordingField = `data.${keyof typeof RECORDING_DATA_KINDS}`;

const RECORDING_FIELDS: Array<[RecordingField, string]> = [
  ["data.title", "The recording's title"],
  ["data.purpose", "meeting, or browser for a browser tab an agent recorded"],
  ["data.recordingId", "The recording, for the meeting tools"],
  [
    "data.visibility",
    "workspace when it is shared with the workspace, otherwise private; a private meeting runs in an Only me chat",
  ],
  ["data.ownerSubjectId", "Who recorded it"],
  ["data.recordedByYou", "true when you recorded it, false when someone shared it with you"],
  ["data.externalRef", "The id the recording app gave it, if any"],
];

/** Fields only some types carry. */
const TYPE_FIELDS: Partial<Record<RecordingEventType, Array<[RecordingField, string]>>> = {
  "recording.notes.updated": [
    ["data.noteRevision", "The notes' revision; each save adds one"],
    ["data.sessionId", "The chat whose agent saved them; null when a person did"],
  ],
  "recording.images.updated": [
    ["data.imageId", "The image added or removed"],
    ["data.imageChange", "added or removed"],
    ["data.imageCount", "How many images the meeting has now"],
  ],
};

function recordingEntry(type: string): CatalogEntry | undefined {
  return Object.hasOwn(RECORDING_TYPES, type)
    ? RECORDING_TYPES[type as RecordingEventType]
    : undefined;
}

function activityEntry(type: string): ActivityEntry | undefined {
  return Object.hasOwn(ACTIVITY_TYPES, type)
    ? ACTIVITY_TYPES[type as ActivityEventType]
    : undefined;
}

/** A type's description, the fields worth matching, and every data field it carries with its kind. */
function offeredFields(type: WorkspaceEventType): {
  description: string;
  fields: Array<[string, string]>;
  kinds: Map<string, EventFieldKind>;
} | null {
  const activity = activityEntry(type);
  if (activity) {
    const carried = [...activity.fields.map(([field]) => field), ...(activity.alsoCarries ?? [])];
    return {
      description: activity.description,
      fields: activity.fields,
      kinds: new Map(carried.map((field) => [field, ACTIVITY_DATA_KINDS[field]])),
    };
  }
  const recording = recordingEntry(type);
  if (!recording) return null;
  return {
    description: recording.description,
    fields: [...RECORDING_FIELDS, ...(TYPE_FIELDS[type as RecordingEventType] ?? [])],
    // Every recording event is written as RecordingEventData, whose keys one type sets is
    // up to its writer, so each may carry any of them.
    kinds: new Map(
      Object.entries(RECORDING_DATA_KINDS).map(([key, kind]) => [`data.${key}`, kind]),
    ),
  };
}

let shapes: EventSourceShapes | undefined;

/**
 * What a "This workspace" trigger can match: the types above and nothing
 * else, and each type's data fields, all of them known, with their kinds.
 */
export function workspaceEventShapes(): EventSourceShapes {
  shapes ??= {
    closedTypes: true,
    types: new Map(
      WORKSPACE_WEBHOOK_EVENT_TYPES.flatMap((type) => {
        const entry = offeredFields(type);
        if (!entry) return [];
        const shape: EventTypeShape = {
          kinds: entry.kinds,
          listed: entry.fields.map(([field]) => field),
          complete: true,
        };
        return [[type, shape] as const];
      }),
    ),
  };
  return shapes;
}

/** The webhook types a "This workspace" trigger can't listen for. */
export function workspaceEventTypesNotOffered(): readonly string[] {
  return Object.keys(NOT_OFFERED);
}

/** The event types a "This workspace" source offers, in the webhook list's order. */
export function workspaceEventTypeCatalog(): EventTypeDescriptor[] {
  return WORKSPACE_WEBHOOK_EVENT_TYPES.flatMap((type) => {
    const entry = offeredFields(type);
    if (!entry) return [];
    return [
      {
        type,
        description: entry.description,
        fields: entry.fields.map(([field, description]) => ({ field, description })),
        argumentsSchema: null,
        available: true,
        unavailableReason: null,
        unavailableReasonCode: null,
        unavailableReasonDetail: null,
      },
    ];
  });
}

/** Opengeni made it: an agent's browser recording, or notes an agent saved. */
function madeByOpengeni(fact: WorkspaceRecordingFact): boolean {
  if (fact.purpose === "browser") return true;
  return fact.type === "recording.notes.updated" && typeof fact.data.sessionId === "string";
}

/**
 * An event's data with its `visibility` first, so it survives when the
 * stored data has to be cut down to its first scalars; a value the fact's
 * own data carried never overrides it.
 */
function withVisibility(shared: boolean, data: Record<string, unknown>): Record<string, unknown> {
  const { visibility: _ignored, ...rest } = data;
  return { visibility: shared ? "workspace" : "private", ...rest };
}

/**
 * One recording fact as a normalized event for the person whose source read
 * it: `viewerSubjectId` is that source's owner.
 */
export function workspaceRecordingEvent(
  fact: WorkspaceRecordingFact,
  viewerSubjectId: string | null,
): NormalizedEventInput {
  const what = workspaceEventName(fact.type);
  const title = fact.title ? oneLine(fact.title, 300) : null;
  const shared = fact.sharedWithWorkspace ?? fact.data.visibility === "workspace";
  return {
    externalId: fact.id,
    type: fact.type,
    occurredAt: new Date(fact.occurredAt),
    subject: title,
    summary: title ? `${what}: ${title}` : what,
    url: null,
    actor: { kind: madeByOpengeni(fact) ? "opengeni" : "unknown", name: null },
    data: withVisibility(shared, {
      ...fact.data,
      recordingId: fact.recordingId,
      ...(title ? { title } : {}),
      ...(fact.purpose ? { purpose: fact.purpose } : {}),
      recordedByYou: viewerSubjectId !== null && fact.data.ownerSubjectId === viewerSubjectId,
    }),
    ...(fact.limitedCredential ? { limitedCredential: true } : {}),
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * One activity fact as the feed keeps it in a delivery body: the row plus
 * what the reading person saw of the chat, automation and member, and the
 * chat's address, so a replay produces the same event.
 */
export type WorkspaceActivityFact = {
  id: string;
  type: string;
  occurredAt: string;
  sessionId: string | null;
  turnId: string | null;
  subjectId: string | null;
  automationId: string | null;
  automationRunId: string | null;
  chainDepth: number;
  /** A credential limited to selected workspaces caused it; absent when none did. */
  limitedCredential?: boolean;
  data: Record<string, unknown>;
  chatTitle: string | null;
  automationName: string | null;
  subjectLabel: string | null;
  url: string | null;
  /** The App an app.* fact is about, and its title the reader saw. */
  appId?: string | null;
  appTitle?: string | null;
  /** Everyone in the workspace may see what it is about; absent (older bodies) is private. */
  sharedWithWorkspace?: boolean | undefined;
};

function percent(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1
    ? `${Math.round(value * 100)}%`
    : null;
}

function usageSummary(fact: WorkspaceActivityFact, mine: boolean): string {
  const whose = fact.data.scope === "workspace" ? "the workspace's" : mine ? "your" : "a member's";
  switch (fact.type) {
    case "usage.threshold_reached": {
      const share = percent(fact.data.threshold);
      return share ? `Usage reached ${share} of ${whose} limit` : `Usage reached ${whose} limit`;
    }
    case "usage.exhausted":
      return `Usage used up ${whose} limit`;
    default:
      return "A new usage period started";
  }
}

/**
 * One activity fact as a normalized event for the person whose source read
 * it: `viewerSubjectId` is that source's owner. A chat event is Opengeni's
 * own when an automation run caused it, or when Opengeni posted it outside
 * any turn (its own notices); otherwise it is the person's it ran for.
 */
export function workspaceActivityEvent(
  fact: WorkspaceActivityFact,
  viewerSubjectId: string | null,
): NormalizedEventInput {
  const mine = viewerSubjectId !== null && fact.subjectId === viewerSubjectId;
  const what = workspaceEventName(fact.type);
  const occurredAt = new Date(fact.occurredAt);
  const shared = fact.sharedWithWorkspace === true;
  if (fact.type.startsWith("usage.")) {
    return {
      externalId: fact.id,
      type: fact.type,
      occurredAt,
      subject: null,
      summary: usageSummary(fact, mine),
      url: null,
      actor: { kind: "unknown", name: null },
      data: withVisibility(shared, { ...fact.data, forYou: mine }),
      chainDepth: 0,
    };
  }
  if (fact.type.startsWith("app.")) return appActivityEvent(fact, mine, what, occurredAt, shared);
  const title = fact.chatTitle ? oneLine(fact.chatTitle, 300) : null;
  const byAutomation = fact.automationRunId !== null || fact.turnId === null;
  const forYou =
    fact.type === "session.notification.posted"
      ? { forYou: viewerSubjectId !== null && fact.data.recipientSubjectId === viewerSubjectId }
      : {};
  return {
    externalId: fact.id,
    type: fact.type,
    occurredAt,
    subject: title,
    summary: title ? `${what}: ${title}` : what,
    url: fact.url,
    actor: byAutomation
      ? { kind: "opengeni", name: fact.automationName }
      : { kind: "person", name: fact.subjectLabel },
    data: withVisibility(shared, {
      ...fact.data,
      sessionId: fact.sessionId,
      turnId: fact.turnId,
      ...(title ? { chatTitle: title } : {}),
      startedByYou: mine,
      ...(fact.automationId ? { automationId: fact.automationId } : {}),
      ...(fact.automationRunId ? { automationRunId: fact.automationRunId } : {}),
      ...forYou,
    }),
    chainDepth: fact.chainDepth,
    ...(fact.limitedCredential ? { limitedCredential: true } : {}),
  };
}

/**
 * An App data change: a record added, changed or removed in a collection, or
 * an App SQL write. It is Opengeni's own when an automation run made it, and
 * otherwise the person's it was made for (or unknown, for guests and keys).
 */
function appActivityEvent(
  fact: WorkspaceActivityFact,
  mine: boolean,
  what: string,
  occurredAt: Date,
  shared: boolean,
): NormalizedEventInput {
  const appTitle = fact.appTitle ? oneLine(fact.appTitle, 200) : null;
  const collection = text(fact.data.collection);
  const where = [appTitle, collection].filter((part): part is string => part !== null).join(" / ");
  const recordKey = text(fact.data.recordKey);
  const byAutomation = fact.automationRunId !== null;
  return {
    externalId: fact.id,
    type: fact.type,
    occurredAt,
    subject: recordKey ?? text(fact.data.recordId) ?? appTitle,
    summary: where ? `${what} in ${where}` : what,
    url: fact.url,
    actor: byAutomation
      ? { kind: "opengeni", name: fact.automationName }
      : fact.subjectId !== null
        ? { kind: "person", name: fact.subjectLabel }
        : { kind: "unknown", name: null },
    data: withVisibility(shared, {
      ...fact.data,
      ...(fact.appId ? { appId: fact.appId } : {}),
      ...(appTitle ? { appTitle } : {}),
      writtenByYou: mine,
      ...(fact.automationId ? { automationId: fact.automationId } : {}),
      ...(fact.automationRunId ? { automationRunId: fact.automationRunId } : {}),
    }),
    chainDepth: fact.chainDepth,
    ...(fact.limitedCredential ? { limitedCredential: true } : {}),
  };
}

export function workspaceDeliveryBody(
  facts: readonly WorkspaceRecordingFact[],
  activity: readonly WorkspaceActivityFact[] = [],
): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify(
      activity.length > 0
        ? { recordingEvents: facts, activityEvents: activity }
        : { recordingEvents: facts },
    ),
  );
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function activityFact(entry: unknown): WorkspaceActivityFact | null {
  const fact = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
  const id = text(fact?.id);
  const type = text(fact?.type);
  const occurredAt = text(fact?.occurredAt);
  if (!fact || !id || !type || !occurredAt || Number.isNaN(Date.parse(occurredAt))) return null;
  const data =
    fact.data && typeof fact.data === "object" && !Array.isArray(fact.data)
      ? (fact.data as Record<string, unknown>)
      : {};
  const depth = typeof fact.chainDepth === "number" ? fact.chainDepth : 0;
  return {
    id,
    type,
    occurredAt,
    sessionId: nullableText(fact.sessionId),
    turnId: nullableText(fact.turnId),
    subjectId: nullableText(fact.subjectId),
    automationId: nullableText(fact.automationId),
    automationRunId: nullableText(fact.automationRunId),
    chainDepth: depth,
    ...(fact.limitedCredential === true ? { limitedCredential: true } : {}),
    data,
    chatTitle: nullableText(fact.chatTitle),
    automationName: nullableText(fact.automationName),
    subjectLabel: nullableText(fact.subjectLabel),
    url: nullableText(fact.url),
    appId: nullableText(fact.appId),
    appTitle: nullableText(fact.appTitle),
    sharedWithWorkspace: fact.sharedWithWorkspace === true,
  };
}

/** The events a stored "This workspace" delivery carries, to replay it for its source's owner. */
export function workspaceDeliveryEvents(
  body: Uint8Array,
  viewerSubjectId: string | null,
): NormalizedEventInput[] {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(body));
  } catch {
    return [];
  }
  const facts =
    value &&
    typeof value === "object" &&
    Array.isArray((value as { recordingEvents?: unknown }).recordingEvents)
      ? ((value as { recordingEvents: unknown[] }).recordingEvents ?? [])
      : [];
  const activity =
    value &&
    typeof value === "object" &&
    Array.isArray((value as { activityEvents?: unknown }).activityEvents)
      ? ((value as { activityEvents: unknown[] }).activityEvents ?? [])
      : [];
  const recordings = facts.flatMap((entry) => {
    const fact = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : null;
    const id = text(fact?.id);
    const recordingId = text(fact?.recordingId);
    const type = text(fact?.type);
    const occurredAt = text(fact?.occurredAt);
    if (
      !fact ||
      !id ||
      !recordingId ||
      !type ||
      !occurredAt ||
      Number.isNaN(Date.parse(occurredAt))
    ) {
      return [];
    }
    const data =
      fact.data && typeof fact.data === "object" && !Array.isArray(fact.data)
        ? (fact.data as Record<string, unknown>)
        : {};
    return [
      workspaceRecordingEvent(
        {
          id,
          recordingId,
          type,
          data,
          occurredAt,
          title: text(fact.title),
          purpose: text(fact.purpose),
          ...(typeof fact.sharedWithWorkspace === "boolean"
            ? { sharedWithWorkspace: fact.sharedWithWorkspace }
            : {}),
          ...(fact.limitedCredential === true ? { limitedCredential: true } : {}),
        },
        viewerSubjectId,
      ),
    ];
  });
  const activityEvents = activity.flatMap((entry) => {
    const fact = activityFact(entry);
    return fact ? [workspaceActivityEvent(fact, viewerSubjectId)] : [];
  });
  return [...recordings, ...activityEvents];
}
