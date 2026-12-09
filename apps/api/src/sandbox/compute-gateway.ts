/**
 * THE COMPUTE AGENT GATEWAY (ADR 21 in compute/docs, the server side of
 * compute/docs/agent-link.md). The Connected Machine agent inside a compute
 * sandbox holds no credential and never dials Opengeni: it speaks NATS to its
 * host, and each host keeps ONE WebSocket link to this gateway carrying one
 * session per sandbox. The gateway checks the fleet-signed host token on the
 * upgrade and each session's ticket, fences sessions by the control service's owner
 * epoch, claims the agent's connection instance as the NATS auth callout does
 * for a Connected Machine, and bridges the session's subscriptions and
 * publishes through Opengeni's own NATS connection with exactly the subject
 * permissions the callout would grant. While a session is open, asleep or
 * not, it renews the claim's lease, so a sleeping sandbox stays routable and a
 * message to it wakes it at its host.
 */

import type { AgentLinkNats } from "@opengeni/events";
import { AGENT_LINK_LOST_HEADER, NO_WAKE_HEADER } from "@opengeni/runtime/sandbox";
import type { ApiWebSocketConnection, ApiWebSocketLike } from "../api-websocket";
import {
  AGENT_LINK_PROTOCOL,
  AGENT_LINK_VERSION,
  AgentLinkProtocolError,
  decodeHostFrame,
  encodeFrame,
  mayPublish,
  mayReplyTo,
  maySubscribe,
  type AgentLinkSid,
  type ClosedCode,
  type GatewayFrame,
  type HostFrame,
  type InvalidOperation,
  type RefusedCode,
} from "./compute-link-frames";
import {
  ComputeLinkKeysUnavailableError,
  ComputeLinkTokenError,
  type ComputeHostClaims,
  type ComputeTicketClaims,
} from "./compute-link-tokens";
import { errorMessage } from "@opengeni/contracts/values";

/** The claim store the gateway opens, renews and releases sessions with
 * (`@opengeni/db` openSandboxAgentLink and friends in production). */
export type ComputeAgentLinkStore = {
  /** How long an open or a renewal keeps the claim, from the moment the call
   * starts at the latest. */
  readonly leaseMs: number;
  open(input: ComputeAgentLinkClaim): Promise<
    | { opened: true; superseded: boolean }
    | {
        opened: false;
        code: "unknown_agent" | "revoked" | "stale_epoch" | "duplicate";
      }
  >;
  renew(
    input: ComputeAgentLinkClaim,
  ): Promise<{ renewed: true } | { renewed: false; code: ClosedCode }>;
  /** Renew many claims of one workspace at once, with the same answer per
   * claim as `renew`, in the order given. The gateway renews every open
   * session each tick through this, so a large fleet costs a few database
   * statements per tick rather than one transaction per sandbox. `busy`
   * means another transaction held the claim's row: that claim missed this
   * renewal and keeps its last confirmed lease. */
  renewMany(
    input: ReadonlyArray<ComputeAgentLinkClaim>,
  ): Promise<
    Array<{ renewed: true } | { renewed: false; code: ClosedCode } | { renewed: false; busy: true }>
  >;
  release(input: ComputeAgentLinkClaim): Promise<void>;
  /** Record that the session's sandbox fell asleep or woke, for metering its
   * awake time, and whether its host is handing it off, which keeps it from
   * waking for a short, bounded time. Never decides delivery. `accepted: false` means the claim is
   * no longer the agent's current one, so it never speaks for the sandbox
   * again. */
  power(
    input: ComputeAgentLinkClaim & { sandboxId: string; asleep: boolean; handingOff: boolean },
  ): Promise<{ accepted: boolean }>;
};

export type ComputeAgentLinkClaim = {
  workspaceId: string;
  agentId: string;
  epoch: number;
  connectionInstanceId: string;
};

export type ComputeAgentLinkVerifier = {
  verifyHostToken(token: string): Promise<ComputeHostClaims>;
  verifyTicket(
    token: string,
    expected: { host: string; sandbox: string },
  ): Promise<ComputeTicketClaims>;
};

/** Mints the relay producer credential an agent streams terminals, desktop
 * frames and ports with; the gateway hands it over in `opened` and `relay`. */
export type ComputeAgentRelayMinter = {
  url: string;
  mint(input: { workspaceId: string; agentId: string; expiresAtMs: number }): Promise<string>;
};

type GatewayLogger = {
  debug?(message: string, attributes?: Record<string, string | number | boolean>): void;
  info(message: string, attributes?: Record<string, string | number | boolean>): void;
  warn(message: string, attributes?: Record<string, string | number | boolean>): void;
};

export type ComputeAgentGatewayOptions = {
  /** OPENGENI_COMPUTE_LINK_URL: the gateway's own URL, every token's `aud`;
   * the gateway serves its path. */
  linkUrl: string;
  verifier: ComputeAgentLinkVerifier;
  nats: AgentLinkNats;
  store: ComputeAgentLinkStore;
  relay: ComputeAgentRelayMinter;
  /** The largest WebSocket message the server accepts. */
  maxWebSocketMessageBytes: number;
  logger?: GatewayLogger;
  now?: () => number;
  /** Timings, overridable for tests. */
  renewIntervalMs?: number;
  pingIntervalMs?: number;
  silenceLimitMs?: number;
  relayTtlMs?: number;
  relayRefreshBeforeMs?: number;
};

const RENEW_INTERVAL_MS = 5_000;
const PING_INTERVAL_MS = 20_000;
const SILENCE_LIMIT_MS = 60_000;
const RELAY_TTL_MS = 60 * 60_000;
const RELAY_REFRESH_BEFORE_MS = 10 * 60_000;
/** The claim's lease runs on the database clock; a session's authority ends
 * this much before the lease would by the gateway's own clock. */
const LEASE_CLOCK_ALLOWANCE_MS = 2_000;
/** Relay and power upkeep runs for this many sessions at a time, so a large
 * fleet spreads its load instead of starting every call at once. */
const RENEW_CONCURRENCY = 16;
/** Claims per batched renewal: one statement renews up to this many of one
 * workspace's sessions. */
const RENEW_BATCH_SIZE = 250;
/** Batched renewals in flight at once. */
const RENEW_BATCH_CONCURRENCY = 4;
/** Room for a frame's JSON header inside one WebSocket message. */
const FRAME_HEADER_ALLOWANCE = 64 * 1024;
const MAX_SUBSCRIPTIONS_PER_SESSION = 1024;
/** A session's subscriptions to one subject share a single NATS
 * subscription, which the gateway fans out to each of them, up to this
 * many. NATS sends one copy of a message per subscription it matches, all
 * through the gateway's one connection that every session on this replica
 * shares, so a session holds at most MAX_FANOUT_SUBSCRIPTIONS_PER_SESSION
 * wildcard or queue-group subscriptions (a queue group's members each have
 * their own, so NATS still gives a message to one of them): no publish
 * reaches the gateway more than 17 times for one session, nor its host more
 * than 32 times. Opengeni's agent holds a handful of subscriptions. */
const MAX_SUBSCRIPTIONS_PER_SUBJECT = 16;
const MAX_FANOUT_SUBSCRIPTIONS_PER_SESSION = 16;
/** Unanswered requests one session remembers. A request past it is not
 * forwarded: its requester is told the link was lost and delivers it again. */
const MAX_UNANSWERED_REQUESTS_PER_SESSION = 4096;
/** Opens one sandbox may have waiting on a link, the one under way
 * included. A host opens a sandbox's session again only after closing the
 * last one, so it has one or two here; one more is refused `unavailable`,
 * which its host tries again after a back-off. */
const MAX_OPENS_PER_SANDBOX = 4;
/** What one session's frames may hold while its own open is under way. A
 * host keeps a session's traffic until `opened`, so little arrives here; a
 * session past it is ended as soon as it opens, and its host opens it
 * again. */
