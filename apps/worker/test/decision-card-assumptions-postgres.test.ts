// The cadence that closes decision cards at the time their agent named
// (docs/decision-cards.md), on real PostgreSQL and with every client away.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createDb, type DbClient, getDecisionCard } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  decisionCardDraft,
  decisionCardFixture,
} from "../../../packages/db/test/fixtures/decision-cards";
import { internalMaintenanceCadences } from "../src/internal-maintenance";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-card-assumptions");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

test("cards close at their time once the list is granted, and one bad card holds back none", async () => {
  const { admin } = shared!;
  const bus = new MemoryEventBus();
  const published: string[] = [];
  const publish = bus.publish.bind(bus);
  bus.publish = async (workspaceId, sessionId, events) => {
    published.push(sessionId);
    await publish(workspaceId, sessionId, events);
  };
  const warnings: Record<string, unknown>[] = [];
  /** As a worker that has just started. */
  const job = async () => {
    const [cadence] = await internalMaintenanceCadences({
      settings: testSettings(),
      observability: {
        warn: (_message: string, fields: Record<string, unknown>) => void warnings.push(fields),
      } as never,
      db: client.db,
      bus,
      workflow: {} as never,
      jobs: ["decision-card-assumptions"],
    });
    return cadence!;
  };
  const cards = await decisionCardFixture(client.db, admin);
  const ask = async (title: string) => {
    const session = await cards.chat();
    const { cardId } = await cards.post(session.id, title, {
      draft: decisionCardDraft(title, {
        ifYouWait: null,
        assume: { pick: "The small box", at: new Date(Date.now() + 60_000).toISOString() },
      }),
    });
    return { session, cardId };
  };
  const state = async (cardId: string) =>
    (await getDecisionCard(client.db, {
      workspaceId: cards.scope.workspaceId,
      cardId,
      subjectId: cards.ada,
    }))!.state;
  const [broken, first, later] = [await ask("Broken"), await ask("First"), await ask("Later")];
  await admin`
    update decision_cards set assume_at = now() - interval '2 hours' where id = ${broken.cardId}`;
  await admin`
    update decision_cards set assume_at = now() - interval '1 hour' where id = ${first.cardId}`;
  // Whatever the reason a card can't close, it stays for the next tick.
  await admin.unsafe(`
    create function refuse_broken_card() returns trigger language plpgsql as $$
    begin raise exception 'refused'; end $$;
    create trigger refuse_broken_card before update on decision_cards for each row
      when (new.title = 'Broken' and new.state = 'assumed') execute function refuse_broken_card()`);

  // Where the database withholds the list, the job has nothing to do.
  const list = "opengeni_private.list_due_decision_cards_v1(integer)";
  await admin.unsafe(`revoke execute on function ${list} from opengeni_app`);
  expect(await (await job()).hasWork()).toBe(false);
  await admin.unsafe(`grant execute on function ${list} to opengeni_app`);
  const worker = await job();
  expect(await worker.hasWork()).toBe(true);
  await worker.start();
  expect(await Promise.all([broken, first, later].map((each) => state(each.cardId)))).toEqual([
    "waiting",
    "assumed",
    "waiting",
  ]);
  expect(published).toEqual([first.session.id]);
  expect(warnings).toEqual([expect.objectContaining({ cardId: broken.cardId })]);

  // Two workers at the same moment, after a restart that came past the time.
  await admin.unsafe("drop trigger refuse_broken_card on decision_cards");
  await admin`
    update decision_cards set assume_at = now() - interval '1 hour' where id = ${later.cardId}`;
  const workers = [await job(), await job()];
  expect(await Promise.all(workers.map((each) => each.hasWork()))).toEqual([true, true]);
  await Promise.all(workers.map((each) => each.start()));
  expect(await state(broken.cardId)).toBe("assumed");
  expect(await state(later.cardId)).toBe("assumed");
  expect(published.toSorted()).toEqual(
    [first, broken, later].map((each) => each.session.id).toSorted(),
  );
  const told = await admin`
    select 1 from session_system_updates where workspace_id = ${cards.scope.workspaceId}`;
  expect(told).toHaveLength(3);
  expect(await worker.hasWork()).toBe(false);
});
