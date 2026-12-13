// Pure helpers behind the rail's session list: relative-time labels, recency
// bucketing (Today / Yesterday / Previous 7 days / Older), and the ordering
// rule — RUNNING sessions pinned to the very top, then most-recent activity
// first within each recency group.
import { t } from "./console-text";
import { creatorIdentityKey, creatorType, machineCreatorLabel } from "./creator-initials";
import { formatWaitingSince } from "./format";
import { awaitingPersonSince, awaitsPerson } from "./needs-you";
import { failureHandledByAgent, needsFailureReview } from "./session-failure";
import { sessionInputWait } from "./session-rail";
import { sessionSiteOrigin, type SessionSiteOrigin } from "./session-site-origin";
import { sessionActivity, type SessionListTotals, type SiteConversationGroup } from "@opengeni/sdk";
import type { RailSession as Session } from "./session-list-entry";

// The flat list rules are shared with native renderers through the pure
// session-list model; the rail-only forest, project and browse logic stays here.
import {
  compareSessionActivity,
  compareSessionPins,
  hasActiveEffectiveControl,
  isEffectivelyRunning,
  partitionPinnedSessions,
  recencyGroupFor,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_ORDER,
  sessionActivityTime,
  type SessionRecencyGroup,
} from "../../session-list-model";

export { failureHandledByAgent, needsFailureReview };

export {
  compareSessionActivity,
  compareSessionPins,
  groupSessionsForRail,
  isRunningStatus,
  partitionPinnedSessions,
  recencyGroupFor,
  relativeTimeLabel,
  SESSION_GROUP_LABELS,
  SESSION_GROUP_ORDER,
  sessionActivityTime,
  type GroupedSessions,
  type SessionRecencyBucket,
  type SessionRecencyGroup,
} from "../../session-list-model";

/* ----------------------------------------------------------------------------
   Lineage nesting for the rail

   The rail nests spawned worker sessions under the manager that spawned them
   (parentSessionId). A session is a ROOT in the rail when it has no parent OR
   its parent isn't in the loaded page (an orphan child renders at the root, as
   before). Roots are pinned/bucketed exactly like the flat list — but a root
   counts as "running" when it OR any descendant is active, so a manager whose
   only activity is a live child still floats to the top.
   -------------------------------------------------------------------------- */

export type SessionTreeNode = {
  /** Presentation-only group; never persisted or used for session actions. */
  siteGroup?: SessionSiteOrigin | undefined;
  /**
   * A Site row's complete server counts, independent of which conversations
   * are loaded. Absent when the row was built from loaded conversations only.
   */
  siteSummary?: SiteRowSummary | undefined;
  session: Session;
  children: SessionTreeNode[];
  /** A descendant (any depth, not the node itself) is running/queued/awaiting action. */
  hasActiveDescendant: boolean;
};

export type RailAggregateStatusKind =
  | "send_failed"
  | "needs_attention"
  | "failed"
  | "active"
  | "queued"
  | "waiting"
  | "paused"
  | "unread"
  | "active_work"
  | "neutral";

export type RailAggregateStatus = {
  kind: RailAggregateStatusKind;
  /** Number of sessions represented by the winning status. */
  count: number;
  /** Total sessions represented by the node or section. */
  total: number;
  label: string;
  /**
   * `needs_attention` only: when the longest-waiting represented session
   * entered `requires_action` (the earliest known `requiresActionSince` /
   * `treeStats.attentionSince`). Absent when no server reported it.
   */
  attentionSince?: string | undefined;
};

export type RailStatusCounts = {
  total: number;
  sendFailed: number;
  attention: number;
  /** Earliest known requires_action entry across the counted `attention` sessions. */
  attentionSince: string | null;
  failed: number;
  active: number;
  queued: number;
  /** Idle sessions parked on their own wake-up (input or timer), not executing. */
  waiting: number;
  /** Paused sessions whose work is parked for Resume. */
  paused: number;
  unread: number;
  activeWork: number;
};

/** Complete ordinary project counters; absent groups are authoritative zeroes. */
export function sessionProjectTotals(
  totals: SessionListTotals,
  channelIds: readonly string[],
): Map<string | null, RailStatusCounts> {
  const known = new Set(channelIds);
  const zero = (): RailStatusCounts => ({
    total: 0,
    sendFailed: 0,
    attention: 0,
    attentionSince: null,
    failed: 0,
    active: 0,
    queued: 0,
    waiting: 0,
    paused: 0,
    unread: 0,
    activeWork: 0,
  });
  const result = new Map<string | null, RailStatusCounts>([
    ...channelIds.map((id) => [id, zero()] as const),
    [null, zero()],
  ]);
  for (const group of totals.groups) {
    const id = group.channelId && known.has(group.channelId) ? group.channelId : null;
    // Server `active` includes input waits for older clients; split them out.
    const waiting = Math.min(group.waiting ?? 0, group.active);
    addRailStatusCounts(result.get(id)!, {
      ...group,
      active: group.active - waiting,
      waiting,
      paused: 0,
      sendFailed: 0,
    });
  }
  return result;
}

function earliestIso(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return Date.parse(b) < Date.parse(a) ? b : a;
}

function ownRailStatusCounts(
  session: Session,
  localDeliveryAttention: ReadonlyMap<string, number>,
): RailStatusCounts {
  return {
    total: 1,
    sendFailed: localDeliveryAttention.get(session.id) ?? 0,
    attention: awaitsPerson(session) ? 1 : 0,
    attentionSince: awaitsPerson(session) ? awaitingPersonSince(session) : null,
    // Failed is a review signal in the rail, not a permanent copy of the
    // lifecycle badge. Opening the session acknowledges the failure together
    // with the unread frontier; a failure its parent agent consumed is that
    // agent's to handle and never asks the person (`failureHandled`).
    failed: needsFailureReview(session) ? 1 : 0,
    active:
      hasActiveEffectiveControl(session) &&
      (session.status === "running" || session.status === "recovering")
        ? 1
        : 0,
    queued:
      hasActiveEffectiveControl(session) &&
      (session.status === "queued" || session.status === "waiting_capacity")
        ? 1
        : 0,
    waiting: sessionInputWait(session) ? 1 : 0,
    paused: hasPausedWork(session) ? 1 : 0,
    unread: session.unread ? 1 : 0,
    activeWork: session.activelyWorking ? 1 : 0,
  };
}

/**
 * Work a pause holds for Resume: a turn still open, queued or running. A
 * paused chat with nothing in progress shows no marker, nor does one that
 * needs the person or is ending (Cancel also pauses while the turn stops).
 * Matches the server's `treeStats.pausedWorkDescendants`.
 */
function hasPausedWork(session: Session): boolean {
  const activity = sessionActivity(session);
  // A paused idle chat that reads `waiting` waits on a connection card.
  const paused =
    activity === "paused" ||
    (activity === "waiting" &&
      session.status === "idle" &&
      session.effectiveControl?.state === "paused");
  return paused && (Boolean(session.activeTurnId) || session.status !== "idle");
}

function addRailStatusCounts(target: RailStatusCounts, source: RailStatusCounts): void {
  target.total += source.total;
  target.sendFailed += source.sendFailed;
  target.attention += source.attention;
  target.attentionSince = earliestIso(target.attentionSince, source.attentionSince);
  target.failed += source.failed;
  target.active += source.active;
  target.queued += source.queued;
  target.waiting += source.waiting;
  target.paused += source.paused;
  target.unread += source.unread;
  target.activeWork += source.activeWork;
}

