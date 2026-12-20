import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  readCapacityReleaseAdmission,
  recordCapacityReleaseRefusal,
  takeCapacityReleaseTicket,
  type DbClient,
} from "../src";

// The deployment-wide release lines, on the restricted runtime role the
// worker uses: concurrent refusals and tickets, ordered admission, a reset.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "capacity-release-line",
    "capacity_release_line",
  );
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 8, searchPath: shared.schema });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

function lineName(kind = "sandbox") {
  return `${kind}:t${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

type LineRow = {
  issued_through: string;
  admitted_through: string;
  base_rate: number;
  paused: boolean;
};

async function readRow(line: string): Promise<LineRow> {
  const [row] = (await client!.db.execute(
    sql`select issued_through, admitted_through, base_rate,
        advance_from > clock_timestamp() as paused
      from capacity_release_lines where line = ${line}`,
  )) as unknown as LineRow[];
  return row!;
}

test("a burst of concurrent refusals gets ordered places and pauses the line once", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName();
  const places = await Promise.all(
    Array.from({ length: 40 }, () => recordCapacityReleaseRefusal(db, { line })),
  );
  const tickets = places.map((place) => place.ticket);
  // Tickets are the line's own: 1..40, none lost or repeated.
  expect([...tickets].sort((a, b) => a - b)).toEqual(
    Array.from({ length: 40 }, (_, index) => index + 1),
  );
  const row = await readRow(line);
  expect(Number(row.issued_through)).toBe(40);
  // Only the first refusal moved the line: everything from it on waits.
  expect(row.paused).toBe(true);
  expect(Number(row.admitted_through)).toBe(0);
  const byTicket = [...places].sort((a, b) => a.ticket - b.ticket);
  for (let i = 1; i < byTicket.length; i += 1) {
    expect(byTicket[i]!.holdMs).toBeGreaterThanOrEqual(byTicket[i - 1]!.holdMs - 50);
  }
  for (const ticket of tickets) {
    expect((await readCapacityReleaseAdmission(db, { line, ticket })).admitted).toBe(false);
  }

  // Room returned long ago and nothing was refused since: everyone is admitted.
  await db.execute(
    sql`update capacity_release_lines set advance_from = now() - interval '1 hour'
      where line = ${line}`,
  );
  for (const ticket of tickets) {
    expect((await readCapacityReleaseAdmission(db, { line, ticket })).admitted).toBe(true);
  }
  // A turn refused again keeps its place and goes first.
  const again = await recordCapacityReleaseRefusal(db, { line, ticket: 8 });
  expect(again.ticket).toBe(8);
  expect(Number((await readRow(line)).admitted_through)).toBe(7);
});

test("released waiters of one pool take ordered tickets: the first now, the rest paced", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName("subscription");
  const taken = await Promise.all(
    Array.from({ length: 30 }, () => takeCapacityReleaseTicket(db, { line })),
  );
  const byTicket = [...taken].sort((a, b) => a.ticket - b.ticket);
  expect(byTicket.map((place) => place.ticket)).toEqual(
    Array.from({ length: 30 }, (_, index) => index + 1),
  );
  // The idle line let the first through at once; the burst behind it waits,
  // each a little after the one before.
  expect(byTicket[0]!.admitted).toBe(true);
  expect(byTicket.filter((place) => place.admitted).length).toBeLessThan(5);
  for (let i = 1; i < byTicket.length; i += 1) {
    expect(byTicket[i]!.admitAtMs).toBeGreaterThanOrEqual(byTicket[i - 1]!.admitAtMs);
  }
  expect(byTicket.at(-1)!.admitAtMs - byTicket[0]!.nowMs).toBeGreaterThan(5_000);
  // A released turn the fleet then refused pauses the pool's line.
  await recordCapacityReleaseRefusal(db, { line, ticket: 1 });
  const row = await readRow(line);
  expect(row.paused).toBe(true);
  expect(Number(row.admitted_through)).toBe(0);
  expect(Number(row.issued_through)).toBe(30);
  // The operator's release lever admits everyone waiting.
  await db.execute(
    sql`update capacity_release_lines
      set admitted_through = issued_through, advance_from = now() - interval '1 day'
      where line = ${line}`,
  );
  expect((await readCapacityReleaseAdmission(db, { line, ticket: 30 })).admitted).toBe(true);
  const next = await takeCapacityReleaseTicket(db, { line });
  expect(next).toMatchObject({ ticket: 31, admitted: true });
});

test("a line with no row admits everyone, and a bad line name is refused", async () => {
  if (!client) return;
  expect(
    await readCapacityReleaseAdmission(client.db, { line: lineName(), ticket: 1 }),
  ).toMatchObject({ admitted: true });
  await expect(takeCapacityReleaseTicket(client.db, { line: "Bad Line" })).rejects.toThrow();
});
