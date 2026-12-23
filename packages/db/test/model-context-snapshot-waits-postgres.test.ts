import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  ModelContextSnapshotAuthorityError,
  getLatestSessionModelContext,
  persistModelContextSnapshot,
} from "../src/index";
import { type ClaimedAttempt, startAttemptWaitsFixture } from "./attempt-waits-fixture";
import { snapshotFixture } from "./helpers/model-context-snapshot";
import { refuseEachStatementOnce } from "./helpers/refuse-each-statement";

// Every model request replaces its attempt's snapshot. What it asks leaves with
// BEGIN, the contents the chat does not hold yet and the snapshot with COMMIT.

let fixture: Awaited<ReturnType<typeof startAttemptWaitsFixture>>;

beforeAll(async () => {
  fixture = await startAttemptWaitsFixture("model-context-snapshot-waits");
}, 180_000);

afterAll(async () => {
  await fixture?.close();
}, 60_000);

const body = (length: number) =>
  JSON.stringify({ input: Array.from({ length }, (_, index) => `message ${index}`) });
const latest = async (chat: ClaimedAttempt) =>
  (await getLatestSessionModelContext(fixture.client.db, chat)).snapshot;
const contents = async ({ sessionId }: ClaimedAttempt) =>
  (
    await fixture.shared.admin<{ blobs: number }[]>`
      select count(*)::int as blobs from session_content_blobs where session_id = ${sessionId}`
  )[0]!.blobs;

test("a snapshot waits on the database twice", async () => {
  const chat = await fixture.attempt();
  let request = 0;
  const persist = () => {
    request += 1;
    return persistModelContextSnapshot(fixture.client.db, {
      ...chat,
      snapshot: snapshotFixture(request, body(request)),
    });
  };
  const next = await fixture.measured(persist);
  expect(next.waits).toBe(2);
  expect(next.statements).toEqual([
    "begin",
    "scope",
    "session_turn_attempts",
    "advisory lock",
    "session_content_blobs",
    "session_content_blobs",
    "session_attempt_model_context_snapshots",
    "commit",
  ]);
  expect(await latest(chat)).toEqual(snapshotFixture(3, body(3)));

  // The same contents again are not sent again.
  const again = await fixture.measured(() =>
    persistModelContextSnapshot(fixture.client.db, {
      ...chat,
      snapshot: snapshotFixture(4, body(3)),
    }),
  );
  expect(again.statements.filter((name) => name === "session_content_blobs")).toHaveLength(1);
  expect(await latest(chat)).toEqual(snapshotFixture(4, body(3)));
});

test("more contents than one statement asks for are each stored once", async () => {
  const chat = await fixture.attempt();
  // Text that differs everywhere, so that it is cut into many different chunks.
  const text = Array.from({ length: 640_000 }, (_, index) => Bun.hash(`${index}`).toString(36));
  const long = snapshotFixture(1, text.join(" "));
  await persistModelContextSnapshot(fixture.client.db, { ...chat, snapshot: long });
  const stored = await contents(chat);
  expect(stored).toBeGreaterThan(500);
  expect(await latest(chat)).toEqual(long);
  const { waits } = await fixture.measured(() =>
    persistModelContextSnapshot(fixture.client.db, {
      ...chat,
      snapshot: { ...long, requestIndex: 2 },
    }),
  );
  expect(waits).toBe(2);
  expect(await contents(chat)).toBe(stored);
}, 60_000);

test("only the exact attempt stores a snapshot, and an older request never replaces a newer one", async () => {
  const chat = await fixture.attempt();
  const other = await fixture.attempt();
  const newer = snapshotFixture(2, body(2));
  await persistModelContextSnapshot(fixture.client.db, { ...chat, snapshot: newer });
  await persistModelContextSnapshot(fixture.client.db, {
    ...chat,
    snapshot: snapshotFixture(1, body(1)),
  });
  expect(await latest(chat)).toEqual(newer);

  const before = await contents(chat);
  const { accountId, workspaceId, sessionId, turnId, attemptId } = other;
  for (const wrong of [
    { attemptId },
    { sessionId },
    { turnId },
    { executionGeneration: chat.executionGeneration + 1 },
    { accountId, workspaceId },
  ])
    await expect(
      persistModelContextSnapshot(fixture.client.db, {
        ...chat,
        ...wrong,
        snapshot: snapshotFixture(3, body(30)),
      }),
    ).rejects.toBeInstanceOf(ModelContextSnapshotAuthorityError);
  expect(await latest(chat)).toEqual(newer);
  expect(await contents(chat)).toBe(before);
  expect(await contents(other)).toBe(0);
});

test("a statement refused as stale repeats the snapshot as a whole", async () => {
  const chat = await fixture.attempt();
  let request = 0;
  await refuseEachStatementOnce(fixture.proxy, async () => async () => {
    request += 1;
    await persistModelContextSnapshot(fixture.client.db, {
      ...chat,
      snapshot: snapshotFixture(request, body(request)),
    });
  });
  expect(await latest(chat)).toEqual(snapshotFixture(request, body(request)));
});