function railStatusCounts(
  node: SessionTreeNode,
  localDeliveryAttention: ReadonlyMap<string, number>,
): RailStatusCounts {
  if (node.siteGroup && node.siteSummary) {
    // Complete server counts; loaded rows add only browser-local send failures.
    const summary = node.siteSummary;
    const waiting = Math.min(summary.waiting, summary.active);
    return {
      total: summary.total,
      sendFailed: node.children.reduce(
        (total, child) => total + loadedLocalDeliveryFailureCount(child, localDeliveryAttention),
        0,
      ),
      attention: summary.attention,
      attentionSince: summary.attentionSince,
      failed: summary.failed,
      active: summary.active - waiting,
      queued: summary.queued,
      waiting,
      paused: 0,
      unread: summary.unread,
      activeWork: summary.activeWork,
    };
  }
  if (node.siteGroup) {
    const counts = ownRailStatusCounts(node.session, localDeliveryAttention);
    for (const key of [
      "total",
      "sendFailed",
      "attention",
      "failed",
      "active",
      "queued",
      "waiting",
      "paused",
      "unread",
      "activeWork",
    ] as const)
      counts[key] = 0;
    counts.attentionSince = null;
    for (const child of node.children)
      addRailStatusCounts(counts, railStatusCounts(child, localDeliveryAttention));
    return counts;
  }
  const counts = ownRailStatusCounts(node.session, localDeliveryAttention);
  const stats = node.session.treeStats;
  if (stats) {
    counts.total += stats.totalDescendants;
    counts.attention += stats.attentionDescendants;
    counts.attentionSince = earliestIso(counts.attentionSince, stats.attentionSince);
    counts.failed += stats.unreadFailedDescendants ?? stats.failedDescendants;
    counts.active += stats.runningDescendants;
    counts.queued += stats.queuedDescendants;
    counts.waiting += stats.waitingDescendants ?? 0;
    counts.paused += stats.pausedWorkDescendants ?? 0;
    counts.unread += stats.unreadDescendants ?? 0;
    counts.activeWork += stats.activelyWorkingDescendants ?? 0;

    // Scheduled-task grouping appends older root runs as synthetic children of
    // the newest run. They are not part of that run's server treeStats, unlike
    // ordinary spawned children, so include only those extra roots here.
    for (const child of node.children) {
      if (child.session.parentSessionId !== node.session.id) {
        addRailStatusCounts(counts, railStatusCounts(child, localDeliveryAttention));
      } else {
        counts.sendFailed += loadedLocalDeliveryFailureCount(child, localDeliveryAttention);
      }
    }
  } else {
    for (const child of node.children) {
      const childCounts = railStatusCounts(child, localDeliveryAttention);
      if (failureHandledByAgent(child.session) && child.session.unread) childCounts.unread -= 1;
      addRailStatusCounts(counts, childCounts);
    }
  }
  return counts;
}

/**
 * Durable treeStats already account for ordinary descendants' lifecycle state,
 * but browser-local delivery failures have no server aggregate. Fold only that
 * local fact through the loaded child tree so collapsed parents stay truthful.
 */
function loadedLocalDeliveryFailureCount(
  node: SessionTreeNode,
  localDeliveryAttention: ReadonlyMap<string, number>,
): number {
  return (
    (localDeliveryAttention.get(node.session.id) ?? 0) +
    node.children.reduce(
      (total, child) => total + loadedLocalDeliveryFailureCount(child, localDeliveryAttention),
      0,
    )
  );
}

/** One status for a collapsed parent or workstream, including all descendants. */
export function summarizeRailNodes(
  nodes: readonly SessionTreeNode[],
  localDeliveryAttention: ReadonlyMap<string, number> = new Map(),
  now: Date = new Date(),
): RailAggregateStatus {
  const counts: RailStatusCounts = {
    total: 0,
    sendFailed: 0,
    attention: 0,
    attentionSince: null,
    failed: 0,
    active: 0,
    queued: 0,
    waiting: 0,
    paused: 0,
    unread: 0,
    activeWork: 0,
  };
  for (const node of nodes) {
    addRailStatusCounts(counts, railStatusCounts(node, localDeliveryAttention));
  }

  return summarizeRailStatusCounts(counts, now);
}

/**
 * The marker for one chat's row: the chat and everything it started.
 *
 * Like {@link summarizeRailNodes}, except that the chat's own unread reply
 * outranks its workers' progress. A manager that has answered you while its
 * workers still run (or while it waits on them) shows the unread dot, not a
 * spinner or hourglass that reads as "nothing for you yet". What the dot now
 * covers stays in its label ("1 unread · 2 working"), and an expanded row's
 * workers keep their own markers. The chat's own running or queued turn keeps
 * its spinner: progress it posts mid-turn can leave it unread, and the answer
 * arrives when that turn ends; its own paused turn likewise stays paused.
 * Anything that needs you, a failure and an unsent message still come first. Section headers and Site rows summarize
 * many chats and keep the plain order.
 *
 * Paused is the one state a row does not take from its workers: the pause mark
 * reads as "this chat is paused", so it shows only when the chat itself is
 * paused (its own parked turn, or its pause holding its workers' work). Paused
 * workers under a chat that is not paused stay in its hover card and on their
 * own rows.
 */
export function summarizeRailRow(
  node: SessionTreeNode,
  localDeliveryAttention: ReadonlyMap<string, number> = new Map(),
  now: Date = new Date(),
): RailAggregateStatus {
  const counts = railStatusCounts(node, localDeliveryAttention);
  if (!node.siteGroup && hasActiveEffectiveControl(node.session)) counts.paused = 0;
  const summary = summarizeRailStatusCounts(counts, now);
  if (node.siteGroup || !node.session.unread) return summary;
  if (
    summary.kind !== "active" &&
    summary.kind !== "queued" &&
    summary.kind !== "waiting" &&
    summary.kind !== "paused"
  )
    return summary;
  const own = ownRailStatusCounts(node.session, localDeliveryAttention);
  if (own.active > 0 || own.queued > 0 || (summary.kind === "paused" && own.paused > 0))
    return summary;
  return {
    kind: "unread",
    count: counts.unread,
    total: counts.total,
    label: `${counts.unread} unread · ${summary.label}`,
  };
}

/** Shared presentation for complete server metadata and loaded node summaries. */
export function summarizeRailStatusCounts(
  counts: RailStatusCounts,
  now: Date = new Date(),
): RailAggregateStatus {
  if (counts.sendFailed > 0) {
    return {
      kind: "send_failed",
      count: counts.sendFailed,
      total: counts.total,
      label: `${counts.sendFailed} message${counts.sendFailed === 1 ? "" : "s"} not sent`,
    };
  }

  if (counts.attention > 0) {
    // "2 need you · 10h": how long the longest-waiting one has been blocked on
    // a human, so a parked child is never silent in a collapsed parent row.
    const waiting = counts.attentionSince ? formatWaitingSince(counts.attentionSince, now) : "";
    return {
      kind: "needs_attention",
      count: counts.attention,
      total: counts.total,
      label: `${counts.attention} need${counts.attention === 1 ? "s" : ""} you${
        waiting ? ` · ${waiting}` : ""
      }`,
      ...(counts.attentionSince ? { attentionSince: counts.attentionSince } : {}),
    };
  }
  if (counts.failed > 0) {
    return {
      kind: "failed",
      count: counts.failed,
      total: counts.total,
      label: `${counts.failed} failed`,
    };
  }
  if (counts.active > 0) {
    return {
      kind: "active",
      count: counts.active,
      total: counts.total,
      label: `${counts.active} working`,
    };
  }
  if (counts.queued > 0) {
    return {
      kind: "queued",
      count: counts.queued,
      total: counts.total,
      label: `${counts.queued} waiting to run`,
    };
  }
  if (counts.waiting > 0) {
    return {
      kind: "waiting",
      count: counts.waiting,
      total: counts.total,
      label: `${counts.waiting} waiting to resume`,
    };
  }
  if (counts.paused > 0) {
    return {
      kind: "paused",
      count: counts.paused,
      total: counts.total,
      label: `${counts.paused} paused`,
    };
  }
  if (counts.unread > 0) {
    return {
      kind: "unread",
      count: counts.unread,
      total: counts.total,
      label: `${counts.unread} unread`,
    };
  }
  if (counts.activeWork > 0) {
    return {
      kind: "active_work",
      count: counts.activeWork,
      total: counts.total,
      label: `${counts.activeWork} actively working`,
    };
  }
  return {
    kind: "neutral",
    count: 0,
    total: counts.total,
    label: counts.total > 0 ? "Read" : "Empty",
  };
}

