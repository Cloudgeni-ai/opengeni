import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { SkillFile } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import {
  applySkillLifecycle,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  grantSessionAdminAccess,
  listSkillRecords,
  ownPrivateSubject,
  recordTurnAppActionGrant,
  saveAgentLearningSettings,
  setOrganizationAgentAdminAccess,
  skillRevisionWasActive,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type DbClient,
} from "../src";

// An agent's change to an existing organization Skill: saved at once only for
// an owner or admin who sent the message and gave the chat full access, left
// waiting for their approval otherwise, and refused for everyone else.
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

setDefaultTimeout(120_000);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("agent-organization-skill-change");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1")
    throw new Error("PostgreSQL test database unavailable");
  if (shared) client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

const filesOf = (body: string): SkillFile[] => [
  { path: "SKILL.md", content: `---\nname: shared-skill\ndescription: Shared\n---\n${body}` },
];

async function organization() {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Skills') returning id`;
  const accountId = account!.id;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Shared') returning id`;
  const workspaceId = workspace!.id;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const people = {
    owner: `user:${crypto.randomUUID()}`,
    admin: `user:${crypto.randomUUID()}`,
    member: `user:${crypto.randomUUID()}`,
  };
  for (const [role, subjectId] of Object.entries(people)) {
    const [personal] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${accountId}, ${role}) returning id`;
    await admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
      values (${accountId}, ${subjectId}, ${role}, 'active', ${personal!.id})`;
    // Everyone manages the workspace: that alone never reaches the organization.
    await admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, role, permissions)
      values (${accountId}, ${workspaceId}, ${subjectId}, 'admin', '["workspace:admin"]'::jsonb)`;
  }
  const context = { accountId, workspaceId };
  const saved = await applySkillLifecycle(
    client!.db,
    {
      ...context,
      actor: { kind: "human", principalKind: "human_session", subjectId: people.owner },
    },
    {
      operation: "save",
      operationId: crypto.randomUUID(),
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      scope: "organization",
      stableKey: `shared-${crypto.randomUUID()}`,
      files: filesOf("first"),
      reason: "Create",
    },
  );
  expect(saved.outcome).toBe("applied");
  return { ...context, ...people, skillId: saved.skillId, revisionId: saved.revisionId };
}
type Org = Awaited<ReturnType<typeof organization>>;

/** The running attempt of a chat `sender` started and sent this turn's message to. */
async function chat(org: Org, sender: string, options: { fullAccess?: boolean } = {}) {
  const db = client!.db;
  const session = await createSession(db, {
    accountId: org.accountId,
    workspaceId: org.workspaceId,
    initialMessage: "change the Skill",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: sender },
  });
  if (options.fullAccess) {
    await setOrganizationAgentAdminAccess(db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: true,
    });
    await grantSessionAdminAccess(db, {
      organizationId: org.accountId,
      workspaceId: org.workspaceId,
      sessionId: session.id,
      actorSubjectId: sender,
      durationHours: 1,
    });
  }
  await withWorkspaceSubjectSessionActivityRls(db, org.workspaceId, sender, (scoped) =>
    scoped.transaction((tx) =>
      submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
        accountId: org.accountId,
        workspaceId: org.workspaceId,
        sessionId: session.id,
        subjectId: sender,
        actor: { type: "human", subjectId: sender },
        operationKey: `send-${crypto.randomUUID()}`,
        delivery: "send",
        text: "change the Skill",
        resources: [],
        reasoningEffortFallback: "low",
        source: "user",
        captureTurnAuthority: async (captureTx: Database, turnId: string) =>
          await recordTurnAppActionGrant(captureTx, {
            accountId: org.accountId,
            workspaceId: org.workspaceId,
            turnId,
            grant: { subjectId: sender, changes: "confirm", permissions: ["workspace:admin"] },
          }),
      }),
    ),
  );
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(db, org.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`turn not claimed: ${claim.action}`);
  return {
    kind: "agent" as const,
    sessionId: session.id,
    turnId: claim.turn.id,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
  };
}
type Agent = Awaited<ReturnType<typeof chat>>;

/** The same turn as one the platform started for that person, such as a schedule's. */
const unattended = async (agent: Agent, source: string) =>
  await shared!.admin`update session_turns set source=${source} where id=${agent.turnId}`;

const change = (org: Org, extra: Record<string, unknown> = {}) => ({
  operation: "save",
  operationId: crypto.randomUUID(),
  skillId: org.skillId,
  expectedRevisionId: org.revisionId,
  expectedScopeVersion: 1,
  stableKey: "ignored",
  files: filesOf("second"),
  reason: "Improve it",
  ...extra,
});

const save = (org: Org, agent: Agent, extra?: Record<string, unknown>) =>
  applySkillLifecycle(client!.db, { ...scope(org), actor: agent }, change(org, extra));

const scope = (org: Org) => ({ accountId: org.accountId, workspaceId: org.workspaceId });

async function active(org: Org) {
  const [record] = await listSkillRecords(client!.db, scope(org), { skillId: org.skillId });
  return record!;
}

const NOT_ALLOWED = "Organization Skill changes require organization administration";

test("an owner or admin who sent the message with full access changes it at once", async () => {
  if (!client) return;
  for (const role of ["owner", "admin"] as const) {
    const org = await organization();
    const agent = await chat(org, org[role], { fullAccess: true });
    const request = change(org);
    const context = { ...scope(org), actor: agent };
    const receipt = await applySkillLifecycle(client.db, context, request);
    expect(receipt.outcome).toBe("applied");
    const record = await active(org);
    expect(record.scope).toBe("organization");
    expect(record.activeRevisionId).toBe(receipt.revisionId);
    expect(record.files).toEqual(filesOf("second"));
    // Losing full access afterwards doesn't change what a retry answers.
    await setOrganizationAgentAdminAccess(client.db, {
      organizationId: org.accountId,
      actorSubjectId: org.owner,
      sessionAdminAccessAllowed: false,
    });
    expect(await applySkillLifecycle(client.db, context, request)).toEqual({
      ...receipt,
      replayed: true,
    });
  }
});

test("without full access it waits, and the person's approval puts it in use", async () => {
  if (!client) return;
  const org = await organization();
  const agent = await chat(org, org.owner);
  const receipt = await save(org, agent);
  expect(receipt).toMatchObject({ outcome: "pending", pendingReason: "approval" });
  let record = await active(org);
  expect(record.activeRevisionId).toBe(org.revisionId);
  expect(record.files).toEqual(filesOf("first"));
  // Listed for the chat it came from, and for Knowledge > Review.
  const [listed] = await listSkillRecords(client.db, scope(org), { sessionId: agent.sessionId });
  expect(listed?.pendingRevisionIds).toEqual([receipt.revisionId]);
  expect(record.pendingRevisionIds).toEqual([receipt.revisionId]);
  const used = (revisionId: string) =>
    skillRevisionWasActive(client!.db, scope(org), org.skillId, revisionId);
  expect([await used(org.revisionId), await used(receipt.revisionId)]).toEqual([true, false]);

  const review = {
    skillId: org.skillId,
    revisionId: receipt.revisionId,
    expectedRevisionId: org.revisionId,
    expectedScopeVersion: 1,
    reason: "Review",
  };
  // The agent can't settle its own suggestion, not even with full access.
  for (const operation of ["approve", "reject", "restore"])
    await expect(
      applySkillLifecycle(
        client.db,
        { ...scope(org), actor: agent },
        { ...review, operation, operationId: crypto.randomUUID() },
      ),
    ).rejects.toThrow();
  record = await active(org);
  expect(record.activeRevisionId).toBe(org.revisionId);

  const approved = await applySkillLifecycle(
    client.db,
    {
      ...scope(org),
      actor: { kind: "human", principalKind: "human_session", subjectId: org.owner },
    },
    { ...review, operation: "approve", operationId: crypto.randomUUID() },
  );
  expect(approved.outcome).toBe("applied");
  record = await active(org);
  expect(record.activeRevisionId).toBe(receipt.revisionId);
  expect(record.pendingRevisionIds).toEqual([]);
});

test("a schedule, a goal or another agent's message waits, also with full access", async () => {
  if (!client) return;
  for (const source of ["scheduled_task", "goal", "system"]) {
    const org = await organization();
    const agent = await chat(org, org.owner, { fullAccess: true });
    await unattended(agent, source);
    expect((await save(org, agent)).outcome).toBe("pending");
    expect((await active(org)).activeRevisionId).toBe(org.revisionId);
  }
});

test("nobody without organization administration gets it saved, with or without full access", async () => {
  if (!client) return;
  const org = await organization();
  for (const fullAccess of [false, true])
    await expect(save(org, await chat(org, org.member, { fullAccess }))).rejects.toThrow(
      NOT_ALLOWED,
    );
  // An administrator who lost the role mid-turn is refused too.
  const agent = await chat(org, org.admin, { fullAccess: true });
  await shared!.admin`update organization_memberships set role='member'
    where account_id=${org.accountId} and subject_id=${org.admin}`;
  await expect(save(org, agent)).rejects.toThrow(NOT_ALLOWED);
  // Neither does a turn that works for nobody.
  const nobody = await chat(org, org.owner);
  await shared!.admin.begin(async (tx) => {
    // The person behind a turn can't change; skip that trigger for the fixture.
    await tx`set local session_replication_role = replica`;
    await tx`update session_turns set initiating_human_subject_id=null,
      initiator_kind='service', initiator_subject_id='service:test' where id=${nobody.turnId}`;
  });
  await expect(save(org, nobody)).rejects.toThrow();
  const record = await active(org);
  expect(record.activeRevisionId).toBe(org.revisionId);
  expect(record.pendingRevisionIds).toEqual([]);
});

test("only an edit reaches it: creating, moving and removing stay refused", async () => {
  if (!client) return;
  const org = await organization();
  const agent = await chat(org, org.owner, { fullAccess: true });
  await expect(
    save(org, agent, {
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      scope: "organization",
    }),
  ).rejects.toThrow("Skill scope is not available to this chat");
  for (const destination of ["workspace", "user", "organization"])
    await expect(save(org, agent, { scope: destination })).rejects.toThrow();
  await expect(
    applySkillLifecycle(
      client.db,
      { ...scope(org), actor: agent },
      {
        operation: "remove",
        operationId: crypto.randomUUID(),
        skillId: org.skillId,
        expectedRevisionId: org.revisionId,
        expectedScopeVersion: 1,
        reason: "Remove",
      },
    ),
  ).rejects.toThrow("Skill outside accepted learning scope");
  expect((await active(org)).activeRevisionId).toBe(org.revisionId);
});

test("Agent learning still decides: Off refuses, Review first always waits", async () => {
  if (!client) return;
  for (const skills of ["off", "review_first"] as const) {
    const org = await organization();
    await saveAgentLearningSettings(
      client.db,
      {
        ...scope(org),
        actor: {
          kind: "human",
          principalKind: "human_session",
          subjectId: org.owner,
          writeScopes: ["workspace"],
          settingsScopes: ["workspace"],
          review: true,
        },
      },
      {
        scope: "workspace",
        operationId: crypto.randomUUID(),
        expectedVersion: 0,
        settings: { knowledge: "automatic", instructions: "review_first", skills },
      },
    );
    const agent = await chat(org, org.owner, { fullAccess: true });
    if (skills === "off") await expect(save(org, agent)).rejects.toThrow("Learning is Off");
    else expect((await save(org, agent)).outcome).toBe("pending");
    expect((await active(org)).activeRevisionId).toBe(org.revisionId);
  }
});

test("another person's own Skill stays closed to an owner's agent", async () => {
  if (!client) return;
  const org = await organization();
  const own = await applySkillLifecycle(
    client.db,
    {
      ...scope(org),
      actor: { kind: "human", principalKind: "human_session", subjectId: org.member },
    },
    change(org, {
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      scope: "user",
      stableKey: `own-${crypto.randomUUID()}`,
    }),
  );
  const agent = await chat(org, org.owner, { fullAccess: true });
  await expect(
    save(org, agent, { skillId: own.skillId, expectedRevisionId: own.revisionId }),
  ).rejects.toThrow();
  const [record] = await listSkillRecords(
    client.db,
    { ...scope(org), subjectId: ownPrivateSubject(org.member) },
    { skillId: own.skillId },
  );
  expect(record?.activeRevisionId).toBe(own.revisionId);
});
