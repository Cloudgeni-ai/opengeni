import { describe, expect, test } from "bun:test";
import { APP_PACKAGE_FORMAT } from "@opengeni/contracts";
import {
  firstSentence,
  notInstalledSummary,
  readAppPackageFile,
  upgradePlanLines,
  upgradeRequest,
  upgradeView,
  type UpgradeSource,
} from "../src/app/components/artifacts/app-package";
import type { AppPackageUpgradePlan } from "@opengeni/contracts";

const file = (text: string) => ({ text: async () => text });
const pkg = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    format: APP_PACKAGE_FORMAT,
    version: 1,
    app: { title: "Team board", html: "<h1>Board</h1>" },
    ...extra,
  });

describe("an app package file chosen in the console", () => {
  test("reads the title, and whether it has demo data", async () => {
    const plain = await readAppPackageFile(file(pkg()));
    expect(plain).toMatchObject({ ok: true, chosen: { title: "Team board", hasDemoData: false } });
    const demo = await readAppPackageFile(
      file(pkg({ demoData: { records: { tasks: [{ data: { title: "One" } }] }, sqlRows: {} } })),
    );
    expect(demo).toMatchObject({ ok: true, chosen: { hasDemoData: true } });
    const emptyDemo = await readAppPackageFile(
      file(pkg({ demoData: { records: {}, sqlRows: {} } })),
    );
    expect(emptyDemo).toMatchObject({ ok: true, chosen: { hasDemoData: false } });
    const files = await readAppPackageFile(
      file(
        pkg({
          demoData: {
            records: {},
            sqlRows: {},
            files: [{ name: "a.txt", contentType: "text/plain", base64: "YQ==" }],
          },
        }),
      ),
    );
    expect(files).toMatchObject({ ok: true, chosen: { hasDemoData: true } });
  });

  test("says when a file isn't a package", async () => {
    expect(await readAppPackageFile(file("not json"))).toEqual({
      ok: false,
      error: "This file isn't an app package.",
    });
    const other = await readAppPackageFile(file(JSON.stringify({ name: "an agent" })));
    expect(other.ok).toBe(false);
  });

  test("summarizes what an install left out", () => {
    expect(notInstalledSummary([])).toBeNull();
    expect(notInstalledSummary([{ part: "sql", reason: "No database here." }])).toBe(
      "No database here.",
    );
    expect(
      notInstalledSummary([
        { part: "migration", name: "create_items", reason: "It failed." },
        { part: "query", name: "list_items", reason: "It failed." },
      ]),
    ).toBe("create_items: It failed. (and 1 more)");
  });

  test("the install dialog shows a Skill's first sentence as what it does", () => {
    expect(
      firstSentence("Adds what got done to the Work summary app. Use after finishing work."),
    ).toBe("Adds what got done to the Work summary app.");
    expect(firstSentence("Tracks v1.2 releases")).toBe("Tracks v1.2 releases");
  });
});

