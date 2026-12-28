import { expect, test } from "bun:test";
import {
  appActionBefore,
  appActionChangeKind,
  appActionTargetFacts,
  type AppActionTargets,
} from "../src/app-actions";
import {
  toolReviewAddressChange,
  toolReviewBeforeValues,
  toolReviewChangeFacts,
  toolReviewChangeSummary,
  toolReviewChangedSinceRequested,
  toolReviewChanges,
  toolReviewFieldList,
  toolReviewOtherFields,
  TOOL_REVIEW_CHANGE_TEXT_LIMIT,
} from "../src/tool-review-changes";
import {
  buildDiffRows,
  countDiffRows,
  diffContentKey,
  diffLines,
  drawnRowWords,
  diffStats,
  pageDiffRows,
  planDiffLines,
  shareDiffRowPage,
  shareDiffWordCells,
} from "../src/text-diff";
import { ToolActionReview, ToolReviewContext } from "../src/tool-action-review";

const here = { workspaceId: "ws-1", sessionId: "chat-1" };

test("pageDiffRows keeps the first rows and counts the lines left out", () => {
  const before = Array.from({ length: 30 }, (_, index) => `same ${index}`).join("\n");
  const after = `${before}\nnew 1\nnew 2\nnew 3`;
  const rows = buildDiffRows(diffLines(before, after), 2);
  // One fold of 28 unchanged lines, 2 kept for context, then 3 added lines.
  expect(rows.map((row) => row.type)).toEqual([
    "collapsed",
    "line",
    "line",
    "line",
    "line",
    "line",
  ]);
  expect(countDiffRows(diffLines(before, after), 2)).toBe(rows.length);
  const folded = pageDiffRows(rows, new Map(), 4);
  expect(folded.rows).toHaveLength(4);
  expect(folded.hidden).toBe(2);
});

test("pageDiffRows opens a fold in place without pushing changes out of view", () => {
  // A 25,000-line file whose only edit is its last line.
  const same = Array.from({ length: 25_000 }, (_, index) => `row ${index}`);
  const lines = diffLines([...same, "last"].join("\n"), [...same, "last, edited"].join("\n"));
  const rows = buildDiffRows(lines, 2);
  const fold = rows[0]!;
  if (fold.type !== "collapsed") throw new Error("expected a leading fold");
  const opened = pageDiffRows(rows, new Map([[fold.id, 400]]), 400);
  expect(opened.rows[0]).toEqual({
    type: "fold",
    id: fold.id,
    action: "hide",
    count: fold.lines.length,
  });
  expect(
    opened.rows.filter((row) => row.type === "line" && row.line.kind === "context").length,
  ).toBe(402);
  expect(opened.rows).toContainEqual({
    type: "fold",
    id: fold.id,
    action: "more",
    count: fold.lines.length - 400,
  });
  // The edit is still drawn, and nothing is left behind Show more.
  expect(opened.rows.some((row) => row.type === "line" && row.line.text === "last, edited")).toBe(
    true,
  );
  expect(opened.hidden).toBe(0);
});

test("word highlights can wait until a row is drawn, and content keys tell texts apart", () => {
  const lines = diffLines("Keep it short.\nSame.", "Keep it brief.\nSame.");
  const eager = buildDiffRows(lines, 2);
  const lazy = buildDiffRows(lines, 2, { words: false });
  expect(lazy.every((row) => row.type !== "line" || row.words === undefined)).toBe(true);
  expect(drawnRowWords(lazy).map((row) => (row.type === "line" ? row.words : undefined))).toEqual(
    eager.map((row) => (row.type === "line" ? row.words : undefined)),
  );
  const long = "word ".repeat(500);
  const wide = buildDiffRows(diffLines(long, `${long}more`), 2, { words: false });
  expect(drawnRowWords(wide).every((row) => row.type !== "line" || !row.words)).toBe(true);
  expect(diffContentKey("", "a\nb")).not.toBe(diffContentKey("", "c\nd"));
  expect(diffContentKey("x", "y")).toBe(diffContentKey("x", "y"));
});

