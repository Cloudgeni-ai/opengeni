import type { Session as SessionDetails } from "../types";
// Cross-tab invalidation for personal session pins. Postgres remains truth;
// this message carries only workspace/session ids and tells sibling tabs to
// re-read. Cross-device clients reconcile through the normal page refresh/poll.

import type { RailSession as Session } from "./session-list-entry";

const SESSION_PIN_CHANNEL_PREFIX = "opengeni.session-pins";
const SESSION_PIN_STORAGE_PREFIX = "opengeni.session-pins.changed";
const ACCEPTED_SESSION_CHANNEL_READ_SOFT_LIMIT = 512;
const outboundChannels = new Map<string, BroadcastChannel>();

type SessionTreeStats = NonNullable<Session["treeStats"]>;
type SessionChannelProjection = Pick<Session, "id" | "workspaceId" | "channelId">;
type SessionChannelEvidence = [
  channelId: string | null,
  priority: number,
  readGeneration: number,
  retainsAcceptedRead?: boolean,
];
type SessionChannelRead = [channelId: string | null, present: boolean, readGeneration: number];
type SessionChannelCommittedMove = [channelId: string | null, readGeneration: number];
type SessionChannelRetainedOwner = [
  channelId: string | null,
  readGeneration: number,
  blockingReads: Set<number>,
];
type SessionChannelAcceptedRead = SessionChannelProjection & {
  readGeneration: number;
};
export type SessionChannelMoveRequest = Readonly<{
  workspaceId: string;
  sessionId: string;
  operation: number;
  readGeneration: number;
}>;
export type SessionChannelMoveResponseDisposition =
  | "accepted"
  | "verification-required"
  | "rejected";

function sessionChannelProjectionKey(projection: Pick<Session, "id" | "workspaceId">): string {
  return `${projection.workspaceId}\u0000${projection.id}`;
}

/**
 * Tracks list, exact-read, and settled-move ownership of channel projections
 * without putting browser-only provenance onto the public Session contract.
 */
export class SessionChannelProjectionAuthority {
  private readonly owners = new Map<object, Map<string, SessionChannelEvidence>>();
  private readonly reads = new Map<string, SessionChannelRead>();
  private readonly moves = new Map<string, SessionChannelCommittedMove>();
  private readonly retainedOwners = new Map<string, SessionChannelRetainedOwner>();
  private readonly detailReads = new Map<object, Map<number, string>>();
  private readonly listeners = new Set<(accepted?: SessionChannelAcceptedRead) => void>();
  private readonly requests = new Map<string, [owner: object, operation: number]>();
  private readClock = 0;
  private moveClock = 0;
  private revision = 0;

  readonly beginRead = (): number => ++this.readClock;

  /**
   * Register an exact/detail request whose delayed result can outlive a list
   * owner. One logical consumer keeps only its latest request generation; a
   * successor starts after the prior shared GET settled, so the older result
   * can no longer arrive and no longer blocks owner cleanup.
   */
  beginDetailRead(
    owner: object,
    projection: Pick<SessionChannelProjection, "id" | "workspaceId">,
    // The read's own start on this clock, when the client stamped it (a read
    // started ahead of the open); otherwise the read starts now.
    startedAt?: number,
  ): number {
    this.finishDetailReads(owner);
    const readGeneration =
      startedAt !== undefined && startedAt > 0 && startedAt <= this.readClock
        ? startedAt
        : this.beginRead();
    this.detailReads.set(
      owner,
      new Map([[readGeneration, sessionChannelProjectionKey(projection)]]),
    );
    return readGeneration;
  }

  /** Retire every exact/detail request owned by one route or point probe. */
  finishDetailReads(owner: object): void {
    const reads = this.detailReads.get(owner);
    if (!reads) return;
    this.detailReads.delete(owner);
    const finished = new Set(reads.keys());
    for (const [key, retained] of this.retainedOwners) {
      for (const readGeneration of finished) retained[2].delete(readGeneration);
      if (retained[2].size === 0) this.retainedOwners.delete(key);
    }
  }

