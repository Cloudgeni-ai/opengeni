import { expect, test } from "bun:test";
import type { CursorAccount } from "@opengeni/sdk";
import { cursorOverview, cursorOverviewNotes } from "./cursor-models";

const NOW = Date.parse("2026-10-11T12:00:00Z");
// Ten days into a month of thirty.
const RESET = Date.parse("2026-10-31T12:00:00Z");

function account(own: number, others: number, overrides: Partial<CursorAccount> = {}) {
  const window = (id: string, usedPercent: number) => ({
    id,
    usedPercent,
    resetsAt: new Date(RESET).toISOString(),
    status: "unknown",
  });
  return {
    id: `${own}-${others}`,
    status: "active",
    allocatorEnabled: true,
    models: [{ id: "cursor/composer-2.5", label: "Composer 2.5" }],
    usage: {
      observedAt: new Date(NOW - 60_000).toISOString(),
      exhaustedUntil: null,
      windows: [window("month", own), window("month_other_models", others)],
    },
    ...overrides,
  } as unknown as CursorAccount;
}

const left = (accounts: CursorAccount[]) =>
  cursorOverview(accounts, NOW).windows.map((window) => [
    window.label,
    Math.round(window.leftPercent),
  ]);

test("sums each allowance over the accounts that take work", () => {
  expect(
    left([
      account(10, 40),
      account(30, 80),
      account(0, 0, { allocatorEnabled: false }),
      account(0, 0, { status: "needs_relogin" }),
    ]),
  ).toEqual([
    ["Composer and Grok", 80],
    ["GPT and Claude", 40],
  ]);
});

test("an account Cursor refuses counts as empty", () => {
  const spent = account(10, 40);
  spent.usage!.exhaustedUntil = new Date(RESET).toISOString();
  expect(left([spent, account(10, 40)])).toEqual([
    ["Composer and Grok", 45],
    ["GPT and Claude", 30],
  ]);
});

test("says which allowance runs out before the next reset, and how work is spread", () => {
  const notes = cursorOverviewNotes(cursorOverview([account(5, 60), account(5, 60)], NOW), NOW);
  expect(notes).toHaveLength(2);
  expect(notes[0]).toMatch(
    /^GPT and Claude: at this pace it runs out .+, before the next reset .+/,
  );
  expect(notes[1]).toContain("spread across your accounts");
});

test("a busy account keeps what it has left", () => {
  const busy = account(20, 30);
  busy.usage!.exhaustedUntil = new Date(NOW + 60_000).toISOString();
  busy.usage!.exhaustedKind = "rate_limit";
  expect(left([busy])).toEqual([
    ["Composer and Grok", 80],
    ["GPT and Claude", 70],
  ]);
});

test("an allowance is empty when every model that uses it is refused", () => {
  const limitedUntil = new Date(RESET).toISOString();
  const model = (id: string, refused: boolean) => ({
    id: `cursor/${id}`,
    label: id,
    ...(refused ? { limitedUntil } : {}),
  });
  const refused = account(10, 92, {
    models: [
      model("composer-2.5", false),
      model("grok-5", false),
      model("gpt-6.3-astra", true),
      model("claude-opus-5-6", true),
    ],
  });
  expect(left([refused])).toEqual([
    ["Composer and Grok", 90],
    ["GPT and Claude", 0],
  ]);
  // One model refused leaves the allowance to the other.
  delete refused.models[3]!.limitedUntil;
  expect(left([refused])[1]).toEqual(["GPT and Claude", 8]);
});

test("a refused account with an old reading counts as empty, not as unread", () => {
  const spent = account(10, 40);
  spent.usage!.observedAt = new Date(NOW - 2 * 60 * 60_000).toISOString();
  spent.usage!.exhaustedUntil = new Date(RESET).toISOString();
  spent.usage!.exhaustedKind = "quota";
  const overview = cursorOverview([spent, account(10, 40)], NOW);
  expect(overview.unread).toBe(0);
  expect(overview.windows.map((window) => Math.round(window.leftPercent))).toEqual([45, 30]);
});

test("an account without a current reading is left out and counted", () => {
  const unread = account(0, 0, { usage: null } as Partial<CursorAccount>);
  const overview = cursorOverview([account(5, 5), unread], NOW);
  expect(overview.windows.map((window) => Math.round(window.leftPercent))).toEqual([95, 95]);
  const notes = cursorOverviewNotes(overview, NOW);
  expect(notes[0]).toContain("lasts past the next reset");
  expect(notes[1]).toBe("Leaves out 1 account with no current reading.");
});

test("one account says nothing about spreading, and no reading gives no numbers", () => {
  const unread = account(0, 0, { usage: null } as Partial<CursorAccount>);
  expect(cursorOverviewNotes(cursorOverview([unread], NOW), NOW)).toEqual([]);
});