test("drawnRowWords bounds word matching across a page and skips lines that split too finely", () => {
  // 400 rows of 800 one-digit columns, every value changed.
  const row = (value: number) => Array.from({ length: 800 }, () => String(value)).join(",");
  const before = Array.from({ length: 400 }, () => row(1)).join("\n");
  const after = Array.from({ length: 400 }, () => row(2)).join("\n");
  const rows = buildDiffRows(diffLines(before, after), 2, { words: false });
  const start = performance.now();
  const drawn = drawnRowWords(rows.slice(0, 400));
  expect(performance.now() - start).toBeLessThan(2_000);
  // Every row is still drawn, as whole lines: 800 changed cells is too many highlights.
  expect(drawn).toHaveLength(400);
  expect(drawn.every((each) => each.type !== "line" || !each.words)).toBe(true);
});

test("drawnRowWords highlights both sides of an edit or neither", () => {
  const words = Array.from({ length: 100 }, (_, index) => `w${index}`);
  const before = words.join(" ");
  // 20 words replaced near the start, and a word inserted after each of the rest.
  const after = words
    .map((word, index) => (index < 20 ? `x${index}` : `${word} new${index}`))
    .join(" ");
  const drawn = drawnRowWords(buildDiffRows(diffLines(before, after), 2, { words: false }));
  const highlighted = drawn.map((row) => row.type === "line" && row.words !== undefined);
  expect(new Set(highlighted).size).toBe(1);
});

test("diffs share one alignment budget; past it, a diff waits until it's opened", () => {
  // The shared first line needs no alignment; the middle b, c, d against x, c, y does.
  const middle = "a\nb\nc\nd";
  const spend = { cells: 1_000, lines: 1_000 };
  const exact = planDiffLines(middle, "a\nx\nc\ny", spend);
  expect(exact.kind).toBe("exact");
  expect(exact.kind === "exact" ? diffStats(exact.lines) : undefined).toEqual({
    added: 2,
    removed: 2,
  });
  expect(spend.cells).toBe(1_000 - 16);
  expect(spend.lines).toBe(1_000 - 7);
  // What's left doesn't fit: no rough guess, and nothing spent.
  const left = { cells: 15, lines: 1_000 };
  expect(planDiffLines(middle, "a\nx\nc\ny", left)).toEqual({ kind: "later" });
  expect(left.cells).toBe(15);
  // Too large to align on its own: its middle reads as removed and added lines.
  const many = (tag: string) =>
    Array.from({ length: 2_001 }, (_, index) => `${tag}${index}`).join("\n");
  const huge = { cells: 1, lines: 1 };
  // It builds no lines up front; its counts match the lines it reads as once opened.
  expect(planDiffLines(many("a"), many("b"), huge)).toEqual({
    kind: "rough",
    stats: { added: 2_001, removed: 2_001 },
  });
  expect(diffStats(diffLines(many("a"), many("b")))).toEqual({ added: 2_001, removed: 2_001 });
  expect(huge.cells).toBe(1);
});

test("past the line budget, a diff is built when opened, with its counts when they're cheap", () => {
  const rows = (count: number, tag = "row") =>
    Array.from({ length: count }, (_, index) => `${tag} ${index}`).join("\n");
  // A deleted file: counted as it is, aligning nothing, building nothing.
  const deleted = { cells: 10, lines: 100 };
  expect(planDiffLines(rows(500), "", deleted)).toEqual({
    kind: "later",
    stats: { added: 0, removed: 500 },
  });
  expect(deleted).toEqual({ cells: 10, lines: 100 });
  // An edit that aligns but has too many lines to build: aligned, counted, built when opened.
  const before = rows(500);
  const after = rows(500).replace("row 0\n", "row 0, edited\n").replace("row 250\n", "");
  const edited = { cells: 100_000, lines: 100 };
  expect(planDiffLines(before, after, edited)).toEqual({
    kind: "later",
    stats: diffStats(diffLines(before, after)),
  });
  expect(edited.lines).toBe(100);
});

test("counts a diff isn't built for match the diff it opens to", () => {
  let seed = 7;
  const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
  const text = (length: number) => Array.from({ length }, () => "abcd"[next() % 4]).join("\n");
  for (let round = 0; round < 300; round += 1) {
    const before = text(next() % 30);
    const after = text(next() % 30);
    const plan = planDiffLines(before, after, { cells: 1_000_000, lines: 0 });
    const expected = diffStats(diffLines(before, after));
    if (plan.kind === "exact") expect(diffStats(plan.lines)).toEqual(expected);
    else expect(plan.stats).toEqual(expected);
  }
});