/**
 * Merge two projections of the same session for the rail. Detail/SSE data is
 * fresher for lifecycle fields, but detail reads intentionally omit treeStats.
 * An omitted list-only field must not make the selected row forget its loaded
 * hierarchy summary (and therefore lose its disclosure control).
 */
export function mergeSessionForRail<T extends Session>(current: Session, incoming: T): T {
  const merged =
    incoming.treeStats !== undefined || current.treeStats === undefined
      ? incoming
      : { ...incoming, treeStats: current.treeStats };
  // Only a folded list read says how many runs a row stands for; the same run
  // read again unfolded (for example among its automation's older runs) keeps it.
  const runs = scheduledRunsOf(current);
  return runs && !scheduledRunsOf(incoming) ? { ...merged, scheduledRuns: runs } : merged;
}

export type SessionForest = {
  running: SessionTreeNode[];
  grouped: {
    group: string;
    label: string;
    sessions: SessionTreeNode[];
  }[];
};

export type SessionBrowseGroupBy = "activity" | "project" | "none" | "created" | "creator";
export type SessionBrowseSortBy = "updatedAt" | "createdAt" | "name";

const sessionNameEncoder = new TextEncoder();
function sessionNameSortKey(title: string | null | undefined): Uint8Array {
  return sessionNameEncoder.encode(
    (title ?? "").replace(/^ +| +$/g, "").replace(/[A-Z]/g, (letter) => letter.toLowerCase()),
  );
}

function sessionSortMicroseconds(value: string): number {
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? "";
  return Number(fraction.padEnd(6, "0").slice(3, 6));
}

/** The same ordering as the server page, reapplied after live projection merges. */
export function compareSessionBrowse(
  left: Session,
  right: Session,
  sortBy: SessionBrowseSortBy,
): number {
  if (sortBy === "name") {
    const a = sessionNameSortKey(left.title);
    const b = sessionNameSortKey(right.title);
    for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
      if (a[index] !== b[index]) return a[index]! - b[index]!;
    }
    return a.length - b.length || left.id.localeCompare(right.id);
  }
  return (
    Date.parse(right[sortBy]) - Date.parse(left[sortBy]) ||
    sessionSortMicroseconds(right[sortBy]) - sessionSortMicroseconds(left[sortBy]) ||
    right.id.localeCompare(left.id)
  );
}

export function sortSessionForest(
  forest: SessionForest,
  sortBy: SessionBrowseSortBy,
): SessionForest {
  const sortNodes = (nodes: SessionTreeNode[]): SessionTreeNode[] =>
    nodes
      .map((node) => ({ ...node, children: sortNodes(node.children) }))
      .sort((a, b) => compareSessionBrowse(a.session, b.session, sortBy));
  return {
    running: sortNodes(forest.running),
    grouped: forest.grouped.map((bucket) => ({
      ...bucket,
      sessions: sortNodes(bucket.sessions),
    })),
  };
}
export type SessionBrowseDateField = "activity" | "created";
export type SessionBrowseDateRange = "any" | "today" | "week" | "month";

export function sessionCreatorKey(session: Session): string {
  return creatorIdentityKey(session.createdBy);
}

export function sessionCreatorLabel(session: Session): string {
  // API keys and services: a friendly name and kind, never a raw id.
  const machine = machineCreatorLabel(session.createdBy);
  if (machine) return machine;
  const explicit = session.createdBy.label?.trim();
  if (explicit) return explicit;
  if (session.createdBy.subjectId === "unattributed-legacy") return "Unattributed";
  if (session.createdBy.kind === "service") {
    return `Service · ${session.createdBy.subjectId}`;
  }
  // A managed person's id is a random UUID that names no one; a host's own
  // subject ids stay displayed as they are. Older rows may lack a subject id.
  const subjectId: unknown = session.createdBy.subjectId;
  if (typeof subjectId === "string" && subjectId.startsWith("user:")) return UNNAMED_PERSON_LABEL;
  return session.createdBy.subjectId;
}

/** What a person without a known name is called in creator lists. */
export const UNNAMED_PERSON_LABEL = "Unnamed person";

export type SessionCreatorOption = {
  value: string;
  label: string;
};

/**
 * Loaded creator choices with identity-specific labels only when frozen display
 * labels collide. A person's subject ID remains opaque; it is displayed, not
 * parsed. API keys and services are told apart by number, never by a raw id.
 */
export function sessionCreatorLabelMap(sessions: Session[]): ReadonlyMap<string, string> {
  const byKey = new Map<
    string,
    { label: string; kind: Session["createdBy"]["kind"]; subjectId: string }
  >();
  for (const session of sessions) {
    const key = sessionCreatorKey(session);
    // One API key's older subject-frozen and newer service-frozen sessions are
    // one creator; prefer a session that carries the key's name.
    // The same goes for a person: keep the session that carries their name.
    if (
      byKey.has(key) &&
      (creatorType(session.createdBy) === "api_key" ||
        creatorType(session.createdBy) === "person") &&
      !session.createdBy.label?.trim()
    ) {
      continue;
    }
    byKey.set(key, {
      label: sessionCreatorLabel(session),
      kind: session.createdBy.kind,
      subjectId: session.createdBy.subjectId,
    });
  }

  const sharedLabels = new Map<string, string[]>();
  for (const [key, creator] of [...byKey].sort(([left], [right]) => left.localeCompare(right))) {
    sharedLabels.set(creator.label, [...(sharedLabels.get(creator.label) ?? []), key]);
  }

  return new Map(
    [...byKey.entries()]
      .map(([value, creator]) => {
        const shared = sharedLabels.get(creator.label) ?? [value];
        if (shared.length === 1) return { value, label: creator.label };
        const machine = machineCreatorLabel({ kind: creator.kind, subjectId: creator.subjectId });
        return {
          value,
          label:
            machine || creator.label === UNNAMED_PERSON_LABEL
              ? `${creator.label} (${shared.indexOf(value) + 1})`
              : `${creator.label} · ${creator.kind === "service" ? "Service" : "Subject"} · ${creator.subjectId}`,
        };
      })
      .sort(
        (left, right) =>
          left.label.localeCompare(right.label) || left.value.localeCompare(right.value),
      )
      .map((creator) => [creator.value, creator.label]),
  );
}

export function sessionCreatorOptions(sessions: Session[]): SessionCreatorOption[] {
  return [...sessionCreatorLabelMap(sessions)].map(([value, label]) => ({ value, label }));
}

/** Drop a flat-search creator selection that is not valid for hierarchical browse roots. */
export function normalizeSessionBrowseCreator(
  creator: string | null,
  creatorLabels: ReadonlyMap<string, string>,
  hierarchical: boolean,
): string | null {
  if (!hierarchical || !creator || creatorLabels.has(creator)) return creator;
  return null;
}

/** Count matching rows in flat search, or matching workstream roots in hierarchical browse. */
export function sessionBrowseResultCount(
  sessions: readonly Session[],
  hierarchical: boolean,
): number {
  if (!hierarchical) return sessions.length;
  const loadedIds = new Set(sessions.map((session) => session.id));
  return sessions.filter(
    (session) => !session.parentSessionId || !loadedIds.has(session.parentSessionId),
  ).length;
}

function browseTimestamp(session: Session, field: SessionBrowseDateField): number {
  if (field === "activity") return sessionActivityTime(session);
  const created = Date.parse(session.createdAt);
  return Number.isNaN(created) ? 0 : created;
}