const MAX_OPENING_FRAMES = 1024;
const MAX_OPENING_BYTES = 4 * 1024 * 1024;
/** Opens one link may have waiting, and what all its opening sessions may
 * hold, so a host that opens many sandboxes at once cannot grow the
 * gateway's memory without bound: one more open is refused `unavailable`,
 * and a session whose frame would pass the link's hold ends as it opens. */
const MAX_LINK_OPENINGS = 4096;
const MAX_LINK_OPENING_BYTES = 64 * 1024 * 1024;
/** What a frame costs in the queues beyond its payload or bytes. */
const FRAME_OVERHEAD_BYTES = 64;
/** The gateway writes to a link while Bun holds less than this for it, and
 * queues the rest per session. Bun closes a socket that holds more than
 * its backpressure limit (16 MiB, apps/api/src/index.ts); this plus the
 * largest frame stays under it. */
const SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
/** What one session may have queued for its host, at least two of the
 * largest frames; a session past it ends (`lost`) and its host opens it
 * again, as a NATS server cuts off a slow consumer. */
const SESSION_SEND_QUEUE_BYTES = 16 * 1024 * 1024;
/** What all of a link's sessions may have queued, at least four sessions'
 * worth; past it the session with the most queued ends. */
const LINK_SEND_QUEUE_BYTES = 64 * 1024 * 1024;
/** What every link of this replica may have queued, at least four links'
 * worth; past it the session with the most queued, on any link, ends. */
const GATEWAY_SEND_QUEUE_BYTES = 256 * 1024 * 1024;
/** What a session may send in one turn while sessions take turns on a
 * backed-up link, so turns are fair by bytes: a frame larger than this
 * waits for the session's unused turns to add up to it. */
const SEND_TURN_BYTES = 64 * 1024;
/** A sandbox whose session was ended for exceeding its share may open
 * again at once the first time; each further time within
 * OVERFLOW_STRIKE_WINDOW_MS its opens are refused `unavailable` for twice
 * as long, up to OVERFLOW_COOLDOWN_MAX_MS, so a guest that repeats it costs
 * the gateway and its store a bounded rate of reopens. */
const OVERFLOW_COOLDOWN_BASE_MS = 1_000;
const OVERFLOW_COOLDOWN_MAX_MS = 30_000;
const OVERFLOW_STRIKE_WINDOW_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
/** A `*` or `>` token in a (valid) subject. */
const WILDCARD_TOKEN = /(?:^|\.)[*>](?:\.|$)/u;
const CASELESS_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const QUEUE_GROUP = /^[^\s]{1,256}$/u;

/** WebSocket close codes the gateway uses (4000-4999 are the application's). */
const CLOSE_PROTOCOL = 4400;
const CLOSE_SILENT = 4408;
const CLOSE_SHUTDOWN = 1001;

type Session = {
  link: AgentLink;
  s: number;
  state: "open" | "ended";
  claim: ComputeAgentLinkClaim;
  scope: string;
  /** The host's subscriptions, by sid, and the NATS subscription each
   * shares (see MAX_FANOUT_SUBSCRIPTIONS_PER_SESSION). */
  subscriptions: Map<string, { sid: AgentLinkSid; interest: Interest }>;
  /** The session's NATS subscriptions, by queue group and subject. */
  interests: Map<string, Interest>;
  /** How many of `subscriptions` are wildcard or queue-group ones. */
  fanOutSubscriptions: number;
  /** Reply subjects of the requests forwarded to the agent that it has not
   * answered yet: the only `_INBOX` subjects the agent may publish to, once
   * each. When the session ends each gets an empty reply marked
   * AGENT_LINK_LOST_HEADER, so no requester waits on a link that is gone. */
  unanswered: Set<string>;
  relayExpiresAtMs: number;
  /** When the last confirmed open or renewal stops covering this session.
   * Past it nothing is forwarded and no credential is minted: another
   * replica may hold the agent by then. */
  leaseDeadlineMs: number;
  renewing: boolean;
  /** The sandbox the ticket names. */
  sandboxId: string;
  /** The last state the host reported, null before its first `state`. */
  reportedAsleep: boolean | null;
  /** The last state the store committed for this session. A write that
   * failed leaves it behind `reportedAsleep`, and the next renewal tick
   * writes again, without any message to the agent. */
  committedAsleep: boolean | null;
  /** Whether the host last said it is handing the sandbox off, and what the
   * store last committed of it, as with `reportedAsleep`. */
  reportedHandingOff: boolean;
  committedHandingOff: boolean;
  powerSyncing: boolean;
  /** Whether an invalid operation was logged for this session already:
   * the next ones are refused without a log line each. */
  loggedInvalid: boolean;
  /** Frames for the host that wait for the link to take them (see
   * AgentLink.send), created on first use, and what they cost. */
  outbox: FrameQueue<Uint8Array> | null;
  outboxBytes: number;
  /** Whether the session is on its link's turn order for sending. */
  sending: boolean;
  /** What the session may still send in its current turn (see
   * SEND_TURN_BYTES). */
  turnBytes: number;
};

/** One NATS subscription of a session, and the host's subscriptions it
 * delivers to. */
type Interest = {
  key: string;
  fanOut: boolean;
  sids: Map<string, AgentLinkSid>;
  unsubscribe: () => void;
};

type NatsMessage = Parameters<Parameters<AgentLinkNats["subscribe"]>[2]>[0];

/** A first-in first-out queue whose take is O(1). */
class FrameQueue<T> {
  private items: Array<T | undefined> = [];
  private head = 0;

  get length(): number {
    return this.items.length - this.head;
  }

  push(item: T): void {
    this.items.push(item);
  }

  peek(): T | undefined {
    return this.head < this.items.length ? this.items[this.head] : undefined;
  }

  shift(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const item = this.items[this.head];
    this.items[this.head++] = undefined;
    if (this.head === this.items.length) {
      this.items = [];
      this.head = 0;
    } else if (this.head >= 1024 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return item;
  }

  clear(): void {
    this.items = [];
    this.head = 0;
  }
}

function agentKey(claim: ComputeAgentLinkClaim): string {
  return `${claim.workspaceId}/${claim.agentId}`;
}

export class ComputeAgentGateway {
  readonly path: string;
  private readonly links = new Set<AgentLink>();
  /** The open session for each agent in this process. A later epoch's open
   * ends the older one here at once; sessions on other replicas end on their
   * next renewal. */
  private readonly agents = new Map<string, Session>();
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private closed = false;
  readonly maxPayload: number;
  /** What one session, and all of a link's sessions, may have queued for
   * their host (see AgentLink.send). */
  readonly sessionSendQueueBytes: number;
  readonly linkSendQueueBytes: number;
  /** What all links of this replica may have queued, and have queued. */
  readonly gatewaySendQueueBytes: number;
  queuedBytes = 0;
  readonly timings: {
    renewIntervalMs: number;
    pingIntervalMs: number;
    silenceLimitMs: number;
    relayTtlMs: number;
    relayRefreshBeforeMs: number;
  };

  constructor(readonly options: ComputeAgentGatewayOptions) {
    this.path = new URL(options.linkUrl).pathname;
    this.now = options.now ?? Date.now;
    this.maxPayload = Math.max(
      1,
      Math.min(
        options.nats.maxPayload(),
        options.maxWebSocketMessageBytes - FRAME_HEADER_ALLOWANCE,
      ),
    );
    this.sessionSendQueueBytes = Math.max(
      SESSION_SEND_QUEUE_BYTES,
      2 * (this.maxPayload + FRAME_HEADER_ALLOWANCE + FRAME_OVERHEAD_BYTES),
    );
    this.linkSendQueueBytes = Math.max(LINK_SEND_QUEUE_BYTES, 4 * this.sessionSendQueueBytes);
    this.gatewaySendQueueBytes = Math.max(GATEWAY_SEND_QUEUE_BYTES, 4 * this.linkSendQueueBytes);
    this.timings = {
      renewIntervalMs: options.renewIntervalMs ?? RENEW_INTERVAL_MS,
      pingIntervalMs: options.pingIntervalMs ?? PING_INTERVAL_MS,
      silenceLimitMs: options.silenceLimitMs ?? SILENCE_LIMIT_MS,
      relayTtlMs: options.relayTtlMs ?? RELAY_TTL_MS,
      relayRefreshBeforeMs: options.relayRefreshBeforeMs ?? RELAY_REFRESH_BEFORE_MS,
    };
  }