  /** React to persistent accepted server/write authority advancing. */
  readonly subscribe = (
    listener: (accepted?: SessionChannelAcceptedRead) => void,
  ): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Reactive snapshot for consumers whose projected rows depend on persistent authority. */
  readonly getRevision = (): number => this.revision;

  /**
   * Persist one pending move across rail lifetimes. The same mounted owner
   * cannot duplicate its request; a new mount may supersede it with a new
   * explicit user intent, after which the older response loses authority.
   */
  beginMove(
    owner: object,
    projection: Pick<SessionChannelProjection, "id" | "workspaceId">,
  ): SessionChannelMoveRequest | null {
    const key = sessionChannelProjectionKey(projection);
    if (this.requests.get(key)?.[0] === owner) return null;
    const request = {
      workspaceId: projection.workspaceId,
      sessionId: projection.id,
      operation: ++this.moveClock,
      // A mutation response is evidence from the request start, not from the
      // later time at which its promise happens to settle.
      readGeneration: this.beginRead(),
    };
    this.requests.set(key, [owner, request.operation]);
    return request;
  }

  ownsMove(owner: object, request: SessionChannelMoveRequest): boolean {
    const current = this.requests.get(
      sessionChannelProjectionKey({ id: request.sessionId, workspaceId: request.workspaceId }),
    );
    return current?.[0] === owner && current[1] === request.operation;
  }

  recordMove(
    owner: object,
    request: SessionChannelMoveRequest,
    projection: SessionChannelProjection,
  ): SessionChannelMoveResponseDisposition {
    if (
      projection.id !== request.sessionId ||
      projection.workspaceId !== request.workspaceId ||
      !this.ownsMove(owner, request)
    ) {
      return "rejected";
    }
    const key = sessionChannelProjectionKey(projection);
    // Completed evidence newer than the mutation start may already be a
    // post-commit value, so only a fresh point read can choose between it and
    // this response. In either case retain exact B at a new settlement
    // generation: every overlapping read already has an older generation even
    // if it has not completed, and a rail unmount cannot discard this fence.
    const verificationRequired = this.highestGeneration(key) > request.readGeneration;
    const readGeneration = this.beginRead();
    this.moves.set(key, [projection.channelId ?? null, readGeneration]);
    this.publish({ ...projection, readGeneration });
    return verificationRequired ? "verification-required" : "accepted";
  }

  finishMove(owner: object, request: SessionChannelMoveRequest): void {
    if (!this.ownsMove(owner, request)) return;
    this.requests.delete(
      sessionChannelProjectionKey({ id: request.sessionId, workspaceId: request.workspaceId }),
    );
  }

  replace(
    owner: object,
    projections: readonly SessionChannelProjection[],
    priority = 0,
    readGeneration = 0,
  ): void {
    this.replaceOwner(
      owner,
      projections.map((projection) => [projection, readGeneration] as const),
      priority,
    );
  }

  replaceOwner(
    owner: object,
    evidence: readonly (readonly [projection: SessionChannelProjection, readGeneration: number])[],
    priority = 0,
  ): void {
    if (evidence.length === 0) {
      this.clear(owner);
      return;
    }
    const next = new Map<string, SessionChannelEvidence>();
    for (const [projection, readGeneration] of evidence) {
      const key = sessionChannelProjectionKey(projection);
      next.set(key, [projection.channelId ?? null, priority, readGeneration]);
    }
    const previous = this.owners.get(owner);
    if (previous) this.retainOwner(previous, next);
    this.owners.set(owner, next);
    if (priority === 0) {
      for (const [projection] of evidence) {
        const key = sessionChannelProjectionKey(projection);
        const candidate = next.get(key);
        const committedMove = this.moves.get(key);
        // Current server-owned page/lineage evidence is as authoritative as an
        // exact read for channel filing when its request actually started after
        // the successful move settled. Promote it persistently before retiring
        // B so owner cleanup/remount cannot revive either B or a pre-move A.
        if (candidate && committedMove && candidate[2] > committedMove[1]) {
          this.recordObservation(projection, candidate[2], true);
        }
      }
    }
    this.compact();
  }