export function filterSessionsForBrowse<T extends Session>(
  sessions: T[],
  options: {
    creator: string | null;
    dateField: SessionBrowseDateField;
    dateRange: SessionBrowseDateRange;
    /** Filter whole loaded workstreams by their root instead of orphaning descendants. */
    hierarchical?: boolean | undefined;
    now?: Date | undefined;
  },
): T[] {
  const now = options.now ?? new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const threshold =
    options.dateRange === "today"
      ? startOfToday
      : options.dateRange === "week"
        ? startOfToday - 6 * 24 * 60 * 60 * 1000
        : options.dateRange === "month"
          ? startOfToday - 29 * 24 * 60 * 60 * 1000
          : null;
  const matches = (session: T): boolean =>
    (!options.creator || sessionCreatorKey(session) === options.creator) &&
    (threshold === null || browseTimestamp(session, options.dateField) >= threshold);
  if (!options.hierarchical) return sessions.filter(matches);

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const rootById = new Map<string, T>();
  const hierarchyRoot = (session: T): T => {
    const cached = rootById.get(session.id);
    if (cached) return cached;

    const path: T[] = [];
    const seen = new Set<string>();
    let current = session;
    while (current.parentSessionId) {
      if (seen.has(current.id)) {
        // A pathological cycle has no meaningful root. Fall back to direct
        // row filtering so every member stays independently reachable.
        return session;
      }
      seen.add(current.id);
      path.push(current);
      const parent = byId.get(current.parentSessionId);
      if (!parent) break;
      current = parent;
    }
    rootById.set(current.id, current);
    for (const member of path) rootById.set(member.id, current);
    return current;
  };

  return sessions.filter((session) => matches(hierarchyRoot(session)));
}

/** Regroup already-built workstream roots without flattening their descendants. */
export function groupSessionForestForBrowse(
  forest: SessionForest,
  groupBy: Exclude<SessionBrowseGroupBy, "activity">,
  options: {
    now?: Date | undefined;
    creatorLabels?: ReadonlyMap<string, string> | undefined;
  } = {},
): SessionForest {
  const now = options.now ?? new Date();
  const roots = forestRoots(forest);
  if (groupBy === "none" || groupBy === "project") {
    return { running: [], grouped: [{ group: "none", label: "Sessions", sessions: roots }] };
  }
  const running = roots
    .filter(nodeIsActive)
    .sort((left, right) => compareSessionActivity(left.session, right.session));
  const rest = roots.filter((node) => !nodeIsActive(node));
  if (groupBy === "created") {
    const buckets = new Map<SessionRecencyGroup, SessionTreeNode[]>();
    for (const node of rest) {
      const group = recencyGroupFor(browseTimestamp(node.session, "created"), now);
      const list = buckets.get(group) ?? [];
      list.push(node);
      buckets.set(group, list);
    }
    return {
      running,
      grouped: SESSION_GROUP_ORDER.flatMap((group) => {
        const list = buckets.get(group);
        if (!list?.length) return [];
        const label =
          group === "today"
            ? "Created today"
            : group === "yesterday"
              ? "Created yesterday"
              : group === "previous7"
                ? "Created in previous 7 days"
                : "Created earlier";
        return [
          {
            group: `created:${group}`,
            label,
            sessions: list.sort(
              (left, right) =>
                browseTimestamp(right.session, "created") -
                  browseTimestamp(left.session, "created") ||
                right.session.id.localeCompare(left.session.id),
            ),
          },
        ];
      }),
    };
  }

  const creatorLabels =
    options.creatorLabels ?? sessionCreatorLabelMap(roots.map((node) => node.session));
  const creators = new Map<string, { label: string; sessions: SessionTreeNode[] }>();
  for (const node of rest) {
    const key = sessionCreatorKey(node.session);
    const bucket = creators.get(key) ?? {
      label: creatorLabels.get(key) ?? sessionCreatorLabel(node.session),
      sessions: [],
    };
    bucket.sessions.push(node);
    creators.set(key, bucket);
  }
  return {
    running,
    grouped: [...creators.entries()]
      .sort(([, left], [, right]) => left.label.localeCompare(right.label))
      .map(([key, bucket]) => ({
        group: `creator:${key}`,
        label: bucket.label,
        sessions: bucket.sessions.sort((left, right) =>
          compareSessionActivity(left.session, right.session),
        ),
      })),
  };
}

/** Build and regroup a loaded session set while preserving its lineage tree. */
export function groupSessionsForBrowse(
  sessions: Session[],
  groupBy: Exclude<SessionBrowseGroupBy, "activity">,
  options: {
    now?: Date | undefined;
    creatorLabels?: ReadonlyMap<string, string> | undefined;
  } = {},
): SessionForest {
  return groupSessionForestForBrowse(buildRailForest(sessions, options.now), groupBy, options);
}

export type PinnedRailSections = {
  /** Complete loaded hierarchy, used for expansion and lineage lookups. */
  complete: SessionForest;
  /** Every explicit pin is an independently ordered shortcut root. */
  pinned: SessionTreeNode[];
  /** The ordinary hierarchy with every pin-owned subtree removed. */
  ordinary: SessionForest;
};

/** Whether the node's own status, or any descendant, is in a live state. */
export function nodeIsActive(node: SessionTreeNode): boolean {
  const stats = node.session.treeStats;
  const summarizedActive = Boolean(
    stats &&
    stats.runningDescendants +
      stats.queuedDescendants +
      (stats.waitingDescendants ?? 0) +
      stats.attentionDescendants >
      0,
  );
  return isEffectivelyRunning(node.session) || node.hasActiveDescendant || summarizedActive;
}

/** Bucket already-built roots using the rail's activity and recency rules. */
/**
 * The scheduled task a session is a run of, or null: by the server's rule,
 * only a chat the scheduler started is a run. Anyone can write the metadata
 * key, so it alone never groups a chat. List entries carry the automation id
 * (from older servers and unfolded reads, the metadata value); a full Session
 * must also name the automation in the scheduler's own creation context.
 */
export function scheduledTaskIdOf(session: Session): string | null {
  const { createdBy, createdByContext } = session as Partial<
    Pick<Extract<Session, { createdByContext: unknown }>, "createdBy" | "createdByContext">
  >;
  if (createdBy?.kind !== "service" || createdBy.subjectId !== "scheduler") return null;
  if ("scheduledTaskId" in session) return session.scheduledTaskId;
  const value = (session.metadata as Record<string, unknown> | undefined)?.scheduledTaskId;
  if (typeof value !== "string" || value.length === 0) return null;
  const startedBy = (createdByContext as Record<string, unknown> | undefined)?.scheduledTaskId;
  return startedBy === value ? value : null;
}

/** The rail row a root session folds into: runs of one scheduled task share a row. */
export function scheduledRunRowKey(session: Session): string {
  const taskId = scheduledTaskIdOf(session);
  return taskId === null ? session.id : `scheduled-task:${taskId}`;
}

/** How many runs a row of a folded list read stands for, itself included. */
export function scheduledRunsOf(
  session: Session,
): { count: number; truncated?: true | undefined } | null {
  return "scheduledRuns" in session && session.scheduledRuns ? session.scheduledRuns : null;
}

/**
 * Orders runs of one automation newest first, with the row a folded read
 * returned for it (the one carrying `scheduledRuns`) first: that row holds the
 * count, whichever run was active last, and the rail keeps it as the umbrella.
 */
export function compareScheduledRuns(left: Session, right: Session): number {
  const folded = Number(scheduledRunsOf(right) !== null) - Number(scheduledRunsOf(left) !== null);
  return folded !== 0 ? folded : compareSessionActivity(left, right);
}

const SCHEDULED_RUNS_BRANCH_PREFIX = "scheduled-runs:";

