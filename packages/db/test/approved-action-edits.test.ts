import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ToolReviewContext, ToolReviewEditedFields } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acceptSessionApprovalDecision,
  applySessionTurnSettlement,
  ApprovalEditsRefusedError,
  attachOpenSuffixToPendingToolCalls,
  beginConnectorActionExecution,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionTurn,
  getToolActionReview,
  getToolReviewDetailsPage,
  listAnsweredStackRequests,
  listTurnGitHubGatewayApprovals,
  prepareConnectorActionApproval,
  readApprovedConnectorActionEdits,
  registerPendingSessionToolCall,
  saveRunState,
  scrubSessionSecretHistory,
  secretRedactionMarker,
  SessionApprovalAnswerError,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// A person may change an email before approving it. Their version is stored
// with the approval, in one transaction, and is the version that runs.
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("approved-action-edits");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

const reviewContext: ToolReviewContext = {
  kind: "gmail",
  email: {
    from: "mia@example.test",
    to: "anna@example.test",
    cc: "",
    bcc: "",
    subject: "Friday",
    textBody: "See you Friday.",
    htmlBody: "",
    contentSha256: "0".repeat(64),
    attachments: [],
  },
};

/** A paused turn with `count` emails waiting for the same person. */
async function waitingEmails(input: {
  count: number;
  cards?: boolean;
  /** The first is a request from gh, which has ids of its own. */
  github?: boolean;
  toolName?: string;
  email?: Partial<NonNullable<ToolReviewContext["email"]>>;
}) {
  const sql = shared!.admin;
  const toolName = input.toolName ?? "send_message";
  const settings = input.cards === false ? {} : { decisionCardsEnabled: true };
  const [account] =
    await sql`insert into managed_accounts (name) values ('approved edits') returning id`;
  const [workspace] =
    await sql`insert into workspaces (account_id, name, settings) values (${account!.id}, 'team', ${sql.json(settings)}) returning id`;
  const scope = { accountId: account!.id as string, workspaceId: workspace!.id as string };
  const alice = `user:${crypto.randomUUID()}`;
  const [personal] =
    await sql`insert into workspaces (account_id, name) values (${scope.accountId}, 'personal') returning id`;
  await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${scope.accountId}, ${alice}, 'active', ${personal!.id})`;
  await sql`insert into workspace_memberships (account_id, workspace_id, subject_id) values (${scope.accountId}, ${scope.workspaceId}, ${alice})`;
  await sql`insert into workspace_inference_controls (workspace_id, account_id) values (${scope.workspaceId}, ${scope.accountId})`;
  const session = await createSession(client.db, {
    ...scope,
    subjectId: alice,
    createdBy: { kind: "subject", subjectId: alice },
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, alice, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...scope,
      sessionId: session.id,
      subjectId: alice,
      actor: { type: "human", subjectId: alice },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Write to Anna",
      resources: [],
      model: "test-model",
      reasoningEffort: "low",
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
  const claim = async (trigger: Parameters<typeof claimSessionWorkForAttempt>[2]["trigger"]) => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger,
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.action}`);
    return {
      ...scope,
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      initiator: claimed.turn.initiator,
    };
  };
  const identity = await claim({ kind: "next" });
  const turn = (await getSessionTurn(client.db, scope.workspaceId, identity.turnId))!;
  const ids = Array.from({ length: input.count }, (_, index) =>
    input.github && index === 0 ? `ghgw:${crypto.randomUUID()}` : crypto.randomUUID(),
  );
  const call = (approvalId: string) => ({
    approvalId,
    connectionId: "session-mcp:gmail:synthetic",
    serverId: "gmail",
    toolName,
    arguments: { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." },
    approvalMode: "session_mcp" as const,
  });
  const pending = {
    ...scope,
    sessionId: session.id,
    turnId: identity.turnId,
    executionGeneration: identity.executionGeneration,
    attemptId: identity.attemptId,
  };
  for (const callId of ids) {
    await prepareConnectorActionApproval(client.db, identity, {
      ...call(callId),
      reviewContext: { ...reviewContext, email: { ...reviewContext.email!, ...input.email } },
    });
    await registerPendingSessionToolCall(client.db, {
      ...pending,
      callId,
      callType: "function_call",
      callItem: {
        type: "function_call",
        name: `gmail__${toolName}`,
        callId,
        status: "in_progress",
        arguments: "{}",
      },
    });
  }
  await attachOpenSuffixToPendingToolCalls(client.db, {
    ...pending,
    members: ids.map((callId) => ({
      callId,
      interruptionKind: "approval" as const,
      reasoningItems: [],
    })),
  });
  await saveRunState(client.db, {
    ...identity,
    expectedExecutionGeneration: identity.executionGeneration,
    expectedAttemptId: identity.attemptId,
    serializedRunState: "{}",
    pendingApprovals: ids.map((id) => ({ id, name: `gmail__${toolName}` })),
  });
  await applySessionTurnSettlement(client.db, scope.workspaceId, {
    sessionId: session.id,
    turnId: identity.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: identity.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: identity.turnId,
    events: [],
  });
  const reviewScope = (approvalId: string) => ({ ...scope, sessionId: session.id, approvalId });
  const review = async (approvalId: string) =>
    (await getToolActionReview(client.db, {
      ...reviewScope(approvalId),
      viewerSubjectId: alice,
      viewerIsSignedInPerson: true,
    }))!;
  const approve = async (
    approvalId: string,
    fields?: ToolReviewEditedFields,
    extra: Partial<Parameters<typeof acceptSessionApprovalDecision>[1]> & {
      actionDigest?: string;
    } = {},
  ) => {
    const { actionDigest = (await review(approvalId)).actionDigest, ...rest } = extra;
    return await acceptSessionApprovalDecision(client.db, {
      ...scope,
      sessionId: session.id,
      subjectId: alice,
      payload: { approvalId, decision: "approve" },
      ...(fields ? { edits: { actionDigest, fields } } : {}),
      decidedBySignedInPerson: true,
      saidBySignedInPerson: true,
      clientEventId: crypto.randomUUID(),
      ...rest,
    });
  };
  const row = async (approvalId: string) =>
    (
      await sql`select status, approved_edits, call_fingerprint, action_fingerprint from connector_action_requests where approval_id = ${approvalId}`
    )[0]!;
  return {
    sql,
    scope,
    sessionId: session.id,
    ids,
    review,
    reviewScope,
    approve,
    row,
    claim,
    call,
    alice,
    turnId: identity.turnId,
  };
}