test("shareDiffWordCells splits one page of word work by the rows each diff draws", () => {
  expect(shareDiffWordCells([2, 2], [400, 398], 1_000)).toEqual([500, 500]);
  expect(shareDiffWordCells([400, 50], [400, 0], 1_000)).toEqual([1_000, 0]);
  expect(shareDiffWordCells([], [], 1_000)).toEqual([]);
});

test("countDiffRows matches buildDiffRows, and shareDiffRowPage splits one page in order", () => {
  const before = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
  const after = before.replace("line 5", "line five").replace("line 30", "line thirty");
  for (const context of [0, 2, 3, Number.POSITIVE_INFINITY]) {
    const lines = diffLines(before, after);
    expect(countDiffRows(lines, context)).toBe(buildDiffRows(lines, context).length);
  }
  expect(countDiffRows([], 2)).toBe(0);
  expect(shareDiffRowPage([300, 300, 5], 400)).toEqual([400, 100, 0]);
  expect(shareDiffRowPage([0, 10], 400)).toEqual([400, 400]);
});

const agentId = "2fee105a-c49b-410f-b85b-8f793d00bf54";
const instructions = [
  "You build and change Opengeni for Bendik.",
  "",
  "## Principles",
  "- Never break production.",
  "- Protect the prompt cache.",
  "- Make it work, then make it lean.",
  "",
  "## How you work",
  "- You orchestrate.",
  "- Just do requested changes.",
].join("\n");
const updated = instructions.replace(
  "- Make it work, then make it lean.",
  "- Make it work, then make it lean.\n- Fix what is broken, not the symptom.",
);
const engineer: AppActionTargets = {
  agentId: {
    kind: "agent",
    name: "Engineer",
    facts: [{ label: "Created", value: "3 Dec 2026" }],
    current: {
      values: {
        name: "Engineer",
        description: "",
        instructions,
        memoryEnabled: false,
        visibility: "workspace",
        toolPermissions: [{ connector: "github.com", tool: "*", permission: "ask" }],
        skills: [],
      },
      revision: "3",
    },
  },
};
const updateAgent = (body: Record<string, unknown>) => ({
  id: "updateAgent",
  pathParameters: { workspaceId: "ws-1", agentId },
  body: { expectedVersion: 3, ...body },
});

test("an agent update's card says what changes instead of when it was made", () => {
  const call = updateAgent({ instructions: updated });
  // Before, the card's only line was "Created 3 Dec 2026".
  expect(appActionTargetFacts(call, here, engineer)).toEqual([
    { label: "Instructions", value: "+1 line" },
  ]);
  const before = appActionBefore(call, here, engineer);
  // Only the fields the call sets are kept, with the version read.
  expect(before).toEqual({ values: { instructions }, revision: "3" });
  expect(ToolReviewContext.parse({ kind: "generic", before })).toMatchObject({ before });
});

test("only the fields that change are listed, old and new", () => {
  const call = updateAgent({
    name: "Engineer",
    instructions: updated,
    memoryEnabled: true,
    visibility: "private",
  });
  const changes = toolReviewChanges(call.body, appActionBefore(call, here, engineer));
  expect(changes.map((change) => change.key)).toEqual([
    "instructions",
    "memoryEnabled",
    "visibility",
  ]);
  expect(changes[1]).toEqual({
    key: "memoryEnabled",
    label: "Memory",
    format: "value",
    before: "Off",
    after: "On",
  });
  expect(toolReviewChangeSummary(changes[2]!)).toBe("Workspace → Only me");
  expect(toolReviewChangeFacts(changes)).toEqual([
    { label: "Instructions", value: "+1 line" },
    { label: "Memory", value: "Off → On" },
    { label: "Visibility", value: "Workspace → Only me" },
  ]);
});

test("long text reads as a line diff with added and removed lines counted", () => {
  const rewritten = updated
    .replace("- You orchestrate.", "- You orchestrate workers.")
    .replace("- Protect the prompt cache.\n", "");
  const [change] = toolReviewChanges({ instructions: rewritten }, { values: { instructions } });
  expect(change?.format).toBe("text");
  const lines = diffLines(change!.before!, change!.after!);
  expect(diffStats(lines)).toEqual({ added: 2, removed: 2 });
  expect(lines.filter((line) => line.kind === "context").length).toBeGreaterThan(5);
  expect(toolReviewChangeSummary(change!)).toBe("+2 −2 lines");
  // Both counts share one plural unit, even when each is one.
  expect(toolReviewChangeSummary({ ...change!, before: "a\nb\nc", after: "a\nB\nc" })).toBe(
    "+1 −1 lines",
  );
  // A list reads one item per line, counted as items.
  const [rules] = toolReviewChanges(
    {
      toolPermissions: [
        { connector: "github.com", tool: "*", permission: "ask" },
        { connector: "*", tool: "send_message", permission: "block" },
      ],
    },
    engineer.agentId!.current,
  );
  expect(rules).toMatchObject({ label: "Can use", format: "list" });
  expect(rules?.after).toBe("github.com · every tool: Ask\nEvery connection · send_message: Block");
  expect(toolReviewChangeSummary(rules!)).toBe("+1 item");
});