/** Branch key for the older runs behind a folded automation row. */
export function scheduledRunsBranchKey(taskId: string): string {
  return `${SCHEDULED_RUNS_BRANCH_PREFIX}${taskId}`;
}

/** The automation a runs branch key stands for, or null for any other key. */
export function parseScheduledRunsBranchKey(key: string): string | null {
  return key.startsWith(SCHEDULED_RUNS_BRANCH_PREFIX)
    ? key.slice(SCHEDULED_RUNS_BRANCH_PREFIX.length) || null
    : null;
}

/**
 * Collapse repeat runs of one scheduled task into a single rail entry.
 *
 * A schedule that fires hourly would otherwise push every other session out of
 * the rail, so runs of the same task fold together. This deliberately does NOT
 * introduce a scheduled-task row type: the newest run IS the entry, and the
 * older runs become its children, so the group renders and behaves exactly like
 * an ordinary session with spawned children. Clicking it opens the latest run,
 * expanding it reveals the rest, and each one stays individually openable.
 *
 * A task with a single run is left completely alone - one session is not a
 * flood, and wrapping it would only add a disclosure with nothing behind it.
 *
 * A server that folds runs (`scheduledRuns: "group"`) sends one row per task,
 * carrying its count; that row stays the umbrella even when an older run was
 * active more recently. The older runs arrive here once its row is expanded.
 *
 * `roots` arrives running-first-then-recency, not purely newest-first, so the
 * members are re-sorted by activity here: the umbrella must be the latest run,
 * and the runs behind it must read newest to oldest. The group keeps the list
 * position of whichever member ranked highest in the incoming order, so folding
 * never pushes a live run down the rail.
 */
export function groupScheduledRuns(roots: SessionTreeNode[]): SessionTreeNode[] {
  const membersByTask = new Map<string, SessionTreeNode[]>();
  for (const node of roots) {
    const row = scheduledRunRowKey(node.session);
    const members = membersByTask.get(row) ?? [];
    members.push(node);
    membersByTask.set(row, members);
  }
  for (const members of membersByTask.values()) {
    members.sort((left, right) => compareScheduledRuns(left.session, right.session));
  }
  const grouped: SessionTreeNode[] = [];
  const emitted = new Set<string>();
  for (const node of roots) {
    const row = scheduledRunRowKey(node.session);
    const members = membersByTask.get(row) ?? [];
    if (members.length < 2) {
      grouped.push(node);
      continue;
    }
    if (emitted.has(row)) continue;
    emitted.add(row);
    const [latestRun, ...olderRuns] = members as [SessionTreeNode, ...SessionTreeNode[]];
    grouped.push({
      ...latestRun,
      // The latest run's own spawned children stay first; previous runs follow,
      // so a subagent of the latest run never sorts below an older run.
      children: [...latestRun.children, ...olderRuns],
      hasActiveDescendant:
        latestRun.hasActiveDescendant ||
        olderRuns.some((run) => nodeIsActive(run) || run.hasActiveDescendant),
    });
  }
  return grouped;
}

export type SiteRowSummary = Omit<SiteConversationGroup, "siteId" | "channelId" | "title">;

/**
 * A Site row's stable id. Rows are per project when the rail shows projects,
 * so a Site used from two projects appears in each; otherwise one per Site.
 */
export function siteRowKey(siteId: string, channelId?: string | null): string {
  return channelId === undefined ? `site:${siteId}` : `site:${siteId}:${channelId ?? "default"}`;
}

/** The Site and project a Site row stands for, or null for an ordinary id. */
export function parseSiteRowKey(
  key: string,
): { siteId: string; channelId?: string | null | undefined } | null {
  const match = /^site:([0-9a-f-]{36})(?::(.+))?$/iu.exec(key);
  if (!match) return null;
  const channel = match[2];
  return channel === undefined
    ? { siteId: match[1]! }
    : { siteId: match[1]!, channelId: channel === "default" ? null : channel };
}

function laterIso(a: string, b: string | undefined): string {
  if (!b) return a;
  return Date.parse(b) > Date.parse(a) ? b : a;
}

/** Merge per-project server groups into one per Site for rails without projects. */
function siteRowSummaries(
  groups: readonly SiteConversationGroup[],
  byProject: boolean,
): Map<string, { origin: SessionSiteOrigin; channelId: string | null; summary: SiteRowSummary }> {
  const rows = new Map<
    string,
    { origin: SessionSiteOrigin; channelId: string | null; summary: SiteRowSummary }
  >();
  for (const group of groups) {
    const key = siteRowKey(group.siteId, byProject ? group.channelId : undefined);
    const { siteId, channelId, title, ...summary } = group;
    const current = rows.get(key);
    if (!current) {
      // A Site this viewer cannot read and that kept no label still needs a name.
      const origin = { siteId, title: title.trim() || "Untitled app" };
      rows.set(key, { origin, channelId, summary: { ...summary } });
      continue;
    }
    const merged = current.summary;
    for (const field of [
      "conversations",
      "total",
      "attention",
      "failed",
      "active",
      "queued",
      "waiting",
      "unread",
      "activeWork",
    ] as const)
      merged[field] += summary[field];
    merged.attentionSince = earliestIso(merged.attentionSince, summary.attentionSince);
    // Every project's row of a readable Site has its newest publish; a Site
    // the viewer cannot read keeps its first conversation's start, so a new
    // conversation in another project never lifts it.
    merged.updatedAt = earliestIso(merged.updatedAt, summary.updatedAt) ?? merged.updatedAt;
    merged.createdAt = laterIso(merged.createdAt, summary.createdAt);
  }
  return rows;
}

/** The presentation-only row a Site's conversations nest under. */
function siteRowSession(
  key: string,
  origin: SessionSiteOrigin,
  channelId: string | null,
  latest: Session | undefined,
  summary: SiteRowSummary | undefined,
  options: { workspaceId?: string | undefined; creator?: Session["createdBy"] | undefined },
): Session {
  // The server's row time is the Site's newest publish; a loaded conversation's
  // messages never move it. A row the server did not send (past its bound, or
  // an older chat that carries just a Site label) takes its conversation's
  // start, which messages do not change either.
  const updatedAt = summary ? summary.updatedAt : (latest?.createdAt ?? "");
  const createdAt = laterIso(summary?.createdAt ?? latest?.createdAt ?? "", latest?.createdAt);
  // Only the fields the rail reads for ordering, grouping and links. It is
  // never sent to the server or used for a session action.
  return {
    id: key,
    workspaceId: latest?.workspaceId ?? options.workspaceId ?? "",
    accountId: latest?.accountId ?? "",
    rootSessionId: key,
    parentSessionId: null,
    channelId,
    status: "idle",
    title: origin.title,
    displayTitle: origin.title,
    renameSeed: origin.title,
    titleSource: "user",
    createdBy: latest?.createdBy ?? options.creator ?? { kind: "subject", subjectId: "" },
    effectiveControl: { state: "active" },
    inputWait: null,
    // A pinned Site row carries this person's pin, like a pinned session.
    pinned: summary?.pinned === true,
    pinnedAt: summary?.pinned ? (summary.pinnedAt ?? null) : null,
    archived: false,
    archivedAt: null,
    unread: false,
    activelyWorking: false,
    lastSequence: 0,
    treeStats: undefined,
    scheduledTaskId: null,
    siteOrigin: origin,
    metadata: { _opengeniSiteOrigin: origin },
    createdAt,
    updatedAt,
  } as unknown as Session;
}

/**
 * Fold Site conversations into stable Site rows. `groups` are the complete
 * rows from the server; loaded conversations (an expanded Site, the open
 * session, a legacy labelled chat) join their row, so which session is
 * selected never decides whether a Site or its conversations are listed.
 * Pins have already been split out.
 */
