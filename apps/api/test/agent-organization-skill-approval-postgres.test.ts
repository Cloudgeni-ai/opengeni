import { afterAll, beforeAll, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps, GitHubSkillSourceClient } from "@opengeni/core";
import { loadSkillLibrarySkill, listSkillLibraryEntries } from "@opengeni/runtime/skill-library";
import { Hono } from "hono";
import { createHash, randomUUID } from "node:crypto";
import {
  applySkillLifecycle,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  createSession,
  initializeSessionStartAtomically,
  installPortableSkill,
  listStackSkillChanges,
  saveAgentLearningSettings,
  SkillLifecycleRefusedError,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { stampActionAuditProvenance } from "../src/http/disconnect-audit-actor";
import { stampPersonPresent, type PersonPresence } from "../src/http/person-present";
import { skillInstallRefusal } from "../src/routes/skill-install-authority";
import { registerSkillRoutes } from "../src/routes/skills";

/* An agent's change to an organization Skill waits for a person who manages
   organization Skills. Only that person's own request approves it: an agent
   acting as them through app actions can't, not even with full access. */

const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("agent-organization-skill-approval");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "organization-skill-approval-auth-secret-32-bytes",
      publicBaseUrl: origin,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

const skillFiles = (body: string) => [
  { path: "SKILL.md", content: `---\nname: shared\ndescription: Shared\n---\n${body}` },
];

/** A signed-in organization owner. */
async function owner() {
  const email = `skill-approval-${randomUUID()}@example.test`;
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name: "Ada Admin", email, password: "password1234" });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signin = await post("/v1/auth/sign-in/email", { email, password: "password1234" });
  const cookie = signin.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<{ id: string }[]>`
    select id from auth_users where email = ${email}`;
  const subjectId = `user:${user!.id}`;
  await createManagedOrganization(client.db, {
    subjectId,
    subjectLabel: email,
    name: "Skills Org",
    operationId: randomUUID(),
  });
  const me = (await (await app.request("/v1/access/me", { headers: { cookie } })).json()) as {
    workspaceGrants: Array<{ workspaceId: string }>;
  };
  const workspaceId = me.workspaceGrants[0]!.workspaceId;
  const [workspace] = await shared.admin<{ account_id: string }[]>`
    select account_id from workspaces where id = ${workspaceId}`;
  const accountId = workspace!.account_id;
  // "absent": an agent acting as this person in a turn they didn't send.
  const send = (
    path: string,
    input: unknown,
    agent?: PersonPresence | "absent",
    { method = "POST", area = "skills/content" } = {},
  ) => {
    const body = JSON.stringify(input);
    const request = new Request(`${origin}/v1/workspaces/${workspaceId}/${area}${path}`, {
      method,
      headers: {
        cookie,
        origin,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
        // As the runner sends it: without a length the app rebuilds the request.
        "content-length": String(Buffer.byteLength(body)),
      },
      body,
    });
    // What the app-action runner records for an agent acting as this person.
    if (agent)
      stampActionAuditProvenance(request, { source: "agent", principalKind: "agent_attempt" });
    if (agent && agent !== "absent") stampPersonPresent(request, agent);
    return app.request(request);
  };
  return { accountId, workspaceId, subjectId, send };
}

/** A chat of this person. */
const chatOf = async ({ accountId, workspaceId, subjectId }: Awaited<ReturnType<typeof owner>>) =>
  await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Improve the Skill",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
  });