  start(): void {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => void this.tick(), this.timings.renewIntervalMs);
  }

  /** Close every link and stop; their hosts dial again, to this or another
   * replica, and reopen their sessions. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const link of [...this.links]) link.shutdown(CLOSE_SHUTDOWN, "gateway shutting down");
  }

  handles(request: Request): boolean {
    return new URL(request.url).pathname === this.path;
  }

  async upgrade(
    request: Request,
    server: {
      upgrade(
        request: Request,
        options: { data: ApiWebSocketConnection; headers: HeadersInit },
      ): boolean;
    },
  ): Promise<Response | undefined> {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
    }
    if (this.closed) return new Response("Service Unavailable", { status: 503 });
    const offered = (request.headers.get("sec-websocket-protocol") ?? "")
      .split(",")
      .map((protocol) => protocol.trim());
    if (!offered.includes(AGENT_LINK_PROTOCOL)) {
      return new Response("Agent link protocol required", { status: 426 });
    }
    const authorization = request.headers.get("authorization") ?? "";
    const match = /^Bearer\s+(\S+)$/iu.exec(authorization);
    if (!match) return new Response("Unauthorized", { status: 401 });
    let host: ComputeHostClaims;
    try {
      host = await this.options.verifier.verifyHostToken(match[1]!);
    } catch (error) {
      if (error instanceof ComputeLinkKeysUnavailableError) {
        this.options.logger?.warn("compute gateway: link keys unavailable", {
          errorCode: "compute_link_keys_unavailable",
        });
        return new Response("Service Unavailable", { status: 503 });
      }
      this.options.logger?.warn("compute gateway: refused a host token", {
        errorCode: "compute_host_token_invalid",
        reason: error instanceof ComputeLinkTokenError ? error.message : "invalid",
      });
      return new Response("Unauthorized", { status: 401 });
    }
    const link = new AgentLink(this, host.host);
    const upgraded = server.upgrade(request, {
      data: link,
      headers: { "sec-websocket-protocol": AGENT_LINK_PROTOCOL },
    });
    return upgraded ? undefined : new Response("Bad Request", { status: 400 });
  }

  /** @internal */
  register(link: AgentLink): void {
    if (this.closed) {
      link.shutdown(CLOSE_SHUTDOWN, "gateway shutting down");
      return;
    }
    this.links.add(link);
    this.options.logger?.info("compute gateway: host linked", { host: link.host });
  }

  /** @internal */
  unregister(link: AgentLink): void {
    if (this.links.delete(link)) {
      this.options.logger?.info("compute gateway: host unlinked", { host: link.host });
    }
  }

  /** @internal The session with the most queued for its host, on any link. */
  largestQueue(): Session | undefined {
    let largest: Session | undefined;
    for (const link of this.links) {
      const candidate = link.largestQueue();
      if (candidate && candidate.outboxBytes > (largest?.outboxBytes ?? 0)) largest = candidate;
    }
    return largest;
  }

  /** @internal Make `session` its agent's session here, ending any other.
   * An open that a later epoch overtook while it was set up is not adopted
   * (false): the newer session stays. */
  adopt(session: Session): boolean {
    const key = agentKey(session.claim);
    const previous = this.agents.get(key);
    if (previous && previous !== session) {
      if (previous.claim.epoch > session.claim.epoch) return false;
      previous.link.end(
        previous,
        previous.claim.epoch < session.claim.epoch ? "superseded" : "lost",
        "the agent opened another session",
      );
    }
    this.agents.set(key, session);
    return true;
  }

  /** @internal The deadline a claim confirmed by a call started at
   * `startedAtMs` gives. */
  leaseDeadline(startedAtMs: number): number {
    return startedAtMs + this.options.store.leaseMs - LEASE_CLOCK_ALLOWANCE_MS;
  }

  /** @internal Whether `session` may still act for its agent. A session
   * whose lease went unconfirmed past its deadline ends here as `lost`; its
   * host opens it again. */
  authorized(session: Session): boolean {
    if (session.state !== "open") return false;
    if (this.now() < session.leaseDeadlineMs) return true;
    this.options.logger?.warn("compute gateway: a session's claim lapsed", {
      errorCode: "compute_link_claim_lapsed",
      workspaceId: session.claim.workspaceId,
      agentId: session.claim.agentId,
    });
    session.link.end(session, "lost", "the gateway could not renew the agent's claim");
    return false;
  }

  /** @internal */
  forget(session: Session): void {
    const key = agentKey(session.claim);
    if (this.agents.get(key) === session) this.agents.delete(key);
  }

  /** @internal */
  nowMs(): number {
    return this.now();
  }

