import { afterAll, beforeAll, expect, setSystemTime, spyOn, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  bootstrapWorkspace,
  createSession,
  withWorkspaceSubjectSessionActivityRls,
  submitHumanPromptInTransaction,
  claimSessionWorkForAttempt,
  ensureSessionSkillCatalog,
  ensureSessionWorkspaceGovernance,
  ensureSessionPersonalInstructions,
  ensureSessionWorkspaceFilesystem,
  ensureSessionTurnContextSnapshots,
  getActiveSessionHistoryItems,
  getSessionTurn,
  applySessionTurnSettlement,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const db = await acquireSharedTestDatabase("turn-context-snapshots");
  if (!db) throw new Error("test postgres unavailable");
  shared = db;
  client = createDb(db.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Input = {
  knowledgeHints?: string | null;
  catalog: string;
  omitEmptyCatalog?: boolean;
  governance: string | null;
  personalInstructions?: string | null;
  layout: string | null;
};

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "snapshots",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "snapshots",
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
  const scope = (turn: Turn) => ({
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: turn.id,
    expectedExecutionGeneration: turn.executionGeneration,
    expectedAttemptId: turn.activeAttemptId!,
  });
  // What the worker did before: four fenced transactions, in this order.
  const separately = async (turn: Turn, input: Input) => ({
    skillCatalog: await ensureSessionSkillCatalog(client.db, {
      ...scope(turn),
      catalog: input.catalog,
      ...(input.omitEmptyCatalog ? { omitWhenEmpty: true } : {}),
    }),
    governance: await ensureSessionWorkspaceGovernance(client.db, {
      ...scope(turn),
      governance: input.governance,
    }),
    personalInstructions: await ensureSessionPersonalInstructions(client.db, {
      ...scope(turn),
      content: input.personalInstructions ?? null,
    }),
    layout: await ensureSessionWorkspaceFilesystem(client.db, {
      ...scope(turn),
      layout: input.layout,
    }),
  });
  const together = (turn: Turn, input: Input) =>
    ensureSessionTurnContextSnapshots(client.db, { ...scope(turn), ...input });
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
  // History and the turn's frozen receipts, without row and turn identities.
  const history = async () =>
    (await getActiveSessionHistoryItems(client.db, workspaceId, session.id)).map((row) => ({
      position: row.position,
      item: row.item,
    }));
  const receipts = async (turn: Turn) => {
    const current = await getSessionTurn(client.db, workspaceId, turn.id);
    const metadata = (current?.metadata ?? {}) as Record<string, unknown>;
    const ids = new Map(
      (await getActiveSessionHistoryItems(client.db, workspaceId, session.id)).map((row, index) => [
        row.id,
        index,
      ]),
    );
    return Object.fromEntries(
      [
        "opengeniSkillCatalogHistoryId",
        "opengeniWorkspaceGovernanceHistoryId",
        "opengeniPersonalInstructionsHistoryId",
        "opengeniWorkspaceFilesystemHistoryId",
      ].map((key) => {
        const value = metadata[key];
        // A receipt names a history item: compare where it is, not its id.
        return [key, typeof value === "string" ? `item ${ids.get(value)}` : value];
      }),
    );
  };
  return { claim, separately, together, settle, history, receipts };
}

// Turns that write all three, change some, keep or withdraw values, and omit
// an empty index; every attempt of a turn retries with different inputs.
const turns: Array<[Input, Input]> = [
  [
    {
      catalog: "Skill A",
      governance: "Rule 1",
      personalInstructions: "Be brief",
      layout: "/workspace",
    },
    { catalog: "Skill B", governance: "Rule 2", personalInstructions: "Be long", layout: "/home" },
  ],
  [
    {
      catalog: "Skill A",
      governance: "Rule 2",
      personalInstructions: "Be terse",
      layout: "/workspace",
    },
    { catalog: "Skill A", governance: null, layout: null },
  ],
  [
    { catalog: "", omitEmptyCatalog: true, governance: null, layout: null },
    { catalog: "Skill C", governance: "Rule 3", layout: "/home" },
  ],
  [
    { catalog: "Skill A", governance: "Rule 2", layout: "/workspace" },
    { catalog: "Skill A", governance: "Rule 2", layout: "/workspace" },
  ],
];

test("one transaction freezes the same history and receipts as four", async () => {
  const old = await fixture();
  const batched = await fixture();
  const transactions = spyOn(client.db, "transaction");
  try {
    for (const [first, retry] of turns) {
      // The user history includes the minute the prompt was accepted. Give
      // both implementations the same input even across a minute boundary.
      setSystemTime(new Date());
      const a = await old.claim();
      const b = await batched.claim();
      setSystemTime();

      transactions.mockClear();
      const expected = await old.separately(a, first);
      expect(transactions).toHaveBeenCalledTimes(4);
      transactions.mockClear();
      expect(await batched.together(b, first)).toEqual(expected);
      expect(transactions).toHaveBeenCalledTimes(1);

      // A later attempt of the turn keeps its snapshot either way.
      expect(await batched.together(b, retry)).toEqual(await old.separately(a, retry));
      expect(await batched.history()).toEqual(await old.history());
      expect(await batched.receipts(b)).toEqual(await old.receipts(a));
      await old.settle(a);
      await batched.settle(b);
    }
  } finally {
    setSystemTime();
    transactions.mockRestore();
  }
  expect((await batched.history()).length).toBeGreaterThan(4);
}, 180_000);

test("Knowledge hints freeze, deduplicate and clear without rewriting earlier turns", async () => {
  const chat = await fixture();
  const input = { catalog: "", omitEmptyCatalog: true, governance: null, layout: null };
  const hints = async () =>
    (await chat.history())
      .map(({ item }) => item.content)
      .filter((text) => typeof text === "string" && text.startsWith("<opengeni_knowledge_hints>"));
  for (const knowledgeHints of ["Attached repositories: 1.", "Attached repositories: 1.", null]) {
    const turn = await chat.claim();
    await chat.together(turn, { ...input, knowledgeHints });
    await chat.together(turn, { ...input, knowledgeHints: "different on retry" });
    await chat.settle(turn);
  }
  expect(await hints()).toEqual([
    "<opengeni_knowledge_hints>\nAttached repositories: 1.\n</opengeni_knowledge_hints>",
    "<opengeni_knowledge_hints>\nNo current workspace hints.\n</opengeni_knowledge_hints>",
  ]);
}, 60_000);
