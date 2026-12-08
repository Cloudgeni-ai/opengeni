import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import type { RunCredentialsResolution, Session, SessionTurn, ToolRef } from "@opengeni/contracts";
import { expandMcpAccountRoutes, freezeConnectionAccounts } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  createSession,
  deleteWorkspaceCredentialProvider,
  encryptEnvironmentValue,
  submitHumanPromptInTransaction,
  upsertWorkspaceCredentialProvider,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import {
  hostSupportRemoteMcpRoutes,
  prepareAgentTools,
  RunMcpCredentials,
} from "@opengeni/runtime";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { verifyCredentialProviderRequest } from "../../../packages/sdk/src/workspace-integrations";
import { bindRunCredentialResolver } from "../src/activities/run-credentials";
import {
  GIT_CREDENTIALS_FILE,
  GIT_CREDENTIALS_FILE_ENV,
} from "../src/activities/workspace-credential-provider";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient;
const settings = testSettings({ environmentsEncryptionKey: randomBytes(32).toString("base64") });
const secret = `ogcp_${randomBytes(32).toString("base64url")}`;
let scope: { accountId: string; workspaceId: string };
let session: Session;
let receiver: ReturnType<typeof Bun.serve>;
let reply: () => Response = () => new Response(null, { status: 500 });
const requests: unknown[] = [];

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-credential-provider");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Credential provider",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Credential provider",
    subjectId: "user:owner",
  });
  const grant = access.workspaceGrants[0]!;
  scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  session = (await createSession(client.db, {
    ...scope,
    initialMessage: "hello",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "docker",
  })) as unknown as Session;
  receiver = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = await request.text();
      try {
        requests.push(
          await verifyCredentialProviderRequest({ body, headers: request.headers, secret }),
        );
      } catch {
        return new Response("bad signature", { status: 401 });
      }
      return reply();
    },
  });
  await upsertWorkspaceCredentialProvider(client.db, {
    ...scope,
    url: `http://127.0.0.1:${receiver.port}/credentials`,
    secretEncrypted: encryptEnvironmentValue(environmentsEncryptionKeyBytes(settings)!, secret),
    enabled: true,
    timeoutMs: 2000,
    createdBySubjectId: null,
  });
}, 180_000);

afterAll(async () => {
  receiver?.stop(true);
  await client?.close();
  await shared?.release();
}, 60_000);

function turn(): SessionTurn {
  return {
    id: crypto.randomUUID(),
    executionGeneration: 1,
    initiator: { kind: "subject", subjectId: "user:owner" },
    initiatorContext: {},
    sandboxOs: "linux",
  } as unknown as SessionTurn;
}

async function bind(options: { hostPort?: RunCredentialsResolution } = {}) {
  return await bindRunCredentialResolver({
    effectiveTools: [],
    db: client.db,
    settings,
    initiatingHumanSubjectId: "user:owner",
    connectionCredentials: options.hostPort
      ? { runCredentials: async () => options.hostPort! }
      : null,
    ...scope,
    session,
    turn: { ...turn(), initiatingHumanSubjectId: "user:owner" },
    attemptId: crypto.randomUUID(),
    effectiveSandboxBackend: "docker",
  });
}