  /** Renew every open session's claim, refresh relay credentials, and keep
   * links alive. Runs every renew interval; never overlaps itself. */
  async tick(): Promise<void> {
    if (this.closed) return;
    const now = this.now();
    // Even while the last tick's renewals wait on the store: a link's
    // silence and its send queues must not wait on the database.
    for (const link of this.links) link.keepAlive(now);
    if (this.ticking) return;
    this.ticking = true;
    try {
      const sessions: Session[] = [];
      for (const link of this.links) sessions.push(...link.openSessions());
      await this.renewAll(sessions);
      let next = 0;
      const worker = async () => {
        while (next < sessions.length) {
          const session = sessions[next++]!;
          await this.refreshRelay(session);
          await this.syncPower(session);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(RENEW_CONCURRENCY, sessions.length) }, worker),
      );
    } finally {
      this.ticking = false;
    }
  }

  /** Renew the claims of `sessions` in batches of one workspace each. */
  private async renewAll(sessions: readonly Session[]): Promise<void> {
    const byWorkspace = new Map<string, Session[]>();
    for (const session of sessions) {
      if (session.state !== "open" || session.renewing) continue;
      const group = byWorkspace.get(session.claim.workspaceId);
      if (group) group.push(session);
      else byWorkspace.set(session.claim.workspaceId, [session]);
    }
    const batches: Session[][] = [];
    for (const group of byWorkspace.values()) {
      for (let start = 0; start < group.length; start += RENEW_BATCH_SIZE) {
        batches.push(group.slice(start, start + RENEW_BATCH_SIZE));
      }
    }
    let next = 0;
    const worker = async () => {
      while (next < batches.length) await this.renewBatch(batches[next++]!);
    };
    await Promise.all(
      Array.from({ length: Math.min(RENEW_BATCH_CONCURRENCY, batches.length) }, worker),
    );
  }

  private async renewBatch(batch: readonly Session[]): Promise<void> {
    const sessions = batch.filter((session) => session.state === "open" && !session.renewing);
    if (sessions.length === 0) return;
    for (const session of sessions) session.renewing = true;
    const startedAtMs = this.now();
    try {
      let results: Awaited<ReturnType<ComputeAgentLinkStore["renewMany"]>>;
      try {
        results = await this.options.store.renewMany(sessions.map((session) => session.claim));
        if (results.length !== sessions.length) {
          throw new Error("renewal answered a different number of claims");
        }
      } catch (error) {
        // One bad claim must not cost its neighbours their lease: renew this
        // batch one claim at a time, so only a claim that fails on its own
        // misses the renewal.
        this.options.logger?.warn("compute gateway: a batched session renewal failed", {
          errorCode: "compute_link_renew_batch_failed",
          error: errorMessage(error),
          workspaceId: sessions[0]!.claim.workspaceId,
          sessions: sessions.length,
          agentIds: sessions
            .slice(0, 3)
            .map((session) => session.claim.agentId)
            .join(","),
        });
        await this.renewEach(sessions, startedAtMs);
        return;
      }
      sessions.forEach((session, index) =>
        this.applyRenewal(session, results[index]!, startedAtMs),
      );
    } finally {
      for (const session of sessions) session.renewing = false;
    }
  }

  /** Renew `sessions` one claim at a time, a few at once. The first single
   * renewal that fails stops the rest: then the store itself is failing
   * (connection loss, failover), not one claim, and the remaining sessions
   * keep their last confirmed lease until the next tick. */
  private async renewEach(sessions: readonly Session[], startedAtMs: number): Promise<void> {
    let next = 0;
    let failed = false;
    const worker = async () => {
      while (!failed && next < sessions.length) {
        const session = sessions[next++]!;
        try {
          this.applyRenewal(session, await this.options.store.renew(session.claim), startedAtMs);
        } catch (error) {
          if (!failed) {
            failed = true;
            this.options.logger?.warn("compute gateway: a session renewal failed", {
              errorCode: "compute_link_renew_failed",
              error: errorMessage(error),
              workspaceId: session.claim.workspaceId,
              agentId: session.claim.agentId,
            });
          }
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RENEW_BATCH_CONCURRENCY, sessions.length) }, worker),
    );
    // The lease outlives several missed renewals and the next tick retries;
    // once the last confirmed lease runs out the session ends.
    if (failed) for (const session of sessions) this.authorized(session);
  }

  private applyRenewal(
    session: Session,
    result: Awaited<ReturnType<ComputeAgentLinkStore["renewMany"]>>[number],
    startedAtMs: number,
  ): void {
    if (result.renewed) {
      session.leaseDeadlineMs = Math.max(session.leaseDeadlineMs, this.leaseDeadline(startedAtMs));
      return;
    }
    if ("busy" in result) {
      // Another transaction held the row: a missed renewal, retried next tick.
      this.authorized(session);
      return;
    }
    if (session.state === "open")
      session.link.end(session, result.code, closedMessage(result.code));
  }

  /** @internal Commit the host's latest reported power state for `session`,
   * one write at a time. A failure is retried by the next tick. */
  async syncPower(session: Session): Promise<void> {
    if (session.powerSyncing) return;
    session.powerSyncing = true;
    try {
      while (
        session.reportedAsleep !== null &&
        (session.reportedAsleep !== session.committedAsleep ||
          session.reportedHandingOff !== session.committedHandingOff) &&
        this.authorized(session)
      ) {
        const asleep = session.reportedAsleep;
        const handingOff = session.reportedHandingOff;
        const result = await this.options.store.power({
          ...session.claim,
          sandboxId: session.sandboxId,
          asleep,
          handingOff,
        });
        // A refused claim never speaks for the sandbox again; its renewal
        // ends the session.
        session.committedAsleep = asleep;
        session.committedHandingOff = handingOff;
        if (!result.accepted) return;
      }
    } catch (error) {
      this.options.logger?.warn("compute gateway: power state not recorded", {
        errorCode: "compute_link_power_failed",
        workspaceId: session.claim.workspaceId,
        agentId: session.claim.agentId,
        error: errorMessage(error),
      });
    } finally {
      session.powerSyncing = false;
    }
  }

  private async refreshRelay(session: Session): Promise<void> {
    if (!this.authorized(session)) return;
    if (session.relayExpiresAtMs - this.now() > this.timings.relayRefreshBeforeMs) return;
    const relay = await this.mintRelay(session.claim);
    if (!this.authorized(session)) return;
    session.relayExpiresAtMs = relay.expires_at_ms;
    session.link.send({ t: "relay", s: session.s, ...relay }, session);
  }

  /** @internal */
  async mintRelay(
    claim: ComputeAgentLinkClaim,
  ): Promise<{ url: string; token: string; expires_at_ms: number }> {
    const expiresAtMs = this.now() + this.timings.relayTtlMs;
    const token = await this.options.relay.mint({
      workspaceId: claim.workspaceId,
      agentId: claim.agentId,
      expiresAtMs,
    });
    return { url: this.options.relay.url, token, expires_at_ms: expiresAtMs };
  }
}

function closedMessage(code: ClosedCode): string {
  if (code === "revoked") return "the sandbox's enrollment was revoked";
  if (code === "superseded") return "a later owner epoch opened the agent";
  return "another instance holds the agent";
}

function refusedMessage(code: RefusedCode): string {
  switch (code) {
    case "invalid_ticket":
      return "the ticket is invalid";
    case "stale_epoch":
      return "a later owner epoch holds the agent";
    case "unknown_agent":
      return "no sandbox agent matches the ticket";
    case "revoked":
      return "the sandbox's enrollment was revoked";
    case "duplicate":
      return "another live instance holds the agent";
    case "unavailable":
      return "the gateway cannot open the session now";
  }
}

/**
 * One host's link: its sessions, keyed by the host's session number. One
 * sandbox's guest must never cost the others their sessions, so the link
 * keeps flow control per session:
 *
 * - A frame for an open session is handled as it arrives; nothing waits
 *   behind another session's open or close.
 * - Opens and closes wait in their sandbox's lane, handled in order there
 *   (claim taken or released) and one at a time on the link, taking turns
 *   between sandboxes, so a host that closes an agent's old session and
 *   opens its new one, in that order, is never refused as a duplicate of
 *   itself. A sandbox has a bounded number of opens waiting; one more is
 *   refused `unavailable`.
 * - A frame for a session whose open is under way waits for that open, in
 *   the session's own bounded queue.
 * - What the gateway sends goes to the socket while Bun holds little for
 *   it; past that each session's frames wait in its own queue, sent in
 *   turns as the socket drains. A session whose queue outgrows its share
 *   ends (`lost`) and its host opens it again; the link and its other
 *   sessions go on.
 */
class AgentLink implements ApiWebSocketConnection {
  private socket: ApiWebSocketLike | null = null;
  private readonly sessions = new Map<number, Session>();
  private terminal = false;
  private lastHeardMs: number;
  private lastPingMs: number;
  /** Sessions whose open is under way or waits, with what arrived for
   * them meanwhile. */
  private readonly opening = new Map<number, Opening>();
  /** What all of `opening` holds. */
  private openingBytes = 0;
  /** Opens, closes and releases waiting for each sandbox, by sandbox.
   * Claims are by agent: an agent that moves to another sandbox on the same
   * link does so with a later epoch, which supersedes its old claim, so the
   * two lanes need no order between them. */
  private readonly lanes = new Map<string, Lane>();
  /** Sandboxes whose lane has work and whose turn it is next. */
  private readonly ready = new FrameQueue<string>();
  private laneRunning = false;
  /** Whether Bun holds enough for the link that frames wait in queues. */
  private backpressured = false;
  /** Frames for no open session (`refused`) waiting for the socket. */
  private readonly linkOutbox = new FrameQueue<Uint8Array>();
  private linkOutboxBytes = 0;
  /** Sessions with frames waiting, in turn order. */
  private readonly sendTurns = new FrameQueue<Session>();
  /** The session whose turn it is, taken off `sendTurns`. */
  private turn: Session | null = null;
  private queuedBytes = 0;
  /** Sandboxes whose sessions were ended for exceeding their share, by
   * sandbox (see OVERFLOW_COOLDOWN_BASE_MS). */
  private readonly overflows = new Map<
    string,
    { strikes: number; lastMs: number; untilMs: number }
  >();

  constructor(
    private readonly gateway: ComputeAgentGateway,
    readonly host: string,
  ) {
    this.lastHeardMs = gateway.nowMs();
    this.lastPingMs = this.lastHeardMs;
  }

  attach(socket: ApiWebSocketLike): void {
    if (this.socket || this.terminal) {
      socket.close(CLOSE_PROTOCOL, "invalid connection state");
      return;
    }
    this.socket = socket;
    this.gateway.register(this);
    if (this.terminal) return;
    this.send({ t: "hello", version: AGENT_LINK_VERSION, max_payload: this.gateway.maxPayload });
  }

  heard(): void {
    this.lastHeardMs = this.gateway.nowMs();
  }

