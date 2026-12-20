import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  CAPACITY_RELEASE_LINE,
  createDb,
  readCapacityReleaseAdmission,
  recordCapacityReleaseRefusal,
  slowCapacityReleaseLine,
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

/**
 * `db` for one caller that stands still right after the statement that hands
 * it its ticket, until `release`: what a slow worker or a pool wait between a
 * refusal's statements looks like to every other worker.
 */
function heldAfterTicket(db: DbClient["db"]) {
  const dialect = new PgDialect();
  let reached!: () => void;
  let release!: () => void;
  const issued = new Promise<void>((resolve) => (reached = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let held = false;
  const execute = (async (query: Parameters<typeof db.execute>[0]) => {
    const result = await db.execute(query);
    const text = typeof query === "string" ? query : dialect.sqlToQuery(query.getSQL()).sql;
    if (!held && /^\s*(insert|update)\b/i.test(text) && /\bissued_through\b/.test(text)) {
      held = true;
      reached();
      await released;
    }
    return result;
  }) as typeof db.execute;
  return { db: { execute }, issued, release };
}

test("a burst of concurrent refusals gets ordered places, all waiting, and pauses the line once", async () => {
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
  expect(row.paused).toBe(true);
  // Every refused turn holds at least until the pause ends: none is let
  // straight back to a full fleet.
  for (const place of places) {
    expect(place.holdMs).toBeGreaterThanOrEqual(CAPACITY_RELEASE_LINE.pauseMs - 2_000);
  }
  expect((await readCapacityReleaseAdmission(db, { line, ticket: 40 })).admitted).toBe(false);

  // Room returned long ago and nothing was refused since: everyone is admitted.
  await db.execute(
    sql`update capacity_release_lines set advance_from = now() - interval '1 hour'
      where line = ${line}`,
  );
  for (const ticket of tickets) {
    expect((await readCapacityReleaseAdmission(db, { line, ticket })).admitted).toBe(true);
  }
  // A released turn refused again is news: the line pauses, and the turn
  // waits behind everyone already released, at the back.
  const again = await recordCapacityReleaseRefusal(db, { line, ticket: 39 });
  expect(again.ticket).toBe(41);
  expect(again.holdMs).toBeGreaterThanOrEqual(CAPACITY_RELEASE_LINE.pauseMs - 2_000);
  const paused = await readRow(line);
  expect(paused.paused).toBe(true);
  expect(Number(paused.admitted_through)).toBe(40);
  // A turn whose ticket the line has not reached keeps it, writing nothing.
  const kept = await recordCapacityReleaseRefusal(db, { line, ticket: 41 });
  expect(kept.ticket).toBe(41);
  expect(Number((await readRow(line)).issued_through)).toBe(41);
});

test("a refusal held up after taking its ticket never makes the line look moving to refusals beside it", async () => {
  if (!client) return;
  const db = client.db;
  const pause = CAPACITY_RELEASE_LINE.pauseMs - 2_000;
  // A fresh line: two refused turns stand still right after taking their
  // tickets, and a third is refused meanwhile. The fleet filled while the
  // line was idle, so all three wait out the pause.
  const line = lineName();
  const first = heldAfterTicket(db);
  const firstPlace = recordCapacityReleaseRefusal(first.db, { line });
  await first.issued;
  const second = heldAfterTicket(db);
  const secondPlace = recordCapacityReleaseRefusal(second.db, { line });
  await second.issued;
  const third = await recordCapacityReleaseRefusal(db, { line });
  first.release();
  second.release();
  const places = [await firstPlace, await secondPlace, third];
  expect(places.map((place) => place.ticket)).toEqual([1, 2, 3]);
  for (const place of places) expect(place.holdMs).toBeGreaterThanOrEqual(pause);
  const row = await readRow(line);
  expect(row.paused).toBe(true);
  expect(Number(row.admitted_through)).toBe(0);
  expect(Number(row.base_rate)).toBe(CAPACITY_RELEASE_LINE.initialRate);

  // A line that has just admitted its last ticket, with no room to spare: one
  // refused turn stands still after taking its ticket, another is refused
  // meanwhile, and it waits out the pause too.
  const idle = lineName();
  await recordCapacityReleaseRefusal(db, { line: idle });
  await db.execute(
    sql`update capacity_release_lines
      set admitted_through = issued_through - 1, base_rate = 0.25,
        advance_from = clock_timestamp() - interval '4 seconds', revision = revision + 1
      where line = ${idle}`,
  );
  const held = heldAfterTicket(db);
  const heldPlace = recordCapacityReleaseRefusal(held.db, { line: idle });
  await held.issued;
  const beside = await recordCapacityReleaseRefusal(db, { line: idle });
  held.release();
  const idlePlaces = [await heldPlace, beside];
  expect(idlePlaces.map((place) => place.ticket)).toEqual([2, 3]);
  for (const place of idlePlaces) expect(place.holdMs).toBeGreaterThanOrEqual(pause);
  expect((await readRow(idle)).paused).toBe(true);
  expect((await readCapacityReleaseAdmission(db, { line: idle, ticket: 3 })).admitted).toBe(false);
});

test("released waiters of one pool take ordered tickets: the first now, the rest paced", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName("subscription");
  const first = await takeCapacityReleaseTicket(db, { line });
  expect(first).toMatchObject({ ticket: 1, admitted: true });
  const taken = [
    first,
    ...(await Promise.all(
      Array.from({ length: 29 }, () => takeCapacityReleaseTicket(db, { line })),
    )),
  ];
  const byTicket = [...taken].sort((a, b) => a.ticket - b.ticket);
  expect(byTicket.map((place) => place.ticket)).toEqual(
    Array.from({ length: 30 }, (_, index) => index + 1),
  );
  // The idle line let the first through at once; the burst behind it waits,
  // each a little after the one before.
  expect(byTicket.filter((place) => place.admitted).length).toBeLessThan(5);
  for (let i = 1; i < byTicket.length; i += 1) {
    expect(byTicket[i]!.admitAtMs).toBeGreaterThanOrEqual(byTicket[i - 1]!.admitAtMs);
  }
  expect(byTicket.at(-1)!.admitAtMs - byTicket[0]!.nowMs).toBeGreaterThan(5_000);
  // A released turn the fleet then refused pauses the pool's line once; it
  // does not rejoin, and the tickets behind it keep their places.
  await slowCapacityReleaseLine(db, { line, ticket: 1 });
  const row = await readRow(line);
  expect(row.paused).toBe(true);
  expect(Number(row.admitted_through)).toBe(1);
  expect(Number(row.issued_through)).toBe(30);
  await slowCapacityReleaseLine(db, { line, ticket: 1 });
  expect(await readRow(line)).toEqual(row);
  // The operator's release lever admits everyone waiting.
  await db.execute(
    sql`update capacity_release_lines
      set admitted_through = issued_through, advance_from = now() - interval '1 day',
        revision = revision + 1
      where line = ${line}`,
  );
  expect((await readCapacityReleaseAdmission(db, { line, ticket: 30 })).admitted).toBe(true);
  const next = await takeCapacityReleaseTicket(db, { line });
  expect(next).toMatchObject({ ticket: 31, admitted: true });
});

test("a wave of tickets taken together on an idle line lets exactly one through", async () => {
  if (!client) return;
  const db = client.db;
  // A line with no row, then the same line idle again (the operator lever).
  const line = lineName("subscription");
  for (let round = 0; round < 2; round += 1) {
    const wave = await Promise.all(
      Array.from({ length: 60 }, () => takeCapacityReleaseTicket(db, { line })),
    );
    expect(wave.filter((place) => place.admitted)).toHaveLength(1);
    await db.execute(
      sql`update capacity_release_lines
        set admitted_through = issued_through, advance_from = now() - interval '1 day',
          revision = revision + 1
        where line = ${line}`,
    );
  }
  expect(Number((await readRow(line)).issued_through)).toBe(120);
});

test("a ticket from before the line's row was lost is not held behind anyone", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName();
  await Promise.all(Array.from({ length: 5 }, () => recordCapacityReleaseRefusal(db, { line })));
  // The row is lost and starts over: a turn still holding ticket 5,001 is
  // admitted, and refused again it takes a ticket of the new line.
  await db.execute(sql`delete from capacity_release_lines where line = ${line}`);
  await recordCapacityReleaseRefusal(db, { line });
  expect((await readCapacityReleaseAdmission(db, { line, ticket: 5_001 })).admitted).toBe(true);
  const rejoined = await recordCapacityReleaseRefusal(db, { line, ticket: 5_001 });
  expect(rejoined.ticket).toBe(2);
});