describe("an upgrade's plan in the console", () => {
  const empty: AppPackageUpgradePlan = {
    version: { changed: false, html: false, source: false, tools: false },
    tools: { added: [], removed: [] },
    collections: { added: [], changed: [], unchanged: ["tasks"], kept: [] },
    migrations: { applied: ["create_items"], new: [], conflicting: [] },
    queries: { added: [], changed: [], removed: [], unchanged: [] },
    syncs: { added: [], changed: [], unchanged: [], kept: [] },
    destructive: [],
    conflicts: [],
    problems: [],
  };

  test("is empty when the app already matches", () => {
    expect(upgradePlanLines(empty)).toEqual([]);
  });

  test("lists each kind of change once, and what stays", () => {
    expect(
      upgradePlanLines({
        ...empty,
        version: { changed: true, html: true, source: false, tools: true },
        tools: { added: [{ serverId: "crm", toolName: "contacts_list" }], removed: [] },
        collections: { added: ["labels"], changed: ["tasks"], unchanged: [], kept: ["notes"] },
        migrations: { applied: [], new: ["a", "b", "c", "d"], conflicting: [] },
        queries: { added: [], changed: [], removed: ["old"], unchanged: [] },
        syncs: { added: ["Import"], changed: [], unchanged: [], kept: [] },
      }),
    ).toEqual([
      "New version of the app",
      "Tools: adds contacts_list",
      "Collections: adds labels; changes tasks",
      "Database: runs a, b, c and 1 more",
      "Queries: removes old",
      "Syncs: adds Import (paused)",
      "Keeps notes, which the package doesn't have",
    ]);
  });

  test("names the version change, Skills and automations", () => {
    expect(
      upgradePlanLines({ ...empty, sqlAudience: { current: "app", next: "members" } }),
    ).toEqual(["Database: for workspace members only"]);
    expect(
      upgradePlanLines({ ...empty, sqlAudience: { current: "members", next: "app" } }),
    ).toEqual(["Database: for everyone the app reaches"]);
    // Never chosen, then stated: nothing opens, but shared syncs can no longer fill it.
    expect(upgradePlanLines({ ...empty, sqlAudience: { current: null, next: "app" } })).toEqual([
      "Database: set for everyone the app reaches, so shared syncs can't fill it",
    ]);
    expect(
      upgradePlanLines({
        ...empty,
        version: { changed: true, html: true, source: false, tools: false },
        packageVersion: { current: "1.0.0", next: "1.1.0" },
        skills: { added: ["triage"], changed: ["work-summary"], unchanged: [], kept: ["old"] },
        automations: { added: ["Daily summary"], kept: [] },
      }),
    ).toEqual([
      "Version 1.0.0 → 1.1.0",
      "Skills: adds triage; updates work-summary",
      "Automations: adds Daily summary (switched off)",
      "Keeps old, which the package doesn't have",
    ]);
  });
});