  receive(message: string | Uint8Array | ArrayBuffer): void {
    if (this.terminal) return;
    this.heard();
    if (typeof message === "string") {
      this.shutdown(CLOSE_PROTOCOL, "text frames are not allowed");
      return;
    }
    let frame: HostFrame | InvalidOperation;
    try {
      frame = decodeHostFrame(message instanceof Uint8Array ? message : new Uint8Array(message));
    } catch (error) {
      this.shutdown(
        CLOSE_PROTOCOL,
        error instanceof AgentLinkProtocolError ? error.message : "invalid frame",
      );
      return;
    }
    if (frame.t === "pub") {
      // The payload is a view of the socket's buffer, and the NATS client
      // keeps it past this call: copy it.
      frame = { ...frame, payload: new Uint8Array(frame.payload) };
    }
    if (frame.t === "invalid" && frame.op === "open") {
      // An open whose connection instance or ticket is out of bounds is
      // refused at once as one that does not verify; a reused session
      // number still ends the link, as for a valid open.
      if (this.sessions.has(frame.s) || this.opening.has(frame.s)) {
        this.shutdown(CLOSE_PROTOCOL, "session number reused");
      } else {
        this.refuse(frame.s, "invalid_ticket", frame.message);
      }
      return;
    }
    switch (frame.t) {
      case "open":
        this.queueOpen(frame);
        return;
      case "close":
        this.queueClose(frame.s);
        return;
      default: {
        const opening = this.opening.get(frame.s);
        if (opening) {
          this.hold(opening, frame, message.byteLength);
          return;
        }
        const session = this.sessions.get(frame.s);
        // A frame for a session the gateway ended crossed its `closed`.
        if (session && this.gateway.authorized(session)) this.apply(session, frame);
      }
    }
  }

  transportClosed(): void {
    if (this.terminal) return;
    this.terminal = true;
    this.endAll();
  }

  /** Close the link and end its sessions. */
  shutdown(code: number, reason: string): void {
    if (this.terminal) return;
    this.terminal = true;
    this.endAll();
    this.socket?.close(code, reason);
  }

  keepAlive(now: number): void {
    if (this.terminal || !this.socket) return;
    if (now - this.lastHeardMs >= this.gateway.timings.silenceLimitMs) {
      this.shutdown(CLOSE_SILENT, "link silent");
      return;
    }
    if (now - this.lastPingMs >= this.gateway.timings.pingIntervalMs) {
      this.lastPingMs = now;
      this.socket.ping?.();
    }
    // Bun says when it drained; should that word go missing, the queues
    // still move on each tick.
    if (this.backpressured && this.buffered() < SEND_HIGH_WATER_BYTES) this.drain();
    for (const [sandbox, record] of this.overflows) {
      if (now - record.lastMs >= OVERFLOW_STRIKE_WINDOW_MS) this.overflows.delete(sandbox);
    }
  }

  openSessions(): Session[] {
    return [...this.sessions.values()].filter((session) => session.state === "open");
  }

  /** Send `frame` to the host: at once while Bun holds little for the link,
   * otherwise after what waits, in its session's queue (the link's own, for
   * a frame of no session). A session whose `msg` and `error` frames
   * outgrow its share of the queues ends. */
  send(frame: GatewayFrame, session?: Session): void {
    if (this.terminal || !this.socket) return;
    // A session's `msg` and `error` frames always count against its share,
    // whichever call sends them; for a session that ended they are moot.
    const counted = frame.t === "msg" || frame.t === "error";
    if (counted && !session) {
      session = this.sessions.get(frame.s);
      if (!session) return;
    }
    const bytes = encodeFrame(frame);
    if (!this.backpressured) {
      this.write(bytes);
      return;
    }
    if (!session) {
      // Only `hello` and `refused`, which the host's own opens cause: a
      // host that sends opens without reading their answers ends its link.
      this.linkOutboxBytes += bytes.byteLength + FRAME_OVERHEAD_BYTES;
      if (this.linkOutboxBytes > this.gateway.linkSendQueueBytes) {
        this.shutdown(CLOSE_PROTOCOL, "the host does not read its link");
        return;
      }
      this.linkOutbox.push(bytes);
      return;
    }
    this.enqueue(session, bytes, counted);
  }

  /** Bun can take more for the link: send what waits, in turns. */
  drain(): void {
    if (this.terminal || !this.socket) return;
    this.backpressured = false;
    while (!this.backpressured && !this.terminal) {
      // Bun says it drained after each partial flush too: send only while
      // it holds little, and wait for its next word otherwise.
      if (this.buffered() >= SEND_HIGH_WATER_BYTES) {
        this.backpressured = true;
        return;
      }
      let bytes = this.linkOutbox.shift();
      if (bytes) this.linkOutboxBytes -= bytes.byteLength + FRAME_OVERHEAD_BYTES;
      else bytes = this.nextQueued();
      if (!bytes) return;
      this.write(bytes);
    }
  }

  private write(bytes: Uint8Array): void {
    const sent = this.socket!.send(bytes, false);
    // 0 means Bun dropped the message: the link can no longer be trusted to
    // carry its sessions' traffic in order. The queues keep Bun far from
    // its limit, so this is not expected.
    if (sent === 0) {
      this.shutdown(1011, "link overloaded");
      return;
    }
    // Below 0 Bun holds some of it; past the high water the rest waits here.
    if (sent < 0 && this.buffered() >= SEND_HIGH_WATER_BYTES) this.backpressured = true;
  }

  private buffered(): number {
    return this.socket?.getBufferedAmount?.() ?? this.socket?.bufferedAmount ?? 0;
  }

  private enqueue(session: Session, bytes: Uint8Array, counted: boolean): void {
    const cost = bytes.byteLength + FRAME_OVERHEAD_BYTES;
    if (counted) {
      if (session.outboxBytes + cost > this.gateway.sessionSendQueueBytes) {
        this.overflow(session);
        return;
      }
      while (this.queuedBytes + cost > this.gateway.linkSendQueueBytes) {
        const hog = this.largestQueue();
        this.overflow(hog ?? session, false);
        if (!hog || hog === session) return;
      }
      while (this.gateway.queuedBytes + cost > this.gateway.gatewaySendQueueBytes) {
        const hog = this.gateway.largestQueue();
        if (!hog || hog === session) {
          this.overflow(session, false);
          return;
        }
        hog.link.overflow(hog, false);
      }
    }
    session.outbox ??= new FrameQueue();
    session.outbox.push(bytes);
    session.outboxBytes += cost;
    this.queuedBytes += cost;
    this.gateway.queuedBytes += cost;
    if (!session.sending) {
      session.sending = true;
      this.sendTurns.push(session);
    }
  }

  /** @internal The open session with the most queued. */
  largestQueue(): Session | undefined {
    let largest: Session | undefined;
    for (const session of this.sessions.values()) {
      if (session.outboxBytes > (largest?.outboxBytes ?? 0)) largest = session;
    }
    return largest;
  }

  /** The next frame, the sessions taking turns by bytes: each turn adds
   * SEND_TURN_BYTES to what a session may send, and a session whose next
   * frame is larger than that waits for its next turn. */
  private nextQueued(): Uint8Array | undefined {
    for (;;) {
      let session: Session | null | undefined = this.turn;
      if (!session) {
        session = this.sendTurns.shift();
        if (!session) return undefined;
        session.turnBytes += SEND_TURN_BYTES;
        this.turn = session;
      }
      const bytes = session.outbox?.peek();
      if (!bytes) {
        session.sending = false;
        session.turnBytes = 0;
        this.turn = null;
        continue;
      }
      if (bytes.byteLength > session.turnBytes) {
        this.turn = null;
        this.sendTurns.push(session);
        continue;
      }
      session.outbox!.shift();
      session.turnBytes -= bytes.byteLength;
      const cost = bytes.byteLength + FRAME_OVERHEAD_BYTES;
      session.outboxBytes -= cost;
      this.queuedBytes -= cost;
      this.gateway.queuedBytes -= cost;
      if (session.outbox!.length === 0) {
        session.sending = false;
        session.turnBytes = 0;
        this.turn = null;
      }
      return bytes;
    }
  }

  /** Drop what waits for `session`'s host. */
  private dropQueued(session: Session): void {
    if (!session.outbox) return;
    this.queuedBytes -= session.outboxBytes;
    this.gateway.queuedBytes -= session.outboxBytes;
    session.outboxBytes = 0;
    session.outbox.clear();
  }

