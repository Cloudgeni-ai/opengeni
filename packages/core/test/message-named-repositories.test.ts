import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { AccessGrant, RepositoryResourceRef } from "@opengeni/contracts";
import {
  bindAuthorizedGitHubInstallationRepositories,
  bootstrapWorkspace,
  createDb,
  createSession,
  requireSession,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { submitComposerDraftForRequest } from "../src/application/composer-submit";
import { getHumanComposerDraft, saveHumanComposerDraft } from "../src/application/session-commands";
import type { MessageNamedRepositoryResolver } from "../src/domain/message-named-repositories";
import { acceptSessionUserMessage } from "../src/domain/sessions/accept-message";
import { createSessionForRequest } from "../src/domain/sessions/create";

/*
 * Regression (production, December 2026): a person pasted
 * "… in http://github.com/codefreezefi/registration" into a chat whose
 * workspace GitHub App covers that repository. The chat never got it (only
 * the composer's picker attached repositories), so the agent cloned it
 * anonymously and its push failed. A repository a person's message names
 * that they can attach is attached with that message, as a pick would be.
 */

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let db: Database;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("core-message-named-repositories");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const INSTALLATION_ID = 811;

function appRepository(id: number, name: string): RepositoryResourceRef {
  const uri = `https://github.com/codefreezefi/${name}.git`;
  return {
    kind: "repository",
    uri,
    ref: "main",
    provider: "github",
    mountPath: `repos/github.com/codefreezefi/${name}`,
    githubInstallationId: INSTALLATION_ID,
    githubRepositoryId: id,
    optional: true,
  };
}

const covered = new Map([
  ["codefreezefi/registration", appRepository(501, "registration")],
  ["codefreezefi/codefreeze.fi", appRepository(502, "codefreeze.fi")],
]);

async function fixture(resolverOverride?: MessageNamedRepositoryResolver) {
  const suffix = crypto.randomUUID();
  const subjectId = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: `named-repos-${suffix}`,
    accountName: "Named repositories",
    workspaceExternalSource: "test",
    workspaceExternalId: `named-repos-${suffix}`,
    workspaceName: "Named repositories",
    subjectId,
  });
  // A person signed in to the app, as the web, desktop, mobile and Slack paths send.
  const grant = { ...access.workspaceGrants[0]!, principalKind: "human_session" } as AccessGrant;
  const workspaceId = grant.workspaceId!;
  const now = new Date();
  await bindAuthorizedGitHubInstallationRepositories(db, {
    accountId: grant.accountId,
    workspaceId,
    installationId: INSTALLATION_ID,
    githubAccountId: 8110,
    accountLogin: "codefreezefi",
    accountType: "Organization",
    linkedBySubjectId: subjectId,
    githubActorId: 8111,
    githubActorLogin: "owner",
    authorityKind: "organization_owner",
    authorityCheckedAt: now,
    authorityExpiresAt: new Date(now.getTime() + 5 * 60_000),
    authorityNonce: `named-repos-${crypto.randomUUID()}`,
    repositoryIds: [501, 502],
    eventRouteSecret: null,
  });
  const requests: Parameters<MessageNamedRepositoryResolver>[0][] = [];
  const resolver: MessageNamedRepositoryResolver =
    resolverOverride ??
    (async (request) => {
      requests.push(request);
      return request.references.flatMap((reference) => {
        const resource = covered.get(reference.key);
        return resource &&
          !request.attached.some(
            (attached) => attached.kind === "repository" && attached.uri === resource.uri,
          )
          ? [resource]
          : [];
      });
    });
  const deps = {
    settings: testSettings({ sandboxBackend: "none" }),
    db,
    bus: new MemoryEventBus(),
    workflowClient: { wakeSessionWorkflow: async () => undefined },
    objectStorage: null,
    messageRepositories: resolver,
  } as unknown as Parameters<typeof submitComposerDraftForRequest>[0];
  const newChat = async () =>
    (
      await createSession(db, {
        accountId: grant.accountId,
        workspaceId,
        initialMessage: "initial",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "low",
        latencyMode: "standard",
        sandboxBackend: "none",
      })
    ).id;
  const sendDraft = async (sessionId: string, text: string, sender: AccessGrant = grant) => {
    const context = {
      accountId: sender.accountId,
      workspaceId,
      sessionId,
      subjectId: sender.subjectId,
    };
    const current = await getHumanComposerDraft({ db }, context);
    const saved = await saveHumanComposerDraft({ db }, context, {
      expectedRevision: current.revision,
      text,
      annotations: [],
      resources: [],
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
    });
    const accepted = await submitComposerDraftForRequest(deps, sender, workspaceId, sessionId, {
      clientEventId: crypto.randomUUID(),
      expectedDraftRevision: saved.revision,
      delivery: "send",
      text: saved.text,
      annotations: saved.annotations,
      resources: saved.resources,
      model: saved.model,
      reasoningEffort: saved.reasoningEffort,
      latencyMode: saved.latencyMode,
    } as Parameters<typeof submitComposerDraftForRequest>[4]);
    return {
      accepted,
      draftAfter: await getHumanComposerDraft({ db }, context),
    };
  };
  const repositoryUris = async (sessionId: string) =>
    (await requireSession(db, workspaceId, sessionId)).resources.flatMap((resource) =>
      resource.kind === "repository" ? [resource.uri] : [],
    );
  return {
    grant,
    workspaceId,
    deps,
    requests,
    newChat,
    sendDraft,
    repositoryUris,
  };
}