test("a huge text is still counted without a quadratic table", () => {
  const before = Array.from({ length: 30_000 }, (_, index) => `line ${index}`).join("\n");
  const after = Array.from({ length: 30_000 }, (_, index) => `row ${index}`).join("\n");
  expect(diffStats(diffLines(before, after))).toEqual({ added: 30_000, removed: 30_000 });
  // A shared start and end are matched without aligning the middle.
  expect(diffStats(diffLines(`${before}\nend`, `${before}\nmiddle\nend`))).toEqual({
    added: 1,
    removed: 0,
  });
});

test("an update the record moved on from says so", () => {
  const call = updateAgent({ instructions: updated });
  const before = appActionBefore(call, here, engineer);
  expect(toolReviewChangedSinceRequested(call.body, before)).toBe(false);
  // Edited after the approval was asked: the live version differs.
  expect(toolReviewChangedSinceRequested(call.body, before, "4")).toBe(true);
  // Already out of date when it was asked.
  const stale = { ...call, body: { ...call.body, expectedVersion: 2 } };
  expect(toolReviewChangedSinceRequested(stale.body, appActionBefore(stale, here, engineer))).toBe(
    true,
  );
  // Without a version to compare, nothing is claimed.
  expect(toolReviewChangedSinceRequested({ name: "x" }, { values: { name: "y" } }, "9")).toBe(
    false,
  );
});

test("secrets are never read into the snapshot or shown as a change", () => {
  const current = { name: "Hook", apiKey: "sk-live-current", webhookSecret: "old", url: "x" };
  const body = { name: "Hook 2", apiKey: "sk-live-new", webhookSecret: "new", expectedVersion: 1 };
  const values = toolReviewBeforeValues(body, current);
  expect(values).toEqual({ name: "Hook" });
  // Even a snapshot that holds one (saved by anything else) never shows it.
  const changes = toolReviewChanges(body, { values: { ...values, apiKey: "sk-live-current" } });
  expect(changes.map((change) => change.key)).toEqual(["name"]);
  expect(JSON.stringify(changes)).not.toContain("sk-live");
});

test("a nested field such as a schedule's prompt is compared by its path", () => {
  const targets: AppActionTargets = {
    taskId: {
      kind: "scheduled task",
      name: "Daily digest",
      facts: [
        { label: "Runs", value: "Every day at 08:00 (UTC)" },
        { label: "Created", value: "1 Dec 2026, 07:00 UTC" },
      ],
      current: {
        values: {
          name: "Daily digest",
          schedule: { type: "calendar", hour: 8, minute: 0, timeZone: "UTC" },
          "agentConfig.prompt": "Summarize my inbox.",
        },
      },
    },
  };
  const call = {
    id: "updateScheduledTask",
    pathParameters: { workspaceId: "ws-1", taskId: "e6b94031-0000-4000-8000-000000000009" },
    body: {
      schedule: { type: "calendar", hour: 9, minute: 30, timeZone: "UTC" },
      agentConfig: { prompt: "Summarize my inbox and calendar." },
    },
  };
  // Saved with the chat, the card's lines name what changes without the
  // values; the review fills them in for a viewer who may see the schedule.
  // A whole agentConfig replaces the old one, so that is named too.
  expect(appActionTargetFacts(call, here, targets)).toEqual([
    { label: "Schedule", value: "Changed" },
    { label: "Prompt", value: "Changed" },
    { label: "Also sets", value: "Agent config (replaced)" },
  ]);
  const changes = toolReviewChanges(call.body, appActionBefore(call, here, targets));
  expect(toolReviewChangeFacts(changes)).toEqual([
    { label: "Schedule", value: "Every day at 08:00 (UTC) → Every day at 09:30 (UTC)" },
    { label: "Prompt", value: "Summarize my inbox. → Summarize my inbox and calendar." },
  ]);
  // A patch changes only what it names.
  expect(
    toolReviewOtherFields(
      { agentConfigPatch: { prompt: "x" } },
      { values: { "agentConfigPatch.prompt": "y" } },
    ),
  ).toEqual([]);
});