  /** @internal `session` outgrew its share of what waits for the host, or
   * had the most queued when its link or the gateway was full (`own`
   * false): it ends, and its host opens it again. Its requesters are told
   * the link was lost. */
  overflow(session: Session, own = true): void {
    if (session.state === "ended") return;
    this.gateway.options.logger?.warn(
      "compute gateway: a session's host did not take its messages fast enough",
      {
        errorCode: "compute_link_session_overflow",
        host: this.host,
        sandboxId: session.sandboxId,
        agentId: session.claim.agentId,
        queuedBytes: session.outboxBytes,
        own,
      },
    );
    // A session evicted for a full link or gateway counts as overflowing
    // too when it held more than half its own share, so a guest that sits
    // just under its share still waits before it reopens.
    const strike = own || session.outboxBytes > this.gateway.sessionSendQueueBytes / 2;
    this.endOverflowed(session, "the host did not take the session's messages fast enough", strike);
  }

  /** End a session that exceeded its share: its claim is released before
   * its sandbox's next open, and a sandbox that keeps exceeding its own
   * share (`strike`) waits longer each time before it may open again. */
  private endOverflowed(session: Session, message: string, strike = true): void {
    if (session.state === "ended") return;
    if (strike) {
      const now = this.gateway.nowMs();
      const last = this.overflows.get(session.sandboxId);
      const strikes = last && now - last.lastMs < OVERFLOW_STRIKE_WINDOW_MS ? last.strikes + 1 : 1;
      const cooldownMs =
        strikes < 2
          ? 0
          : Math.min(OVERFLOW_COOLDOWN_MAX_MS, OVERFLOW_COOLDOWN_BASE_MS * 2 ** (strikes - 2));
      this.overflows.set(session.sandboxId, { strikes, lastMs: now, untilMs: now + cooldownMs });
    }
    this.end(session, "lost", message);
    this.schedule(session.sandboxId, { t: "release", claim: session.claim });
  }

  /** End a session from the gateway's side, telling the host why. */
  end(session: Session, code: ClosedCode, message: string): void {
    if (session.state === "ended") return;
    this.teardown(session);
    this.send({ t: "closed", s: session.s, code, message }, session);
  }

  private queueOpen(frame: Extract<HostFrame, { t: "open" }>): void {
    if (this.sessions.has(frame.s) || this.opening.has(frame.s)) {
      this.shutdown(CLOSE_PROTOCOL, "session number reused");
      return;
    }
    if ((this.lanes.get(frame.sandbox)?.opens ?? 0) >= MAX_OPENS_PER_SANDBOX) {
      this.refuse(frame.s, "unavailable", "too many opens wait for the sandbox");
      return;
    }
    if (this.opening.size >= MAX_LINK_OPENINGS) {
      this.refuse(frame.s, "unavailable", "too many opens wait on the link");
      return;
    }
    const overflowed = this.overflows.get(frame.sandbox);
    if (overflowed && this.gateway.nowMs() < overflowed.untilMs) {
      this.refuse(frame.s, "unavailable", "the sandbox's sessions keep exceeding their share");
      return;
    }
    this.opening.set(frame.s, {
      sandbox: frame.sandbox,
      frames: [],
      bytes: 0,
      overflowed: false,
      closing: false,
    });
    this.schedule(frame.sandbox, { t: "open", frame });
  }

  private queueClose(s: number): void {
    const opening = this.opening.get(s);
    if (opening) {
      // Closed once its open finishes, after what arrived for it before.
      if (opening.closing) return;
      opening.closing = true;
      this.schedule(opening.sandbox, { t: "close", s });
      return;
    }
    const session = this.sessions.get(s);
    if (!session || session.state !== "open") return;
    // Nothing is forwarded for it from now on; its claim is released in its
    // sandbox's lane, before that sandbox's next open.
    this.teardown(session);
    this.schedule(session.sandboxId, { t: "release", claim: session.claim });
  }

  /** Keep a frame that arrived for a session whose open is under way. */
  private hold(
    opening: Opening,
    frame: Exclude<HostFrame, { t: "open" | "close" }> | InvalidOperation,
    size: number,
  ): void {
    // The host sends nothing for a session after its close.
    if (opening.closing || opening.overflowed) return;
    const cost = FRAME_OVERHEAD_BYTES + size;
    if (
      opening.frames.length >= MAX_OPENING_FRAMES ||
      opening.bytes + cost > MAX_OPENING_BYTES ||
      this.openingBytes + cost > MAX_LINK_OPENING_BYTES
    ) {
      opening.overflowed = true;
      this.openingBytes -= opening.bytes;
      opening.frames = [];
      opening.bytes = 0;
      return;
    }
    opening.frames.push(frame);
    opening.bytes += cost;
    this.openingBytes += cost;
  }

  private schedule(sandbox: string, work: LaneWork): void {
    if (this.terminal) {
      // The link ended and released its claims; this one too.
      if (work.t === "release") void this.release(work.claim);
      return;
    }
    let lane = this.lanes.get(sandbox);
    if (!lane) {
      lane = { work: [], opens: 0, running: false };
      this.lanes.set(sandbox, lane);
    }
    if (work.t === "open") lane.opens += 1;
    lane.work.push(work);
    if (lane.work.length === 1 && !lane.running) this.ready.push(sandbox);
    void this.runLanes();
  }

  /** Stop waiting for a session's open, and forget what it held. */
  private dropOpening(s: number): void {
    const opening = this.opening.get(s);
    if (!opening) return;
    this.openingBytes -= opening.bytes;
    this.opening.delete(s);
  }

  /** A piece of lane work failed unexpectedly; the lane goes on. */
  private laneFailed(work: LaneWork, error: unknown): void {
    this.gateway.options.logger?.warn("compute gateway: a session's open or close failed", {
      errorCode: "compute_link_lane_failed",
      host: this.host,
      work: work.t,
      error: errorMessage(error),
    });
  }

  /** Do each lane's work in order, one piece at a time on the link, the
   * sandboxes taking turns. */
  private async runLanes(): Promise<void> {
    if (this.laneRunning) return;
    this.laneRunning = true;
    try {
      while (!this.terminal) {
        const sandbox = this.ready.shift();
        if (sandbox === undefined) return;
        const lane = this.lanes.get(sandbox);
        const work = lane?.work.shift();
        if (!lane || !work) continue;
        lane.running = true;
        try {
          if (work.t === "open") await this.openAndCatchUp(lane, work.frame);
          else if (work.t === "close") await this.close(work.s);
          else await this.release(work.claim);
        } catch (error) {
          this.laneFailed(work, error);
        } finally {
          lane.running = false;
        }
        if (this.terminal) return;
        if (lane.work.length > 0) this.ready.push(sandbox);
        else this.lanes.delete(sandbox);
      }
    } finally {
      this.laneRunning = false;
    }
  }

  /** Open a session, then handle what arrived for it meanwhile. */
  private async openAndCatchUp(
    lane: Lane,
    frame: Extract<HostFrame, { t: "open" }>,
  ): Promise<void> {
    let opening: Opening | undefined;
    try {
      try {
        await this.open(frame);
      } finally {
        lane.opens -= 1;
        opening = this.opening.get(frame.s);
        this.dropOpening(frame.s);
      }
      await this.catchUp(frame.s, opening);
    } catch (error) {
      // The session must not stay half open: end it, or refuse it if it
      // never opened (a host drops a refusal for a session it no longer
      // has).
      const session = this.sessions.get(frame.s);
      if (session?.state === "open") {
        this.end(session, "lost", "the gateway could not open the session");
        await this.release(session.claim);
      } else if (!session) {
        this.refuse(frame.s, "unavailable");
      }
      throw error;
    }
  }

