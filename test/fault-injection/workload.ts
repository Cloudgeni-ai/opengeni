import type postgres from "postgres";
import { ApiUnavailable, type ApiClient } from "./api";
import { formatDirective, type FaultDirective } from "./ledger-model";
import type { Rng } from "./rng";
import type { Timeline } from "./timeline";

/**
 * A seeded workload of concurrent session actors. Each actor creates a
 * session and then, with random think times, sends messages (some while
 * earlier turns still run, so they queue), timer messages (the model waits
 * with a deadline, a durable timer), pauses and resumes, and rarely cancels
 * the session for good. Sessions churn: an actor retires after a random
 * number of messages and a new one starts.
 *
 * Everything sent is recorded with its outcome; a message whose acceptance is
 * ambiguous (no definite answer) is `unknown` and the database decides.
 */

export type WorkloadConfig = {
  sessions: number;
  messagesPerSession: [number, number];
  thinkMs: [number, number];
  turnMs: [number, number];
  waitSeconds: [number, number];
  /** Relative weights of actor actions. */
  weights: {
    message: number;
    burst: number;
    wait: number;
    pause: number;
    cancel: number;
    job: number;
  };
  /** Most unanswered messages an actor keeps in flight. */
  maxInFlight: number;
};

export type SentMessage = {
  key: string;
  sessionKey: string;
  sessionId: string | null;
  directive: FaultDirective;
  sentAt: number;
  outcome: "accepted" | "rejected" | "unknown";
  status?: number;
  eventId?: string;
  api?: string;
  error?: string;
  /** `job`: posted by a scheduled task run (a pg-boss job), not by the client. */
  via?: "client" | "job";
  taskId?: string;
  schedule?: "manual" | "once";
  /** A run-once job's requested time (epoch ms). */
  runAt?: number;
  /** When the API's answer to the create arrived (epoch ms). */
  respondedAt?: number;
};

export type ControlAction = {
  sessionKey: string;
  sessionId: string;
  action: "pause" | "resume" | "cancel";
  at: number;
  doneAt?: number;
  outcome: "accepted" | "rejected" | "unknown";
  status?: number;
};

export type ActorSession = {
  key: string;
  id: string | null;
  /** The workspace the session lives in. */
  workspaceId: string;
  createdAt: number;
  retiredAt?: number;
  cancelled: boolean;
  /** Open pause windows: [pause sent, resume accepted]. */
  pauses: Array<{ from: number; to?: number }>;
};

export class Workload {
  readonly messages: SentMessage[] = [];
  readonly controls: ControlAction[] = [];
  readonly sessions: ActorSession[] = [];
  private stopping = false;
  private nextSession = 1;
  private actors = new Set<Promise<void>>();
  private readonly acked = new Map<string, number>();

  constructor(
    private readonly api: ApiClient,
    private readonly sql: postgres.Sql,
    private readonly rng: Rng,
    private readonly config: WorkloadConfig,
    private readonly timeline: Timeline,
    private readonly prefix: string,
  ) {}

  start(): void {
    for (let index = 0; index < this.config.sessions; index += 1) this.spawnActor(index * 300);
  }

  /** Stop starting actions; resolves when every actor has finished (resumed what it paused). */
  async stop(): Promise<void> {
    this.stopping = true;
    while (this.actors.size > 0) await Promise.allSettled([...this.actors]);
  }