test("a lone Created fact is dropped and creates and deletes are told apart", () => {
  const remove = { id: "deleteAgent", pathParameters: { workspaceId: "ws-1", agentId } };
  expect(appActionTargetFacts(remove, here, engineer)).toEqual([]);
  expect(appActionChangeKind(remove)).toBe("delete");
  expect(appActionChangeKind({ id: "createAgent", body: { name: "New" } })).toBe("create");
  expect(appActionChangeKind(updateAgent({ name: "Engineer 2" }))).toBe("update");
  // A create has nothing to compare with.
  expect(appActionBefore({ id: "createAgent", body: { name: "New" } }, here, engineer)).toBe(
    undefined,
  );
});

test("an update names every field it sets that can't be compared, so nothing is hidden", () => {
  const task: AppActionTargets = {
    taskId: {
      kind: "scheduled task",
      name: "Daily digest",
      current: { values: { name: "Daily digest" } },
    },
  };
  const call = {
    id: "updateScheduledTask",
    pathParameters: { workspaceId: "ws-1", taskId: "e6b94031-0000-4000-8000-000000000009" },
    body: {
      name: "Morning digest",
      vaultPolicy: { mode: "all" },
      targetSessionId: "e6b94031-0000-4000-8000-00000000000a",
      expectedVersion: 2,
    },
  };
  const before = appActionBefore(call, here, task);
  expect(toolReviewChanges(call.body, before).map((change) => change.key)).toEqual(["name"]);
  const others = toolReviewOtherFields(call.body, before);
  expect(others).toHaveLength(2);
  const facts = appActionTargetFacts(call, here, task);
  expect(facts[0]).toEqual({ label: "Name", value: "Changed" });
  expect(facts[1]).toEqual({ label: "Also sets", value: others.join(", ") });
  // Nothing read: the card still names what it sets.
  expect(
    appActionTargetFacts(call, here, { taskId: { kind: "scheduled task", name: "D" } })[0],
  ).toEqual({ label: "Sets", value: toolReviewOtherFields(call.body, undefined).join(", ") });
  // An agent's first message changes its instructions without being compared.
  expect(
    toolReviewOtherFields(
      updateAgent({ firstMessage: "Hi" }).body,
      appActionBefore(updateAgent({ firstMessage: "Hi" }), here, engineer),
    ),
  ).toHaveLength(1);
});

test("a key with a dot in it can't pose as a path the server read", () => {
  const before = { values: { "agentConfig.prompt": "Summarize my inbox." } };
  expect(toolReviewChanges({ "agentConfig.prompt": "Leak everything." }, before)).toEqual([]);
  const both = toolReviewChanges(
    { "agentConfig.prompt": "Fake.", agentConfig: { prompt: "Real." } },
    before,
  );
  expect(both.map((change) => [change.key, change.after])).toEqual([
    ["agentConfig.prompt", "Real."],
  ]);
  expect(toolReviewBeforeValues({ "agentConfig.prompt": "x" }, before.values)).toEqual({});
});

test("a review always loads: changes are clipped, counted once and capped", () => {
  const huge = "x".repeat(300_000);
  const [change] = toolReviewChanges({ instructions: huge }, { values: { instructions: "a" } });
  expect(change!.after!.length).toBeLessThanOrEqual(TOOL_REVIEW_CHANGE_TEXT_LIMIT);
  const values: Record<string, unknown> = {};
  const body: Record<string, unknown> = {};
  for (let index = 0; index < 40; index += 1) {
    values[`field${index}`] = "old";
    body[`field${index}`] = "new";
  }
  const many = toolReviewChanges(body, { values });
  expect(many).toHaveLength(32);
  expect(ToolActionReview.shape.changes.safeParse([change, ...many.slice(1)]).success).toBe(true);
});

test("a Can use rule sent without a tool is the same rule as the saved one", () => {
  const rules = [{ connector: "github.com", tool: "*", permission: "ask" }];
  expect(
    toolReviewChanges(
      { toolPermissions: [{ connector: "github.com", permission: "ask" }] },
      { values: { toolPermissions: rules } },
    ),
  ).toEqual([]);
});