  clear(owner: object): void {
    const previous = this.owners.get(owner);
    if (previous) this.retainOwner(previous);
    this.owners.delete(owner);
  }

  /** Drop browser-only evidence when its workspace principal/route fence is retired. */
  clearWorkspace(workspaceId: string): void {
    const prefix = `${workspaceId}\u0000`;
    for (const key of this.reads.keys()) {
      if (!key.startsWith(prefix)) continue;
      this.reads.delete(key);
    }
    for (const [owner, projections] of this.owners) {
      for (const key of projections.keys()) {
        if (key.startsWith(prefix)) projections.delete(key);
      }
      if (projections.size === 0) this.owners.delete(owner);
    }
    for (const key of this.requests.keys()) {
      if (key.startsWith(prefix)) this.requests.delete(key);
    }
    for (const key of this.moves.keys()) {
      if (key.startsWith(prefix)) this.moves.delete(key);
    }
    for (const key of this.retainedOwners.keys()) {
      if (key.startsWith(prefix)) this.retainedOwners.delete(key);
    }
    for (const [owner, reads] of this.detailReads) {
      for (const [readGeneration, key] of reads) {
        if (key.startsWith(prefix)) reads.delete(readGeneration);
      }
      if (reads.size === 0) this.detailReads.delete(owner);
    }
  }

  /** Retain an accepted exact/detail read so older list requests cannot revive stale filing. */
  recordRead(projection: SessionChannelProjection, readGeneration: number): boolean {
    return this.recordObservation(projection, readGeneration, true);
  }

  /** Fence a not-found point read without treating absence as a channel projection. */
  recordMissing(
    projection: Pick<SessionChannelProjection, "id" | "workspaceId">,
    readGeneration: number,
  ): boolean {
    return this.recordObservation(projection, readGeneration, false);
  }

  private recordObservation(
    projection: Pick<SessionChannelProjection, "id" | "workspaceId"> &
      Partial<Pick<SessionChannelProjection, "channelId">>,
    readGeneration: number,
    present: boolean,
  ): boolean {
    if (readGeneration <= 0) return false;
    const key = sessionChannelProjectionKey(projection);
    if (this.highestGeneration(key) > readGeneration) return false;
    const retainedOwner = this.retainedOwners.get(key);
    if (retainedOwner && retainedOwner[1] <= readGeneration) {
      this.retainedOwners.delete(key);
    }
    const committedMove = this.moves.get(key);
    // Only accepted server evidence that started after settlement can choose
    // B, a genuinely newer C, or deletion and retire the persistent move
    // fence. Point/detail reads arrive here directly; current priority-0 list
    // owners are promoted by replaceOwner after the same causal check.
    if (committedMove && readGeneration > committedMove[1]) {
      this.moves.delete(key);
    }
    // Refresh iteration order when exact evidence for one session advances so
    // compaction considers genuinely older observations first.
    for (const projections of this.owners.values()) {
      const candidate = projections.get(key);
      if (candidate) candidate[3] = false;
    }
    this.reads.delete(key);
    this.reads.set(key, [projection.channelId ?? null, present, readGeneration]);
    this.compact();
    const accepted = present
      ? {
          id: projection.id,
          workspaceId: projection.workspaceId,
          channelId: projection.channelId ?? null,
          readGeneration,
        }
      : undefined;
    this.publish(accepted);
    return true;
  }

  private publish(accepted?: SessionChannelAcceptedRead): void {
    this.revision += 1;
    for (const listener of this.listeners) listener(accepted);
  }