  private spawnActor(delayMs = 0): void {
    const sessionKey = `${this.prefix}s${this.nextSession++}`;
    const actorRng = this.rng.fork(sessionKey);
    const run = (async () => {
      if (delayMs > 0) await Bun.sleep(delayMs);
      try {
        await this.runActor(sessionKey, actorRng);
      } catch (error) {
        this.timeline.record("workload.actor_error", {
          session: sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
    this.actors.add(run);
    void run.finally(() => {
      this.actors.delete(run);
      if (!this.stopping) this.spawnActor(actorRng.int(0, 2_000));
    });
  }

  private directive(rng: Rng, key: string, kind: "plain" | "wait"): FaultDirective {
    return {
      key,
      ms: rng.int(this.config.turnMs[0], this.config.turnMs[1]),
      kind,
      waitSeconds: rng.int(this.config.waitSeconds[0], this.config.waitSeconds[1]),
    };
  }

  private async runActor(sessionKey: string, rng: Rng): Promise<void> {
    const session: ActorSession = {
      key: sessionKey,
      id: null,
      workspaceId:
        this.api.workspaces.length > 1 ? rng.pick(this.api.workspaces) : this.api.workspaceId,
      createdAt: Date.now(),
      cancelled: false,
      pauses: [],
    };
    this.sessions.push(session);
    let seq = 1;
    const first = this.directive(rng, `${sessionKey}.${seq}`, "plain");
    const firstMessage: SentMessage = {
      key: first.key,
      sessionKey,
      sessionId: null,
      directive: first,
      sentAt: Date.now(),
      outcome: "unknown",
    };
    this.messages.push(firstMessage);
    const idempotencyKey = `fault-${sessionKey}-${crypto.randomUUID()}`;
    try {
      const created = await this.api.call(
        "POST",
        "/sessions",
        {
          initialMessage: `${sessionKey} first ${formatDirective(first)}`,
          sandboxBackend: "none",
          tools: [{ id: "opengeni", kind: "mcp" }],
          idempotencyKey,
        },
        undefined,
        session.workspaceId,
      );
      firstMessage.status = created.status;
      firstMessage.api = created.api;
      if (created.status !== 202 && created.status !== 200 && created.status !== 201) {
        firstMessage.outcome = "rejected";
        this.timeline.record("workload.create_rejected", {
          session: sessionKey,
          status: created.status,
          body: JSON.stringify(created.body).slice(0, 300),
        });
        return;
      }
      session.id = (created.body as { id: string }).id;
      firstMessage.sessionId = session.id;
      firstMessage.outcome = "accepted";
      this.timeline.record("workload.session", {
        session: sessionKey,
        id: session.id,
        workspace: session.workspaceId,
        api: created.api,
      });
    } catch (error) {
      firstMessage.error = error instanceof Error ? error.message : String(error);
      this.timeline.record("workload.create_unknown", {
        session: sessionKey,
        error: firstMessage.error,
      });
      return;
    }
    const sessionId = session.id;
    let lastSequence = 0;
    const outstanding = new Set<string>([first.key]);
    const observe = async () => {
      const rows = await this.sql<{ sequence: string; text: string | null }[]>`
        select sequence::text, payload->>'text' as text from session_events
        where session_id = ${sessionId}::uuid and sequence > ${lastSequence}
          and type = 'agent.message.completed' order by sequence`;
      for (const row of rows) {
        lastSequence = Math.max(lastSequence, Number(row.sequence));
        const match = /ACK (\S+) /u.exec(`${row.text ?? ""} `);
        if (match) {
          outstanding.delete(match[1]!);
          this.acked.set(match[1]!, Date.now());
        }
      }
    };
    const limit = rng.int(this.config.messagesPerSession[0], this.config.messagesPerSession[1]);
    while (!this.stopping && seq < limit && !session.cancelled) {
      await Bun.sleep(rng.int(this.config.thinkMs[0], this.config.thinkMs[1]));
      if (this.stopping) break;
      await observe().catch(() => undefined);
      if (outstanding.size >= this.config.maxInFlight) continue;
      const action = rng.weighted([
        ["message", this.config.weights.message],
        ["burst", this.config.weights.burst],
        ["wait", this.config.weights.wait],
        ["pause", this.config.weights.pause],
        ["cancel", this.config.weights.cancel],
        ["job", this.config.weights.job],
      ] as const);
      if (action === "message" || action === "burst") {
        const count = action === "burst" ? rng.int(2, 3) : 1;
        for (let index = 0; index < count && seq < limit; index += 1) {
          seq += 1;
          const directive = this.directive(rng, `${sessionKey}.${seq}`, "plain");
          outstanding.add(directive.key);
          await this.send(session, directive);
        }
      } else if (action === "wait") {
        // A timer message goes to an idle session: let the answers in flight
        // arrive first (a queued message would consume the wait instead).
        const idleBy = Date.now() + 180_000;
        while (!this.stopping && outstanding.size > 0 && Date.now() < idleBy) {
          await Bun.sleep(1_000);
          await observe().catch(() => undefined);
        }
        if (this.stopping || outstanding.size > 0) continue;
        seq += 1;
        const directive = this.directive(rng, `${sessionKey}.${seq}`, "wait");
        outstanding.add(directive.key);
        await this.send(session, directive);
        // Nothing else reaches this session until the timer's turn answered
        // (a message would consume the wait instead of the timer firing).
        const until = Date.now() + directive.waitSeconds * 1_000 + 300_000;
        while (!this.stopping && Date.now() < until && outstanding.has(directive.key)) {
          await Bun.sleep(2_000);
          await observe().catch(() => undefined);
        }
      } else if (action === "pause") {
        await this.pauseResume(session, rng);
      } else if (action === "job") {
        seq += 1;
        const directive = this.directive(rng, `${sessionKey}.${seq}`, "plain");
        outstanding.add(directive.key);
        await this.job(session, directive, rng);
      } else if (action === "cancel") {
        await this.control(session, "cancel");
        session.cancelled = true;
      }
    }
    session.retiredAt = Date.now();
    this.timeline.record("workload.retire", { session: sessionKey, id: sessionId, messages: seq });
  }

  private async send(session: ActorSession, directive: FaultDirective): Promise<void> {
    const message: SentMessage = {
      key: directive.key,
      sessionKey: session.key,
      sessionId: session.id,
      directive,
      sentAt: Date.now(),
      outcome: "unknown",
    };
    this.messages.push(message);
    try {
      const result = await this.api.call(
        "POST",
        `/sessions/${session.id}/events`,
        {
          type: "user.message",
          clientEventId: crypto.randomUUID(),
          payload: { text: `${directive.key} ${formatDirective(directive)}` },
        },
        undefined,
        session.workspaceId,
      );
      message.status = result.status;
      message.api = result.api;
      if (result.status === 202) {
        const body = result.body as { id: string; duplicateOfEventId?: string | null };
        message.outcome = "accepted";
        message.eventId = body.duplicateOfEventId ?? body.id;
      } else {
        message.outcome = "rejected";
        message.error = JSON.stringify(result.body).slice(0, 300);
      }
    } catch (error) {
      message.error = error instanceof Error ? error.message : String(error);
      if (!(error instanceof ApiUnavailable)) throw error;
    }
    this.timeline.record("workload.message", {
      key: directive.key,
      session: session.id,
      directive: directive.kind,
      ms: directive.ms,
      outcome: message.outcome,
      status: message.status,
      api: message.api,
    });
  }

  /**
   * A message posted by a job: a scheduled task targeting the session, run
   * either by a manual trigger (a pg-boss job started by the API) or by a
   * one-shot schedule a few seconds out (the schedule tick starts the job).
   * The run posts the prompt into the session like a user message.
   */
  private async job(session: ActorSession, directive: FaultDirective, rng: Rng): Promise<void> {
    const schedule = rng.chance(0.6) ? ("manual" as const) : ("once" as const);
    const message: SentMessage = {
      key: directive.key,
      sessionKey: session.key,
      sessionId: session.id,
      directive,
      sentAt: Date.now(),
      outcome: "unknown",
      via: "job",
      schedule,
    };
    this.messages.push(message);
    const name = `fault-job ${directive.key}`;
    const runAt = schedule === "manual" ? undefined : Date.now() + rng.int(8_000, 30_000);
    if (runAt !== undefined) message.runAt = runAt;
    try {
      const created = await this.api.call(
        "POST",
        "/scheduled-tasks",
        {
          name,
          schedule:
            runAt === undefined
              ? { type: "manual" }
              : {
                  type: "once",
                  runAt: new Date(runAt).toISOString(),
                },
          prompt: `${directive.key} ${formatDirective(directive)}`,
          targetSessionId: session.id,
          overlapPolicy: "allow_concurrent",
        },
        undefined,
        session.workspaceId,
      );
      message.respondedAt = Date.now();
      message.status = created.status;
      message.api = created.api;
      if (created.status >= 300) {
        message.outcome = "rejected";
        message.error = JSON.stringify(created.body).slice(0, 300);
      } else {
        message.taskId = (created.body as { id: string }).id;
        // A create retried after a lost answer may have created two tasks:
        // keep the one the API answered for, so a key is posted by exactly
        // one task. An earlier attempt whose answer was lost (a 5xx or a cut
        // connection) may have saved its row without ever registering its
        // schedule; keeping that one instead would delete the task that
        // actually runs.
        const tasks = await this.sql<Array<{ id: string }>>`
          select id::text from scheduled_tasks where name = ${name} and deleted_at is null order by created_at`;
        for (const extra of tasks.filter((task) => task.id !== message.taskId)) {
          await this.api
            .call(
              "DELETE",
              `/scheduled-tasks/${extra.id}`,
              undefined,
              undefined,
              session.workspaceId,
            )
            .catch(() => undefined);
          this.timeline.record("workload.job_duplicate_task_deleted", {
            key: directive.key,
            task: extra.id,
          });
        }
        if (schedule === "manual") {
          const trigger = await this.api.call(
            "POST",
            `/scheduled-tasks/${message.taskId}/trigger`,
            { triggerId: directive.key },
            undefined,
            session.workspaceId,
          );
          message.status = trigger.status;
          message.outcome = trigger.status === 202 ? "accepted" : "rejected";
          if (trigger.status !== 202) message.error = JSON.stringify(trigger.body).slice(0, 300);
        } else {
          message.outcome = "accepted";
        }
      }
    } catch (error) {
      message.error = error instanceof Error ? error.message : String(error);
      if (!(error instanceof ApiUnavailable)) throw error;
    }
    this.timeline.record("workload.job", {
      key: directive.key,
      session: session.id,
      task: message.taskId,
      schedule,
      runAt,
      respondedAt: message.respondedAt,
      outcome: message.outcome,
      status: message.status,
      error: message.error,
    });
  }

  private async control(
    session: ActorSession,
    action: "pause" | "resume" | "cancel",
    deadlineMs = 90_000,
  ): Promise<ControlAction> {
    const record: ControlAction = {
      sessionKey: session.key,
      sessionId: session.id!,
      action,
      at: Date.now(),
      outcome: "unknown",
    };
    this.controls.push(record);
    const clientEventId = crypto.randomUUID();
    try {
      const result = await this.api.call(
        "POST",
        `/sessions/${session.id}/control`,
        { action, clientEventId },
        deadlineMs,
        session.workspaceId,
      );
      record.status = result.status;
      record.outcome = result.status < 300 ? "accepted" : "rejected";
    } catch (error) {
      if (!(error instanceof ApiUnavailable)) throw error;
    }
    record.doneAt = Date.now();
    this.timeline.record("workload.control", {
      session: session.id,
      action,
      outcome: record.outcome,
      status: record.status,
    });
    return record;
  }

  private async pauseResume(session: ActorSession, rng: Rng): Promise<void> {
    const window: { from: number; to?: number } = { from: Date.now() };
    session.pauses.push(window);
    await this.control(session, "pause");
    await Bun.sleep(rng.int(500, 15_000));
    // A paused session must be resumed whatever happens, or its queued
    // turns would rightly never run: retry until the resume is definite.
    for (;;) {
      const resume = await this.control(session, "resume", 300_000);
      if (resume.outcome !== "unknown") break;
    }
    window.to = Date.now();
  }
}