export function attachSiteRows(
  roots: SessionTreeNode[],
  options: {
    groups?: readonly SiteConversationGroup[] | undefined;
    /** Rows per project when the rail shows projects. */
    byProject?: boolean | undefined;
    workspaceId?: string | undefined;
    creator?: Session["createdBy"] | undefined;
  } = {},
): SessionTreeNode[] {
  const byProject = options.byProject ?? false;
  const rows = new Map<
    string,
    {
      origin: SessionSiteOrigin;
      channelId: string | null;
      summary?: SiteRowSummary | undefined;
      members: SessionTreeNode[];
    }
  >();
  for (const [key, row] of siteRowSummaries(options.groups ?? [], byProject))
    rows.set(key, { ...row, members: [] });
  const rest: SessionTreeNode[] = [];
  for (const node of roots) {
    const origin = sessionSiteOrigin(node.session);
    if (!origin || node.session.parentSessionId) {
      rest.push(node);
      continue;
    }
    const channelId = node.session.channelId ?? null;
    const key = siteRowKey(origin.siteId, byProject ? channelId : undefined);
    const row = rows.get(key) ?? { origin, channelId, members: [] };
    row.members.push(node);
    rows.set(key, row);
  }
  const siteRows = [...rows].map(([key, row]): SessionTreeNode => {
    const members = row.members.sort((a, b) => compareSessionActivity(a.session, b.session));
    const summary = row.summary;
    return {
      siteGroup: row.origin,
      ...(summary ? { siteSummary: summary } : {}),
      session: siteRowSession(
        key,
        row.origin,
        row.channelId,
        members[0]?.session,
        summary,
        options,
      ),
      children: members,
      hasActiveDescendant:
        members.some(nodeIsActive) ||
        Boolean(summary && summary.active + summary.queued + summary.attention > 0),
    };
  });
  return [...rest, ...siteRows];
}

/**
 * How many conversations a Site row stands for, loaded or not. The server
 * counts Site conversations; an older chat that only carries a Site label
 * joins the row when loaded, so the count can grow by those on expansion.
 */
export function siteRowConversationCount(node: SessionTreeNode): number {
  return Math.max(node.siteSummary?.conversations ?? 0, node.children.length);
}

export function categorizeRailRoots(
  rootNodes: SessionTreeNode[],
  now: Date = new Date(),
): SessionForest {
  const running = rootNodes
    .filter((node) => nodeIsActive(node))
    .sort((a, b) => compareSessionActivity(a.session, b.session));
  const rest = rootNodes
    .filter((node) => !nodeIsActive(node))
    .sort((a, b) => compareSessionActivity(a.session, b.session));

  const buckets = new Map<SessionRecencyGroup, SessionTreeNode[]>();
  for (const node of rest) {
    const group = recencyGroupFor(sessionActivityTime(node.session), now);
    const list = buckets.get(group) ?? [];
    list.push(node);
    buckets.set(group, list);
  }
  const grouped: SessionForest["grouped"] = [];
  for (const group of SESSION_GROUP_ORDER) {
    const list = buckets.get(group);
    if (list && list.length > 0) {
      grouped.push({
        group,
        label: SESSION_GROUP_LABELS(t)[group],
        sessions: list,
      });
    }
  }
  return { running, grouped };
}

/**
 * Build the rail forest: roots (parentSessionId null, or parent absent from the
 * page) at the top level, spawned children nested beneath their parent, each
 * subtree ordered most-recent-first. Running roots (self or via a live
 * descendant) are pinned above the recency buckets. A `seen` guard makes a
 * pathological parent cycle in the loaded page terminate rather than recurse
 * forever.
 */
export function buildRailForest(sessions: Session[], now: Date = new Date()): SessionForest {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const childrenOf = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const parentId = session.parentSessionId;
    if (parentId && parentId !== session.id && byId.has(parentId)) {
      const list = childrenOf.get(parentId) ?? [];
      list.push(session);
      childrenOf.set(parentId, list);
    } else {
      roots.push(session);
    }
  }

  const build = (session: Session, seen: Set<string>): SessionTreeNode => {
    const children = seen.has(session.id)
      ? []
      : (childrenOf.get(session.id) ?? [])
          .sort(compareSessionActivity)
          .map((child) => build(child, new Set(seen).add(session.id)));
    const hasActiveDescendant = children.some((child) => nodeIsActive(child));
    return { session, children, hasActiveDescendant };
  };

  const rootNodes = roots.map((session) => build(session, new Set()));
  const reachable = new Set<string>();
  const markReachable = (node: SessionTreeNode): void => {
    if (reachable.has(node.session.id)) {
      return;
    }
    reachable.add(node.session.id);
    for (const child of node.children) {
      markReachable(child);
    }
  };
  for (const node of rootNodes) {
    markReachable(node);
  }
  for (const session of sessions) {
    if (!reachable.has(session.id)) {
      rootNodes.push({ session, children: [], hasActiveDescendant: false });
      reachable.add(session.id);
    }
  }
  return categorizeRailRoots(rootNodes, now);
}

type RemovedCounts = {
  total: number;
  running: number;
  queued: number;
  waiting: number;
  attention: number;
  paused: number;
  pausedWork: number;
  failed: number;
  unreadFailed: number;
  unread: number;
  activeWork: number;
};

function emptyRemovedCounts(): RemovedCounts {
  return {
    total: 0,
    running: 0,
    queued: 0,
    waiting: 0,
    attention: 0,
    paused: 0,
    pausedWork: 0,
    failed: 0,
    unreadFailed: 0,
    unread: 0,
    activeWork: 0,
  };
}

function addRemovedCounts(target: RemovedCounts, source: RemovedCounts): void {
  target.total += source.total;
  target.running += source.running;
  target.queued += source.queued;
  target.waiting += source.waiting;
  target.attention += source.attention;
  target.paused += source.paused;
  target.pausedWork += source.pausedWork;
  target.failed += source.failed;
  target.unreadFailed += source.unreadFailed;
  target.unread += source.unread;
  target.activeWork += source.activeWork;
}

function subtreeCounts(node: SessionTreeNode): RemovedCounts {
  const status = node.session.status;
  const active = hasActiveEffectiveControl(node.session);
  const counts: RemovedCounts = {
    total: 1,
    running: active && (status === "running" || status === "recovering") ? 1 : 0,
    queued: active && (status === "queued" || status === "waiting_capacity") ? 1 : 0,
    waiting: sessionInputWait(node.session) ? 1 : 0,
    attention: awaitsPerson(node.session) ? 1 : 0,
    paused: node.session.effectiveControl?.state === "paused" ? 1 : 0,
    pausedWork: hasPausedWork(node.session) ? 1 : 0,
    failed: status === "failed" ? 1 : 0,
    unreadFailed: needsFailureReview(node.session) ? 1 : 0,
    unread: node.session.unread && !failureHandledByAgent(node.session) ? 1 : 0,
    activeWork: node.session.activelyWorking ? 1 : 0,
  };
  const stats = node.session.treeStats;
  if (stats) {
    counts.total += stats.totalDescendants;
    counts.running += stats.runningDescendants;
    counts.queued += stats.queuedDescendants;
    counts.waiting += stats.waitingDescendants ?? 0;
    counts.attention += stats.attentionDescendants;
    counts.paused += stats.pausedDescendants;
    counts.pausedWork += stats.pausedWorkDescendants ?? 0;
    counts.failed += stats.failedDescendants;
    counts.unreadFailed += stats.unreadFailedDescendants ?? stats.failedDescendants;
    counts.unread += stats.unreadDescendants ?? 0;
    counts.activeWork += stats.activelyWorkingDescendants ?? 0;
  } else {
    for (const child of node.children) addRemovedCounts(counts, subtreeCounts(child));
  }
  return counts;
}