  /**
   * Transfer a priority-0 owner's newest value before cleanup when compaction
   * already delegated an accepted fence or an older exact request for the same
   * session can still arrive. Request-causal transfers are released with their
   * blocker; optimistic priority owners are never promoted.
   */
  private retainOwner(
    previous: ReadonlyMap<string, SessionChannelEvidence>,
    replacement: ReadonlyMap<string, SessionChannelEvidence> = new Map(),
  ): void {
    for (const [key, candidate] of previous) {
      const retainsAcceptedRead = candidate[3] === true;
      candidate[3] = false;
      const next = replacement.get(key);
      if (retainsAcceptedRead && next && next[1] === 0 && next[2] >= candidate[2]) {
        next[3] = true;
        continue;
      }
      if (candidate[1] !== 0) continue;
      const newerOwner = this.highestOwnerEvidence(key, previous, replacement);
      if (newerOwner && newerOwner[2] >= candidate[2]) continue;
      if (this.highestPersistentGeneration(key) >= candidate[2]) continue;
      if (retainsAcceptedRead) {
        this.retainedOwners.delete(key);
        this.reads.set(key, [candidate[0], true, candidate[2]]);
        continue;
      }
      const blockingReads = this.blockingDetailReads(key, candidate[2]);
      if (blockingReads.size === 0) continue;
      this.retainedOwners.set(key, [candidate[0], candidate[2], blockingReads]);
    }
  }

  private highestOwnerEvidence(
    key: string,
    previous: ReadonlyMap<string, SessionChannelEvidence>,
    replacement: ReadonlyMap<string, SessionChannelEvidence>,
  ): SessionChannelEvidence | undefined {
    let highest = replacement.get(key);
    if (highest?.[1] !== 0) highest = undefined;
    for (const projections of this.owners.values()) {
      if (projections === previous) continue;
      const candidate = projections.get(key);
      if (candidate?.[1] !== 0) continue;
      if (!highest || candidate[2] > highest[2]) highest = candidate;
    }
    return highest;
  }

  private blockingDetailReads(key: string, readGeneration: number): Set<number> {
    const blocking = new Set<number>();
    for (const reads of this.detailReads.values()) {
      for (const [candidateGeneration, candidateKey] of reads) {
        if (candidateKey === key && candidateGeneration < readGeneration) {
          blocking.add(candidateGeneration);
        }
      }
    }
    return blocking;
  }

  private highestPersistentGeneration(key: string): number {
    return Math.max(
      this.reads.get(key)?.[2] ?? Number.NEGATIVE_INFINITY,
      this.moves.get(key)?.[1] ?? Number.NEGATIVE_INFINITY,
      this.retainedOwners.get(key)?.[1] ?? Number.NEGATIVE_INFINITY,
    );
  }

  /**
   * The limit is deliberately soft: an accepted read is the only fence that
   * can stop an older retained branch/page owner from reviving stale filing.
   * Compact only after every current owner for that session is at least as
   * new; otherwise retaining the winner is required for correctness. Workspace
   * transitions provide the hard lifecycle bound for unresolved evidence.
   */
  private compact(): void {
    if (this.reads.size <= ACCEPTED_SESSION_CHANNEL_READ_SOFT_LIMIT) return;
    for (const [key, accepted] of this.reads) {
      const ownerEvidence = [...this.owners.values()]
        .map((projections) => projections.get(key))
        .filter((candidate): candidate is SessionChannelEvidence => candidate?.[1] === 0);
      if (
        ownerEvidence.length === 0 ||
        ownerEvidence.some((candidate) => candidate[2] < accepted[2])
      ) {
        continue;
      }
      for (const candidate of ownerEvidence) candidate[3] = true;
      this.reads.delete(key);
      if (this.reads.size <= ACCEPTED_SESSION_CHANNEL_READ_SOFT_LIMIT) return;
    }
  }

  private highestGeneration(key: string): number {
    let generation = this.highestPersistentGeneration(key);
    for (const projections of this.owners.values()) {
      const candidate = projections.get(key);
      if (candidate) generation = Math.max(generation, candidate[2]);
    }
    return generation;
  }

  project<T extends SessionChannelProjection>(projection: T, readGeneration: number): T {
    const key = sessionChannelProjectionKey(projection);
    const committedMove = this.moves.get(key);
    if (committedMove && committedMove[0] !== (projection.channelId ?? null)) {
      return { ...projection, channelId: committedMove[0] };
    }
    const read = this.reads.get(key);
    const retainedOwner = this.retainedOwners.get(key);
    const accepted =
      retainedOwner && (!read || retainedOwner[1] > read[2])
        ? ([retainedOwner[0], true, retainedOwner[1]] as SessionChannelRead)
        : read;
    if (
      !accepted ||
      !accepted[1] ||
      accepted[2] <= readGeneration ||
      accepted[0] === (projection.channelId ?? null)
    ) {
      return projection;
    }
    return { ...projection, channelId: accepted[0] };
  }