const words = (text: string): ToolReviewEditedFields => ({ body: [{ text }] });

test("the person's version is stored with the approval, shown afterwards, and runs for the agent's own call", async () => {
  if (!shared) return;
  const { ids, review, reviewScope, approve, row, claim, call } = await waitingEmails({ count: 2 });
  const [edited, untouched] = ids as [string, string];
  const waiting = await review(edited);
  expect(waiting.editable).toEqual({
    kind: "email",
    to: ["anna@example.test"],
    cc: [],
    bcc: [],
    subject: [{ text: "Friday" }],
    body: [{ text: "See you Friday." }],
  });
  expect(waiting).not.toHaveProperty("edited");
  // A key or an agent that reads the review can't edit, so it is offered nothing.
  expect(await getToolActionReview(client.db, reviewScope(edited))).not.toHaveProperty("editable");

  const accepted = await approve(edited, {
    to: ["anna@example.test"],
    cc: ["bo@example.test"],
    ...words("See you Monday."),
  });
  if (accepted.action !== "accepted") throw new Error(`refused: ${accepted.action}`);
  // The event says that a version was approved, never its text.
  expect(accepted.event.payload).toMatchObject({
    editsDigest: expect.stringMatching(/^[0-9a-f]+$/),
  });
  expect(JSON.stringify(accepted.event)).not.toContain("Monday");
  const stored = await row(edited);
  expect(stored).toMatchObject({
    status: "approved",
    approved_edits: { cc: ["bo@example.test"], body: [{ text: "See you Monday." }] },
    call_fingerprint: waiting.actionDigest,
  });
  // A release that doesn't know the edits finds no approval for this call.
  expect(stored.action_fingerprint).not.toBe(waiting.actionDigest);

  const after = await review(edited);
  expect(after.edited).toBe(true);
  expect(after).not.toHaveProperty("editable");
  expect(JSON.stringify(after.fields)).toContain("See you Monday.");
  expect(JSON.stringify(after.fields)).not.toContain("See you Friday.");
  const page = await getToolReviewDetailsPage(client.db, {
    ...reviewScope(edited),
    actionDigest: after.actionDigest,
    path: "/email",
    offset: 0,
  } as Parameters<typeof getToolReviewDetailsPage>[1]);
  expect(JSON.stringify(page)).not.toContain("See you Friday.");

  expect((await approve(untouched)).action).toBe("accepted");
  const resumed = await claim({ kind: "approval", triggerEventId: accepted.event.id });
  // Known before the call starts, so only that version is put together.
  const known = (id: string) => readApprovedConnectorActionEdits(client.db, resumed, call(id));
  expect(await known(edited)).toEqual({
    cc: ["bo@example.test"],
    body: [{ text: "See you Monday." }],
  });
  expect(await known(untouched)).toBeNull();
  const { approvedEdits, ...begun } = (await beginConnectorActionExecution(
    client.db,
    resumed,
    call(edited),
  )) as { approvedEdits?: unknown; allowed: boolean };
  expect(begun).toMatchObject({ allowed: true, managed: true });
  expect(approvedEdits).toEqual({ cc: ["bo@example.test"], body: [{ text: "See you Monday." }] });
  // Nothing runs twice, and a call approved as it was carries no version.
  expect(await beginConnectorActionExecution(client.db, resumed, call(edited))).toMatchObject({
    allowed: false,
  });
  const plain = await beginConnectorActionExecution(client.db, resumed, call(untouched));
  expect(plain).toMatchObject({ allowed: true, managed: true });
  expect(plain).not.toHaveProperty("approvedEdits");
}, 180_000);

