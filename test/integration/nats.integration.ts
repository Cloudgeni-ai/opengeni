import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { bootstrapWorkspace, createDb, createSession, listSessionEvents } from "@opengeni/db";
import {
  appendAndPublishEvents,
  connect,
  createNatsEventBus,
  type EventBus,
  type NatsConnection,
} from "@opengeni/events";
import { expectContiguousSequences } from "@opengeni/testing/assertions";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { waitFor } from "@opengeni/testing/process";
import type { AccessGrant, SessionEvent } from "@opengeni/contracts";

describe("NATS integration", () => {
  let services: TestServices;
  let dbClient: ReturnType<typeof createDb>;
  let bus: EventBus;

  beforeAll(async () => {
    services = await startTestServices({ temporal: false });
    await services.migrate();
    dbClient = createDb(services.databaseUrl);
    bus = await createNatsEventBus(services.natsUrl);
  }, 180_000);

  afterAll(async () => {
    await bus?.close();
    await dbClient?.close();
    await services?.down();
  }, 60_000);

  test("publishes one batch to multiple subscribers", async () => {
    const grant = await testGrant(dbClient.db);
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "fanout",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const seenA: SessionEvent[] = [];
    const seenB: SessionEvent[] = [];
    const unsubA = await bus.subscribe(grant.workspaceId, session.id, (events) =>
      seenA.push(...events),
    );
    const unsubB = await bus.subscribe(grant.workspaceId, session.id, (events) =>
      seenB.push(...events),
    );

    const appended = await appendAndPublishEvents(dbClient.db, bus, grant.workspaceId, session.id, [
      { type: "session.created" },
      { type: "agent.message.delta", payload: { text: "hi" } },
    ]);

    await waitFor(() => seenA.length === 2 && seenB.length === 2);
    expect(seenA.map((event) => event.id)).toEqual(appended.map((event) => event.id));
    expect(seenB.map((event) => event.id)).toEqual(appended.map((event) => event.id));
    unsubA();
    unsubB();
  });

  test("missed live messages are recoverable from DB replay by sequence", async () => {
    const grant = await testGrant(dbClient.db);
    const session = await createSession(dbClient.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "replay",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const live: SessionEvent[] = [];
    const unsubscribe = await bus.subscribe(grant.workspaceId, session.id, (events) =>
      live.push(...events),
    );
    await appendAndPublishEvents(dbClient.db, bus, grant.workspaceId, session.id, [
      { type: "session.created" },
    ]);
    await waitFor(() => live.length === 1);
    unsubscribe();

    await appendAndPublishEvents(dbClient.db, bus, grant.workspaceId, session.id, [
      { type: "agent.message.delta", payload: { text: "missed" } },
      { type: "session.status.changed", payload: { status: "idle" } },
    ]);

    const replay = await listSessionEvents(
      dbClient.db,
      grant.workspaceId,
      session.id,
      live[0]!.sequence,
    );
    expect(replay.map((event) => event.type)).toEqual([
      "agent.message.delta",
      "session.status.changed",
    ]);
    expectContiguousSequences([...live, ...replay]);
  });

  test("real NATS distributes state ingestion once while preserving broadcast and member failover", async () => {
    const connections: NatsConnection[] = [];
    const buses: EventBus[] = [];
    const stops: Array<() => void> = [];
    const deliveries: number[][] = [[], [], [], []];
    const subject = `test.${crypto.randomUUID()}.events`;
    try {
      for (let index = 0; index < 4; index++) {
        const member = await createNatsEventBus(services.natsUrl, undefined, {
          connect: async (options) => {
            const connection = await connect(options);
            connections.push(connection);
            return connection;
          },
        });
        buses.push(member);
        stops.push(
          member.subscribeAgentEvents(
            subject,
            (payload) => {
              deliveries[index]!.push(Number(new TextDecoder().decode(payload)));
            },
            index < 2 ? { queue: "state-ingestion" } : undefined,
          ),
        );
      }
      await Promise.all(connections.map((connection) => connection.flush()));
      const send = async (from: number, to: number) => {
        for (let index = from; index < to; index++) {
          connections[3]!.publish(subject, new TextEncoder().encode(String(index)));
        }
        await connections[3]!.flush();
        const deadline = Date.now() + 5_000;
        while (
          deliveries[0]!.length + deliveries[1]!.length < to ||
          deliveries[2]!.length < to ||
          deliveries[3]!.length < to
        ) {
          if (Date.now() >= deadline) throw new Error("NATS deliveries did not complete");
          await Bun.sleep(5);
        }
      };
      await send(0, 20);
      expect([...deliveries[0]!, ...deliveries[1]!].sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i),
      );
      expect(deliveries[2]).toHaveLength(20);
      expect(deliveries[3]).toHaveLength(20);
      stops[0]!();
      await connections[0]!.flush();
      const stoppedCount = deliveries[0]!.length;
      await send(20, 25);
      expect(deliveries[0]).toHaveLength(stoppedCount);
      expect(deliveries[1]!.slice(-5)).toEqual([20, 21, 22, 23, 24]);
      expect(deliveries[2]).toHaveLength(25);
      expect(deliveries[3]).toHaveLength(25);
    } finally {
      stops.forEach((stop) => stop());
      await Promise.all(buses.map((member) => member.close()));
    }
  });
});

async function testGrant(db: ReturnType<typeof createDb>["db"]): Promise<AccessGrant> {
  const id = crypto.randomUUID();
  const context = await bootstrapWorkspace(db, {
    accountExternalSource: "test:nats",
    accountExternalId: `account:${id}`,
    accountName: "NATS integration account",
    workspaceExternalSource: "test:nats",
    workspaceExternalId: `workspace:${id}`,
    workspaceName: "NATS integration workspace",
    subjectId: `test:nats:${id}`,
    subjectLabel: "NATS integration",
  });
  const grant = context.workspaceGrants[0];
  if (!grant) {
    throw new Error("NATS test did not create a workspace grant");
  }
  return grant;
}