  owns(projection: SessionChannelProjection | null): boolean {
    if (!projection) return false;
    const key = sessionChannelProjectionKey(projection);
    const channelId = projection.channelId ?? null;
    const committedMove = this.moves.get(key);
    if (committedMove) return committedMove[0] === channelId;
    const read = this.reads.get(key);
    const retainedOwner = this.retainedOwners.get(key);
    const accepted =
      retainedOwner && (!read || retainedOwner[1] > read[2])
        ? ([retainedOwner[0], true, retainedOwner[1]] as SessionChannelRead)
        : read;
    let highestPriority = accepted ? 0 : Number.NEGATIVE_INFINITY;
    let highestGeneration = accepted?.[2] ?? Number.NEGATIVE_INFINITY;
    let owned = accepted?.[1] === true && accepted[0] === channelId;
    for (const projections of this.owners.values()) {
      const candidate = projections.get(key);
      if (!candidate || candidate[1] < highestPriority) continue;
      if (candidate[1] > highestPriority || candidate[2] > highestGeneration) {
        highestPriority = candidate[1];
        highestGeneration = candidate[2];
        owned = candidate[0] === channelId;
      } else if (candidate[2] === highestGeneration && candidate[0] === channelId) {
        owned = true;
      }
    }
    return owned;
  }
}

type SessionPinChangeMessage = {
  type: "session-pin.changed";
  sessionId: string;
  messageId: string;
};

function channelName(workspaceId: string): string {
  return `${SESSION_PIN_CHANNEL_PREFIX}:${workspaceId}`;
}

function storageKey(workspaceId: string): string {
  return `${SESSION_PIN_STORAGE_PREFIX}:${workspaceId}`;
}

function newMessageId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function sessionPinChangeMessage(value: unknown): SessionPinChangeMessage | null {
  const message = value as Partial<SessionPinChangeMessage> | null;
  return message?.type === "session-pin.changed" &&
    typeof message.sessionId === "string" &&
    message.sessionId.length > 0 &&
    typeof message.messageId === "string" &&
    message.messageId.length > 0
    ? (message as SessionPinChangeMessage)
    : null;
}

function sameTreeStats(a: SessionTreeStats | undefined, b: SessionTreeStats | undefined): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  return (
    a.directChildren === b.directChildren &&
    a.totalDescendants === b.totalDescendants &&
    a.runningDescendants === b.runningDescendants &&
    a.queuedDescendants === b.queuedDescendants &&
    a.attentionDescendants === b.attentionDescendants &&
    a.pausedDescendants === b.pausedDescendants &&
    (a.pausedWorkDescendants ?? 0) === (b.pausedWorkDescendants ?? 0) &&
    a.failedDescendants === b.failedDescendants &&
    (a.unreadFailedDescendants ?? a.failedDescendants) ===
      (b.unreadFailedDescendants ?? b.failedDescendants) &&
    (a.unreadDescendants ?? 0) === (b.unreadDescendants ?? 0) &&
    (a.activelyWorkingDescendants ?? 0) === (b.activelyWorkingDescendants ?? 0) &&
    (a.attentionSince ?? null) === (b.attentionSince ?? null) &&
    a.truncated === b.truncated
  );
}

/**
 * Merge a fresh hierarchy summary without letting an older personal failure
 * projection resurrect attention the viewer already consumed locally.
 *
 * `failedDescendants` is durable lifecycle history, while
 * `unreadFailedDescendants` is viewer-specific. When the lifecycle count is
 * unchanged but an incoming page reports more unread failures, the excess may
 * be a list read that started before the local acknowledgement committed. Keep
 * the acknowledged failure count, and remove only that stale failure delta
 * from the broader unread count so genuinely new unrelated unread work still
 * surfaces.
 */