test("one box the fleet cannot place slows its line once, while a full fleet still holds it back", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName();
  const moveOn = () =>
    db.execute(
      sql`update capacity_release_lines set advance_from = now() - interval '1 hour',
          revision = revision + 1
        where line = ${line}`,
    );
  // The box is refused on an idle line: news, the line pauses, and its place
  // records when its refusal slowed the line.
  const first = await recordCapacityReleaseRefusal(db, { line });
  expect((await readRow(line)).paused).toBe(true);
  expect(first.slowedAtMs).toBeGreaterThan(0);
  expect(first.slows).toBe(1);
  await moveOn();
  const before = await readRow(line);
  // The line reaches it and the fleet refuses it again (others fit): it
  // rejoins at the back without pausing or slowing anyone, and waits at
  // least a pause before its own next try.
  const again = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: first.ticket,
    slowedAtMs: first.slowedAtMs,
  });
  expect(again.ticket).toBe(first.ticket + 1);
  expect(again.slowedAtMs).toBe(first.slowedAtMs);
  expect(again.slows).toBe(1);
  expect(again.holdMs).toBeGreaterThanOrEqual(CAPACITY_RELEASE_LINE.pauseMs - 2_000);
  const after = await readRow(line);
  expect(after.paused).toBe(false);
  expect(after.base_rate).toBe(before.base_rate);
  // Its ticket restarted the idle line: it was not let through on credit
  // the line built up while nothing was refused.
  expect(Number(after.admitted_through)).toBe(again.ticket - 1);
  // While it keeps being refused it backs off on its own, at least as long
  // as since it slowed the line (up to the longest hold), so a few turns on
  // a full fleet thin their tries out instead of retrying every pause.
  await moveOn();
  const twoMinutesOn = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: again.ticket,
    slowedAtMs: first.slowedAtMs! - 2 * 60_000,
  });
  expect(twoMinutesOn.holdMs).toBeGreaterThanOrEqual(2 * 60_000 - 2_000);
  expect((await readRow(line)).paused).toBe(false);
  await moveOn();
  const tenMinutesOn = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: twoMinutesOn.ticket,
    slowedAtMs: first.slowedAtMs! - 10 * 60_000,
  });
  expect(tenMinutesOn.holdMs).toBe(CAPACITY_RELEASE_LINE.maxHoldMs);
  expect((await readRow(line)).paused).toBe(false);
  // A wait that already slowed the line twice holds off twice as long.
  await moveOn();
  const twiceSlowed = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: tenMinutesOn.ticket,
    slowedAtMs: first.slowedAtMs! - 20 * 60_000,
    slows: 2,
  });
  expect((await readRow(line)).paused).toBe(false);
  expect(twiceSlowed.slows).toBe(2);
  // Another waiting turn refused for the first time is news, as before: a
  // full fleet keeps holding the line back through its many turns.
  const other = await recordCapacityReleaseRefusal(db, { line });
  expect(other.slowedAtMs).toBeGreaterThan(0);
  expect((await readRow(line)).paused).toBe(true);
  // Long after the box last slowed the line, its refusal is news again.
  await moveOn();
  const later = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: again.ticket,
    slowedAtMs: first.slowedAtMs! - CAPACITY_RELEASE_LINE.turnSlowsOnceMs,
  });
  expect((await readRow(line)).paused).toBe(true);
  expect(later.slowedAtMs).toBeGreaterThan(first.slowedAtMs!);
  expect(later.slows).toBe(2);
});