  /** Handle what arrived for a session while it opened. */
  private async catchUp(s: number, opening: Opening | undefined): Promise<void> {
    const session = this.sessions.get(s);
    if (!opening || !session || session.state !== "open") return;
    if (opening.closing) {
      // The host closed it meanwhile: what it sent before its close counts,
      // then the session ends at once, not on its close's turn.
      if (!opening.overflowed) {
        for (const held of opening.frames) {
          if (!this.gateway.authorized(session)) break;
          this.apply(session, held);
        }
      }
      this.teardown(session);
      await this.release(session.claim);
      return;
    }
    if (opening.overflowed) {
      this.gateway.options.logger?.warn(
        "compute gateway: a host sent too much for a session before it opened",
        {
          errorCode: "compute_link_session_opening_overflow",
          host: this.host,
          sandboxId: session.sandboxId,
          agentId: session.claim.agentId,
        },
      );
      this.endOverflowed(session, "too much arrived for the session before it opened");
      return;
    }
    for (const held of opening.frames) {
      if (!this.gateway.authorized(session)) return;
      this.apply(session, held);
    }
  }

  private async open(frame: Extract<HostFrame, { t: "open" }>): Promise<void> {
    let ticket: ComputeTicketClaims;
    try {
      ticket = await this.gateway.options.verifier.verifyTicket(frame.ticket, {
        host: this.host,
        sandbox: frame.sandbox,
      });
    } catch (error) {
      this.refuse(
        frame.s,
        error instanceof ComputeLinkKeysUnavailableError ? "unavailable" : "invalid_ticket",
      );
      return;
    }
    if (!CASELESS_UUID.test(frame.connection)) {
      this.refuse(frame.s, "invalid_ticket", "the connection instance is not valid");
      return;
    }
    if (!UUID.test(ticket.workspaceId) || !UUID.test(ticket.agentId)) {
      this.refuse(frame.s, "unknown_agent");
      return;
    }
    const claim: ComputeAgentLinkClaim = {
      workspaceId: ticket.workspaceId,
      agentId: ticket.agentId,
      epoch: ticket.epoch,
      connectionInstanceId: frame.connection.toLowerCase(),
    };
    // Mint first: once the claim is taken nothing asynchronous may come
    // between it and adoption, or a later epoch could open meanwhile. The
    // credential is only handed over if the open succeeds.
    let relay: { url: string; token: string; expires_at_ms: number };
    try {
      relay = await this.gateway.mintRelay(claim);
    } catch {
      this.refuse(frame.s, "unavailable");
      return;
    }
    const startedAtMs = this.gateway.nowMs();
    let result: Awaited<ReturnType<ComputeAgentLinkStore["open"]>>;
    try {
      result = await this.gateway.options.store.open(claim);
    } catch {
      this.refuse(frame.s, "unavailable");
      return;
    }
    if (!result.opened) {
      this.refuse(frame.s, result.code);
      return;
    }
    if (this.terminal) {
      // The link went while the session opened.
      await this.release(claim);
      return;
    }
    const session: Session = {
      link: this,
      s: frame.s,
      state: "open",
      claim,
      scope: `agent.${claim.workspaceId}.${claim.agentId}.connection.${claim.connectionInstanceId}`,
      subscriptions: new Map(),
      interests: new Map(),
      fanOutSubscriptions: 0,
      unanswered: new Set(),
      relayExpiresAtMs: relay.expires_at_ms,
      leaseDeadlineMs: this.gateway.leaseDeadline(startedAtMs),
      renewing: false,
      sandboxId: ticket.sandbox,
      reportedAsleep: null,
      committedAsleep: null,
      reportedHandingOff: false,
      committedHandingOff: false,
      powerSyncing: false,
      loggedInvalid: false,
      outbox: null,
      outboxBytes: 0,
      sending: false,
      turnBytes: 0,
    };
    let adopted: boolean;
    try {
      adopted = this.gateway.adopt(session);
    } catch (error) {
      // Not this link's session yet: its claim is released here.
      await this.release(claim);
      throw error;
    }
    if (!adopted) {
      // A later epoch opened the agent here while this open was in flight.
      await this.release(claim);
      this.refuse(frame.s, "stale_epoch");
      return;
    }
    this.sessions.set(frame.s, session);
    this.gateway.options.logger?.info("compute gateway: session opened", {
      host: this.host,
      workspaceId: claim.workspaceId,
      agentId: claim.agentId,
      epoch: claim.epoch,
      superseded: result.superseded,
    });
    this.send({ t: "opened", s: session.s, scope: session.scope, relay }, session);
  }

  /** The host ended a session whose open was under way when it said so:
   * drop it and release its claim before its sandbox's next open, so the
   * agent's next instance can open at once. */
  private async close(s: number): Promise<void> {
    const session = this.sessions.get(s);
    if (!session || session.state !== "open") return;
    this.teardown(session);
    await this.release(session.claim);
  }

  private refuse(s: number, code: RefusedCode, message?: string): void {
    this.gateway.options.logger?.info("compute gateway: session refused", {
      host: this.host,
      code,
    });
    this.send({ t: "refused", s, code, message: message ?? refusedMessage(code) });
  }

  private async release(claim: ComputeAgentLinkClaim): Promise<void> {
    try {
      await this.gateway.options.store.release(claim);
    } catch {
      // The claim's lease then lapses on its own.
      this.gateway.options.logger?.warn("compute gateway: a claim release failed", {
        errorCode: "compute_link_release_failed",
        workspaceId: claim.workspaceId,
        agentId: claim.agentId,
      });
    }
  }

  private apply(
    session: Session,
    frame: Exclude<HostFrame, { t: "open" | "close" }> | InvalidOperation,
  ): void {
    const scope = session.scope;
    switch (frame.t) {
      case "invalid": {
        // What the guest's agent sent does not fit the link: that one
        // operation is refused, and the link and its other sessions go on.
        if (!session.loggedInvalid) {
          session.loggedInvalid = true;
          this.gateway.options.logger?.warn("compute gateway: a host sent an invalid operation", {
            errorCode: "compute_link_invalid_operation",
            host: this.host,
            sandboxId: session.sandboxId,
            op: frame.op,
            reason: frame.message,
          });
        }
        this.send({
          t: "error",
          s: session.s,
          code: "invalid",
          message: `Invalid ${frame.op === "pub" ? "Publish" : "Subscription"}: ${frame.message}`,
          ...(frame.sid === undefined ? {} : { sid: frame.sid }),
        });
        return;
      }
      case "sub": {
        if (
          !maySubscribe(scope, frame.subject) ||
          (frame.queue !== undefined && !QUEUE_GROUP.test(frame.queue))
        ) {
          this.send(
            {
              t: "error",
              s: session.s,
              code: "permission",
              message: `Permissions Violation for Subscription to "${frame.subject}"`,
              sid: frame.sid,
            },
            session,
          );
          return;
        }
        const key = String(frame.sid);
        const existing = session.subscriptions.get(key);
        if (!existing && session.subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SESSION) {
          this.send(
            {
              t: "error",
              s: session.s,
              code: "too_large",
              message: "too many subscriptions",
              sid: frame.sid,
            },
            session,
          );
          return;
        }
        const fanOut = frame.queue !== undefined || WILDCARD_TOKEN.test(frame.subject);
        const interestKey =
          frame.queue === undefined
            ? `p ${frame.subject}`
            : `q ${JSON.stringify([key, frame.queue, frame.subject])}`;
        if (existing?.interest.key === interestKey) return;
        const freed = existing?.interest.fanOut ? 1 : 0;
        const full = fanOut
          ? session.fanOutSubscriptions - freed >= MAX_FANOUT_SUBSCRIPTIONS_PER_SESSION
          : (session.interests.get(interestKey)?.sids.size ?? 0) >= MAX_SUBSCRIPTIONS_PER_SUBJECT;
        if (full) {
          this.send(
            {
              t: "error",
              s: session.s,
              code: "too_large",
              message: fanOut
                ? "too many wildcard or queue group subscriptions"
                : "too many subscriptions to one subject",
              sid: frame.sid,
            },
            session,
          );
          return;
        }
        if (existing) this.dropSubscription(session, key);
        const interest =
          session.interests.get(interestKey) ??
          this.subscribe(session, interestKey, frame.subject, frame.queue, fanOut);
        interest.sids.set(key, frame.sid);
        if (fanOut) session.fanOutSubscriptions += 1;
        session.subscriptions.set(key, { sid: frame.sid, interest });
        return;
      }
      case "unsub": {
        this.dropSubscription(session, String(frame.sid));
        return;
      }
      case "pub": {
        if (frame.payload.byteLength > this.gateway.maxPayload) {
          this.send(
            {
              t: "error",
              s: session.s,
              code: "too_large",
              message: "Maximum Payload Violation",
            },
            session,
          );
          return;
        }
        if (
          !mayPublish(scope, frame.subject, session.unanswered) ||
          (frame.reply !== undefined && !mayReplyTo(scope, frame.reply))
        ) {
          this.send(
            {
              t: "error",
              s: session.s,
              code: "permission",
              message: `Permissions Violation for Publish to "${frame.subject}"`,
            },
            session,
          );
          return;
        }
        session.unanswered.delete(frame.subject);
        // Only the gateway says a link was lost: an agent's own marker is
        // dropped, so its reply reads as the reply it is.
        const headers = frame.headers?.filter(
          ([name]) => name.toLowerCase() !== AGENT_LINK_LOST_HEADER.toLowerCase(),
        );
        try {
          this.gateway.options.nats.publish(frame.subject, frame.payload, {
            ...(frame.reply ? { reply: frame.reply } : {}),
            ...(headers?.length ? { headers } : {}),
          });
        } catch {
          // NATS publishes are fire-and-forget; a closed connection drops it.
        }
        return;
      }
      case "state": {
        session.reportedAsleep = frame.state === "asleep";
        session.reportedHandingOff = frame.busy === "handing_off";
        void this.gateway.syncPower(session);
        return;
      }
    }
  }