function mergeTreeStats(
  current: SessionTreeStats | undefined,
  projected: SessionTreeStats | undefined,
): SessionTreeStats | undefined {
  if (!projected || !current) return projected ?? current;

  const currentUnreadFailed = current.unreadFailedDescendants ?? current.failedDescendants;
  const projectedUnreadFailed = projected.unreadFailedDescendants ?? projected.failedDescendants;
  if (
    current.failedDescendants !== projected.failedDescendants ||
    currentUnreadFailed >= projectedUnreadFailed
  ) {
    return projected;
  }

  const staleFailureDelta = projectedUnreadFailed - currentUnreadFailed;
  return {
    ...projected,
    unreadFailedDescendants: currentUnreadFailed,
    unreadDescendants: Math.max(
      current.unreadDescendants ?? 0,
      (projected.unreadDescendants ?? 0) - staleFailureDelta,
    ),
  };
}

/**
 * Merge only personal pin fields from a list/page projection into the open
 * route projection. Lifecycle and event-driven session fields remain owned by
 * the route/SSE reducer and cannot be regressed by a slower list poll.
 */
export function applySessionPinProjection<T extends Session>(
  current: T | null,
  projected: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion">,
): T | null {
  if (!current || current.id !== projected.id || current.workspaceId !== projected.workspaceId) {
    return current;
  }
  const pinned = Boolean(projected.pinned);
  const pinnedAt = projected.pinnedAt ?? null;
  const pinVersion = projected.pinVersion ?? 0;
  // A page poll, mutation response, or legacy-replica response can finish
  // after a newer optimistic/authoritative projection is already visible.
  // Pin revisions are monotonic, so never let that older response undo the
  // newer header/list state. Equal revisions remain authoritative: they let a
  // server response replace the local optimistic timestamp for that revision.
  if (pinVersion < (current.pinVersion ?? 0)) {
    return current;
  }
  if (
    Boolean(current.pinned) === pinned &&
    (current.pinnedAt ?? null) === pinnedAt &&
    (current.pinVersion ?? 0) === pinVersion
  ) {
    return current;
  }
  return { ...current, pinned, pinnedAt, pinVersion };
}

/** Merge the list-owned project filing without replacing route/SSE content. */
export function applySessionChannelProjection<T extends Session>(
  current: T | null,
  projected: Pick<Session, "id" | "workspaceId" | "channelId">,
): T | null {
  if (!current || current.id !== projected.id || current.workspaceId !== projected.workspaceId) {
    return current;
  }
  const channelId = projected.channelId ?? null;
  return (current.channelId ?? null) === channelId ? current : { ...current, channelId };
}

/**
 * Merge a detail/SSE projection into the root context without allowing a
 * slower detail read to erase newer list-owned pin or project projections.
 * Detail remains authoritative for route-owned fields; the current context
 * contributes personal pin fields and the project filing.
 */
export function mergeSessionContextProjection(
  current: SessionDetails | null,
  projected: SessionDetails | null,
  channelAuthority: SessionChannelProjectionAuthority,
  source: "detail" | "live",
): SessionDetails | null {
  if (!projected) {
    return null;
  }
  const pinned = applySessionPinProjection(projected, current ?? projected) ?? projected;
  return source === "live" || channelAuthority.owns(current)
    ? (applySessionChannelProjection(pinned, current ?? projected) ?? pinned)
    : pinned;
}

/**
 * Merge a completed detail request only through the channel evidence that won
 * its request generation. A rejected late detail may still contribute its
 * route-owned fields when persistent authority can project the newer channel;
 * without such a winner it cannot seed stale route context after the rail (and
 * its transient owner evidence) has unmounted.
 */
export function mergeSessionDetailReadProjection(
  current: SessionDetails | null,
  projected: SessionDetails,
  channelAuthority: SessionChannelProjectionAuthority,
  readGeneration: number,
  accepted: boolean,
): SessionDetails | null {
  const authoritative = accepted ? projected : channelAuthority.project(projected, readGeneration);
  if (!accepted && authoritative === projected && !channelAuthority.owns(projected)) {
    return current;
  }
  return mergeSessionContextProjection(current, authoritative, channelAuthority, "detail");
}