/** The change an agent working for `person` leaves waiting. */
async function agentChange(
  person: Awaited<ReturnType<typeof owner>>,
  skillId: string,
  expectedRevisionId: string,
) {
  const { accountId, workspaceId } = person;
  const session = await chatOf(person);
  await initializeSessionStartAtomically(client.db, {
    accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: randomUUID(),
    attemptId,
    dispatchId: randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("Test attempt was not claimed");
  const receipt = await applySkillLifecycle(
    client.db,
    {
      accountId,
      workspaceId,
      actor: {
        kind: "agent",
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      },
    },
    {
      operation: "save",
      operationId: randomUUID(),
      skillId,
      expectedRevisionId,
      expectedScopeVersion: 1,
      stableKey: "ignored",
      files: skillFiles(`agent ${attemptId}`),
      reason: "Improve it",
    },
  );
  expect(receipt.outcome).toBe("pending");
  return receipt.revisionId;
}

test("only the person approves an agent's change to an organization Skill", async () => {
  const person = await owner();
  const skillId = randomUUID();
  const created = await person.send("/save", {
    operationId: randomUUID(),
    skillId,
    expectedRevisionId: null,
    expectedScopeVersion: 1,
    scope: "organization",
    stableKey: `shared-${skillId}`,
    files: skillFiles("first"),
    reason: "Create",
  });
  expect(created.status, await created.clone().text()).toBe(200);
  const first = ((await created.json()) as { revisionId: string }).revisionId;
  const decision = (revisionId: string, expectedRevisionId: string) => ({
    operationId: randomUUID(),
    revisionId,
    expectedRevisionId,
    expectedScopeVersion: 1,
    reason: "Review",
  });

  const proposed = await agentChange(person, skillId, first);
  for (const operation of ["approve", "restore"]) {
    const refused = await person.send(
      `/${skillId}/${operation}`,
      decision(proposed, first),
      "confirmed",
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("An agent can't approve a Skill change");
  }
  const approved = await person.send(`/${skillId}/approve`, decision(proposed, first));
  expect(approved.status, await approved.clone().text()).toBe(200);
  expect(await approved.json()).toMatchObject({ outcome: "applied" });

  // Bringing back a version that was in use is no approval, but it changes the
  // Skill for everyone at once, so the person has to be there.
  const unattended = await person.send(`/${skillId}/restore`, decision(first, proposed), "absent");
  expect(unattended.status).toBe(403);
  const restored = await person.send(
    `/${skillId}/restore`,
    decision(first, proposed),
    "full_access",
  );
  expect(restored.status, await restored.clone().text()).toBe(200);
  const current = ((await restored.json()) as { revisionId: string }).revisionId;

  // Without organization administration nobody approves it, on screen either.
  const waiting = await agentChange(person, skillId, current);
  await shared.admin`update organization_memberships set role = 'member'
    where account_id = ${person.accountId} and subject_id = ${person.subjectId}`;
  for (const operation of ["approve", "reject"])
    expect((await person.send(`/${skillId}/${operation}`, decision(waiting, current))).status).toBe(
      403,
    );
}, 120_000);

type Person = Awaited<ReturnType<typeof owner>>;

const newSkill = (skillId: string, scope: string, body = "first") => ({
  operationId: randomUUID(),
  skillId,
  expectedRevisionId: null as string | null,
  expectedScopeVersion: 1,
  scope,
  stableKey: `shared-${skillId}`,
  files: skillFiles(body),
  reason: "Save",
});

async function receiptOf(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { outcome: string; revisionId: string };
}

const activeRevision = async (skillId: string) =>
  (
    await shared.admin<{ active_revision_id: string | null }[]>`
      select active_revision_id from preference_registry_preferences where id = ${skillId}`
  )[0]?.active_revision_id ?? null;

const setSkillsMode = (person: Person, skills: "off" | "review_first") =>
  saveAgentLearningSettings(
    client.db,
    {
      accountId: person.accountId,
      workspaceId: person.workspaceId,
      actor: {
        kind: "human",
        principalKind: "human_session",
        subjectId: person.subjectId,
        writeScopes: ["workspace"],
        settingsScopes: ["workspace"],
        review: true,
      },
    },
    {
      scope: "workspace",
      operationId: randomUUID(),
      expectedVersion: 0,
      settings: { knowledge: "automatic", instructions: "review_first", skills },
    },
  );

test("saveWorkspaceSkill by an agent changes an organization Skill at once only with the person there", async () => {
  const person = await owner();
  const skillId = randomUUID();
  const first = (await receiptOf(await person.send("/save", newSkill(skillId, "organization"))))
    .revisionId;

  // The same files as its own waiting change don't put that change in use.
  const waiting = await agentChange(person, skillId, first);
  const [stored] = await shared.admin<{ skill_files: unknown }[]>`
    select skill_files from preference_registry_revisions where id = ${waiting}`;
  const edit = (body: string, expectedRevisionId: string) => ({
    ...newSkill(skillId, "organization", body),
    expectedRevisionId,
  });
  const same = await receiptOf(
    await person.send("/save", { ...edit("", first), files: stored!.skill_files }, "absent"),
  );
  expect(same.outcome).toBe("pending");
  expect(await activeRevision(skillId)).toBe(first);

  // The person approves it like any other waiting change.
  const approved = await person.send(`/${skillId}/approve`, {
    operationId: randomUUID(),
    revisionId: same.revisionId,
    expectedRevisionId: first,
    expectedScopeVersion: 1,
    reason: "Review",
  });
  expect((await receiptOf(approved)).outcome).toBe("applied");

  let current = same.revisionId;
  for (const presence of ["full_access", "confirmed"] as const) {
    const saved = await receiptOf(await person.send("/save", edit(presence, current), presence));
    expect(saved.outcome).toBe("applied");
    current = saved.revisionId;
  }
  // The person's own save is as before.
  const own = await receiptOf(await person.send("/save", edit("by hand", current)));
  expect(own.outcome).toBe("applied");
  expect(await activeRevision(skillId)).toBe(own.revisionId);
}, 120_000);

test("an agent makes a new organization Skill only with the person there", async () => {
  const person = await owner();
  const refusedId = randomUUID();
  const refused = await person.send("/save", newSkill(refusedId, "organization"), "absent");
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain("Make the Skill in the workspace instead.");
  expect(await activeRevision(refusedId)).toBeNull();
  for (const presence of ["full_access", "confirmed"] as const)
    expect(
      (
        await receiptOf(
          await person.send("/save", newSkill(randomUUID(), "organization"), presence),
        )
      ).outcome,
    ).toBe("applied");
  // A workspace Skill needs nobody there, as before.
  expect(
    (await receiptOf(await person.send("/save", newSkill(randomUUID(), "workspace"), "absent")))
      .outcome,
  ).toBe("applied");
}, 120_000);

test("an agent moves, turns off or narrows an organization Skill only with the person there", async () => {
  const person = await owner();
  const skillId = randomUUID();
  const workspaceSkillId = randomUUID();
  const revision = (await receiptOf(await person.send("/save", newSkill(skillId, "organization"))))
    .revisionId;
  await receiptOf(await person.send("/save", newSkill(workspaceSkillId, "workspace")));
  const registry = { area: "preferences" };
  const calls = [
    [
      `/${skillId}/reach`,
      { allowedWorkspaceIds: [], allowPersonalWorkspaces: false },
      { method: "PUT" },
    ],
    [
      `/${skillId}/scope`,
      { scope: "workspace", expectedScopeVersion: 1, reason: "Move" },
      registry,
    ],
    [
      `/${workspaceSkillId}/scope`,
      { scope: "organization", expectedScopeVersion: 1, reason: "Move" },
      registry,
    ],
    [
      `/${skillId}/deactivate`,
      { expectedCurrentRevisionId: revision, expectedScopeVersion: 1, reason: "Off" },
      registry,
    ],
  ] as const;
  for (const [path, body, options] of calls) {
    const refused = await person.send(path, body, "absent", options);
    expect(refused.status, path).toBe(403);
    expect(await refused.text()).toContain("only when the person sent this message");
  }
  expect(await activeRevision(skillId)).toBe(revision);
  for (const index of [0, 2, 3]) {
    const [path, body, options] = calls[index]!;
    const done = await person.send(path, body, "full_access", options);
    expect(done.status, await done.clone().text()).toBe(200);
  }
}, 120_000);

test("Agent learning decides over full access, and a confirmed change over Agent learning", async () => {
  for (const mode of ["review_first", "off"] as const) {
    const person = await owner();
    const skillId = randomUUID();
    const first = (await receiptOf(await person.send("/save", newSkill(skillId, "organization"))))
      .revisionId;
    await setSkillsMode(person, mode);
    const edit = { ...newSkill(skillId, "organization", "next"), expectedRevisionId: first };
    for (const presence of ["absent", "full_access"] as const) {
      const response = await person.send(
        "/save",
        { ...edit, operationId: randomUUID(), files: skillFiles(presence) },
        presence,
      );
      if (mode === "off") expect(response.status).toBe(403);
      else expect((await receiptOf(response)).outcome).toBe("pending");
      expect(await activeRevision(skillId)).toBe(first);
    }
    expect((await receiptOf(await person.send("/save", edit, "confirmed"))).outcome).toBe(
      "applied",
    );
  }
}, 120_000);

/* Installing a version of a Skill that belongs to the organization. */

const delegationSecret = "organization-skill-install-delegation-secret";
const digest = (content: string) => createHash("sha256").update(content).digest("hex");
const sourceUrl = "https://github.com/acme/skills/tree/main/release-operator";

/** The Skill routes with a public source whose version the test decides. */
function installer(person: Person) {
  let version = 0;
  /** The chat an agent acts from. */
  let sessionId: string | undefined;
  const markdown = () =>
    `---\nname: release-operator\ndescription: Releases\n---\nversion ${version}`;
  const github: GitHubSkillSourceClient = {
    resolveCommit: async () => version.toString(16).padStart(40, "a"),
    listTree: async () => [
      {
        path: "release-operator/SKILL.md",
        type: "blob",
        mode: "100644",
        sha: "b".repeat(40),
        size: Buffer.byteLength(markdown()),
      },
    ],
    readBlob: async () => new TextEncoder().encode(markdown()),
  };
  const routes = new Hono();
  registerSkillRoutes(
    routes,
    {
      db: client.db,
      settings: testSettings({ productAccessMode: "managed", delegationSecret }),
    } as ApiRouteDeps,
    { github },
  );
  const call = async (path: string, body?: unknown, agent?: PersonPresence | "absent") => {
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId: person.accountId,
      workspaceId: person.workspaceId,
      subjectId: person.subjectId,
      permissions: ["workspace:read", "documents:manage"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    const request = new Request(`${origin}/v1/workspaces/${person.workspaceId}/skills${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (agent)
      stampActionAuditProvenance(request, {
        source: "agent",
        principalKind: "agent_attempt",
        ...(sessionId ? { sessionId } : {}),
      });
    if (agent && agent !== "absent") stampPersonPresent(request, agent);
    return await routes.request(request);
  };
  const installed = async (capabilityId: string) =>
    (
      (await (await call("")).json()) as {
        skills: Array<{
          capabilityId: string;
          installationVersion: number;
          belongsToOrganization?: boolean;
        }>;
      }
    ).skills.find((skill) => skill.capabilityId === capabilityId);
  /** What the person sees before pressing Install or Update. */
  const preview = async () => (await (await call("/preview", { url: sourceUrl })).json()) as any;
  const install = async (agent?: PersonPresence | "absent") => {
    const seen = await preview();
    return await call(
      "/install",
      {
        url: sourceUrl,
        expectedSourceCommit: seen.sourceCommit,
        expectedContentSha256: seen.contentSha256,
        ...(seen.installed ? { expectedInstallationVersion: seen.installationVersion } : {}),
      },
      agent,
    );
  };
  const library = listSkillLibraryEntries()[0]!;
  const libraryId = `skill:${library.id}`;
  /** An earlier version of a library Skill, as an older release installed it. */
  const installOldLibrary = async () => {
    const content = `---\nname: ${library.name}\ndescription: Old\n---\nold`;
    const { skillReceipt } = await installPortableSkill(client.db, {
      skillActor: {
        kind: "human",
        principalKind: "human_session",
        subjectId: person.subjectId,
      },
      accountId: person.accountId,
      workspaceId: person.workspaceId,
      subjectId: person.subjectId,
      capabilityId: libraryId,
      pluginKey: `skill/library/${library.id}`,
      source: "library",
      version: "0.0.0-old",
      sourceUrl: library.sourceUrl,
      repositoryUrl: library.sourceUrl,
      sourceCommit: "e".repeat(40),
      sourcePath: library.relativePath,
      name: library.name,
      description: "Old",
      contentSha256: digest(content),
      totalBytes: Buffer.byteLength(content),
      files: [
        {
          path: "SKILL.md",
          content,
          byteSize: Buffer.byteLength(content),
          contentSha256: digest(content),
        },
      ],
    });
    return skillReceipt;
  };
  const installLibrary = async (agent?: PersonPresence | "absent") =>
    await call(
      `/library/${encodeURIComponent(library.id)}/install`,
      {
        expectedVersion: loadSkillLibrarySkill(library.id).entry.version,
        expectedContentSha256: library.contentSha256,
        expectedInstallationVersion: (await installed(libraryId))!.installationVersion,
      },
      agent,
    );
  return {
    call,
    install,
    installed,
    installLibrary,
    installOldLibrary,
    libraryId,
    preview,
    release: () => (version += 1),
    from: (chat: string) => (sessionId = chat),
  };
}

const moveToOrganization = async (person: Person, skillId: string) => {
  const moved = await person.send(
    `/${skillId}/scope`,
    { scope: "organization", expectedScopeVersion: 1, reason: "Share" },
    undefined,
    { area: "preferences" },
  );
  expect(moved.status, await moved.clone().text()).toBe(200);
};

const setRole = (person: Person, role: "owner" | "member") =>
  shared.admin`update organization_memberships set role = ${role}
    where account_id = ${person.accountId} and subject_id = ${person.subjectId}`;

async function installReceipt(response: Response) {
  expect([200, 201], await response.clone().text()).toContain(response.status);
  return ((await response.json()) as { skillReceipt: Record<string, string> }).skillReceipt;
}

const approveInstall = async (
  person: Person,
  receipt: Record<string, string>,
  expectedRevisionId: string,
) =>
  await receiptOf(
    await person.send(`/${receipt.skillId}/approve`, {
      operationId: randomUUID(),
      revisionId: receipt.revisionId,
      expectedRevisionId,
      expectedScopeVersion: 2,
      reason: "Review",
    }),
  );

const NOT_AN_ADMIN =
  "This Skill belongs to the whole organization. Only an owner or admin of the organization can install another version.";

test("installing a version of an organization Skill needs an owner or admin: library", async () => {
  const person = await owner();
  const skills = installer(person);
  const old = await skills.installOldLibrary();
  await moveToOrganization(person, old.skillId);
  expect(await skills.installed(skills.libraryId)).toMatchObject({ belongsToOrganization: true });

  await setRole(person, "member");
  const refused = await skills.installLibrary();
  expect(refused.status).toBe(403);
  expect(await refused.text()).toContain(NOT_AN_ADMIN);
  expect(await activeRevision(old.skillId)).toBe(old.revisionId);
  await setRole(person, "owner");

  // An agent acting as them while they aren't there leaves it waiting.
  const waiting = await installReceipt(await skills.installLibrary("absent"));
  expect(waiting.outcome).toBe("pending");
  expect(await activeRevision(old.skillId)).toBe(old.revisionId);
  // While it waits, and once it is declined, the version in use is the installed
  // one, so the catalog still offers the update.
  const stillOld = async () =>
    expect(await skills.installed(skills.libraryId)).toMatchObject({
      version: "0.0.0-old",
      sourceCommit: "e".repeat(40),
      belongsToOrganization: true,
    });
  await stillOld();
  const declined = await person.send(`/${waiting.skillId}/reject`, {
    operationId: randomUUID(),
    revisionId: waiting.revisionId,
    expectedRevisionId: old.revisionId,
    expectedScopeVersion: 2,
    reason: "Review",
  });
  expect(declined.status, await declined.clone().text()).toBe(200);
  await stillOld();

  // The owner can still install that version there.
  const applied = await installReceipt(await skills.installLibrary());
  expect(applied.outcome).toBe("applied");
  expect(await activeRevision(old.skillId)).toBe(applied.revisionId!);
  const { entry } = loadSkillLibrarySkill(skills.libraryId.slice("skill:".length));
  expect(await skills.installed(skills.libraryId)).toMatchObject({
    version: entry.version,
    sourceCommit: entry.sourceCommit,
    contentSha256: entry.contentSha256,
  });
}, 120_000);

test("installing a version of an organization Skill needs an owner or admin: public source", async () => {
  const person = await owner();
  const skills = installer(person);
  const first = await installReceipt(await skills.install());
  expect(await skills.preview()).not.toHaveProperty("belongsToOrganization");
  await moveToOrganization(person, first.skillId!);
  expect(await skills.preview()).toMatchObject({ installed: true, belongsToOrganization: true });

  await setRole(person, "member");
  // The version it already has changes nothing, whoever asks.
  expect((await installReceipt(await skills.install())).outcome).toBe("preserved");
  skills.release();
  for (const agent of [undefined, "absent", "full_access", "confirmed"] as const) {
    const refused = await skills.install(agent);
    expect(refused.status, String(agent)).toBe(403);
    expect(await refused.text()).toContain(NOT_AN_ADMIN);
  }
  expect(await activeRevision(first.skillId!)).toBe(first.revisionId!);
  await setRole(person, "owner");

  // What waits stands in their decision stack, for the chat whose agent asked.
  const chat = await chatOf(person);
  skills.from(chat.id);
  const stack = async () =>
    (await listStackSkillChanges(client.db, person, new Set([person.workspaceId]))).map((each) => [
      each.sessionId,
      each.skill.revisionId,
    ]);
  const waiting = await installReceipt(await skills.install("absent"));
  expect(waiting.outcome).toBe("pending");
  expect(await activeRevision(first.skillId!)).toBe(first.revisionId!);
  expect(await stack()).toEqual([[chat.id, waiting.revisionId!]]);
  expect((await approveInstall(person, waiting, first.revisionId!)).outcome).toBe("applied");

  expect(await stack()).toEqual([]);

  for (const agent of ["full_access", "confirmed", undefined] as const) {
    skills.release();
    const applied = await installReceipt(await skills.install(agent));
    expect(applied.outcome, String(agent)).toBe("applied");
    expect(await activeRevision(first.skillId!)).toBe(applied.revisionId!);
  }
}, 120_000);

test("a workspace Skill's installs need no organization role and no approval", async () => {
  const person = await owner();
  const skills = installer(person);
  await setRole(person, "member");
  for (const agent of [undefined, "absent"] as const) {
    const receipt = await installReceipt(await skills.install(agent));
    expect(receipt.outcome).toBe("applied");
    expect(await activeRevision(receipt.skillId!)).toBe(receipt.revisionId!);
    skills.release();
  }
}, 120_000);

test("an install refused while Agent learning is off says so for any Skill", () => {
  const message = "Learning is Off; durable Skill changes are refused";
  const off = new SkillLifecycleRefusedError("42501", message, { cause: null });
  expect(skillInstallRefusal(off)?.message).toBe(
    "Agent learning is off for Skills here, so this version wasn't installed. A person can install it in the app.",
  );
});

test("an agent's install of an organization Skill follows Agent learning, unless confirmed", async () => {
  for (const mode of ["review_first", "off"] as const) {
    const person = await owner();
    const skills = installer(person);
    const first = await installReceipt(await skills.install());
    await moveToOrganization(person, first.skillId!);
    await setSkillsMode(person, mode);
    skills.release();
    const followed = await skills.install("full_access");
    if (mode === "off") {
      expect(followed.status).toBe(403);
      expect(await followed.text()).toContain("Agent learning is off for Skills here");
    } else expect((await installReceipt(followed)).outcome).toBe("pending");
    expect(await activeRevision(first.skillId!)).toBe(first.revisionId!);
    skills.release();
    expect((await installReceipt(await skills.install("confirmed"))).outcome).toBe("applied");
  }
}, 120_000);
