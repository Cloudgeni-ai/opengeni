import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  createDb,
  readSandboxCapacityAdmission,
  recordSandboxCapacityRefusal,
  type DbClient,
} from "../src";

// The deployment-wide sandbox capacity line, on the restricted runtime role
// the worker uses: a burst of refusals, ordered admission, and a reset.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase(
    "sandbox-capacity-gate",
    "sandbox_capacity_gate",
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

function backend() {
  return `t${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
}

test("a burst of concurrent refusals gets ordered places and pauses the line once", async () => {
  if (!client) return;
  const db = client.db;
  const line = backend();
  const places = await Promise.all(
    Array.from({ length: 40 }, () => recordSandboxCapacityRefusal(db, { backend: line })),
  );
  const tickets = places.map((place) => place.ticket);
  expect(new Set(tickets).size).toBe(40);
  const [row] = (await db.execute(
    sql`select admitted_through, base_rate, advance_from > clock_timestamp() as paused
      from sandbox_capacity_gates where backend = ${line}`,
  )) as unknown as { admitted_through: string; base_rate: number; paused: boolean }[];
  // Only the first refusal moved the line: everything from it on waits.
  expect(row!.paused).toBe(true);
  expect(Number(row!.admitted_through)).toBe(Math.min(...tickets) - 1);
  // Later tickets hold longer; no one is admitted while the line stands still.
  const byTicket = [...places].sort((a, b) => a.ticket - b.ticket);
  for (let i = 1; i < byTicket.length; i += 1) {
    expect(byTicket[i]!.holdMs).toBeGreaterThanOrEqual(byTicket[i - 1]!.holdMs - 50);
  }
  for (const ticket of tickets) {
    expect((await readSandboxCapacityAdmission(db, { backend: line, ticket })).admitted).toBe(
      false,
    );
  }

  // Room returned long ago and nothing was refused since: everyone is admitted.
  await db.execute(
    sql`update sandbox_capacity_gates set advance_from = now() - interval '1 hour'
      where backend = ${line}`,
  );
  for (const ticket of tickets) {
    expect((await readSandboxCapacityAdmission(db, { backend: line, ticket })).admitted).toBe(true);
  }
  // A turn refused again keeps its place and goes first.
  const again = await recordSandboxCapacityRefusal(db, { backend: line, ticket: tickets[7]! });
  expect(again.ticket).toBe(tickets[7]);
  const [reset] = (await db.execute(
    sql`select admitted_through from sandbox_capacity_gates where backend = ${line}`,
  )) as unknown as { admitted_through: string }[];
  expect(Number(reset!.admitted_through)).toBe(tickets[7]! - 1);
});

test("a backend with no line admits everyone", async () => {
  if (!client) return;
  expect(
    await readSandboxCapacityAdmission(client.db, { backend: backend(), ticket: 1 }),
  ).toMatchObject({ admitted: true });
});