/**
 * Merge list-owned personal pin and hierarchy fields into route-owned session
 * content. A route/SSE object must never overwrite a newer cross-device unpin,
 * while a list poll must never regress lifecycle state or message content.
 * Activity ordering belongs to the list too: borrowing the selected route's
 * timestamp would move that row on selection and move it back on deselection.
 * List refreshes advance recency consistently for selected and unselected rows.
 * Creation ordering also keeps the list's exact SQL timestamp; route/lineage
 * Date hydration can discard the microseconds that distinguish adjacent rows.
 * When both agree the session needs a person and the list row is at least as
 * fresh as the detail, the list's `requiresActionSince` fills in for a detail
 * read, which never carries it, so selecting a row does not erase how long it
 * has been waiting.
 */
function withAwaitingConnectionSince<T extends Session>(session: T, since: string | null): T {
  if (since !== null) return { ...session, awaitingConnectionSince: since };
  const { awaitingConnectionSince: _cleared, ...rest } = session;
  return rest as T;
}

export function applySessionRailProjection<T extends Session>(
  current: T,
  projected: Session,
  options: { channelOwned?: boolean | undefined } = {},
): T {
  const timed =
    current.updatedAt === projected.updatedAt && current.createdAt === projected.createdAt
      ? current
      : { ...current, updatedAt: projected.updatedAt, createdAt: projected.createdAt };
  const activity =
    timed.requiresActionSince == null &&
    projected.requiresActionSince != null &&
    timed.status === "requires_action" &&
    projected.status === "requires_action" &&
    // A list row older than the detail may describe an earlier request.
    projected.lastSequence >= timed.lastSequence
      ? { ...timed, requiresActionSince: projected.requiresActionSince }
      : timed;
  // Whether the agent waits on a connection card is kept on the list row only
  // (no event carries it): a list row at least as fresh sets or clears it.
  const awaiting =
    projected.lastSequence >= activity.lastSequence &&
    (activity.awaitingConnectionSince ?? null) !== (projected.awaitingConnectionSince ?? null)
      ? withAwaitingConnectionSince(activity, projected.awaitingConnectionSince ?? null)
      : activity;
  const pinned = applySessionPinProjection(awaiting, projected) ?? awaiting;
  const merged =
    options.channelOwned === false
      ? pinned
      : (applySessionChannelProjection(pinned, projected) ?? pinned);
  if (sameTreeStats(merged.treeStats, projected.treeStats)) {
    return merged;
  }
  const treeStats = mergeTreeStats(merged.treeStats, projected.treeStats);
  return treeStats ? { ...merged, treeStats } : merged;
}

/**
 * Reconcile the point read performed after a failed pin request.
 *
 * An optimistic first pin projects version 1 before the server responds. If the
 * request fails before commit, the authoritative point read correctly returns
 * the absent relation at version 0. The normal monotonic merge must reject an
 * arbitrary lower revision, but doing so here would leave the exact optimistic
 * projection stuck forever. Allow the lower authoritative revision only while
 * the current state is still byte-for-byte the projection installed by this
 * operation. Any intervening poll, mutation, or device response wins instead.
 */