test("a changed call never runs on the approval of an edited one", async () => {
  if (!shared) return;
  const { ids, approve, claim, call } = await waitingEmails({ count: 1 });
  const accepted = await approve(ids[0]!, words("Mine"));
  if (accepted.action !== "accepted") throw new Error("refused");
  const resumed = await claim({ kind: "approval", triggerEventId: accepted.event.id });
  const other = {
    ...call(ids[0]!),
    arguments: { ...call(ids[0]!).arguments, to: ["x@example.test"] },
  };
  await expect(beginConnectorActionExecution(client.db, resumed, other)).rejects.toThrow(
    "conflicts with different immutable inputs",
  );
}, 180_000);

test("what can't be edited is refused, and the email still waits", async () => {
  if (!shared) return;
  const { ids, review, approve, row, alice } = await waitingEmails({ count: 1 });
  const id = ids[0]!;
  const refusals: Array<[string, () => Promise<unknown>]> = [
    ["stale", () => approve(id, words("Mine"), { actionDigest: "0".repeat(64) })],
    ["invalid", () => approve(id, { to: ["nobody"] })],
    ["invalid", () => approve(id, { to: [] })],
    // Neither a key, a signed-in agent nor an answer from another place has the text he saw.
    ["not_a_person", () => approve(id, words("Mine"), { decidedBySignedInPerson: false })],
    ["not_a_person", () => approve(id, words("Mine"), { respondedByKind: "agent" as never })],
  ];
  for (const [code, attempt] of refusals) {
    const error = await attempt().then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(ApprovalEditsRefusedError);
    expect(error).toMatchObject({ code });
  }
  await expect(
    approve(id, words("Mine"), { payload: { approvalId: id, decision: "reject" } }),
  ).rejects.toBeInstanceOf(SessionApprovalAnswerError);
  expect(await row(id)).toMatchObject({ status: "pending", approved_edits: null });
  expect((await review(id)).availableActions).toEqual(["approve", "reject"]);
  // Edits that change nothing approve the agent's own email.
  expect((await approve(id, words("See you Friday."))).action).toBe("accepted");
  expect(await row(id)).toMatchObject({
    status: "approved",
    approved_edits: null,
    call_fingerprint: null,
  });
  expect(alice).toStartWith("user:");
}, 180_000);

test("another tool, or a workspace without decision cards, is as before", async () => {
  if (!shared) return;
  for (const setup of [{ toolName: "trash_message" }, { cards: false }]) {
    const { ids, review, approve, row } = await waitingEmails({ count: 1, ...setup });
    expect(await review(ids[0]!)).not.toHaveProperty("editable");
    await expect(approve(ids[0]!, words("Mine"))).rejects.toMatchObject({ code: "not_editable" });
    const accepted = await approve(ids[0]!);
    if (accepted.action !== "accepted") throw new Error("refused");
    expect(accepted.event.payload).toEqual({ approvalId: ids[0]!, decision: "approve" });
    expect(await row(ids[0]!)).toMatchObject({ approved_edits: null, call_fingerprint: null });
    expect(await review(ids[0]!)).not.toHaveProperty("edited");
  }
}, 180_000);