  private teardown(session: Session): void {
    if (session.state === "ended") return;
    session.state = "ended";
    for (const interest of session.interests.values()) interest.unsubscribe();
    session.interests.clear();
    session.fanOutSubscriptions = 0;
    session.subscriptions.clear();
    // What waited for the host is not sent: an ended session's requests
    // are told below, and its host drops the rest.
    this.dropQueued(session);
    // The agent can no longer answer these through this session. Tell each
    // requester at once, from whichever replica held the link: a replayable
    // request is delivered again, to wherever the agent is now.
    const unanswered = [...session.unanswered];
    session.unanswered.clear();
    for (const reply of unanswered) this.tellLinkLost(reply);
    if (this.sessions.get(session.s) === session) this.sessions.delete(session.s);
    this.gateway.forget(session);
  }

  /** Subscribe `session` through NATS to a subject (and queue group) none
   * of its subscriptions holds yet. */
  private subscribe(
    session: Session,
    key: string,
    subject: string,
    queue: string | undefined,
    fanOut: boolean,
  ): Interest {
    const interest: Interest = { key, fanOut, sids: new Map(), unsubscribe: () => undefined };
    interest.unsubscribe = this.gateway.options.nats.subscribe(subject, queue, (message) =>
      this.deliver(session, interest, message),
    );
    session.interests.set(key, interest);
    return interest;
  }

  /** End one of the host's subscriptions, and its NATS subscription with
   * the last one that shares it. */
  private dropSubscription(session: Session, key: string): void {
    const subscription = session.subscriptions.get(key);
    if (!subscription) return;
    session.subscriptions.delete(key);
    const { interest } = subscription;
    interest.sids.delete(key);
    if (interest.fanOut) session.fanOutSubscriptions -= 1;
    if (interest.sids.size > 0) return;
    interest.unsubscribe();
    session.interests.delete(interest.key);
  }

  /** A NATS message for `session`: one `msg` for each of the host's
   * subscriptions that share `interest`. */
  private deliver(session: Session, interest: Interest, message: NatsMessage): void {
    if (!this.gateway.authorized(session)) {
      // The session has ended: nothing reaches the agent through it.
      if (message.reply) this.tellLinkLost(message.reply);
      return;
    }
    // Only a request (a message with a reply subject) wakes a sleeping
    // sandbox at its host, and not a no-wake one, which the host answers
    // itself; any other message waits there until the agent next runs.
    // Name each waker: an idle sandbox should get none.
    if (session.reportedAsleep === true) {
      const attributes = {
        agentId: session.claim.agentId,
        sandboxId: session.sandboxId,
        subject: message.subject,
      };
      const noWake = message.headers?.some(
        ([name]) => name.toLowerCase() === NO_WAKE_HEADER.toLowerCase(),
      );
      if (message.reply && noWake) {
        this.gateway.options.logger?.debug?.(
          "compute gateway: a no-wake request to a sleeping sandbox, which its host answers without waking it",
          { ...attributes, reply: message.reply },
        );
      } else if (message.reply) {
        this.gateway.options.logger?.info("compute gateway: a request wakes a sleeping sandbox", {
          ...attributes,
          reply: message.reply,
        });
      } else {
        this.gateway.options.logger?.debug?.(
          "compute gateway: a message reaches a sleeping sandbox when it wakes",
          attributes,
        );
      }
    }
    if (message.reply) {
      if (session.unanswered.size >= MAX_UNANSWERED_REQUESTS_PER_SESSION) {
        this.tellLinkLost(message.reply);
        return;
      }
      // Recorded before it is forwarded: a forward that fails ends the
      // session, and its teardown must tell this requester too.
      session.unanswered.add(message.reply);
    }
    const sids = interest.sids.size === 1 ? interest.sids.values() : [...interest.sids.values()];
    for (const sid of sids) {
      // A forward past the session's share ends it.
      if (session.state !== "open") return;
      this.send(
        {
          t: "msg",
          s: session.s,
          sid,
          subject: message.subject,
          ...(message.reply ? { reply: message.reply } : {}),
          ...(message.headers ? { headers: message.headers } : {}),
          payload: message.data,
        },
        session,
      );
    }
  }

  /** Tell a requester that the link that was to carry its request to the
   * agent is gone (AGENT_LINK_LOST_HEADER); it may have been delivered. */
  private tellLinkLost(reply: string): void {
    try {
      this.gateway.options.nats.publish(reply, new Uint8Array(0), {
        headers: [[AGENT_LINK_LOST_HEADER, "1"]],
      });
    } catch {
      // A closed connection drops it; the requester's own timeout ends it.
    }
  }

  /** The link ended: drop its sessions and release their claims, so a host
   * that dials again (here or at another replica) gets back in at once. */
  private endAll(): void {
    const claims: ComputeAgentLinkClaim[] = [];
    // Claims the host already closed and that wait in a lane for release.
    for (const lane of this.lanes.values()) {
      for (const work of lane.work) if (work.t === "release") claims.push(work.claim);
    }
    this.lanes.clear();
    this.ready.clear();
    this.opening.clear();
    this.openingBytes = 0;
    for (const session of [...this.sessions.values()]) {
      if (session.state === "open") claims.push(session.claim);
      this.teardown(session);
    }
    this.linkOutbox.clear();
    this.linkOutboxBytes = 0;
    this.sendTurns.clear();
    this.turn = null;
    // What ended sessions still had queued (their `closed`).
    this.gateway.queuedBytes -= this.queuedBytes;
    this.queuedBytes = 0;
    this.overflows.clear();
    this.gateway.unregister(this);
    for (const claim of claims) void this.release(claim);
  }
}

/** A session whose open waits or is under way: its sandbox, and what
 * arrived for it meanwhile, applied once it opens. */
type Opening = {
  sandbox: string;
  frames: Array<Exclude<HostFrame, { t: "open" | "close" }> | InvalidOperation>;
  bytes: number;
  /** More arrived than a session may hold: it ends once it opens. */
  overflowed: boolean;
  /** The host closed it: its close waits in the lane behind the open. */
  closing: boolean;
};

type LaneWork =
  | { t: "open"; frame: Extract<HostFrame, { t: "open" }> }
  | { t: "close"; s: number }
  | { t: "release"; claim: ComputeAgentLinkClaim };

/** One sandbox's opens, closes and releases, in the order they came. */
type Lane = {
  work: LaneWork[];
  /** Opens waiting or under way. */
  opens: number;
  running: boolean;
};