export function reconcileFailedSessionPin(
  current: SessionDetails | null,
  optimistic: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion"> | null,
  authoritative: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion">,
): SessionDetails | null;
export function reconcileFailedSessionPin(
  current: Session | null,
  optimistic: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion"> | null,
  authoritative: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion">,
): Session | null;
export function reconcileFailedSessionPin<T extends Session>(
  current: T | null,
  optimistic: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion"> | null,
  authoritative: Pick<Session, "id" | "workspaceId" | "pinned" | "pinnedAt" | "pinVersion">,
): T | null {
  if (
    !current ||
    !optimistic ||
    current.id !== optimistic.id ||
    current.workspaceId !== optimistic.workspaceId ||
    authoritative.id !== optimistic.id ||
    authoritative.workspaceId !== optimistic.workspaceId
  ) {
    return applySessionPinProjection(current, authoritative);
  }
  const stillExactOptimistic =
    Boolean(current.pinned) === Boolean(optimistic.pinned) &&
    (current.pinnedAt ?? null) === (optimistic.pinnedAt ?? null) &&
    (current.pinVersion ?? 0) === (optimistic.pinVersion ?? 0);
  if (!stillExactOptimistic) {
    return applySessionPinProjection(current, authoritative);
  }
  const authoritativePinned = Boolean(authoritative.pinned);
  const authoritativePinnedAt = authoritative.pinnedAt ?? null;
  const authoritativeVersion = authoritative.pinVersion ?? 0;
  if (
    Boolean(current.pinned) === authoritativePinned &&
    (current.pinnedAt ?? null) === authoritativePinnedAt &&
    (current.pinVersion ?? 0) === authoritativeVersion
  ) {
    return current;
  }
  return {
    ...current,
    pinned: authoritativePinned,
    pinnedAt: authoritativePinnedAt,
    pinVersion: authoritativeVersion,
  };
}

export function notifySessionPinChanged(workspaceId: string, sessionId: string): void {
  const message: SessionPinChangeMessage = {
    type: "session-pin.changed",
    sessionId,
    messageId: newMessageId(),
  };
  if (typeof BroadcastChannel !== "undefined") {
    const name = channelName(workspaceId);
    try {
      let channel = outboundChannels.get(name);
      if (!channel) {
        // Closing immediately after postMessage is observably lossy in real
        // browsers. Keep one document-scoped outbound channel alive instead.
        channel = new BroadcastChannel(name);
        outboundChannels.set(name, channel);
      }
      channel.postMessage(message);
    } catch {
      // localStorage below remains the cross-document fallback.
    }
  }

  if (typeof window === "undefined") return;
  const key = storageKey(workspaceId);
  const serialized = JSON.stringify(message);
  try {
    window.localStorage.setItem(key, serialized);
    // Removing synchronously can race delivery in sibling tabs. Leave the
    // unique payload long enough to emit a storage event, then remove only the
    // value written by this notification.
    window.setTimeout(() => {
      try {
        if (window.localStorage.getItem(key) === serialized) {
          window.localStorage.removeItem(key);
        }
      } catch {
        // Storage may become unavailable after the page was backgrounded.
      }
    }, 1_000);
  } catch {
    // Private browsing and embedded contexts may deny localStorage entirely.
  }
}

export function subscribeToSessionPinChanges(
  workspaceId: string,
  onChange: (sessionId: string) => void,
): () => void {
  // BroadcastChannel and storage events can arrive in either order, and two
  // rapid mutations can interleave those transports. Remember a small bounded
  // window rather than only the immediately previous id so A, B, A still
  // invalidates exactly once per mutation without growing for the tab's life.
  const seenMessageIds = new Set<string>();
  const receive = (value: unknown): void => {
    const message = sessionPinChangeMessage(value);
    if (!message || seenMessageIds.has(message.messageId)) return;
    seenMessageIds.add(message.messageId);
    if (seenMessageIds.size > 64) {
      const oldest = seenMessageIds.values().next().value;
      if (oldest !== undefined) seenMessageIds.delete(oldest);
    }
    onChange(message.sessionId);
  };

  let channel: BroadcastChannel | null = null;
  if (typeof BroadcastChannel !== "undefined") {
    try {
      channel = new BroadcastChannel(channelName(workspaceId));
      channel.addEventListener("message", (event: MessageEvent<unknown>) => receive(event.data));
    } catch {
      channel = null;
    }
  }

  const key = storageKey(workspaceId);
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== key || !event.newValue) return;
    try {
      receive(JSON.parse(event.newValue));
    } catch {
      // Ignore malformed or unrelated storage payloads.
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("storage", onStorage);
  }

  return () => {
    channel?.close();
    if (typeof window !== "undefined") {
      window.removeEventListener("storage", onStorage);
    }
  };
}
