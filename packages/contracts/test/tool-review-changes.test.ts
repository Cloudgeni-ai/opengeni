import { expect, test } from "bun:test";
import {
  appActionBefore,
  appActionChangeKind,
  appActionTargetFacts,
  type AppActionTargets,
} from "../src/app-actions";
import {
  toolReviewBeforeValues,
  toolReviewChangeFacts,
  toolReviewChangeSummary,
  toolReviewChangedSinceRequested,
  toolReviewChanges,
} from "../src/tool-review-changes";
import { diffLines, diffStats } from "../src/text-diff";
import { ToolReviewContext } from "../src/tool-action-review";

const here = { workspaceId: "ws-1", sessionId: "chat-1" };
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
  const [change] = toolReviewChanges(
    { instructions: rewritten },
    { values: { instructions } },
  );
  expect(change?.format).toBe("text");
  const lines = diffLines(change!.before!, change!.after!);
  expect(diffStats(lines)).toEqual({ added: 2, removed: 2 });
  expect(lines.filter((line) => line.kind === "context").length).toBeGreaterThan(5);
  expect(toolReviewChangeSummary(change!)).toBe("+2 −2 lines");
  // Both counts share one plural unit, even when each is one.
  expect(
    toolReviewChangeSummary({ ...change!, before: "a\nb\nc", after: "a\nB\nc" }),
  ).toBe("+1 −1 lines");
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
  expect(appActionTargetFacts(call, here, targets)).toEqual([
    { label: "Schedule", value: "Every day at 08:00 (UTC) → Every day at 09:30 (UTC)" },
    { label: "Prompt", value: "Summarize my inbox. → Summarize my inbox and calendar." },
  ]);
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