test("encoded names are read out only with decision cards; without them the card stays as it was saved", async () => {
  if (!shared) return;
  const encoded = (name: string) => `=?UTF-8?B?${Buffer.from(name).toString("base64")}?=`;
  const email = {
    from: `${encoded("Mia Ødegård")} <mia@example.test>`,
    to: `${encoded("Åse Berg")} <ase@example.test>, "${encoded("Bø, Kåre")}" <kare@example.test>`,
    cc: `${encoded("Møre")} ${encoded(" og")} Romsdal <mr@example.test>`,
  };
  const lines = ({ fields }: { fields: Array<{ path: string; preview: string }> }) =>
    Object.fromEntries(
      ["from", "to", "cc"].map((key) => [
        key,
        fields.find(({ path }) => path === `/$email/${key}`)?.preview,
      ]),
    );
  const details = async (
    { reviewScope, review }: Awaited<ReturnType<typeof waitingEmails>>,
    id: string,
  ) =>
    (
      await getToolReviewDetailsPage(client.db, {
        ...reviewScope(id),
        actionDigest: (await review(id)).actionDigest,
        path: "/$email/to",
        offset: 0,
      })
    )?.items.map(({ value }) => value);

  const off = await waitingEmails({ count: 1, cards: false, email });
  expect(lines(await off.review(off.ids[0]!))).toEqual(email);
  expect(await details(off, off.ids[0]!)).toEqual([email.to]);
  expect((await off.approve(off.ids[0]!)).action).toBe("accepted");
  expect(lines(await off.review(off.ids[0]!))).toEqual(email);

  const on = await waitingEmails({ count: 1, email });
  const id = on.ids[0]!;
  const readable = {
    from: "Mia Ødegård <mia@example.test>",
    to: 'Åse Berg <ase@example.test>, "Bø, Kåre" <kare@example.test>',
    cc: "Møre og Romsdal <mr@example.test>",
  };
  const waiting = await on.review(id);
  expect(lines(waiting)).toEqual(readable);
  expect(await details(on, id)).toEqual([readable.to]);
  const to = ["Åse Berg <ase@example.test>", '"Bø, Kåre" <kare@example.test>'];
  expect(waiting.editable).toMatchObject({ to, cc: [readable.cc] });
  // The recipients it offered are no change when they come back.
  expect((await on.approve(id, { to, ...words("Mine") })).action).toBe("accepted");
  expect((await on.row(id)).approved_edits).toEqual(words("Mine"));
  expect(lines(await on.review(id))).toEqual(readable);
}, 180_000);

test("the same decision again settles once; another version is a conflict", async () => {
  if (!shared) return;
  const { ids, review, approve, row } = await waitingEmails({ count: 1 });
  const id = ids[0]!;
  const { actionDigest } = await review(id);
  const clientEventId = crypto.randomUUID();
  const again = () => approve(id, words("Mine"), { actionDigest, clientEventId });
  const first = await again();
  const second = await again();
  if (first.action !== "accepted" || second.action !== "accepted") throw new Error("refused");
  expect(second.event.id).toBe(first.event.id);
  // The answer to a retry from another device with the very same version.
  expect((await approve(id, words("Mine"), { actionDigest })).action).toBe("accepted");
  expect(await approve(id, words("Theirs"), { actionDigest })).toMatchObject({
    action: "conflict",
    reason: "already_decided",
  });
  expect(await approve(id)).toMatchObject({ action: "conflict", reason: "already_decided" });
  expect((await row(id)).approved_edits).toEqual(words("Mine"));
}, 180_000);

test("of two versions pressed at the same moment exactly one is approved, and is the one stored", async () => {
  if (!shared) return;
  const { ids, review, approve, row } = await waitingEmails({ count: 20 });
  for (const id of ids) {
    const { actionDigest } = await review(id);
    const versions = ["Phone", "Web"];
    const answers = await Promise.all(
      versions.map((text) => approve(id, words(text), { actionDigest })),
    );
    const won = answers.flatMap((answer, index) =>
      answer.action === "accepted" ? [versions[index]!] : [],
    );
    expect(won).toHaveLength(1);
    expect((await row(id)).approved_edits).toEqual(words(won[0]!));
  }
}, 180_000);

test("half a character is stored as one, and a NUL is refused with a reason", async () => {
  if (!shared) return;
  const { ids, approve, row } = await waitingEmails({ count: 1 });
  await expect(approve(ids[0]!, words("a\u0000b"))).rejects.toMatchObject({
    code: "invalid",
    message: expect.stringContaining("NUL"),
  });
  expect((await approve(ids[0]!, words("Hi \ud83d"))).action).toBe("accepted");
  expect((await row(ids[0]!)).approved_edits).toEqual(words("Hi \ufffd"));
}, 180_000);

