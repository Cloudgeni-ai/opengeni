import { expect, test } from "bun:test";
import {
  isAnotherSiteToolAccount,
  type Database,
  type SiteToolAllowance,
  type SiteToolAllowanceAccount,
} from "@opengeni/db";
import {
  currentSiteToolAllowances,
  siteToolAllowanceAccount,
  siteToolAllowanceCovers,
} from "../src/site-tool-allowances";

// Which saved "Always allow" choices of an app cover the accounts a person
// has now. The rules on real accounts are in the Postgres tests.

type Options = Parameters<typeof siteToolAllowanceCovers>[3];

const db = {} as Database;
const grant = { accountId: "org", workspaceId: "here", subjectId: "user:ada" };
const siteId = "site";
const as = (name: string): SiteToolAllowanceAccount => ({
  identityKey: `${name}-key`,
  labelHash: `${name}-label`,
});
const choice = (
  connectionId: string | null,
  account: SiteToolAllowanceAccount | null = null,
  serverId = "gmail",
): SiteToolAllowance => ({
  siteId,
  serverId,
  toolName: "send_message",
  connectionId,
  createdAt: "2026-12-30T00:00:00.000Z",
  account,
});
const login = (connectionId: string, extra: { hasOtherBackend?: true } = {}) => ({
  canonicalServerId: "gmail",
  connectionId,
  choicesWorkspaceId: "home",
  ...extra,
});

function options(input: {
  saved?: SiteToolAllowance[];
  now?: Record<string, SiteToolAllowanceAccount>;
  others?: Record<string, string[]>;
}) {
  const accountReads: unknown[] = [];
  const checks: unknown[] = [];
  return {
    accountReads,
    checks,
    listAllowances: async () => input.saved ?? [],
    hasAllowance: async (_db, key) => {
      checks.push([key.connectionId, key.connectionWorkspaceId, key.toolName]);
      return (input.saved ?? []).some(
        (row) =>
          row.connectionId === key.connectionId &&
          row.toolName === key.toolName &&
          !isAnotherSiteToolAccount(row.account, input.now?.[key.connectionId ?? ""] ?? key.runsOn),
      );
    },
    readAllowanceAccounts: async (_db, read) => {
      accountReads.push(read);
      return new Map(
        read.connectionIds.flatMap((id) => (input.now?.[id] ? [[id, input.now[id]]] : [])),
      );
    },
    readOtherBackend: async (_db, read) =>
      (input.others?.[read.connectionId] ?? []).map((id) => ({ id, workspaceId: "home" })) as never,
  } satisfies Options & { accountReads: unknown[]; checks: unknown[] };
}

const connections = (rows: SiteToolAllowance[]) => rows.map((row) => row.connectionId);

test("a choice made for another account no longer counts; the rest do", async () => {
  const saved = [
    choice("switched", as("ada")),
    choice("same", as("ada")),
    choice("unrecorded"),
    choice(null, null, "opengeni"),
  ];
  const reads = options({
    saved,
    now: { switched: as("bob"), same: as("ada"), unrecorded: as("bob") },
  });
  const current = await currentSiteToolAllowances(
    db,
    grant,
    siteId,
    [login("switched"), login("same"), login("unrecorded")],
    reads,
  );
  expect(connections(current)).toEqual(["same", "unrecorded", null]);
  // One read, where the logins live, of the choices that name an account.
  expect(reads.accountReads).toEqual([
    { workspaceId: "home", subjectId: "user:ada", connectionIds: ["switched", "same"] },
  ]);
});

test("choices without an account cost no extra reads", async () => {
  const reads = options({ saved: [choice("one")] });
  expect(
    connections(await currentSiteToolAllowances(db, grant, siteId, [login("one")], reads)),
  ).toEqual(["one"]);
  expect(reads.accountReads).toEqual([]);
});

test("the same account on the other backend keeps its choices", async () => {
  const account = login("nango", { hasOtherBackend: true });
  const key = { ...grant, siteId, serverId: "gmail", toolName: "send_message" };
  const now = { nango: as("ada") };
  const kept = options({
    saved: [choice("native", as("ada")), choice("stranger", as("ada"))],
    now,
    others: { nango: ["native"] },
  });
  expect(connections(await currentSiteToolAllowances(db, grant, siteId, [account], kept))).toEqual([
    "native",
    "stranger",
    "nango",
  ]);
  expect(await siteToolAllowanceCovers(db, { ...key, connectionId: "nango" }, account, kept)).toBe(
    true,
  );
  expect(kept.checks).toEqual([
    ["nango", "home", "send_message"],
    ["native", "home", "send_message"],
  ]);

  // A choice made there for another account is not this account's.
  const other = options({
    saved: [choice("native", as("bob"))],
    now,
    others: { nango: ["native"] },
  });
  expect(connections(await currentSiteToolAllowances(db, grant, siteId, [account], other))).toEqual(
    ["native"],
  );
  expect(await siteToolAllowanceCovers(db, { ...key, connectionId: "nango" }, account, other)).toBe(
    false,
  );
  // Renamed since, but still the account that connection holds.
  const renamed = options({
    saved: [choice("native", as("ada"))],
    now: { native: { ...as("ada"), labelHash: "new-label" }, nango: { ...as("new") } },
    others: { nango: ["native"] },
  });
  expect(
    connections(await currentSiteToolAllowances(db, grant, siteId, [account], renamed)),
  ).toEqual(["native", "nango"]);
  expect(
    await siteToolAllowanceCovers(db, { ...key, connectionId: "nango" }, account, renamed),
  ).toBe(true);
  // A connector with one backend never looks for another login.
  expect(
    await siteToolAllowanceCovers(
      db,
      { ...key, connectionId: "nango" },
      login("nango"),
      options({ saved: [choice("native")], others: { nango: ["native"] } }),
    ),
  ).toBe(false);
});

test("a tool without an account has none to compare", async () => {
  const reads = options({ saved: [choice(null, null, "opengeni")] });
  expect(await siteToolAllowanceAccount(db, grant, undefined, reads)).toBeNull();
  expect(
    await siteToolAllowanceCovers(
      db,
      { ...grant, siteId, serverId: "opengeni", toolName: "send_message", connectionId: null },
      undefined,
      reads,
    ),
  ).toBe(true);
  expect(reads.checks).toEqual([[null, undefined, "send_message"]]);
  expect(reads.accountReads).toEqual([]);
});
