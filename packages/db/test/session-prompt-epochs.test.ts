import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  effectiveSkillCatalog,
  readSessionInstructionsContext,
  readSkillCatalogContext,
  readSkillCatalogUpdateContext,
  readSkillUpdatesContext,
  sameSkillCatalog,
  type SkillContentVersion,
} from "@opengeni/contracts";
import {
  applyContextCompaction,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  ensureSessionTurnContextSnapshots,
  extendSessionPromptEpochTools,
  readActiveSessionHistory,
  readLatestSessionPromptEpoch,
  readSessionPromptEpoch,
  readSessionPromptEpochs,
  settleSessionPromptEpoch,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const db = await acquireSharedTestDatabase("session-prompt-epochs");
  if (!db) throw new Error("test postgres unavailable");
  shared = db;
  client = createDb(db.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const MODEL = JSON.stringify(["provider", "model-a", "responses"]);
const OTHER_MODEL = JSON.stringify(["provider", "model-b", "responses"]);

function catalog(...entries: Array<[string, string]>): string {
  return [
    "## Skills",
    "Read a Skill with skill_read.",
    ...entries.map(([name, description]) => `- ${JSON.stringify({ name, description })}`),
  ].join("\n");
}

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "prompt epochs",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "prompt epochs",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  async function claim() {
    await withWorkspaceSubjectSessionActivityRls(client.db, workspaceId, grant.subjectId, (db) =>
      submitHumanPromptInTransaction(db, {
        accountId: grant.accountId,
        workspaceId,
        sessionId: session.id,
        subjectId: grant.subjectId,
        actor: { type: "human", subjectId: grant.subjectId },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text: "work",
        resources: [],
        reasoningEffort: "low",
        reasoningEffortFallback: "low",
        source: "user",
      }),
    );
    const result = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (result.action !== "claimed") throw new Error("not claimed");
    return result.turn;
  }
  type Turn = Awaited<ReturnType<typeof claim>>;
  const identity = (turn: Turn) => ({
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: turn.id,
    expectedExecutionGeneration: turn.executionGeneration,
    expectedAttemptId: turn.activeAttemptId!,
  });
  const settle = (turn: Turn) =>
    applySessionTurnSettlement(client.db, workspaceId, {
      sessionId: session.id,
      turnId: turn.id,
      triggerEventId: turn.triggerEventId,
      attemptId: turn.activeAttemptId!,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed", payload: {} }],
    });
  const history = async () =>
    (await readActiveSessionHistory(client.db, workspaceId, session.id)).items.map(
      ({ id, position, item }) => ({ id, position, item }),
    );
  const snapshot = (
    turn: Turn,
    input: {
      catalog: string;
      sessionInstructions?: string | null;
      skills?: SkillContentVersion[];
      modelKey?: string;
    },
  ) =>
    ensureSessionTurnContextSnapshots(client.db, {
      ...identity(turn),
      catalog: input.catalog,
      governance: null,
      layout: null,
      ...(input.sessionInstructions !== undefined || input.skills !== undefined
        ? {
            promptEpoch: {
              modelKey: input.modelKey ?? MODEL,
              sessionInstructions: input.sessionInstructions ?? null,
              ...(input.skills ? { skills: input.skills } : {}),
            },
          }
        : {}),
    });
  const epoch = (
    turn: Turn,
    fresh: {
      instructions: string;
      anthropicSystemSplit?: number;
      sessionInstructions?: string;
      skillVersions?: Record<string, string>;
      modelKey?: string;
    },
  ) =>
    settleSessionPromptEpoch(client.db, {
      ...identity(turn),
      modelKey: fresh.modelKey ?? MODEL,
      fresh: {
        instructions: fresh.instructions,
        ...(fresh.anthropicSystemSplit !== undefined
          ? { anthropicSystemSplit: fresh.anthropicSystemSplit }
          : {}),
        tools: JSON.stringify([{ type: "function", name: "a", description: fresh.instructions }]),
        sessionInstructions: fresh.sessionInstructions ?? "",
        historyProjectionRevision: 1,
        skillVersions: JSON.stringify(fresh.skillVersions ?? {}),
      },
    });
  // Both reads and the one that answers both at once always agree.
  const readBoth = async (modelKey: string) => {
    const scope = {
      accountId: grant.accountId,
      workspaceId,
      sessionId: session.id,
      modelKey,
    };
    const current = await readSessionPromptEpoch(client.db, scope);
    const latest = await readLatestSessionPromptEpoch(client.db, scope);
    expect(await readSessionPromptEpochs(client.db, scope)).toEqual({ current, latest });
    return { current, latest };
  };
  const read = async (modelKey = MODEL) => (await readBoth(modelKey)).current;
  const readLatest = async (modelKey = MODEL) => (await readBoth(modelKey)).latest;
  const compact = (turn: Turn) =>
    applyContextCompaction(client.db, {
      ...identity(turn),
      replacementItems: [{ type: "message", role: "user", content: "work" }],
      summaryItem: { type: "message", role: "user", content: "Summary." },
    });
  const extend = (
    turn: Turn,
    input: { generation: number; expectedTools: string; tools: string; modelKey?: string },
  ) =>
    extendSessionPromptEpochTools(client.db, {
      ...identity(turn),
      modelKey: input.modelKey ?? MODEL,
      generation: input.generation,
      expectedTools: input.expectedTools,
      tools: input.tools,
    });
  return { claim, settle, history, snapshot, epoch, read, readLatest, compact, extend };
}

test("an epoch keeps its first prompt until compaction; each model has its own", async () => {
  const f = await fixture();
  const first = await f.claim();
  await f.snapshot(first, { catalog: catalog(["a", "A"]) });
  expect(await f.read()).toBeNull();
  const started = await f.epoch(first, { instructions: "Prompt v1" });
  expect(started?.instructions).toBe("Prompt v1");
  // A later request of the epoch, rendered by a newer release, gets the stored bytes.
  expect((await f.epoch(first, { instructions: "Prompt v2" }))?.instructions).toBe("Prompt v1");
  expect(started?.tools).toBe(
    JSON.stringify([{ type: "function", name: "a", description: "Prompt v1" }]),
  );
  // A model switch starts its own epoch; switching back finds the first again.
  expect(
    (await f.epoch(first, { instructions: "Prompt v2", modelKey: OTHER_MODEL }))?.instructions,
  ).toBe("Prompt v2");
  expect((await f.read())?.instructions).toBe("Prompt v1");
  await f.settle(first);

  const second = await f.claim();
  await f.snapshot(second, { catalog: catalog(["a", "A"]) });
  expect((await f.epoch(second, { instructions: "Prompt v2" }))?.instructions).toBe("Prompt v1");
  // Compaction starts a new live history: the next request starts a new epoch.
  const compacted = await f.compact(second);
  expect(compacted.applied).toBe(true);
  expect(await f.read()).toBeNull();
  expect((await f.epoch(second, { instructions: "Prompt v2" }))?.instructions).toBe("Prompt v2");
  // Epochs of the earlier live history are gone, for every model.
  expect(await f.read(OTHER_MODEL)).toBeNull();
  await f.settle(second);
});

test("the latest epoch on a model outlives a compaction until the new history's first request", async () => {
  const f = await fixture();
  const first = await f.claim();
  await f.snapshot(first, { catalog: catalog(["a", "A"]) });
  expect(await f.readLatest()).toBeNull();
  const started = await f.epoch(first, { instructions: "Prompt v1" });
  await f.epoch(first, { instructions: "Other", modelKey: OTHER_MODEL });
  expect((await f.readLatest())?.generation).toBe(started!.generation);
  expect((await f.compact(first)).applied).toBe(true);
  // The new live history has no epoch yet: the latest is the previous one's.
  expect(await f.read()).toBeNull();
  expect((await f.readLatest())?.instructions).toBe("Prompt v1");
  expect((await f.readLatest(OTHER_MODEL))?.instructions).toBe("Other");
  // Its first request starts the new epoch and removes the earlier ones.
  const next = await f.epoch(first, { instructions: "Prompt v2" });
  expect(next!.generation).toBeGreaterThan(started!.generation);
  expect((await f.readLatest())?.generation).toBe(next!.generation);
  // A model with no epoch on the live history then has none at all (a switch).
  expect(await f.readLatest(OTHER_MODEL)).toBeNull();
  await f.settle(first);
});

const CLAUDE = JSON.stringify(["provider", "claude", "anthropic-messages"]);

test("Claude keeps split and explicitly unsplit epochs across reads, tool growth and attempts", async () => {
  const f = await fixture();
  const first = await f.claim();
  const prefix = "Shared 🧭";
  const original = {
    modelKey: CLAUDE,
    instructions: `${prefix} tail`,
    anthropicSystemSplit: prefix.length,
  };
  const oneBlock = { ...original, anthropicSystemSplit: 0 };
  const started = await f.epoch(first, original);
  expect(started?.anthropicSystemSplit).toBe(prefix.length);
  const extended = await f.extend(first, {
    modelKey: CLAUDE,
    generation: started!.generation,
    expectedTools: started!.tools,
    tools: "[]",
  });
  expect(extended?.anthropicSystemSplit).toBe(prefix.length);
  expect((await f.read(CLAUDE))?.anthropicSystemSplit).toBe(prefix.length);
  await f.settle(first);
  const second = await f.claim();
  expect((await f.epoch(second, oneBlock))?.anthropicSystemSplit).toBe(prefix.length);
  expect((await f.compact(second)).applied).toBe(true);
  expect((await f.epoch(second, oneBlock))?.anthropicSystemSplit).toBe(0);
  expect((await f.epoch(second, original))?.anthropicSystemSplit).toBe(0);
  expect((await f.read(CLAUDE))?.anthropicSystemSplit).toBe(0);
  await f.settle(second);
});

test("only a live attempt can adopt a legacy epoch's layout, and only an exact shared block matches", async () => {
  const f = await fixture();
  const first = await f.claim();
  const legacy = { modelKey: CLAUDE, instructions: "Shared original tail" };
  const fresh = { modelKey: CLAUDE, instructions: "Shared new tail", anthropicSystemSplit: 6 };
  const old = await f.epoch(first, legacy);
  if (!old) throw new Error("The first attempt did not create a legacy epoch");
  expect(old.anthropicSystemSplit).toBeUndefined();
  await f.settle(first);
  const second = await f.claim();
  expect(await f.epoch(first, fresh)).toEqual(old);
  expect(await f.read(CLAUDE)).toEqual(old);
  expect(await f.epoch(second, fresh)).toEqual({ ...old, anthropicSystemSplit: 6 });
  expect((await f.epoch(second, legacy))?.anthropicSystemSplit).toBe(6);
  expect((await f.read(CLAUDE))?.anthropicSystemSplit).toBe(6);
  expect((await f.compact(second)).applied).toBe(true);
  const earlier = await f.epoch(second, legacy);
  if (!earlier) throw new Error("Compaction did not start a new legacy epoch");
  const changed = { ...fresh, instructions: "Edited new tail" };
  expect(await f.epoch(second, changed)).toEqual({ ...earlier, anthropicSystemSplit: 0 });
  expect((await f.epoch(second, fresh))?.anthropicSystemSplit).toBe(0);
  await f.settle(second);
});

test("a fenced-out attempt writes no epoch and reads the stored one", async () => {
  const f = await fixture();
  const first = await f.claim();
  await f.snapshot(first, { catalog: catalog(["a", "A"]) });
  await f.settle(first);
  // The settled turn's attempt is no longer the active one.
  expect(await f.epoch(first, { instructions: "Late" })).toBeNull();
  expect(await f.read()).toBeNull();
  const second = await f.claim();
  await f.snapshot(second, { catalog: catalog(["a", "A"]) });
  await f.epoch(second, { instructions: "Live" });
  await f.settle(second);
  expect((await f.epoch(first, { instructions: "Late" }))?.instructions).toBe("Live");
});

test("a stored epoch is answered while another write holds the chat's row", async () => {
  const f = await fixture();
  const first = await f.claim();
  await f.epoch(first, { instructions: "Prompt v1" });
  await shared.admin.begin(async (tx) => {
    await tx`select 1 from sessions where id = ${first.sessionId} for update`;
    expect((await f.epoch(first, { instructions: "Prompt v2" }))?.instructions).toBe("Prompt v1");
  });
  await f.settle(first);
});

test("an epoch's tools grow only from its expected list, on the live history, by the live attempt", async () => {
  const f = await fixture();
  const first = await f.claim();
  await f.snapshot(first, { catalog: catalog(["a", "A"]) });
  const started = (await f.epoch(first, { instructions: "Prompt v1" }))!;
  const grown = JSON.stringify([
    ...(JSON.parse(started.tools) as unknown[]),
    { type: "function", name: "b", description: "Added later." },
  ]);
  // A stale expectation (another list) writes nothing.
  expect(
    await f.extend(first, { generation: started.generation, expectedTools: "[]", tools: grown }),
  ).toBeNull();
  const extended = await f.extend(first, {
    generation: started.generation,
    expectedTools: started.tools,
    tools: grown,
  });
  expect(extended?.tools).toBe(grown);
  expect(extended?.instructions).toBe("Prompt v1");
  expect((await f.read())?.tools).toBe(grown);
  // A later request of the epoch reads the grown list.
  expect((await f.epoch(first, { instructions: "Prompt v2" }))?.tools).toBe(grown);
  await f.settle(first);

  // The settled attempt is fenced out.
  expect(
    await f.extend(first, { generation: started.generation, expectedTools: grown, tools: "[]" }),
  ).toBeNull();
  expect((await f.read())?.tools).toBe(grown);

  // After compaction the old generation's epoch is not the live one: nothing is written.
  const second = await f.claim();
  await f.snapshot(second, { catalog: catalog(["a", "A"]) });
  expect((await f.compact(second)).applied).toBe(true);
  expect(
    await f.extend(second, { generation: started.generation, expectedTools: grown, tools: "[]" }),
  ).toBeNull();
  expect(await f.read()).toBeNull();
  await f.settle(second);
});

test("a Skill save appends only the changed entries; earlier items never change", async () => {
  const f = await fixture();
  const first = await f.claim();
  const index1 = catalog(["alpha", "First."], ["beta", "Second."]);
  expect((await f.snapshot(first, { catalog: index1 })).skillCatalog).toBe(index1);
  const original = await f.history();
  await f.settle(first);

  // One Skill is saved with a new description and one is added.
  const second = await f.claim();
  const index2 = catalog(["alpha", "First, improved."], ["beta", "Second."], ["gamma", "Third."]);
  const visible = (await f.snapshot(second, { catalog: index2 })).skillCatalog;
  expect(sameSkillCatalog(visible, index2)).toBe(true);
  const afterSave = await f.history();
  expect(afterSave.slice(0, original.length)).toEqual(original);
  const added = afterSave.slice(original.length);
  expect(added.map((row) => readSkillCatalogContext(row.item))).toEqual([null, null]);
  const update = readSkillCatalogUpdateContext(added[0]!.item);
  expect(update).not.toBeNull();
  expect(update).toContain('"First, improved."');
  expect(update).toContain('"gamma"');
  expect(update).not.toContain('"beta"');
  // A retry of the same turn reads its frozen index back, update applied.
  expect(
    sameSkillCatalog((await f.snapshot(second, { catalog: index1 })).skillCatalog, index2),
  ).toBe(true);
  expect(await f.history()).toEqual(afterSave);
  await f.settle(second);

  // The same Skills in another order write nothing.
  const third = await f.claim();
  const reordered = catalog(
    ["gamma", "Third."],
    ["alpha", "First, improved."],
    ["beta", "Second."],
  );
  await f.snapshot(third, { catalog: reordered });
  const unchanged = await f.history();
  expect(unchanged.filter((row) => readSkillCatalogUpdateContext(row.item) !== null)).toHaveLength(
    1,
  );
  // A removal is an update too; what the model reads is the newest index.
  await f.settle(third);
  const fourth = await f.claim();
  const index4 = catalog(["alpha", "First, improved."], ["gamma", "Third."]);
  await f.snapshot(fourth, { catalog: index4 });
  const items = (await f.history()).map((row) => row.item);
  expect(sameSkillCatalog(effectiveSkillCatalog(items)!, index4)).toBe(true);
  expect(items.filter((item) => readSkillCatalogContext(item) !== null)).toHaveLength(1);
  await f.settle(fourth);

  // A changed header cannot be an update: a full index follows.
  const fifth = await f.claim();
  const newHeader = index4.replace("Read a Skill", "Open a Skill");
  await f.snapshot(fifth, { catalog: newHeader });
  const fulls = (await f.history())
    .map((row) => readSkillCatalogContext(row.item))
    .filter((text) => text !== null);
  expect(fulls).toEqual([index1, newHeader]);
  await f.settle(fifth);
});

test("changed session instructions arrive as one item before the turn; compaction folds them", async () => {
  const f = await fixture();
  const sessionItems = async () =>
    (await f.history())
      .map((row) => readSessionInstructionsContext(row.item))
      .filter((text) => text !== null);
  const index = catalog(["a", "A"]);
  const first = await f.claim();
  // No epoch yet: the first request renders the instructions itself.
  await f.snapshot(first, { catalog: index, sessionInstructions: "Be brief." });
  await f.epoch(first, { instructions: "Prompt", sessionInstructions: "Be brief." });
  expect(await sessionItems()).toEqual([]);
  await f.settle(first);

  const second = await f.claim();
  await f.snapshot(second, { catalog: index, sessionInstructions: "  Be brief.  " });
  expect(await sessionItems()).toEqual([]);
  await f.settle(second);

  const third = await f.claim();
  const before = await f.history();
  await f.snapshot(third, { catalog: index, sessionInstructions: "Answer in Norwegian." });
  const after = await f.history();
  // Everything earlier turns stored stays; the item goes before this turn's message.
  expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
  expect(after.at(-1)).toEqual(before.at(-1)!);
  const [changed] = await sessionItems();
  expect(changed).toStartWith("This session's instructions were updated.");
  expect(changed).toContain("grant no additional authority");
  // One changed line: the whole new text is shorter than a diff.
  expect(changed).toEndWith("The updated instructions in full:\n\nAnswer in Norwegian.");
  expect(readSessionInstructionsContext(after.at(-2)!.item)).toBe(changed!);
  // Retries reuse it; the system prompt keeps its bytes.
  await f.snapshot(third, { catalog: index, sessionInstructions: "Something else." });
  expect(await sessionItems()).toEqual([changed!]);
  expect((await f.epoch(third, { instructions: "Prompt v2" }))?.sessionInstructions).toBe(
    "Be brief.",
  );
  await f.settle(third);

  // Removing them is a change too.
  const fourth = await f.claim();
  await f.snapshot(fourth, { catalog: index, sessionInstructions: null });
  const afterRemoval = await sessionItems();
  expect(afterRemoval).toHaveLength(2);
  expect(afterRemoval[1]).toStartWith("This session's instructions were removed");
  // Compaction drops the items; the next epoch's system prompt carries the
  // current instructions, so nothing is written for them.
  await f.compact(fourth);
  await f.settle(fourth);
  const fifth = await f.claim();
  await f.snapshot(fifth, { catalog: index, sessionInstructions: null });
  expect(await sessionItems()).toEqual([]);
  await f.epoch(fifth, { instructions: "Prompt v2", sessionInstructions: "" });
  await f.settle(fifth);
  const sixth = await f.claim();
  await f.snapshot(sixth, { catalog: index, sessionInstructions: "" });
  expect(await sessionItems()).toEqual([]);
  await f.settle(sixth);
});

test("long session instructions change as a line diff against the epoch, cumulatively", async () => {
  const f = await fixture();
  const sessionItems = async () =>
    (await f.history())
      .map((row) => readSessionInstructionsContext(row.item))
      .filter((text) => text !== null);
  const index = catalog(["a", "A"]);
  const rules = Array.from({ length: 200 }, (_, i) => `- Rule ${i}: keep this rule in mind.`);
  const original = rules.join("\n");
  const first = await f.claim();
  await f.snapshot(first, { catalog: index, sessionInstructions: original });
  await f.epoch(first, { instructions: "Prompt", sessionInstructions: original });
  await f.settle(first);

  // A release replaces one rule.
  const replaced = rules.map((rule, i) => (i === 50 ? "- Rule 50: a better rule." : rule));
  const second = await f.claim();
  await f.snapshot(second, { catalog: index, sessionInstructions: replaced.join("\n") });
  const [diff] = await sessionItems();
  expect(diff).toContain("Changes to the session instructions in the system prompt");
  expect(diff).toContain(
    [
      "  - Rule 49: keep this rule in mind.",
      "- - Rule 50: keep this rule in mind.",
      "+ - Rule 50: a better rule.",
      "  - Rule 51: keep this rule in mind.",
    ].join("\n"),
  );
  expect(diff).not.toContain("Rule 10:");
  await f.settle(second);

  // The next release adds a rule: the item is again against the epoch, so it
  // shows both changes and replaces the earlier item.
  const added = [...replaced, "- Rule 200: new."];
  const third = await f.claim();
  await f.snapshot(third, { catalog: index, sessionInstructions: added.join("\n") });
  const items = await sessionItems();
  expect(items).toHaveLength(2);
  expect(items[0]).toBe(diff!);
  expect(items[1]).toContain("+ - Rule 50: a better rule.");
  expect(items[1]).toContain("+ - Rule 200: new.");
  await f.settle(third);

  // Going back to the epoch's own instructions says so.
  const fourth = await f.claim();
  await f.snapshot(fourth, { catalog: index, sessionInstructions: original });
  const restored = (await sessionItems()).at(-1);
  expect(restored).toStartWith("This session's instructions are again exactly");
  await f.settle(fourth);
  // And then nothing more while they stay so.
  const fifth = await f.claim();
  await f.snapshot(fifth, { catalog: index, sessionInstructions: original });
  expect(await sessionItems()).toHaveLength(3);
  await f.settle(fifth);
});

test("Skills whose content changed are named once before the turn; compaction drops the notice", async () => {
  const f = await fixture();
  const updates = async () =>
    (await f.history())
      .map((row) => readSkillUpdatesContext(row.item))
      .filter((text) => text !== null);
  const index = catalog(["alpha", "A"], ["beta", "B"]);
  const skills = (alpha: string, beta: string, extra: SkillContentVersion[] = []) => [
    { id: "skill-alpha", name: "alpha", version: alpha },
    { id: "skill-beta", name: "beta", version: beta },
    ...extra,
  ];
  const first = await f.claim();
  // No epoch yet: nothing to compare with.
  await f.snapshot(first, { catalog: index, skills: skills("a1", "b1") });
  await f.epoch(first, {
    instructions: "Prompt",
    skillVersions: { "skill-alpha": "a1", "skill-beta": "b1" },
  });
  expect(await updates()).toEqual([]);
  await f.settle(first);

  // Same versions: nothing.
  const second = await f.claim();
  await f.snapshot(second, { catalog: index, skills: skills("a1", "b1") });
  expect(await updates()).toEqual([]);
  await f.settle(second);

  // alpha's files changed; its name and description did not.
  const third = await f.claim();
  const before = await f.history();
  await f.snapshot(third, { catalog: index, skills: skills("a2", "b1") });
  const after = await f.history();
  expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
  const [notice] = await updates();
  expect(notice).toContain("read it again with skill_read");
  expect(notice).toContain('{"name":"alpha"}');
  expect(notice).not.toContain("beta");
  expect(readSkillUpdatesContext(after.at(-2)!.item)).toBe(notice!);
  // A retry reuses the frozen item, whatever it now sees.
  await f.snapshot(third, { catalog: index, skills: skills("a3", "b2") });
  expect(await updates()).toEqual([notice!]);
  expect(JSON.parse((await f.read())!.skillVersions)).toEqual({
    "skill-alpha": "a2",
    "skill-beta": "b1",
  });
  await f.settle(third);

  // The model now knows a2: nothing new. A Skill added later is learned, not named.
  const fourth = await f.claim();
  await f.snapshot(fourth, {
    catalog: index,
    skills: skills("a2", "b1", [{ id: "skill-gamma", name: "gamma", version: "g1" }]),
  });
  expect(await updates()).toEqual([notice!]);
  await f.settle(fourth);
  const fifth = await f.claim();
  await f.snapshot(fifth, {
    catalog: index,
    skills: skills("a2", "b2", [{ id: "skill-gamma", name: "gamma", version: "g2" }]),
  });
  const both = await updates();
  expect(both).toHaveLength(2);
  expect(both[1]).toContain('{"name":"beta"}');
  expect(both[1]).toContain('{"name":"gamma"}');
  expect(both[1]).not.toContain("alpha");
  // Compaction drops the notices; the next epoch starts from the current versions.
  await f.compact(fifth);
  await f.settle(fifth);
  expect(await updates()).toEqual([]);
  const sixth = await f.claim();
  await f.snapshot(sixth, { catalog: index, skills: skills("a2", "b2") });
  expect(await updates()).toEqual([]);
  await f.settle(sixth);
});

test("Skill versions belong to the live history: a model switch names an update once", async () => {
  const f = await fixture();
  const updates = async () =>
    (await f.history())
      .map((row) => readSkillUpdatesContext(row.item))
      .filter((text) => text !== null);
  const index = catalog(["alpha", "A"]);
  const alpha = (version: string) => [{ id: "skill-alpha", name: "alpha", version }];
  const first = await f.claim();
  await f.snapshot(first, { catalog: index, skills: alpha("a1") });
  await f.epoch(first, { instructions: "Prompt", skillVersions: { "skill-alpha": "a1" } });
  await f.settle(first);

  // alpha changed, and the next turn runs on another model, which has no
  // epoch yet. The history still holds the earlier read: name the update.
  const second = await f.claim();
  await f.snapshot(second, { catalog: index, skills: alpha("a2"), modelKey: OTHER_MODEL });
  const [notice] = await updates();
  expect(notice).toContain('{"name":"alpha"}');
  // The other model's first request rendered with an older Skill set; its
  // epoch takes the live history's versions, not its own.
  await f.epoch(second, {
    instructions: "Other prompt",
    skillVersions: { "skill-alpha": "a0" },
    modelKey: OTHER_MODEL,
  });
  expect(JSON.parse((await f.read(OTHER_MODEL))!.skillVersions)).toEqual({ "skill-alpha": "a2" });
  expect(JSON.parse((await f.read(MODEL))!.skillVersions)).toEqual({ "skill-alpha": "a2" });
  await f.settle(second);

  // Back on the first model: the history already named a2.
  const third = await f.claim();
  await f.snapshot(third, { catalog: index, skills: alpha("a2") });
  expect(await updates()).toEqual([notice!]);
  await f.settle(third);
});

test("a retry that finds the epoch its first attempt started inserts no Skill notice", async () => {
  const f = await fixture();
  const updates = async () =>
    (await f.history())
      .map((row) => readSkillUpdatesContext(row.item))
      .filter((text) => text !== null);
  const index = catalog(["alpha", "A"]);
  const alpha = (version: string) => [{ id: "skill-alpha", name: "alpha", version }];
  const first = await f.claim();
  // No epoch yet: the turn is frozen without a notice.
  await f.snapshot(first, { catalog: index, skills: alpha("a1") });
  await f.epoch(first, { instructions: "Prompt", skillVersions: { "skill-alpha": "a1" } });
  const sent = await f.history();
  // alpha changes before the retry, which now finds the epoch. Its requests
  // must repeat the input the first attempt's requests sent.
  await f.snapshot(first, { catalog: index, skills: alpha("a2") });
  expect(await f.history()).toEqual(sent);
  expect(await updates()).toEqual([]);
  await f.settle(first);
  // The next turn names it.
  const second = await f.claim();
  await f.snapshot(second, { catalog: index, skills: alpha("a2") });
  expect(await updates()).toHaveLength(1);
  await f.settle(second);
});