test("a secret the person typed can be scrubbed out of the version they approved, and nothing else changed", async () => {
  if (!shared) return;
  const { sql, scope, ids, review, approve, row, sessionId } = await waitingEmails({ count: 1 });
  const id = ids[0]!;
  const typed = "typed-fake-value-1234";
  expect((await approve(id, words(`Use ${typed} today`))).action).toBe("accepted");
  // The scrub leaves a chat with a turn in progress alone.
  await sql`update sessions set status = 'idle', active_turn_id = null where id = ${sessionId}`;
  const before = await row(id);
  const marker = secretRedactionMarker("typed");
  const report = await scrubSessionSecretHistory(client.db, scope, {
    sessionIds: [sessionId],
    matchers: [{ marker, redact: (text) => text.split(typed).join(marker) }],
    dryRun: false,
  });
  expect(report.failures).toEqual([]);
  expect(await row(id)).toEqual({ ...before, approved_edits: words(`Use ${marker} today`) });
  expect(JSON.stringify((await review(id)).fields)).not.toContain(typed);
  // Nobody else may rewrite it, and the scrub may change nothing but the text.
  const change = (set: string, marked: boolean) =>
    sql.begin(async (tx) => {
      if (marked) await tx`select set_config('opengeni.session_secret_redaction', 'v1', true)`;
      await tx.unsafe(`update connector_action_requests set ${set} where approval_id = '${id}'`);
    });
  const text = `approved_edits = '{"body":[{"text":"x"}]}'`;
  for (const [set, marked] of [
    [text, false],
    ["approved_edits = null", true],
    [`${text}, action_fingerprint = 'x'`, true],
    [`${text}, call_fingerprint = 'x'`, true],
  ] as const)
    await expect(change(set, marked)).rejects.toThrow("identity is immutable");
}, 180_000);

test("what a signed-in person writes when they decline is marked as theirs, only where cards are on", async () => {
  if (!shared) return;
  const decline = async (
    emails: Awaited<ReturnType<typeof waitingEmails>>,
    approvalId: string,
    extra: Partial<Parameters<typeof acceptSessionApprovalDecision>[1]> = {},
    said: Record<string, unknown> = { message: "Say Thursday instead." },
  ) => {
    const accepted = await emails.approve(approvalId, undefined, {
      payload: { approvalId, decision: "reject", ...said },
      ...extra,
    });
    if (accepted.action !== "accepted") throw new Error("not accepted");
    return accepted.event.payload;
  };
  const earlier = async ({ alice, scope }: Awaited<ReturnType<typeof waitingEmails>>) =>
    Object.fromEntries(
      (await listAnsweredStackRequests(client.db, alice, new Set([scope.workspaceId]))).map(
        (each) => [each.sourceKey, each.answer],
      ),
    );
  const message = "Say Thursday instead.";

  const cards = await waitingEmails({ count: 5, github: true });
  const [person, key, silent, parent, own] = cards.ids as [string, string, string, string, string];
  const byPerson = { approvalId: person, decision: "reject", message, messageBy: "person" };
  expect(await decline(cards, person)).toEqual(byPerson);
  // A program can't say that its words are a person's.
  expect(
    await decline(cards, key, { decidedBySignedInPerson: false }, { message, messageBy: "person" }),
  ).toEqual({ approvalId: key, decision: "reject", message });
  // Nor for the person's own key, where the deployment lets it decide for them.
  expect(await decline(cards, own, { saidBySignedInPerson: false })).toEqual({
    approvalId: own,
    decision: "reject",
    message,
  });
  // What the card showed is kept with the decision, in its turn too.
  const shownFacts = [{ label: "To", value: "Anna Berg" }];
  const unsaid = await decline(cards, silent, {}, { message: "  ", shownFacts });
  expect(unsaid).not.toHaveProperty("messageBy");
  expect(unsaid).toMatchObject({ shownFacts });
  expect(await decline(cards, parent, { respondedByKind: "agent_attempt" })).not.toHaveProperty(
    "messageBy",
  );
  expect(await earlier(cards)).toMatchObject({ [person]: { decision: "reject", words: message } });
  for (const id of [key, own, silent])
    expect((await earlier(cards))[id]).toEqual({ decision: "reject" });

  // gh's requests tell the agent in a note of their own.
  expect(
    await listTurnGitHubGatewayApprovals(client.db, {
      ...cards.scope,
      sessionId: cards.sessionId,
      turnId: cards.turnId,
    }),
  ).toMatchObject([{ status: "rejected", declinedSaying: message }]);

  const plain = await waitingEmails({ count: 1, cards: false });
  const [there] = plain.ids as [string];
  expect(await decline(plain, there)).toEqual({ approvalId: there, decision: "reject", message });
});