describe("going back to a saved state", () => {
  const plan: AppPackageUpgradePlan = {
    version: { changed: false, html: false, source: false, tools: false },
    tools: { added: [], removed: [] },
    collections: { added: [], changed: [], unchanged: ["tasks"], kept: [] },
    migrations: { applied: [], new: [], conflicting: [] },
    queries: { added: [], changed: [], removed: [], unchanged: [] },
    syncs: { added: [], changed: [], unchanged: [], kept: [] },
    destructive: [],
    conflicts: [],
    problems: [
      {
        part: "collection",
        name: "tasks",
        reason:
          "Stays for workspace members only: the saved state didn't say who it is for, so the choice made since is kept",
      },
    ],
  };
  const previous: UpgradeSource = {
    kind: "previous",
    title: "Team board",
    version: null,
    request: { previous: "s1" },
  };
  const chosen: UpgradeSource = { kind: "file", title: "Team board", request: { package: {} } };

  test("with nothing to restore, can be moved past on purpose; a matching package has nothing to do", () => {
    const back = upgradeView(previous, plan);
    expect(back.actionable).toBe(true);
    expect(back.copy).toMatchObject({
      submit: "Move past it",
      pending: "Moving past…",
      done: "Moved past that saved state",
    });
    expect(back.nothing).toContain("Nothing in this saved state changes the app now");
    const same = upgradeView(chosen, plan);
    expect(same).toMatchObject({
      actionable: false,
      nothing: "This app already matches the package.",
      copy: { submit: "Upgrade" },
    });
    // Moving past it only marks that saved state; the server checks again that
    // it would change nothing. A restore with changes applies it.
    expect(upgradeRequest(previous, plan, "k", false)).toEqual({
      skipPrevious: "s1",
      idempotencyKey: "k",
    });
    expect(upgradeRequest(chosen, plan, "k", true)).toEqual({
      package: {},
      allowDestructive: true,
      idempotencyKey: "k",
    });
    // With a change to restore, it is an ordinary restore.
    const changed = upgradeView(previous, {
      ...plan,
      version: { changed: true, html: true, source: false, tools: false },
    });
    expect(changed).toMatchObject({
      actionable: true,
      nothing: null,
      copy: { submit: "Restore", done: "Previous version restored" },
    });
    expect(
      upgradeRequest(
        previous,
        { ...plan, version: { changed: true, html: true, source: false, tools: false } },
        "k",
        false,
      ),
    ).toEqual({ previous: "s1", allowDestructive: false, idempotencyKey: "k" });
  });

  test("taking the version number away is a change to restore; a package without one keeps it", () => {
    const unnumbered = { ...plan, packageVersion: { current: "1.0.0", next: null } };
    expect(upgradePlanLines(unnumbered, { goingBack: true })).toEqual([
      "Version 1.0.0 → without a number",
    ]);
    expect(upgradePlanLines(unnumbered)).toEqual([]);
    const back = upgradeView(previous, unnumbered);
    expect(back).toMatchObject({
      lines: ["Version 1.0.0 → without a number"],
      nothing: null,
      copy: { submit: "Restore" },
    });
    expect(upgradeRequest(previous, unnumbered, "k", false)).toEqual({
      previous: "s1",
      allowDestructive: false,
      idempotencyKey: "k",
    });
    expect(upgradeView(chosen, unnumbered).nothing).toBe("This app already matches the package.");
  });

  test("is moved past only when the server would: no change, conflict or destructive entry", () => {
    // Going back, every change the server counts (upgradePlanChanges) has a line.
    const changes: Array<Partial<AppPackageUpgradePlan>> = [
      { version: { changed: true, html: false, source: false, tools: true } },
      { collections: { ...plan.collections, added: ["notes"] } },
      { collections: { ...plan.collections, changed: ["tasks"] } },
      { migrations: { applied: [], new: ["create_items"], conflicting: [] } },
      { queries: { ...plan.queries, added: ["list_items"] } },
      { queries: { ...plan.queries, changed: ["list_items"] } },
      { queries: { ...plan.queries, removed: ["list_items"] } },
      { sqlAudience: { current: "members", next: "app" } },
      { syncs: { ...plan.syncs, added: ["orders"] } },
      { syncs: { ...plan.syncs, changed: ["orders"] } },
      { skills: { added: ["triage"], changed: [], unchanged: [], kept: [] } },
      { skills: { added: [], changed: ["triage"], unchanged: [], kept: [] } },
      { automations: { added: ["Daily summary"], kept: [] } },
      { packageVersion: { current: null, next: "1.0.0" } },
      { packageVersion: { current: "1.0.0", next: "1.1.0" } },
      { packageVersion: { current: "1.0.0", next: null } },
    ];
    for (const change of changes) {
      const view = upgradeView(previous, { ...plan, ...change });
      expect(view.lines.length, JSON.stringify(change)).toBeGreaterThan(0);
      expect(view.nothing).toBeNull();
      expect(upgradeRequest(previous, { ...plan, ...change }, "k", false)).toMatchObject({
        previous: "s1",
      });
    }

    // Another app's package, and nothing else: an ordinary Restore behind
    // its confirmation, never Move past it (the server refuses that).
    const otherApp: AppPackageUpgradePlan = {
      ...plan,
      destructive: [{ part: "package", reason: "This package is from a different app" }],
    };
    expect(upgradeView(previous, otherApp)).toMatchObject({
      lines: [],
      nothing: null,
      actionable: true,
      copy: { submit: "Restore", done: "Previous version restored" },
    });
    expect(upgradeRequest(previous, otherApp, "k", true)).toEqual({
      previous: "s1",
      allowDestructive: true,
      idempotencyKey: "k",
    });
    // A conflict: an ordinary Restore, which the dialog keeps disabled.
    const conflicting: AppPackageUpgradePlan = {
      ...plan,
      conflicts: [{ part: "migration", name: "create_items", reason: "Changed since it ran" }],
    };
    expect(upgradeView(previous, conflicting)).toMatchObject({
      nothing: null,
      copy: { submit: "Restore" },
    });
    expect(upgradeRequest(previous, conflicting, "k", false)).toMatchObject({ previous: "s1" });
    // The genuine no-op stays: no change, conflict or destructive entry.
    expect(upgradeView(previous, plan).copy.submit).toBe("Move past it");
    expect(upgradeRequest(previous, plan, "k", false)).toEqual({
      skipPrevious: "s1",
      idempotencyKey: "k",
    });
    // A package or update the app matches still has nothing to do.
    expect(upgradeView(chosen, otherApp)).toMatchObject({
      actionable: false,
      nothing: "This app already matches the package.",
    });
  });
});