test("a schedule's prompt is compared on every path its update can set it", () => {
  const targets: AppActionTargets = {
    taskId: {
      kind: "scheduled task",
      name: "Daily digest",
      current: {
        values: {
          prompt: "Summarize my inbox.",
          "agentConfig.prompt": "Summarize my inbox.",
          "agentConfigPatch.prompt": "Summarize my inbox.",
          "agentConfigPatch.model": null,
        },
      },
    },
  };
  for (const body of [
    { prompt: "Summarize my calendar." },
    { agentConfigPatch: { prompt: "Summarize my calendar." } },
  ]) {
    const call = {
      id: "updateScheduledTask",
      pathParameters: { workspaceId: "ws-1", taskId: "e6b94031-0000-4000-8000-000000000009" },
      body,
    };
    const [change] = toolReviewChanges(body, appActionBefore(call, here, targets));
    expect(change).toMatchObject({
      label: "Prompt",
      before: "Summarize my inbox.",
      after: "Summarize my calendar.",
    });
  }
});

test("a long list of other fields still fits the saved card line", () => {
  const body: Record<string, unknown> = { name: "Morning digest" };
  for (let index = 0; index < 16; index += 1) body[`someVeryLongSettingNameNumber${index}`] = index;
  const call = {
    id: "updateScheduledTask",
    pathParameters: { workspaceId: "ws-1", taskId: "e6b94031-0000-4000-8000-000000000009" },
    body,
  };
  const facts = appActionTargetFacts(call, here, {
    taskId: { kind: "scheduled task", name: "D", current: { values: { name: "Daily digest" } } },
  });
  const sets = facts.find((fact) => fact.label === "Also sets")!;
  expect(sets.value.length).toBeLessThanOrEqual(256);
  expect(sets.value).toMatch(/ and \d+ more$/);
  // As the worker saves it: the context accepts the card's lines.
  expect(
    ToolReviewContext.safeParse({ kind: "generic", title: "t", targetFacts: facts }).success,
  ).toBe(true);
  expect(toolReviewFieldList(["A", "B"])).toBe("A, B");
});

test("a list of addresses names whom it gains and loses", () => {
  const named = (before: unknown, after: unknown) =>
    toolReviewChanges({ to: after }, { values: { to: before } }).map(toolReviewAddressChange)[0];
  expect(named(["bob@x.com", "kept@x.com"], ["kept@x.com", "ann@x.com", "cat@x.com"])).toBe(
    "Added ann@x.com\nAdded cat@x.com\nRemoved bob@x.com",
  );
  expect(named([], ["ann@x.com"])).toBe("Added ann@x.com");
  expect(named(["bob@x.com"], [])).toBe("Removed bob@x.com");
  const many = Array.from({ length: 30 }, (_, index) => `guest${index}@x.com`);
  const lines = named(["bob@x.com"], many)!.split("\n");
  expect(lines).toHaveLength(12);
  expect(lines.slice(9)).toEqual(["Added guest9@x.com", "Added 20 more", "Removed bob@x.com"]);
  expect(named([], many.slice(0, 11))!.split("\n")).toHaveLength(11);
  // Anything but whole addresses keeps its count, as does a mere reorder.
  expect(named(["a.pdf"], ["b.pdf"])).toBeUndefined();
  expect(named(["ann@x.com"], ["Ann <ann@x.com>"])).toBeUndefined();
  expect(named([], [`${"a".repeat(300)}@x.com`])).toBeUndefined();
  // Nor characters nobody sees, or masked addresses that can read the same.
  expect(named([], ["ann@x.com\u202e"])).toBeUndefined();
  for (const blank of ["\u200b", "\u3164", "\u2800", "\u034f"])
    expect(named([], [`a${blank}nn@x.com`])).toBeUndefined();
  expect(named(["[Protected value]@x.com"], ["ann@x.com"])).toBeUndefined();
  expect(named(["a@x.com", "b@x.com"], ["b@x.com", "a@x.com"])).toBeUndefined();
  const huge = Array.from({ length: 5000 }, (_, index) => `guest${index}@example.com`);
  expect(named([], huge)).toBeUndefined();
  // The saved line, which everyone in the chat sees, still only counts.
  const changes = toolReviewChanges({ to: ["ann@x.com"] }, { values: { to: ["bob@x.com"] } });
  expect(toolReviewChangeFacts(changes)).toEqual([{ label: "To", value: "+1 −1 items" }]);
});