function prunePinnedSubtreesWithCounts(
  node: SessionTreeNode,
  keepRoot: boolean,
): { node: SessionTreeNode | null; removed: RemovedCounts } {
  if (node.session.pinned && !keepRoot) {
    return { node: null, removed: subtreeCounts(node) };
  }

  const removed = emptyRemovedCounts();
  let removedDirectChildren = 0;
  const children: SessionTreeNode[] = [];
  for (const child of node.children) {
    const result = prunePinnedSubtreesWithCounts(child, false);
    addRemovedCounts(removed, result.removed);
    if (result.node) children.push(result.node);
    else removedDirectChildren += 1;
  }

  const stats = node.session.treeStats;
  const session = stats
    ? {
        ...node.session,
        treeStats: {
          directChildren: Math.max(0, stats.directChildren - removedDirectChildren),
          totalDescendants: Math.max(0, stats.totalDescendants - removed.total),
          runningDescendants: Math.max(0, stats.runningDescendants - removed.running),
          queuedDescendants: Math.max(0, stats.queuedDescendants - removed.queued),
          ...(stats.waitingDescendants !== undefined
            ? { waitingDescendants: Math.max(0, stats.waitingDescendants - removed.waiting) }
            : {}),
          attentionDescendants: Math.max(0, stats.attentionDescendants - removed.attention),
          pausedDescendants: Math.max(0, stats.pausedDescendants - removed.paused),
          ...(stats.pausedWorkDescendants !== undefined
            ? {
                pausedWorkDescendants: Math.max(
                  0,
                  stats.pausedWorkDescendants - removed.pausedWork,
                ),
              }
            : {}),
          failedDescendants: Math.max(0, stats.failedDescendants - removed.failed),
          ...(stats.unreadFailedDescendants !== undefined
            ? {
                unreadFailedDescendants: Math.max(
                  0,
                  stats.unreadFailedDescendants - removed.unreadFailed,
                ),
              }
            : {}),
          ...(stats.unreadDescendants !== undefined
            ? { unreadDescendants: Math.max(0, stats.unreadDescendants - removed.unread) }
            : {}),
          ...(stats.activelyWorkingDescendants !== undefined
            ? {
                activelyWorkingDescendants: Math.max(
                  0,
                  stats.activelyWorkingDescendants - removed.activeWork,
                ),
              }
            : {}),
          // The pruned subtree may have held the oldest waiter; keep the server
          // timestamp only while some counted attention descendant remains.
          ...(stats.attentionSince !== undefined
            ? {
                attentionSince:
                  stats.attentionDescendants - removed.attention > 0 ? stats.attentionSince : null,
              }
            : {}),
          truncated: stats.truncated,
        },
      }
    : node.session;
  return {
    node: {
      session,
      children,
      hasActiveDescendant: children.some((child) => nodeIsActive(child)),
    },
    removed,
  };
}

/**
 * Remove explicit pinned roots below `node`. `keepRoot` is used to build one
 * pin shortcut: that pin stays, but any nested explicit pin is promoted to its
 * own globally ordered shortcut instead of appearing twice.
 */
export function prunePinnedSubtrees(
  node: SessionTreeNode,
  keepRoot = false,
): SessionTreeNode | null {
  return prunePinnedSubtreesWithCounts(node, keepRoot).node;
}

function forestRoots(forest: SessionForest): SessionTreeNode[] {
  return [...forest.running, ...forest.grouped.flatMap((bucket) => bucket.sessions)];
}

/**
 * Rows as the rail will actually render them.
 *
 * Hierarchy mode nests spawned sessions under their parent, so lineage stays.
 * Search results are deliberately flat because a partial match set is not a
 * tree, so every result there IS top-level and must say so. A row that renders
 * at the top level while still naming an absent parent is the bug this prevents.
 */
export function projectRailSessions<T extends Session>(sessions: T[], hierarchyMode: boolean): T[] {
  return hierarchyMode
    ? sessions
    : sessions.map((session) => ({ ...session, parentSessionId: null }));
}

/** Build the complete, explicit-pin, and ordinary rail projections together. */
export function buildPinnedRailSections(
  sessions: Session[],
  now: Date = new Date(),
  options: {
    groupSites?: boolean | undefined;
    /** Complete Site rows from a grouped root page. */
    siteGroups?: readonly SiteConversationGroup[] | undefined;
    /** Split Site rows by project (the rail's project view). */
    siteRowsByProject?: boolean | undefined;
    /** Sites this person just archived from the sidebar: their rows and conversations leave. */
    archivedSiteIds?: ReadonlySet<string> | undefined;
    workspaceId?: string | undefined;
    creator?: Session["createdBy"] | undefined;
  } = {},
): PinnedRailSections {
  const complete = buildRailForest(sessions, now);
  const roots = forestRoots(complete);
  const nodesById = new Map<string, SessionTreeNode>();
  const visit = (node: SessionTreeNode): void => {
    if (nodesById.has(node.session.id)) return;
    nodesById.set(node.session.id, node);
    for (const child of node.children) visit(child);
  };
  for (const root of roots) visit(root);

  const { pinned: pinnedSessions } = partitionPinnedSessions(sessions);
  const pinned = pinnedSessions.flatMap((session) => {
    const completeNode = nodesById.get(session.id) ?? {
      session,
      children: [],
      hasActiveDescendant: false,
    };
    const pruned = prunePinnedSubtrees(completeNode, true);
    return pruned ? [pruned] : [];
  });
  const groupSites = options.groupSites !== false;
  const archivedSiteIds = options.archivedSiteIds ?? new Set<string>();
  const siteGroups = (options.siteGroups ?? []).filter(
    (group) => !archivedSiteIds.has(group.siteId),
  );
  const pinnedSiteIds = new Set(
    siteGroups.filter((group) => group.pinned).map((group) => group.siteId),
  );
  // A Site conversation follows its Site row: into Pinned with a pinned Site,
  // and out of the rail with an archived one.
  const siteMember = (node: SessionTreeNode): string | null =>
    groupSites && !node.session.parentSessionId
      ? (sessionSiteOrigin(node.session)?.siteId ?? null)
      : null;
  const ordinaryRoots: SessionTreeNode[] = [];
  const pinnedSiteMembers: SessionTreeNode[] = [];
  // Archive hides a Site's conversations in every view, flat ones included.
  const archivedSiteMember = (node: SessionTreeNode): boolean => {
    const siteId = node.session.parentSessionId
      ? null
      : (sessionSiteOrigin(node.session)?.siteId ?? null);
    return siteId !== null && archivedSiteIds.has(siteId);
  };
  for (const root of roots) {
    const pruned = prunePinnedSubtrees(root);
    if (!pruned || archivedSiteMember(pruned)) continue;
    const siteId = siteMember(pruned);
    (siteId && pinnedSiteIds.has(siteId) ? pinnedSiteMembers : ordinaryRoots).push(pruned);
  }
  const siteRowOptions = {
    workspaceId: options.workspaceId,
    creator: options.creator,
  };
  // One pinned row per Site, whichever projects its conversations are in.
  const pinnedSites =
    pinnedSiteIds.size > 0
      ? attachSiteRows(pinnedSiteMembers, {
          ...siteRowOptions,
          groups: siteGroups.filter((group) => group.pinned),
          byProject: false,
        })
      : [];

  return {
    complete,
    pinned: [...pinnedSites, ...pinned.filter((node) => !archivedSiteMember(node))].sort(
      (left, right) => compareSessionPins(left.session, right.session),
    ),
    ordinary: categorizeRailRoots(
      !groupSites
        ? groupScheduledRuns(ordinaryRoots)
        : attachSiteRows(groupScheduledRuns(ordinaryRoots), {
            ...siteRowOptions,
            groups: siteGroups.filter((group) => !group.pinned),
            byProject: options.siteRowsByProject,
          }),
      now,
    ),
  };
}

/**
 * The Apps section's rows without the apps pinned to the person's sidebar
 * above it (`inSidebar`): a pinned app sits there, never in both places.
 */