describe("workspace credential provider", () => {
  test("signs the request and turns git sugar into a working credential helper", async () => {
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    reply = () =>
      Response.json({
        status: "ok",
        environment: { CLOUD_TOKEN: "cloud-secret" },
        git: [{ host: "github.com", password: "gh-token/with+symbols" }],
        expiresAt,
      });
    const resolver = await bind();
    const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(requests.at(-1)).toMatchObject({
      type: "credentials.request",
      lane: "workspace",
      mcpServers: [],
      purpose: "provision",
      workspaceId: scope.workspaceId,
      sessionId: session.id,
      initiatingHumanSubjectId: "user:owner",
      initiatorContext: {
        kind: "human",
        initiator: { kind: "subject", subjectId: "user:owner" },
        context: {},
      },
      sandboxBackend: "docker",
    });
    expect(material!.environment).toMatchObject({
      CLOUD_TOKEN: "cloud-secret",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
    });
    expect(material!.fileEnvironment).toEqual({ [GIT_CREDENTIALS_FILE_ENV]: GIT_CREDENTIALS_FILE });
    expect(material!.expiresAt?.toISOString()).toBe(expiresAt);

    // Exercise the exact helper with real git against the materialized file.
    const root = await mkdtemp(join(tmpdir(), "og-git-helper-"));
    try {
      const file = material!.files.find((entry) => entry.path === GIT_CREDENTIALS_FILE)!;
      await mkdir(join(root, "git"), { recursive: true });
      await writeFile(join(root, GIT_CREDENTIALS_FILE), file.content, { mode: 0o400 });
      const git = Bun.spawn(["git", "credential", "fill"], {
        cwd: root,
        stdin: new TextEncoder().encode("protocol=https\nhost=github.com\n\n"),
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          HOME: root,
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          ...material!.environment,
          [GIT_CREDENTIALS_FILE_ENV]: join(root, GIT_CREDENTIALS_FILE),
        },
      });
      const output = await new Response(git.stdout).text();
      expect(await git.exited).toBe(0);
      expect(output).toContain("username=x-access-token");
      expect(output).toContain("password=gh-token/with+symbols");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a failed first provision is a visible notice; a failed renewal keeps old material", async () => {
    reply = () => new Response("down", { status: 503 });
    const resolver = await bind();
    const provisioned = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(provisioned!.environment).toEqual({});
    expect(provisioned!.authNeeded).toEqual([
      { reason: "refresh_failed", message: "Workspace credential provider returned HTTP 503" },
    ]);
    await expect(resolver!.resolve({ purpose: "renewal", forceRefresh: true })).rejects.toThrow(
      "returned HTTP 503",
    );
    reply = () => new Response("{not json", { status: 200 });
    const invalid = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(invalid!.authNeeded[0]!.message).toContain("invalid response body");
  });

  test("provider auth_needed and not_applicable pass through", async () => {
    reply = () =>
      Response.json({
        status: "auth_needed",
        authNeeded: [{ reason: "expired", providerDomain: "github.com", message: "Reconnect" }],
      });
    const resolver = await bind();
    const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(material!.authNeeded).toEqual([
      { reason: "expired", providerDomain: "github.com", message: "Reconnect" },
    ]);
    reply = () => Response.json({ status: "not_applicable" });
    expect(await resolver!.resolve({ purpose: "provision", forceRefresh: false })).toBeNull();
  });

  test("an admitted support turn uses renewable headers on its native account route, with no fallback", async () => {
    const supportOrigin = { kind: "host_support" as const, id: "support-test" };
    const authorizations: Array<string | null> = [];
    let supportActive = true;
    const product = startTestMcpServer({
      validateAuthorization: (value) => {
        authorizations.push(value);
        return (
          value === "Bearer owner-token" || (supportActive && value === "Bearer support-token")
        );
      },
    });
    const canonicalId = "product";
    const owner = "user:owner";
    // A person's own workspace requires no standing sharing grant.
    await shared!.admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${scope.accountId}, ${owner}, 'active', ${scope.workspaceId})
      on conflict (account_id, subject_id) do update
        set personal_workspace_id = excluded.personal_workspace_id
    `;
    const connection = await createConnection(client.db, {
      ...scope,
      subjectId: owner,
      providerDomain: "product.example",
      kind: "oauth2",
      credentialEncrypted: "unused-test-credential",
    });
    const connectionId = connection.id;
    const connectionRef = {
      connectionId,
      providerDomain: "product.example",
      kind: "oauth2" as const,
      subjectScope: "subject" as const,
    };
    const productSettings = {
      ...settings,
      mcpServers: [
        {
          id: canonicalId,
          url: product.url,
          connectionRef,
          origin: "customer" as const,
          cacheToolsList: false,
        },
      ],
    };
    const choose: ToolRef[] = [{ kind: "mcp", id: canonicalId }];
    const authority = await freezeConnectionAccounts({
      ...scope,
      db: client.db,
      settings: productSettings,
      tools: choose,
      resources: [],
      source: { kind: "subject", subjectId: owner, accountId: scope.accountId },
      authoritySelections: [{ serverId: canonicalId, connectionId }],
    });
    const binding = authority.mcpAccountBindings![0]!;
    const boundSettings = expandMcpAccountRoutes({
      settings: productSettings,
      tools: choose,
      bindings: [binding],
    });
    const work = await createSession(client.db, {
      ...scope,
      initialMessage: "hello",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    let nativeResolutions = 0;
    const attemptId = crypto.randomUUID();
    const run = async (credentials: RunMcpCredentials, exercise: boolean) => {
      const prepared = await prepareAgentTools(boundSettings.settings, boundSettings.tools, {
        ...scope,
        sessionId: work.id,
        credentialSubjectId: owner,
        connectionApprovalPreflight: true,
        runMcpCredentials: credentials,
        resolveCredential: async () => {
          nativeResolutions++;
          return { status: "ok", connectionId, headers: { Authorization: "Bearer owner-token" } };
        },
      });
      try {
        if (!exercise) {
          expect(prepared.mcpServers).toHaveLength(0);
          return;
        }
        expect(prepared.mcpServers).toHaveLength(1);
        const server = prepared.mcpServers[0]!;
        const tool = (await server.listTools()).find(({ name }) =>
          name.endsWith("__search_documents"),
        );
        expect(tool).toBeDefined();
        await server.callTool(tool!.name, { query: "works" });
        if (credentials.requiresAttestedHeaders(binding.serverId)) {
          // Expiry is not the hard cutoff: the product rejects an otherwise
          // valid bearer on each call as soon as the host ends support.
          supportActive = false;
          expect(await server.callTool(tool!.name, { query: "after cutoff" })).toMatchObject({
            isError: true,
          });
        }
      } finally {
        await prepared.close();
        credentials.close();
      }
    };
    try {
      await withWorkspaceSubjectSessionActivityRls(
        client.db,
        scope.workspaceId,
        owner,
        async (db) =>
          submitHumanPromptInTransaction(db, {
            ...scope,
            sessionId: work.id,
            subjectId: owner,
            actor: { type: "human", subjectId: owner, hostSupportOrigin: supportOrigin },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "support input",
            resources: [],
            model: "test-model",
            reasoningEffort: "medium",
            latencyMode: "standard",
            reasoningEffortFallback: "medium",
            source: "user",
            mcpAccountBindings: authority.mcpAccountBindings,
            personalConnectionDelegations: authority.personalConnectionDelegations,
            connectionAccountIntent: authority.connectionAccountIntent,
          }),
      );
      const claim = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
        sessionId: work.id,
        workflowId: `session-${work.id}`,
        workflowRunId: crypto.randomUUID(),
        attemptId,
        dispatchId: crypto.randomUUID(),
        trigger: { kind: "next" },
        hostSupportProtocol: 1,
      });
      if (claim.action !== "claimed") throw new Error(`Support turn not claimed: ${claim.reason}`);
      expect(claim.turn.initiatorContext.hostSupportOrigins).toEqual([supportOrigin]);
      expect(claim.turn.mcpAccountBindings).toEqual([binding]);
      const routes = hostSupportRemoteMcpRoutes(boundSettings.settings, [], boundSettings.tools, [
        binding,
      ]);
      const target = { id: binding.serverId, url: product.url };
      expect(routes.mandatoryIds).toEqual([binding.serverId]);
      expect(routes.targets).toEqual([{ ...target, connectionRef: binding.connectionRef }]);
      const createCredentials = () =>
        new RunMcpCredentials(routes.targets, { requireAttestedHeadersFor: routes.mandatoryIds });
      const bindInput = {
        ...scope,
        db: client.db,
        session: { ...session, id: work.id },
        settings: boundSettings.settings,
        effectiveTools: boundSettings.tools,
        turn: {
          ...(claim.turn as unknown as SessionTurn),
          mcpAccountBindings: claim.turn.mcpAccountBindings,
        },
        attemptId,
        effectiveSandboxBackend: "none" as const,
      };
      const first = { purpose: "provision" as const, forceRefresh: false };

      // The same selected account still uses its native token on ordinary work.
      await run(new RunMcpCredentials(routes.targets), true);
      expect(nativeResolutions).toBeGreaterThan(0);
      expect(new Set(authorizations)).toEqual(new Set(["Bearer owner-token"]));
      nativeResolutions = 0;
      authorizations.length = 0;

      const resolver = await bindRunCredentialResolver(bindInput);
      expect(resolver).not.toBeNull();
      reply = () =>
        Response.json({
          status: "ok",
          mcp: [
            {
              url: product.url,
              headers: { Authorization: "Bearer support-token" },
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          ],
        });
      const credentials = createCredentials();
      credentials.replace(await resolver!.resolve(first));
      expect(requests.at(-1)).toMatchObject({
        attemptId,
        mcpServers: [target],
        initiatorContext: { context: { hostSupportOrigins: [supportOrigin] } },
      });
      await run(credentials, true);
      expect(new Set(authorizations)).toEqual(new Set(["Bearer support-token"]));
      expect(product.calls).toHaveLength(2);
      authorizations.length = 0;

      reply = () => new Response("unavailable", { status: 503 });
      const failed = createCredentials();
      failed.replace(await resolver!.resolve(first));
      await run(failed, false);
      expect(await deleteWorkspaceCredentialProvider(client.db, scope)).toBe(true);
      try {
        expect(await bindRunCredentialResolver(bindInput)).toBeNull();
        await run(createCredentials(), false);
      } finally {
        await upsertWorkspaceCredentialProvider(client.db, {
          ...scope,
          url: `http://127.0.0.1:${receiver.port}/credentials`,
          secretEncrypted: encryptEnvironmentValue(
            environmentsEncryptionKeyBytes(settings)!,
            secret,
          ),
          enabled: true,
          timeoutMs: 2000,
          createdBySubjectId: null,
        });
      }
      expect(authorizations).toEqual([]);
      expect(nativeResolutions).toBe(0);
    } finally {
      supportActive = false;
      product.close();
    }
  });

  test("a disabled provider pauses credentials without deployment fallback", async () => {
    await upsertWorkspaceCredentialProvider(client.db, {
      ...scope,
      url: `http://127.0.0.1:${receiver.port}/credentials`,
      enabled: false,
      timeoutMs: 2000,
      createdBySubjectId: null,
    });
    const before = requests.length;
    const resolver = await bind({
      hostPort: {
        status: "ok",
        ...scope,
        sessionId: session.id,
        environment: { FROM_HOST: "1" },
      },
    });
    const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(material).toBeNull();
    expect(requests.length).toBe(before);
    const paused = await bind();
    expect(paused).not.toBeNull();
    expect(await paused!.resolve({ purpose: "provision", forceRefresh: false })).toBeNull();
  });
});