describe("repositories a message names", () => {
  test("a sent draft naming a covered repository attaches it for that turn and clears the draft", async () => {
    if (!available) return;
    const { newChat, sendDraft, repositoryUris } = await fixture();
    const sessionId = await newChat();
    const { accepted, draftAfter } = await sendDraft(
      sessionId,
      "Fix the signup bug in http://github.com/codefreezefi/registration and open a PR",
    );
    expect(await repositoryUris(sessionId)).toEqual([
      "https://github.com/codefreezefi/registration.git",
    ]);
    const [row] = await shared!.admin<{ resources: unknown }[]>`
      select payload -> 'resources' as resources from session_events
      where id = ${accepted.accepted.id}
    `;
    expect(JSON.stringify(row?.resources)).toContain("codefreezefi/registration.git");
    // The person's draft is still the one that was sent, so it is cleared.
    expect(draftAfter.text).toBe("");
  });

  test("a follow-up naming several attaches each covered one once, and nothing else", async () => {
    if (!available) return;
    const { grant, workspaceId, deps, newChat, repositoryUris } = await fixture();
    const sessionId = await newChat();
    await acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
      text: "Compare codefreezefi/codefreeze.fi with https://github.com/codefreezefi/registration/pull/3 and other-org/elsewhere, and/or src/app",
      resources: [],
      clientEventId: crypto.randomUUID(),
    });
    expect((await repositoryUris(sessionId)).sort()).toEqual([
      "https://github.com/codefreezefi/codefreeze.fi.git",
      "https://github.com/codefreezefi/registration.git",
    ]);
    await acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
      text: "Again in codefreezefi/registration",
      resources: [],
      clientEventId: crypto.randomUUID(),
    });
    expect(await repositoryUris(sessionId)).toHaveLength(2);
  });

  test("naming a repository removed from the chat earlier does not attach it again", async () => {
    if (!available) return;
    const { grant, workspaceId, deps, newChat, repositoryUris } = await fixture();
    const sessionId = await newChat();
    const removed = [
      {
        id: crypto.randomUUID(),
        resource: covered.get("codefreezefi/registration")!,
        removedAt: new Date().toISOString(),
        sandboxCleanupPending: false,
      },
    ];
    await shared!.admin`
      update sessions set removed_repositories = ${shared!.admin.json(removed)}
      where id = ${sessionId}
    `;
    await acceptSessionUserMessage(deps, grant, workspaceId, sessionId, {
      text: "I removed codefreezefi/registration, leave it alone; work in codefreezefi/codefreeze.fi",
      resources: [],
      clientEventId: crypto.randomUUID(),
    });
    expect(await repositoryUris(sessionId)).toEqual([
      "https://github.com/codefreezefi/codefreeze.fi.git",
    ]);
  });

  test("only a person's own message attaches; a failing lookup still sends the message", async () => {
    if (!available) return;
    const agent = await fixture();
    const sessionId = await agent.newChat();
    const { messageNamedRepositoryResources } =
      await import("../src/domain/message-named-repositories");
    // An agent, a schedule or trigger (service), an API key, a grant of unknown
    // provenance, a host acting for someone through a service initiator, a
    // worker-delegated token for the person, and an outside agent connected
    // over the organization MCP server.
    const programs = [
      { ...agent.grant, principalKind: "agent_attempt" },
      { ...agent.grant, principalKind: "service" },
      { ...agent.grant, principalKind: "api_key" },
      { ...agent.grant, principalKind: "configured_key" },
      { ...agent.grant, principalKind: undefined },
      { ...agent.grant, serviceInitiator: { kind: "service", serviceId: "host" } },
      { ...agent.grant, metadata: { ...agent.grant.metadata, delegated: true } },
      {
        ...agent.grant,
        metadata: { ...agent.grant.metadata, outsideAgent: { appData: "viewer" } },
      },
    ] as unknown as AccessGrant[];
    for (const grant of programs) {
      await expect(
        messageNamedRepositoryResources(agent.deps, {
          grant,
          workspaceId: agent.workspaceId,
          text: "push to codefreezefi/registration",
          attached: [],
        }),
      ).resolves.toEqual([]);
    }
    expect(agent.requests).toHaveLength(0);

    const failing = await fixture(async () => {
      throw new Error("GitHub is down");
    });
    const failingSession = await failing.newChat();
    const sent = await acceptSessionUserMessage(
      failing.deps,
      failing.grant,
      failing.workspaceId,
      failingSession,
      {
        text: "push to codefreezefi/registration",
        resources: [],
        clientEventId: crypto.randomUUID(),
      },
    );
    expect(sent.turn.id).toBeTruthy();
    expect(await failing.repositoryUris(failingSession)).toEqual([]);
    void sessionId;
  });

  test("a new chat's first message attaches the repositories it names", async () => {
    if (!available) return;
    const { grant, workspaceId, deps, repositoryUris } = await fixture();
    const created = await createSessionForRequest(
      deps as unknown as Parameters<typeof createSessionForRequest>[0],
      grant,
      workspaceId,
      {
        initialMessage: "Make a PR in https://github.com/codefreezefi/registration.git",
        resources: [],
        model: "scripted-model",
        sandboxBackend: "none",
        idempotencyKey: crypto.randomUUID(),
      },
    );
    expect(await repositoryUris(created.id)).toEqual([
      "https://github.com/codefreezefi/registration.git",
    ]);
  });
});