test("a turn in its slow cooldown that the moving line admitted still pauses the line, keeping its pace", async () => {
  if (!client) return;
  const db = client.db;
  const line = lineName();
  const first = await recordCapacityReleaseRefusal(db, { line });
  const held = first.ticket;
  // Others wait behind it, and the line's current pace has just admitted it.
  await db.execute(
    sql`update capacity_release_lines
      set admitted_through = ${held - 1}, issued_through = ${held + 10},
          advance_from = clock_timestamp() - interval '3 seconds', base_rate = 0.5,
          revision = revision + 1
      where line = ${line}`,
  );
  const refused = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: held,
    slowedAtMs: first.slowedAtMs! - 60_000,
    slows: 1,
  });
  // A fleet that stays full keeps holding the others back through it...
  const after = await readRow(line);
  expect(after.paused).toBe(true);
  expect(Number(after.admitted_through)).toBeLessThanOrEqual(held);
  // ...without slowing the line or restarting the turn's cooldown.
  expect(Number(after.base_rate)).toBe(0.5);
  expect(refused.ticket).toBe(held + 11);
  expect(refused.slowedAtMs).toBe(first.slowedAtMs! - 60_000);
  expect(refused.slows).toBe(1);
  expect(refused.holdMs).toBeGreaterThanOrEqual(60_000 - 2_000);
  // A second such refusal in the same pause changes nothing more.
  const again = await recordCapacityReleaseRefusal(db, {
    line,
    ticket: held,
    slowedAtMs: first.slowedAtMs! - 60_000,
    slows: 1,
  });
  expect(again.ticket).toBe(held + 12);
  expect(Number((await readRow(line)).base_rate)).toBe(0.5);
});

test("a line with no row admits everyone, and a bad line name is refused", async () => {
  if (!client) return;
  expect(
    await readCapacityReleaseAdmission(client.db, { line: lineName(), ticket: 1 }),
  ).toMatchObject({ admitted: true });
  await expect(takeCapacityReleaseTicket(client.db, { line: "Bad Line" })).rejects.toThrow();
});