export function withoutSidebarApps<Node extends Pick<SessionTreeNode, "siteGroup">>(
  nodes: readonly Node[],
  inSidebar: ((appId: string) => boolean) | undefined,
): Node[] {
  if (!inSidebar) return [...nodes];
  return nodes.filter((node) => !node.siteGroup || !inSidebar(node.siteGroup.siteId));
}

/**
 * The rail sections one part of the list shows when apps have a section of
 * their own: the Apps section keeps only app rows, Sessions everything else.
 * Without a part (null) the sections are unchanged. `complete` stays whole
 * for lookups.
 */
export function railSectionsFor(
  sections: PinnedRailSections,
  part: "sessions" | "apps" | null,
  /** Rows the part also leaves out (the Apps section's Needs you). */
  also: ((node: SessionTreeNode) => boolean) | null = null,
): PinnedRailSections {
  if (part === null) return sections;
  const keep = (node: SessionTreeNode) =>
    Boolean(node.siteGroup) === (part === "apps") && (also === null || also(node));
  return {
    complete: sections.complete,
    pinned: sections.pinned.filter(keep),
    ordinary: {
      running: sections.ordinary.running.filter(keep),
      grouped: sections.ordinary.grouped
        .map((bucket) => ({ ...bucket, sessions: bucket.sessions.filter(keep) }))
        .filter((bucket) => bucket.sessions.length > 0),
    },
  };
}

/** The selected descendant under a collapsed node, projected one level deeper. */
export function selectedDescendantNode(
  node: SessionTreeNode,
  selectedSessionId: string | null,
): SessionTreeNode | null {
  if (!selectedSessionId || node.session.id === selectedSessionId) return null;
  for (const child of node.children) {
    if (child.session.id === selectedSessionId) return child;
    const selected = selectedDescendantNode(child, selectedSessionId);
    if (selected) return selected;
  }
  return null;
}

/** Flatten the forest to the rows currently VISIBLE, given the expanded set —
 *  a node, then its children only when the node is expanded (depth-first).
 *  A collapsed branch keeps its selected descendant visible as one ordinary
 *  child row, matching the rail projection. An expanded automation row lists
 *  only the runs revealed so far (`expandedRowChildren`). Keyboard navigation
 *  walks this. */
export function visibleTreeRows(
  roots: SessionTreeNode[],
  expanded: ReadonlySet<string>,
  selectedSessionId: string | null = null,
  runsRevealed: ReadonlyMap<string, number> = new Map(),
): { node: SessionTreeNode; depth: number }[] {
  const rows: { node: SessionTreeNode; depth: number }[] = [];
  const walk = (node: SessionTreeNode, depth: number, nestedInRunsOf: string | null): void => {
    if (!node.siteGroup) rows.push({ node, depth });
    if (node.children.length > 0 && expanded.has(node.session.id)) {
      const { taskId, spawned, shownRuns } = expandedRowChildren(
        node,
        nestedInRunsOf,
        runsRevealed.get(node.session.id) ?? SCHEDULED_RUNS_STEP,
        selectedSessionId,
      );
      for (const child of [...spawned, ...shownRuns]) walk(child, depth + 1, taskId);
    } else {
      const selected = selectedDescendantNode(node, selectedSessionId);
      if (selected) rows.push({ node: selected, depth: depth + 1 });
    }
  };
  for (const node of roots) walk(node, 0, null);
  return rows;
}

export function visibleForestRows(
  forest: SessionForest,
  expanded: ReadonlySet<string>,
  selectedSessionId: string | null = null,
  runsRevealed?: ReadonlyMap<string, number>,
): { node: SessionTreeNode; depth: number }[] {
  return visibleTreeRows(forestRoots(forest), expanded, selectedSessionId, runsRevealed);
}

/** Older runs an expanded automation row shows at first and adds per "Show N more". */
export const SCHEDULED_RUNS_STEP = 4;

/**
 * What an expanded row lists, in order: its own spawned sessions, then, under
 * a folded automation row, its older runs by when they started (newest first,
 * in every sort, as they are labelled), `revealed` of them and always through
 * the selected one. The sidebar draws and keyboard navigation walks exactly
 * these. `nestedInRunsOf` is the automation of the row this one is listed
 * under: a run listed among its automation's runs lists no runs of its own.
 */
export function expandedRowChildren(
  node: SessionTreeNode,
  nestedInRunsOf: string | null,
  revealed: number,
  selectedSessionId: string | null,
): {
  taskId: string | null;
  spawned: SessionTreeNode[];
  runs: SessionTreeNode[];
  shownRuns: SessionTreeNode[];
} {
  const taskId = scheduledTaskIdOf(node.session);
  const foldsRuns =
    taskId !== null && taskId !== nestedInRunsOf && (scheduledRunsOf(node.session)?.count ?? 1) > 1;
  if (!foldsRuns) return { taskId, spawned: node.children, runs: [], shownRuns: [] };
  const runs = node.children
    .filter((child) => scheduledTaskIdOf(child.session) === taskId)
    .sort((left, right) => compareSessionBrowse(left.session, right.session, "createdAt"));
  const spawned = node.children.filter((child) => scheduledTaskIdOf(child.session) !== taskId);
  const selectedRun = selectedSessionId
    ? runs.findIndex(
        (run) =>
          run.session.id === selectedSessionId ||
          selectedDescendantNode(run, selectedSessionId) !== null,
      )
    : -1;
  return {
    taskId,
    spawned,
    runs,
    shownRuns: runs.slice(0, Math.max(revealed, selectedRun + 1)),
  };
}

/* --------------------------------------------------------------------------
   Workstream sections. The hierarchy rail groups ordinary roots by their ROOT
   session's channel, with unfiled roots in Recents.
   -------------------------------------------------------------------------- */

export type ChannelRailSection = {
  /** Stable render key: the channel id, or "recents" for unfiled roots. */
  key: string;
  channelId: string | null;
  /** User-facing workstream name. */
  name: string;
  sessions: SessionTreeNode[];
};

/**
 * Group an ordinary rail forest's roots by channel. Channels render in the
 * given (server-defined) order — pinned projects first, then ordinary ones —
 * including empty ones, so a just-created project is immediately visible.
 * The catch-all "Default" section for unfiled roots follows them (only when
 * it has members). Within a section, active roots
 * keep floating above recency-ordered idle ones because the incoming forest
 * is flattened in that order. A root whose channel no longer exists folds
 * into Default rather than disappearing.
 */
export function channelRailSections(
  forest: SessionForest,
  channels: readonly { id: string; name: string }[],
): ChannelRailSection[] {
  const roots = [...forest.running, ...forest.grouped.flatMap((bucket) => bucket.sessions)];
  const byChannel = new Map<string | null, SessionTreeNode[]>();
  for (const node of roots) {
    const channelId = node.session.channelId ?? null;
    const known = channelId !== null && channels.some((channel) => channel.id === channelId);
    const key = known ? channelId : null;
    const list = byChannel.get(key) ?? [];
    list.push(node);
    byChannel.set(key, list);
  }
  for (const list of byChannel.values()) {
    list.sort((left, right) => {
      const leftRank = nodeIsActive(left) ? 0 : left.session.activelyWorking ? 1 : 2;
      const rightRank = nodeIsActive(right) ? 0 : right.session.activelyWorking ? 1 : 2;
      return leftRank - rightRank || compareSessionActivity(left.session, right.session);
    });
  }
  const sections: ChannelRailSection[] = [];
  sections.push(
    ...channels.map((channel) => ({
      key: channel.id,
      channelId: channel.id,
      name: channel.name,
      sessions: byChannel.get(channel.id) ?? [],
    })),
  );
  const defaultSessions = byChannel.get(null) ?? [];
  if (defaultSessions.length > 0) {
    sections.push({ key: "default", channelId: null, name: "Default", sessions: defaultSessions });
  }
  return sections;
}
