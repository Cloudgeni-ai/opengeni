import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  isMcpSetupConnectionError,
  MCP_DESTINATION_CONNECTION_ERRORS,
  mcpSetupConnectionError,
} from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { createConnectionIdempotently, ConnectionCreateIdempotencyError } from "../src/index";
import { recordConnectionCredentialRefusal } from "../src/connections/credential-refusal";
import {
  buildConnectionTokenResolver,
  ConnectionDisconnectGenerationError,
  ConnectionDisconnectIdempotencyError,
  ConnectionNotRefreshableError,
  ConnectionRefreshHttpError,
  normalizeBearerScheme,
  createConnection,
  createDb,
  consumeIntegrationOAuthStateNonce,
  disconnectConnectionIdempotently,
  encryptEnvironmentValue,
  getConnectionMetadata,
  grantWorkspaceAccess,
  ensureManagedAccessForUser,
  isPrivateAddress,
  loadIntegrationOAuthClient,
  listConnectionsMetadata,
  loadConnectionCredentialForBroker,
  recordConnectionTokenRefresh,
  recordConnectionDiagnostic,
  recordConnectionUsed,
  refreshOAuthConnectionCredential,
  persistProviderOAuthConnection,
  replaceIntegrationOAuthClientIfCurrent,
  revokeConnection,
  setConnectionStatus,
  updateConnection,
  storeIntegrationOAuthClient,
  transitionConnectionState,
  withDatabaseStatementTimeout,
  type ConnectionBrokerDeps,
  type ConnectionCredentialForBroker,
  type ConnectionNeedsReauth,
  type Database,
  type DbClient,
} from "../src/index";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;

const rawKey = randomBytes(32);
const settings = testSettings({ environmentsEncryptionKey: rawKey.toString("base64") }) as Settings;
const key = environmentsEncryptionKeyBytes(settings)!;

function enc(value: Record<string, unknown>): string {
  return encryptEnvironmentValue(key, JSON.stringify(value));
}

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

function brokerCredential(
  overrides: Partial<ConnectionCredentialForBroker> = {},
): ConnectionCredentialForBroker {
  return {
    id: "conn_1",
    accountId: "acct_1",
    workspaceId: "ws_1",
    subjectId: null,
    providerDomain: "api.example.com",
    kind: "api_key",
    status: "active",
    credential: { headers: { authorization: "Bearer A" } },
    grantedScopes: [],
    expiresAt: null,
    lastRefreshAt: null,
    version: 1,
    metadata: {},
    ...overrides,
  };
}

const authorityIds = {
  organizationId: "00000000-0000-4000-8000-000000000101",
  workspaceId: "00000000-0000-4000-8000-000000000102",
  originWorkspaceId: "00000000-0000-4000-8000-000000000106",
  sessionId: "00000000-0000-4000-8000-000000000103",
  turnId: "00000000-0000-4000-8000-000000000104",
  connectionId: "00000000-0000-4000-8000-000000000105",
};

function acceptedConnectionUseContext() {
  return {
    accountId: authorityIds.organizationId,
    workspaceId: authorityIds.workspaceId,
    sessionId: authorityIds.sessionId,
    turnId: authorityIds.turnId,
    attemptId: "00000000-0000-4000-8000-000000000109",
    executionGeneration: 1,
    physicalRequestId: "00000000-0000-4000-8000-000000000110",
    usePhase: "credential_resolution" as const,
  };
}

type Counts = {
  load: number;
  refresh: number;
  recordRefresh: number;
  recordUsed: number;
  status: number;
  loadInputs: Array<Parameters<ConnectionBrokerDeps["loadCredential"]>[2]>;
  refreshInputs: Array<{ id: string; version: number }>;
};

function resolverDeps(overrides: Partial<ConnectionBrokerDeps> = {}): {
  deps: ConnectionBrokerDeps;
  counts: Counts;
} {
  const counts: Counts = {
    load: 0,
    refresh: 0,
    recordRefresh: 0,
    recordUsed: 0,
    status: 0,
    loadInputs: [],
    refreshInputs: [],
  };
  const deps: ConnectionBrokerDeps = {
    withRefreshLease: async (_database, _credential, work) => ({
      status: "completed",
      recorded: await work.record(undefined, await work.exchange(new AbortController().signal)),
    }),
    loadCredential: async (_db, _settings, input) => {
      counts.load += 1;
      counts.loadInputs.push(input);
      return brokerCredential();
    },
    recordRefresh: async (_db, input) => {
      counts.recordRefresh += 1;
      counts.refreshInputs.push({ id: input.id, version: input.version });
      return true;
    },
    setStatus: async () => {
      counts.status += 1;
      return true;
    },
    recordUsed: async () => {
      counts.recordUsed += 1;
    },
    refresh: async (cred) => {
      counts.refresh += 1;
      return {
        credential: {
          ...cred.credential,
          access_token: "AC2",
          refresh_token: "RF2",
          token_type: "Bearer",
        },
        expiresAt: new Date(Date.now() + 3_600_000),
        grantedScopes: cred.grantedScopes,
      };
    },
    encrypt: () => "v1:enc",
    keyBytes: () => new Uint8Array(32),
    now: () => new Date(),
    ...overrides,
  };
  return { deps, counts };
}

describe("OAuth endpoint address classification", () => {
  test("IPv4-mapped IPv6 addresses are classified through their embedded IPv4 address", () => {
    expect(isPrivateAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateAddress("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateAddress("::FFFF:192.168.1.1")).toBe(true);
    expect(isPrivateAddress("::ffff:7f00:0001")).toBe(true);
    expect(isPrivateAddress("::ffff:1.1.1.1")).toBe(false);
    expect(isPrivateAddress("not an ip address")).toBe(true);
  });
});

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("connections");
  if (!shared) {
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[connections] docker unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
}, 180_000);

describe("connections table and helpers", () => {
  test("an MCP destination refusal keeps the connection active and clears once the address answers", async () => {
    if (!available) return;
    const { workspaceId, accountId } = await freshWorkspace();
    const makeConnection = async (providerDomain: string) =>
      await createConnection(db, {
        workspaceId,
        accountId,
        providerDomain,
        kind: "api_key",
        credentialEncrypted: enc({ headers: { Authorization: "Bearer test-only" } }),
      });
    const blocked = await makeConnection("blocked.example.test");
    const unaffected = await makeConnection("other.example.test");
    const resolver = buildConnectionTokenResolver(db, settings, {
      ...resolverDeps().deps,
      keyBytes: environmentsEncryptionKeyBytes,
      loadCredential: loadConnectionCredentialForBroker,
      setStatus: setConnectionStatus,
      recordUsed: recordConnectionUsed,
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        connectionKind: "api_key",
        originWorkspaceId: workspaceId,
        attribution: {
          organizationId: accountId,
          workspaceId,
          sessionId: authorityIds.sessionId,
          connectionId: blocked.id,
          connectionGeneration: blocked.connectionAuthorityGeneration!,
          scope: "workspace",
          ownerSubjectId: null,
          authorityId: null,
          grantId: null,
        },
      }),
    });
    const request = {
      workspaceId,
      serverId: "blocked",
      destinationUrl: "https://blocked.example.test/mcp",
      connectionRef: {
        providerDomain: "blocked.example.test",
        connectionId: blocked.id,
        kind: "api_key" as const,
      },
      connectionUseContext: { ...acceptedConnectionUseContext(), accountId, workspaceId },
    };
    const [first, second] = await Promise.all([resolver(request), resolver(request)]);
    expect(first).toMatchObject({ status: "ok" });
    expect(second).toMatchObject({ status: "ok" });
    if (first.status !== "ok" || second.status !== "ok")
      throw new Error("Expected live credentials");
    const outcomes = await Promise.all([
      first.reportMcpDestinationRefusal!("unresolvable"),
      second.reportMcpDestinationRefusal!("unresolvable"),
    ]);
    expect(outcomes.sort()).toEqual([false, true]);
    const diagnosed = await getConnectionMetadata(db, workspaceId, blocked.id);
    // A passing DNS failure says nothing about the credential: the connection
    // stays active (no new authority generation) and only records why.
    expect(diagnosed).toMatchObject({
      status: "active",
      lastError: MCP_DESTINATION_CONNECTION_ERRORS.unresolvable,
      version: blocked.version + 1,
      connectionAuthorityGeneration: blocked.connectionAuthorityGeneration,
    });
    expect(await getConnectionMetadata(db, workspaceId, unaffected.id)).toMatchObject({
      status: "active",
      lastError: null,
    });
    // The next turn still gets the credential and tries the address again.
    const retry = await resolver(request);
    expect(retry).toMatchObject({ status: "ok", connectionVersion: diagnosed!.version });
    if (retry.status !== "ok") throw new Error("Expected the retry to resolve");
    // The same diagnostic again writes nothing.
    expect(await retry.reportMcpDestinationRefusal!("unresolvable")).toBe(false);
    expect((await getConnectionMetadata(db, workspaceId, blocked.id))!.version).toBe(
      diagnosed!.version,
    );
    // A stale resolve never overwrites the newer state.
    expect(await first.reportMcpDestinationRefusal!("blocked")).toBe(false);
    expect(first.clearMcpDestinationRefusal).toBeUndefined();
    // Reaching the address clears it, exactly once.
    const [clearA, clearB] = await Promise.all([resolver(request), resolver(request)]);
    if (clearA.status !== "ok" || clearB.status !== "ok") throw new Error("Expected credentials");
    expect(
      (
        await Promise.all([
          clearA.clearMcpDestinationRefusal!(),
          clearB.clearMcpDestinationRefusal!(),
        ])
      ).sort(),
    ).toEqual([false, true]);
    expect(await getConnectionMetadata(db, workspaceId, blocked.id)).toMatchObject({
      status: "active",
      lastError: null,
      connectionAuthorityGeneration: blocked.connectionAuthorityGeneration,
    });
    // A healthy connection is offered no clearing write at all.
    const healthy = await resolver(request);
    if (healthy.status !== "ok") throw new Error("Expected a live credential");
    expect(healthy.clearMcpDestinationRefusal).toBeUndefined();
  });

  test("a server that answered setup with an error is saved on the connection, which keeps its version", async () => {
    if (!available) return;
    const { workspaceId, accountId } = await freshWorkspace();
    const failing = await createConnection(db, {
      workspaceId,
      accountId,
      providerDomain: "failing.example.test",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { Authorization: "Bearer test-only" } }),
    });
    const resolver = buildConnectionTokenResolver(db, settings, {
      ...resolverDeps().deps,
      keyBytes: environmentsEncryptionKeyBytes,
      loadCredential: loadConnectionCredentialForBroker,
      setStatus: setConnectionStatus,
      recordUsed: recordConnectionUsed,
      recordDiagnostic: recordConnectionDiagnostic,
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        connectionKind: "api_key",
        originWorkspaceId: workspaceId,
        attribution: {
          organizationId: accountId,
          workspaceId,
          sessionId: authorityIds.sessionId,
          connectionId: failing.id,
          connectionGeneration: failing.connectionAuthorityGeneration!,
          scope: "workspace",
          ownerSubjectId: null,
          authorityId: null,
          grantId: null,
        },
      }),
    });
    const request = {
      workspaceId,
      serverId: "failing",
      destinationUrl: "https://failing.example.test/mcp",
      connectionRef: {
        providerDomain: "failing.example.test",
        connectionId: failing.id,
        kind: "api_key" as const,
      },
      connectionUseContext: { ...acceptedConnectionUseContext(), accountId, workspaceId },
    };
    const [first, second] = await Promise.all([resolver(request), resolver(request)]);
    if (first.status !== "ok" || second.status !== "ok") throw new Error("Expected credentials");
    expect(first.clearMcpSetupFailure).toBeUndefined();
    const outcomes = await Promise.all([
      first.reportMcpSetupFailure!(503),
      second.reportMcpSetupFailure!(503),
    ]);
    expect([...outcomes].sort()).toEqual([false, true]);
    // A report from a resolve that read an older value never overwrites a
    // newer answer saved since.
    const loser = outcomes[0] ? second : first;
    expect(await loser.reportMcpSetupFailure!(404)).toBe(false);
    // A fact about the server: the connection stays active with its version
    // and authority, so nothing that holds it is invalidated.
    const diagnosed = await getConnectionMetadata(db, workspaceId, failing.id);
    expect(diagnosed).toMatchObject({
      status: "active",
      lastError: mcpSetupConnectionError(503),
      version: failing.version,
      connectionAuthorityGeneration: failing.connectionAuthorityGeneration,
    });
    expect(isMcpSetupConnectionError(diagnosed!.lastError)).toBe(true);
    // Any known reason with any status is recognised, so text saved before a
    // status moved to another reason is still shown and cleared; other text is not.
    expect(
      isMcpSetupConnectionError("Couldn’t load its tools: the server refused access (HTTP 418)."),
    ).toBe(true);
    expect(isMcpSetupConnectionError("invalid_grant: refresh token expired (HTTP 400).")).toBe(
      false,
    );
    expect(
      isMcpSetupConnectionError("This deployment does not allow the connector’s address."),
    ).toBe(false);
    // The same answer again writes nothing; another one replaces it.
    const retry = await resolver(request);
    if (retry.status !== "ok") throw new Error("Expected the retry to resolve");
    expect(await retry.reportMcpSetupFailure!(503)).toBe(false);
    expect(await retry.reportMcpSetupFailure!(404)).toBe(true);
    expect((await getConnectionMetadata(db, workspaceId, failing.id))!.lastError).toBe(
      mcpSetupConnectionError(404),
    );
    // A clear offered before a newer answer was saved doesn't remove it.
    const stale = await resolver(request);
    if (stale.status !== "ok") throw new Error("Expected credentials");
    const newer = await resolver(request);
    if (newer.status !== "ok") throw new Error("Expected credentials");
    expect(await newer.reportMcpSetupFailure!(500)).toBe(true);
    expect(await stale.clearMcpSetupFailure!()).toBe(false);
    expect((await getConnectionMetadata(db, workspaceId, failing.id))!.lastError).toBe(
      mcpSetupConnectionError(500),
    );
    // Listing its tools clears it, exactly once.
    const [clearA, clearB] = await Promise.all([resolver(request), resolver(request)]);
    if (clearA.status !== "ok" || clearB.status !== "ok") throw new Error("Expected credentials");
    expect(
      (await Promise.all([clearA.clearMcpSetupFailure!(), clearB.clearMcpSetupFailure!()])).sort(),
    ).toEqual([false, true]);
    expect(await getConnectionMetadata(db, workspaceId, failing.id)).toMatchObject({
      status: "active",
      lastError: null,
      version: failing.version,
    });
    // The address answered after a saved destination diagnostic, but with an
    // error: clearing the one and saving the other in the same request both
    // land, although the clear moved the version.
    const refused = await resolver(request);
    if (refused.status !== "ok") throw new Error("Expected credentials");
    expect(await refused.reportMcpDestinationRefusal!("unresolvable")).toBe(true);
    // One destination write per resolve, even for the resolve that won.
    expect(await refused.reportMcpDestinationRefusal!("blocked")).toBe(false);
    const answered = await resolver(request);
    if (answered.status !== "ok") throw new Error("Expected credentials");
    expect(await answered.clearMcpDestinationRefusal!()).toBe(true);
    expect(await answered.reportMcpSetupFailure!(403)).toBe(true);
    const reported = await getConnectionMetadata(db, workspaceId, failing.id);
    expect(reported).toMatchObject({
      status: "active",
      lastError: mcpSetupConnectionError(403),
      version: failing.version + 2,
    });
    // A connection that changed since the resolve is never written.
    const changed = await resolver(request);
    if (changed.status !== "ok") throw new Error("Expected a live credential");
    expect(
      await setConnectionStatus(db, workspaceId, "needs_reauth", "expired", {
        id: failing.id,
        version: reported!.version,
      }),
    ).toBe(true);
    expect(await changed.reportMcpSetupFailure!(503)).toBe(false);
    expect((await getConnectionMetadata(db, workspaceId, failing.id))!.lastError).toBe("expired");
  });

  test("a key its server keeps refusing stops being used and tells its owner once", async () => {
    if (!available) return;
    const { workspaceId, accountId } = await freshWorkspace();
    const encrypted = (token: string) => enc({ headers: { Authorization: `Bearer ${token}` } });
    const refused = await createConnection(db, {
      workspaceId,
      accountId,
      providerDomain: "refusing.example.test",
      kind: "api_key",
      credentialEncrypted: encrypted("old"),
      createdBySubjectId: "user:admin",
    });
    let now = Date.parse("2026-01-01T12:00:00Z");
    const broken: ConnectionNeedsReauth[] = [];
    let used = 0;
    const accepted = { ...acceptedConnectionUseContext(), accountId, workspaceId };
    const resolver = buildConnectionTokenResolver(
      db,
      settings,
      {
        ...resolverDeps().deps,
        keyBytes: environmentsEncryptionKeyBytes,
        loadCredential: loadConnectionCredentialForBroker,
        setStatus: setConnectionStatus,
        recordUsed: async (...args) => {
          used += 1;
          await recordConnectionUsed(...args);
        },
        recordDiagnostic: recordConnectionDiagnostic,
        recordCredentialRefusal: recordConnectionCredentialRefusal,
        now: () => new Date(now),
        authorizeAcceptedUse: async () => ({
          status: "authorized",
          connectionKind: "api_key",
          originWorkspaceId: workspaceId,
          attribution: {
            organizationId: accountId,
            workspaceId,
            sessionId: authorityIds.sessionId,
            connectionId: refused.id,
            connectionGeneration: (await getConnectionMetadata(db, workspaceId, refused.id))!
              .connectionAuthorityGeneration!,
            scope: "workspace",
            ownerSubjectId: null,
            authorityId: null,
            grantId: null,
          },
        }),
      },
      { onConnectionNeedsReauth: (connection) => void broken.push(connection) },
    );
    const request = {
      workspaceId,
      serverId: "refusing",
      destinationUrl: "https://refusing.example.test/mcp",
      connectionRef: {
        providerDomain: "refusing.example.test",
        connectionId: refused.id,
        kind: "api_key" as const,
      },
      connectionUseContext: accepted,
    };
    const refusedOnce = async (status: number) => {
      const credential = await resolver(request);
      if (credential.status !== "ok") throw new Error("Expected credentials");
      return await credential.reportMcpCredentialRefused!(status);
    };
    // The first refusal is only saved, and one just before ten minutes later
    // neither stops the key nor starts the wait over.
    expect(await refusedOnce(403)).toBe(false);
    now += 10 * 60_000 - 1;
    expect(await refusedOnce(401)).toBe(false);
    expect(await getConnectionMetadata(db, workspaceId, refused.id)).toMatchObject({
      status: "active",
      version: 1,
      lastError: "Couldn’t load its tools: the server refused access (HTTP 403).",
    });
    expect(broken).toEqual([]);
    now += 1;
    // Two turns are refused at the same time, and one read the key long before.
    const [first, second, late] = await Promise.all([
      resolver(request),
      resolver(request),
      resolver(request),
    ]);
    if (first.status !== "ok" || second.status !== "ok" || late.status !== "ok")
      throw new Error("Expected credentials");
    expect(
      (
        await Promise.all([
          first.reportMcpCredentialRefused!(403),
          second.reportMcpCredentialRefused!(403),
        ])
      ).sort(),
    ).toEqual([false, true]);
    expect(await getConnectionMetadata(db, workspaceId, refused.id)).toMatchObject({
      status: "needs_reauth",
      lastError: "The server refused the saved credential (HTTP 403). Reconnect to restore access.",
    });
    expect(broken).toEqual([
      {
        workspaceId,
        connectionId: refused.id,
        subjectId: null,
        providerDomain: "refusing.example.test",
        httpStatus: 403,
        use: {
          workspaceId,
          sessionId: accepted.sessionId,
          turnId: accepted.turnId,
          attemptId: accepted.attemptId,
          executionGeneration: accepted.executionGeneration,
        },
      },
    ]);
    // No later use gets the key.
    used = 0;
    expect((await resolver(request)).status).toBe("auth_needed");
    expect(used).toBe(0);
    // A new key works again, and a late refusal of the old one doesn't stop it.
    await updateConnection(db, {
      workspaceId,
      connectionId: refused.id,
      visibleToSubjectId: "user:admin",
      updatedBySubjectId: "user:admin",
      credentialEncrypted: encrypted("new"),
      status: "active",
    });
    expect(await late.reportMcpCredentialRefused!(401)).toBe(false);
    expect(await resolver(request)).toMatchObject({
      status: "ok",
      headers: { Authorization: "Bearer new" },
    });
    expect(broken).toHaveLength(1);
    // The new key starts with a clean slate.
    expect(await refusedOnce(401)).toBe(false);
    now += 60 * 60_000;
    // A working setup in between starts over, also for a turn that read the
    // key before it.
    const stale = await resolver(request);
    const working = await resolver(request);
    if (stale.status !== "ok" || working.status !== "ok") throw new Error("Expected credentials");
    expect(await working.clearMcpSetupFailure!()).toBe(true);
    expect(await stale.reportMcpCredentialRefused!(401)).toBe(false);
    // So does a previous release clearing only the diagnostic.
    await admin`update connections set last_error = null where id = ${refused.id}`;
    now += 60 * 60_000;
    expect(await refusedOnce(401)).toBe(false);
    now += 60 * 60_000;
    expect(await refusedOnce(401)).toBe(true);
    expect(broken).toHaveLength(2);
  });

  test.each([
    ["a person", "user:ada", "user:ada", null, true],
    ["a person, in their own first workspace", "user:ada", "user:ada", "better-auth:user", true],
    ["a person, last saved by a product's key", "user:ada", "api_key:product", null, false],
    ["a person's key, in a product's workspace", "user:ada", "user:ada", "a-product", false],
    ["a product's user", "external_user:1", "external_user:1", "a-product", false],
    ["a product's key", "api_key:product", "api_key:product", null, false],
    ["nobody on record", null, null, null, false],
  ] as const)(
    "whether a refusal can stop a connection added by %s",
    async (_, createdBySubjectId, updatedBySubjectId, source, expected) => {
      if (!available) return;
      const { workspaceId, accountId } = await freshWorkspace();
      if (source)
        await admin`update workspaces set external_id = ${workspaceId}, external_source = ${source}
          where id = ${workspaceId}`;
      const connection = await createConnection(db, {
        workspaceId,
        accountId,
        providerDomain: "added.example.test",
        kind: "api_key",
        credentialEncrypted: enc({ headers: { Authorization: "Bearer test" } }),
        createdBySubjectId,
        updatedBySubjectId,
      });
      const loaded = await loadConnectionCredentialForBroker(db, settings, {
        workspaceId,
        connectionId: connection.id,
        providerDomain: "added.example.test",
      });
      expect(loaded!.addedByPerson).toBe(expected);
      // The write checks it too, whoever calls it.
      const refuse = (at: string) =>
        recordConnectionCredentialRefusal(
          db,
          workspaceId,
          { status: 401, reauthError: "refused", at: new Date(at) },
          { id: connection.id, version: 1, subjectId: null },
        );
      expect(await refuse("2026-01-01T12:00:00Z")).toBe(false);
      expect(await refuse("2026-01-01T12:10:00Z")).toBe(expected);
      expect(await getConnectionMetadata(db, workspaceId, connection.id)).toMatchObject(
        expected
          ? { status: "needs_reauth", version: 2 }
          : { status: "active", version: 1, lastError: null },
      );
    },
  );

  test.each([
    ["setup's token has no refresh token", {}, {}, 1, true],
    ["one tool's token has no refresh token", {}, { toolName: "echo" }, 0, true],
    ["it can still be refreshed", { refresh_token: "RF" }, {}, 0, true],
    ["an embedding product set it up", {}, {}, 0, false],
  ] as const)(
    "a refused OAuth token when %s",
    async (_, credential, request, expected, addedByPerson) => {
      const refusals: number[] = [];
      const { deps, counts } = resolverDeps({
        loadCredential: async () =>
          brokerCredential({
            id: authorityIds.connectionId,
            accountId: authorityIds.organizationId,
            workspaceId: authorityIds.workspaceId,
            authorityGeneration: 7,
            providerDomain: "oauth.example.com",
            kind: "oauth2",
            credential: { access_token: "AC", token_type: "Bearer", ...credential },
            addedByPerson,
          }),
        recordCredentialRefusal: async (_db, _workspaceId, refusal) => {
          refusals.push(refusal.status);
          return true;
        },
        refresh: async () => {
          throw new ConnectionNotRefreshableError("connection has no refresh token endpoint");
        },
        authorizeAcceptedUse: async () => ({
          status: "authorized",
          originWorkspaceId: authorityIds.workspaceId,
          connectionKind: "oauth2",
          attribution: {
            organizationId: authorityIds.organizationId,
            workspaceId: authorityIds.workspaceId,
            sessionId: authorityIds.sessionId,
            connectionId: authorityIds.connectionId,
            connectionGeneration: 7,
            scope: "workspace",
            ownerSubjectId: null,
            authorityId: null,
            grantId: null,
          },
        }),
      });
      const broken: number[] = [];
      const result = await buildConnectionTokenResolver({} as Database, settings, deps, {
        onConnectionNeedsReauth: ({ httpStatus }) => void broken.push(httpStatus),
      })({
        workspaceId: authorityIds.workspaceId,
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: {
          connectionId: authorityIds.connectionId,
          providerDomain: "oauth.example.com",
          kind: "oauth2",
        },
        connectionUseContext: acceptedConnectionUseContext(),
        forceRefresh: true,
        ...request,
      });
      expect(result).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
      expect(refusals).toEqual(expected ? [401] : []);
      expect(counts.status).toBe(0);
      expect(broken).toEqual(expected ? [401] : []);
    },
  );

  test("provider OAuth persistence locks effective connections:write authority", async () => {
    if (!available) return;
    const userId = `oauth-owner-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "OAuth owner",
    });
    const adminGrant = access.workspaceGrants.find(
      (grant) => grant.workspaceId === access.defaultWorkspaceId,
    )!;
    const adminWorkspace = {
      accountId: adminGrant.accountId,
      workspaceId: adminGrant.workspaceId,
    };
    await grantWorkspaceAccess(db, {
      ...adminWorkspace,
      subjectId,
      permissions: ["workspace:admin"],
    });
    const baseInput = {
      accountId: adminWorkspace.accountId,
      workspaceId: adminWorkspace.workspaceId,
      subjectId,
      visibleToSubjectId: subjectId,
      providerDomain: "oauth.example.test",
      kind: "oauth2" as const,
      status: "active" as const,
      credentialEncrypted: enc({ access_token: "AC" }),
      grantedScopes: ["repo"],
      expiresAt: null,
      metadata: {
        credentialRole: "test_oauth",
        providerFamily: "test",
        providerPrincipalId: "principal-1",
      },
      credentialRole: "test_oauth",
      providerFamily: "test",
      providerPrincipalId: "principal-1",
      createdBySubjectId: subjectId,
      requireLiveUserAuthority: true,
      requiredLiveUserPermission: "connections:write" as const,
      allowCanonicalPersonalWorkspaceOwner: false,
    };
    const created = await persistProviderOAuthConnection(db, baseInput);
    expect(created?.authorityId).toEqual(expect.any(String));

    await grantWorkspaceAccess(db, {
      ...adminWorkspace,
      subjectId,
      permissions: ["connections:read"],
    });
    await expect(persistProviderOAuthConnection(db, baseInput)).rejects.toThrow(
      "required workspace permission",
    );
  });

  test("metadata reads omit credential material and filter subject-owned rows", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const sharedConnection = await createConnection(db, {
      ...ws,
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer shared" } }),
      grantedScopes: ["read"],
      metadata: { label: "shared" },
      createdBySubjectId: "subject-a",
    });
    const subjectConnection = await createConnection(db, {
      ...ws,
      subjectId: "subject-a",
      providerDomain: "subject.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer subject-a" } }),
    });
    await createConnection(db, {
      ...ws,
      subjectId: "subject-b",
      providerDomain: "other.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer subject-b" } }),
    });

    const sharedOnly = await listConnectionsMetadata(db, ws.workspaceId);
    expect(sharedOnly.map((connection) => connection.id)).toEqual([sharedConnection.id]);
    expect(sharedOnly.some((connection) => "credentialEncrypted" in connection)).toBe(false);

    const visibleToSubjectA = await listConnectionsMetadata(db, ws.workspaceId, "subject-a");
    expect(visibleToSubjectA.map((connection) => connection.id).sort()).toEqual(
      [sharedConnection.id, subjectConnection.id].sort(),
    );
    expect(visibleToSubjectA.some((connection) => "credentialEncrypted" in connection)).toBe(false);

    expect(
      await getConnectionMetadata(db, ws.workspaceId, subjectConnection.id, "subject-b"),
    ).toBeNull();
    const sharedFetched = await getConnectionMetadata(
      db,
      ws.workspaceId,
      sharedConnection.id,
      "subject-b",
    );
    expect(sharedFetched?.providerDomain).toBe("api.example.com");
    expect(sharedFetched && "credentialEncrypted" in sharedFetched).toBe(false);
  });

  test("broker decrypt-read returns credentials but rejects subject-owned rows unless explicitly allowed", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const sharedConnection = await createConnection(db, {
      ...ws,
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer shared" } }),
    });
    const subjectConnection = await createConnection(db, {
      ...ws,
      subjectId: "subject-a",
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer subject-a" } }),
    });

    const loaded = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: sharedConnection.id,
      providerDomain: "api.example.com",
      allowSubjectOwned: false,
    });
    expect(loaded?.credential).toEqual({ headers: { authorization: "Bearer shared" } });

    const rejected = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: subjectConnection.id,
      providerDomain: "api.example.com",
      subjectId: "subject-a",
      allowSubjectOwned: false,
    });
    expect(rejected).toBeNull();

    const allowed = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: subjectConnection.id,
      providerDomain: "api.example.com",
      subjectId: "subject-a",
      allowSubjectOwned: true,
    });
    expect(allowed?.credential).toEqual({ headers: { authorization: "Bearer subject-a" } });
  });

  test("provider lookup selects the exact subject even when shared and other-subject rows are newer", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const alice = await createConnection(db, {
      ...ws,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: enc({ headers: { authorization: "Bearer alice" } }),
    });
    const bob = await createConnection(db, {
      ...ws,
      subjectId: "subject-bob",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: enc({ headers: { authorization: "Bearer bob" } }),
    });
    await createConnection(db, {
      ...ws,
      subjectId: null,
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: enc({ headers: { authorization: "Bearer shared" } }),
    });

    const aliceLoaded = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectId: "subject-alice",
      allowSubjectOwned: true,
    });
    const bobLoaded = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      providerDomain: "slack.com",
      kind: "oauth2",
      subjectId: "subject-bob",
      allowSubjectOwned: true,
    });
    expect(aliceLoaded?.id).toBe(alice.id);
    expect(aliceLoaded?.credential).toEqual({ headers: { authorization: "Bearer alice" } });
    expect(bobLoaded?.id).toBe(bob.id);
    expect(bobLoaded?.credential).toEqual({ headers: { authorization: "Bearer bob" } });
    expect(
      await loadConnectionCredentialForBroker(db, settings, {
        workspaceId: ws.workspaceId,
        providerDomain: "slack.com",
        kind: "oauth2",
        allowSubjectOwned: true,
      }),
    ).toBeNull();
  });

  test("refresh, status, and usage writes retain the exact connection subject", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const alice = await createConnection(db, {
      ...ws,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
      credentialEncrypted: enc({
        access_token: "access-alice",
        refresh_token: "refresh-alice",
        token_type: "Bearer",
      }),
    });

    expect(
      await recordConnectionTokenRefresh(db, {
        id: alice.id,
        version: alice.version,
        workspaceId: ws.workspaceId,
        subjectId: "subject-bob",
        credentialEncrypted: enc({ access_token: "access-wrong", token_type: "Bearer" }),
        expiresAt: null,
        lastRefreshAt: new Date(),
      }),
    ).toBe(false);
    expect(
      await setConnectionStatus(db, ws.workspaceId, "needs_reauth", "wrong-subject", {
        id: alice.id,
        version: alice.version,
        subjectId: "subject-bob",
      }),
    ).toBe(false);
    await recordConnectionUsed(db, ws.workspaceId, alice.id, "subject-bob");
    const untouched = await getConnectionMetadata(db, ws.workspaceId, alice.id, "subject-alice");
    expect(untouched).toMatchObject({ status: "active", version: alice.version, lastUsedAt: null });

    await recordConnectionUsed(db, ws.workspaceId, alice.id, "subject-alice");
    expect(
      (await getConnectionMetadata(db, ws.workspaceId, alice.id, "subject-alice"))?.lastUsedAt,
    ).not.toBeNull();
    expect(
      await setConnectionStatus(db, ws.workspaceId, "needs_reauth", "expired", {
        id: alice.id,
        version: alice.version,
        subjectId: "subject-alice",
      }),
    ).toBe(true);
    expect(
      await getConnectionMetadata(db, ws.workspaceId, alice.id, "subject-alice"),
    ).toMatchObject({ status: "needs_reauth", lastError: "expired", subjectId: "subject-alice" });
  });

  test("recording a use never waits for the connection row and writes at most once a minute", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer A" } }),
    });
    const lastUse = async () =>
      (
        await admin<{ last_used_at: Date | null; xmin: string }[]>`
          select last_used_at, xmin::text from connections where id = ${connection.id}`
      )[0]!;

    // A concurrent accepted-use resolve holds the row FOR SHARE until it
    // commits. Recording a use must not queue behind it (the old UPDATE did,
    // and every later resolve then queued behind that UPDATE).
    const holder = await admin.reserve();
    try {
      await holder`begin`;
      await holder`select id from connections where id = ${connection.id} for share`;
      const startedAt = performance.now();
      await withDatabaseStatementTimeout(db, 5_000, async (scoped) =>
        recordConnectionUsed(scoped, ws.workspaceId, connection.id),
      );
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      expect((await lastUse()).last_used_at).toBeNull();
    } finally {
      await holder`rollback`.catch(() => undefined);
      holder.release();
    }

    await recordConnectionUsed(db, ws.workspaceId, connection.id);
    const first = await lastUse();
    expect(first.last_used_at).not.toBeNull();

    // Fresh: parallel uses inside the resolution window write nothing.
    await Promise.all(
      Array.from({ length: 8 }, () => recordConnectionUsed(db, ws.workspaceId, connection.id)),
    );
    const unchanged = await lastUse();
    expect(unchanged.xmin).toBe(first.xmin);
    expect(unchanged.last_used_at?.getTime()).toBe(first.last_used_at?.getTime());

    // Stale: the next use records it again.
    await admin`
      update connections set last_used_at = now() - interval '2 minutes'
      where id = ${connection.id}`;
    await recordConnectionUsed(db, ws.workspaceId, connection.id);
    const refreshed = await lastUse();
    expect(refreshed.last_used_at!.getTime()).toBeGreaterThan(Date.now() - 30_000);
  });

  test("provisioning replay survives token rotation, a new database client, and disconnect", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const input = {
      ...ws,
      providerDomain: "provisioned.example",
      kind: "oauth2" as const,
      createdBySubjectId: "subject-a",
      operation: { id: "stable-provisioning-operation", requestDigest: "fixture-request-digest" },
      credentialEncrypted: enc({ access_token: "original", refresh_token: "original-refresh" }),
      grantedScopes: ["read"],
    };
    const [first, concurrent] = await Promise.all([
      createConnectionIdempotently(db, input),
      createConnectionIdempotently(db, input),
    ]);
    expect(concurrent.id).toBe(first.id);
    expect(
      await recordConnectionTokenRefresh(db, {
        id: first.id,
        version: first.version,
        workspaceId: ws.workspaceId,
        credentialEncrypted: enc({ access_token: "rotated", refresh_token: "rotated-refresh" }),
        expiresAt: new Date(Date.now() + 3_600_000),
        grantedScopes: ["read"],
        lastRefreshAt: new Date(),
      }),
    ).toBe(true);
    const restarted = createDb(shared!.appUrl);
    try {
      const replay = await createConnectionIdempotently(restarted.db, input);
      expect(replay.id).toBe(first.id);
      expect(replay.version).toBe(first.version + 1);
      const credential = await loadConnectionCredentialForBroker(restarted.db, settings, {
        workspaceId: ws.workspaceId,
        connectionId: first.id,
        providerDomain: input.providerDomain,
      });
      expect(credential?.credential).toMatchObject({
        access_token: "rotated",
        refresh_token: "rotated-refresh",
      });
      expect(JSON.stringify(replay)).not.toContain("fixture-request-digest");
      await expect(
        createConnectionIdempotently(restarted.db, {
          ...input,
          operation: { ...input.operation, requestDigest: "different-request" },
        }),
      ).rejects.toBeInstanceOf(ConnectionCreateIdempotencyError);
      await revokeConnection(restarted.db, ws.workspaceId, first.id);
      expect((await createConnectionIdempotently(restarted.db, input)).status).toBe("revoked");
    } finally {
      await restarted.close();
    }
  });

  test("provisioning operation IDs are isolated by workspace and initiating subject", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const otherWorkspace = await freshWorkspace();
    const input = {
      ...workspace,
      providerDomain: "provisioned.example",
      kind: "oauth2" as const,
      createdBySubjectId: "subject-a",
      operation: { id: "shared-operation-id", requestDigest: "same-request-digest" },
      credentialEncrypted: enc({ access_token: "fixture-token" }),
      grantedScopes: ["read"],
    };
    const first = await createConnectionIdempotently(db, input);
    const otherActor = await createConnectionIdempotently(db, {
      ...input,
      createdBySubjectId: "subject-b",
    });
    const otherScope = await createConnectionIdempotently(db, { ...input, ...otherWorkspace });
    expect(new Set([first.id, otherActor.id, otherScope.id]).size).toBe(3);
    expect((await createConnectionIdempotently(db, input)).id).toBe(first.id);
  });

  test("independent resolver workers exchange a rotating token only once", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credentialEncrypted: enc({ access_token: "old-access", refresh_token: "single-use-refresh" }),
      expiresAt: new Date(Date.now() - 1_000),
      grantedScopes: ["read"],
    });
    const workers = Array.from(
      { length: 2 },
      () =>
        new Worker(new URL("./fixtures/connection-refresh-worker.ts", import.meta.url), {
          workerData: {
            appUrl: shared!.appUrl,
            encryptionKey: rawKey.toString("base64"),
            workspaceId: ws.workspaceId,
            connectionId: connection.id,
          },
        }),
    );
    let ready = 0;
    let exchanges = 0;
    try {
      const results = await Promise.all(
        workers.map(
          (worker) =>
            new Promise<unknown>((resolve, reject) => {
              let settled = false;
              worker.on("error", reject);
              worker.on("exit", (code) => {
                if (!settled) reject(new Error(`Refresh worker exited before result: ${code}`));
              });
              worker.on("message", (message) => {
                if (message.type === "ready") {
                  ready += 1;
                  if (ready === workers.length)
                    workers.forEach((entry) => entry.postMessage({ type: "proceed" }));
                } else if (message.type === "exchange") {
                  exchanges += 1;
                  worker.postMessage({ type: "exchange-result", allowed: exchanges === 1 });
                } else if (message.type === "result") {
                  settled = true;
                  resolve(message.result);
                } else if (message.type === "failure") {
                  settled = true;
                  reject(new Error(message.message));
                }
              });
            }),
        ),
      );
      expect(exchanges).toBe(1);
      for (const result of results)
        expect(result).toMatchObject({
          status: "ok",
          connectionId: connection.id,
          headers: { authorization: "Bearer fresh-access" },
          connectionVersion: connection.version + 1,
        });
      expect((await getConnectionMetadata(db, ws.workspaceId, connection.id))?.status).toBe(
        "active",
      );
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  }, 20_000);

  test("token refresh and status updates are compare-and-set on id plus version", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credentialEncrypted: enc({ access_token: "AC", refresh_token: "RF", token_type: "Bearer" }),
      grantedScopes: ["read"],
    });
    const before = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: connection.id,
      providerDomain: "oauth.example.com",
    });

    expect(
      await recordConnectionTokenRefresh(db, {
        id: before!.id,
        version: before!.version + 99,
        workspaceId: ws.workspaceId,
        credentialEncrypted: enc({
          access_token: "STALE",
          refresh_token: "RF",
          token_type: "Bearer",
        }),
        expiresAt: null,
        grantedScopes: ["write"],
        lastRefreshAt: new Date(),
      }),
    ).toBe(false);

    expect(
      await recordConnectionTokenRefresh(db, {
        id: before!.id,
        version: before!.version,
        workspaceId: ws.workspaceId,
        credentialEncrypted: enc({
          access_token: "AC2",
          refresh_token: "RF2",
          token_type: "Bearer",
        }),
        expiresAt: new Date(Date.now() + 3_600_000),
        grantedScopes: ["read", "write"],
        lastRefreshAt: new Date(),
      }),
    ).toBe(true);

    const refreshed = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: connection.id,
      providerDomain: "oauth.example.com",
    });
    expect(refreshed?.credential).toMatchObject({ access_token: "AC2", refresh_token: "RF2" });
    expect(refreshed?.version).toBe(before!.version + 1);

    expect(
      await setConnectionStatus(db, ws.workspaceId, "needs_reauth", "stale", {
        id: connection.id,
        version: before!.version,
      }),
    ).toBe(false);
    expect(
      await setConnectionStatus(db, ws.workspaceId, "needs_reauth", "expired", {
        id: connection.id,
        version: refreshed!.version,
      }),
    ).toBe(true);
    const afterStatus = await getConnectionMetadata(db, ws.workspaceId, connection.id);
    expect(afterStatus?.status).toBe("needs_reauth");
    expect(afterStatus?.lastError).toBe("expired");
  });

  test("metadata lifecycle transitions advance the shared CAS fence", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      subjectId: "subject-a",
      providerDomain: "googleapis.com",
      kind: "oauth2",
      credentialEncrypted: enc({ access_token: "AC", refresh_token: "RF" }),
      metadata: { lifecycle: { state: "active" } },
    });

    expect(
      await transitionConnectionState(db, {
        workspaceId: ws.workspaceId,
        connectionId: connection.id,
        visibleToSubjectId: "subject-b",
        expectedVersion: connection.version,
        metadata: { lifecycle: { state: "paused" } },
      }),
    ).toBeNull();

    const transitioned = await transitionConnectionState(db, {
      workspaceId: ws.workspaceId,
      connectionId: connection.id,
      visibleToSubjectId: "subject-a",
      expectedVersion: connection.version,
      status: "needs_reauth",
      metadata: { lifecycle: { state: "reconnect_required" } },
      lastError: "safe_internal_code",
      updatedBySubjectId: "subject-a",
    });
    expect(transitioned).toMatchObject({
      status: "needs_reauth",
      version: connection.version + 1,
      metadata: { lifecycle: { state: "reconnect_required" } },
      lastError: "safe_internal_code",
      updatedBySubjectId: "subject-a",
    });

    expect(
      await transitionConnectionState(db, {
        workspaceId: ws.workspaceId,
        connectionId: connection.id,
        visibleToSubjectId: "subject-a",
        expectedVersion: connection.version,
        metadata: { lifecycle: { state: "paused" } },
      }),
    ).toBeNull();
    expect(
      await recordConnectionTokenRefresh(db, {
        id: connection.id,
        version: connection.version,
        workspaceId: ws.workspaceId,
        subjectId: "subject-a",
        credentialEncrypted: enc({ access_token: "new", refresh_token: "RF" }),
        expiresAt: new Date(Date.now() + 3_600_000),
        lastRefreshAt: new Date(),
      }),
    ).toBe(false);
  });

  test("disconnect receipts fence retries to one subject-owned connection generation", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      subjectId: "subject-a",
      providerDomain: "googleapis.com",
      kind: "oauth2",
      credentialEncrypted: enc({ fixture: "drive-disconnect" }),
      metadata: { lifecycle: { state: "active" } },
    });
    const disconnectInput = {
      ...ws,
      subjectId: "subject-a",
      connectionId: connection.id,
      expectedVersion: connection.version,
      idempotencyKey: "disconnect-generation-1",
      metadata: { lifecycle: { state: "disconnected" } },
      lastError: null,
      updatedBySubjectId: "subject-a",
    };

    const [first, exactRetry] = await Promise.all([
      disconnectConnectionIdempotently(db, disconnectInput),
      disconnectConnectionIdempotently(db, disconnectInput),
    ]);
    expect(first).toMatchObject({
      id: connection.id,
      status: "revoked",
      version: connection.version + 1,
      metadata: { lifecycle: { state: "disconnected" } },
    });
    expect(exactRetry).toMatchObject({
      id: connection.id,
      status: "revoked",
      version: connection.version + 1,
    });

    await expect(
      disconnectConnectionIdempotently(db, {
        ...disconnectInput,
        expectedVersion: connection.version + 1,
      }),
    ).rejects.toBeInstanceOf(ConnectionDisconnectIdempotencyError);

    const reconnected = await transitionConnectionState(db, {
      workspaceId: ws.workspaceId,
      connectionId: connection.id,
      visibleToSubjectId: "subject-a",
      expectedVersion: connection.version + 1,
      status: "active",
      metadata: { lifecycle: { state: "active" } },
      lastError: null,
      updatedBySubjectId: "subject-a",
    });
    expect(reconnected).toMatchObject({
      id: connection.id,
      status: "active",
      version: connection.version + 2,
      metadata: { lifecycle: { state: "active" } },
    });

    await expect(disconnectConnectionIdempotently(db, disconnectInput)).rejects.toBeInstanceOf(
      ConnectionDisconnectGenerationError,
    );
    expect(
      await getConnectionMetadata(db, ws.workspaceId, connection.id, "subject-a"),
    ).toMatchObject({
      status: "active",
      version: connection.version + 2,
      metadata: { lifecycle: { state: "active" } },
    });

    expect(
      await disconnectConnectionIdempotently(db, {
        ...disconnectInput,
        subjectId: "subject-b",
      }),
    ).toBeNull();
  });

  test("a revoke cannot be undone by an in-flight refresh", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const connection = await createConnection(db, {
      ...ws,
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credentialEncrypted: enc({ access_token: "AC", refresh_token: "RF", token_type: "Bearer" }),
    });
    const inFlight = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      connectionId: connection.id,
      providerDomain: "oauth.example.com",
    });

    const revoked = await revokeConnection(db, ws.workspaceId, connection.id);
    expect(revoked?.status).toBe("revoked");

    // The refresh raced the revoke: it still holds the pre-revoke version.
    expect(
      await recordConnectionTokenRefresh(db, {
        id: inFlight!.id,
        version: inFlight!.version,
        workspaceId: ws.workspaceId,
        credentialEncrypted: enc({
          access_token: "AC2",
          refresh_token: "RF2",
          token_type: "Bearer",
        }),
        expiresAt: new Date(Date.now() + 3_600_000),
        lastRefreshAt: new Date(),
      }),
    ).toBe(false);
    const after = await getConnectionMetadata(db, ws.workspaceId, connection.id);
    expect(after?.status).toBe("revoked");
  });

  test("revoke respects subject visibility — another subject's private connection stays untouched", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const subjectConnection = await createConnection(db, {
      ...ws,
      subjectId: "subject-a",
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer subject-a" } }),
    });

    expect(
      await revokeConnection(db, ws.workspaceId, subjectConnection.id, "subject-b"),
    ).toBeNull();
    expect(
      (await getConnectionMetadata(db, ws.workspaceId, subjectConnection.id, "subject-a"))?.status,
    ).toBe("active");

    const ownRevoke = await revokeConnection(db, ws.workspaceId, subjectConnection.id, "subject-a");
    expect(ownRevoke?.status).toBe("revoked");
  });

  test("provider-domain lookup prefers an active row over a freshly revoked one", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const active = await createConnection(db, {
      ...ws,
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer active" } }),
    });
    const doomed = await createConnection(db, {
      ...ws,
      providerDomain: "api.example.com",
      kind: "api_key",
      credentialEncrypted: enc({ headers: { authorization: "Bearer doomed" } }),
    });
    // The revoke bumps updatedAt, making the dead row the NEWEST for the provider.
    await revokeConnection(db, ws.workspaceId, doomed.id);

    const loaded = await loadConnectionCredentialForBroker(db, settings, {
      workspaceId: ws.workspaceId,
      providerDomain: "api.example.com",
    });
    expect(loaded?.id).toBe(active.id);
    expect(loaded?.status).toBe("active");
  });

  test("DCR OAuth client storage returns the first issuer winner without overwriting it", async () => {
    if (!available) return;
    const first = await storeIntegrationOAuthClient(db, {
      issuer: "https://as.example.com",
      authorizationServer: "https://as.example.com",
      clientId: "client-1",
      clientSecretEncrypted: encryptEnvironmentValue(key, "secret-1"),
      tokenEndpointAuthMethod: "client_secret_post",
      metadata: { registrationEndpoint: "https://as.example.com/register-1" },
    });
    const second = await storeIntegrationOAuthClient(db, {
      issuer: "https://as.example.com",
      authorizationServer: "https://as.example.com/other",
      clientId: "client-2",
      clientSecretEncrypted: encryptEnvironmentValue(key, "secret-2"),
      tokenEndpointAuthMethod: "client_secret_post",
      metadata: { registrationEndpoint: "https://as.example.com/register-2" },
    });
    expect(first.clientId).toBe("client-1");
    expect(second.clientId).toBe("client-1");

    const loaded = await loadIntegrationOAuthClient(db, settings, "https://as.example.com");
    expect(loaded).toMatchObject({
      issuer: "https://as.example.com",
      authorizationServer: "https://as.example.com",
      clientId: "client-1",
      clientSecret: "secret-1",
      tokenEndpointAuthMethod: "client_secret_post",
      metadata: { registrationEndpoint: "https://as.example.com/register-1" },
    });
  });

  test("DCR OAuth client replacement is compare-and-swap on the current client", async () => {
    if (!available) return;
    const issuer = `https://issuer-${randomBytes(8).toString("hex")}.example.com`;
    await storeIntegrationOAuthClient(db, {
      issuer,
      authorizationServer: issuer,
      clientId: "client-1",
      metadata: { registrationEndpoint: `${issuer}/register-1` },
    });
    expect(
      await replaceIntegrationOAuthClientIfCurrent(db, {
        issuer,
        authorizationServer: issuer,
        expectedClientId: "already-replaced",
        clientId: "client-2",
        metadata: { registrationEndpoint: `${issuer}/register-2` },
      }),
    ).toBeNull();
    expect(
      await replaceIntegrationOAuthClientIfCurrent(db, {
        issuer,
        authorizationServer: issuer,
        expectedClientId: "client-1",
        clientId: "client-2",
        metadata: { registrationEndpoint: `${issuer}/register-2` },
      }),
    ).toMatchObject({
      clientId: "client-2",
      metadata: { registrationEndpoint: `${issuer}/register-2` },
    });
  });

  test("database statement timeout cancels a stalled operation natively", async () => {
    if (!available) return;
    const startedAt = performance.now();
    let caught: unknown;
    try {
      await withDatabaseStatementTimeout(db, 25, async (scopedDb) => {
        await scopedDb.execute(sql`select pg_sleep(1)`);
      });
    } catch (error) {
      caught = error;
    }
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(caught).toMatchObject({ cause: { code: "57014" } });
  });

  test("OAuth state nonce consumption is single-use and TTL-cleaned per workspace", async () => {
    if (!available) return;
    const ws = await freshWorkspace();
    const now = new Date();
    const first = await consumeIntegrationOAuthStateNonce(db, {
      ...ws,
      subjectId: "subject-a",
      nonce: "nonce-1",
      expiresAt: new Date(now.getTime() + 60_000),
      now,
    });
    const replay = await consumeIntegrationOAuthStateNonce(db, {
      ...ws,
      subjectId: "subject-a",
      nonce: "nonce-1",
      expiresAt: new Date(now.getTime() + 60_000),
      now,
    });
    expect(first).toBe(true);
    expect(replay).toBe(false);

    const expired = await consumeIntegrationOAuthStateNonce(db, {
      ...ws,
      subjectId: "subject-a",
      nonce: "expired",
      expiresAt: new Date(now.getTime() - 60_000),
      now: new Date(now.getTime() - 120_000),
    });
    expect(expired).toBe(true);
    const afterCleanup = await consumeIntegrationOAuthStateNonce(db, {
      ...ws,
      subjectId: "subject-a",
      nonce: "expired",
      expiresAt: new Date(now.getTime() + 60_000),
      now,
    });
    expect(afterCleanup).toBe(true);
  });
});

describe("personal GitHub refresh on stored connections", () => {
  // GitHub answers form-encoded unless JSON is requested and reports a
  // rejected grant as HTTP 200 with an error field.
  function githubTokenTransport(outcome: "token" | "bad_refresh_token") {
    return {
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const fields: Record<string, string> =
          outcome === "token"
            ? {
                access_token: "ghu_refreshed",
                expires_in: "28800",
                refresh_token: "ghr_rotated",
                refresh_token_expires_in: "15811200",
                scope: "repo",
                token_type: "bearer",
              }
            : { error: "bad_refresh_token", error_description: "incorrect" };
        if (new Headers(init?.headers).get("accept")?.includes("application/json")) {
          return Response.json(
            Object.fromEntries(
              Object.entries(fields).map(([k, v]) => [k, /^\d+$/.test(v) ? Number(v) : v]),
            ),
          );
        }
        return new Response(new URLSearchParams(fields).toString(), {
          headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        });
      }) as unknown as typeof fetch,
      dnsLookup: async () => [{ address: "140.82.121.3", family: 4 as const }],
    };
  }

  const clientId = "Ov23personal-client";
  const personalSettings = {
    ...settings,
    githubPersonalOauthEnabled: true,
    githubPersonalOauthClientId: clientId,
    githubPersonalOauthClientSecret: "personal-client-secret",
  } as Settings;

  async function expiredPersonalGitHubConnection() {
    const userId = `github-owner-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "GitHub owner",
    });
    const grant = access.workspaceGrants.find(
      (candidate) => candidate.workspaceId === access.defaultWorkspaceId,
    )!;
    await grantWorkspaceAccess(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId,
      permissions: ["workspace:admin"],
    });
    const metadata = {
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "59779138",
      githubUserId: "59779138",
      githubLogin: "octocat",
      oauthEnvironment: personalSettings.environment,
      oauthClientMarker: createHash("sha256").update(clientId).digest("hex").slice(0, 32),
      credentialBindingId: crypto.randomUUID(),
      connectedAt: "2026-11-02T09:19:18.000Z",
      lastVerifiedAt: "2026-11-02T09:19:18.000Z",
      disconnectedAt: null,
      refreshTokenExpiresAt: "2027-05-02T09:19:18.000Z",
    };
    const created = await persistProviderOAuthConnection(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId,
      visibleToSubjectId: subjectId,
      providerDomain: "github.com",
      kind: "oauth2",
      status: "active",
      credentialEncrypted: enc({
        access_token: "ghu_expired",
        refresh_token: "ghr_current",
        token_type: "Bearer",
        token_endpoint: "https://github.com/login/oauth/access_token",
        client_id: clientId,
        token_endpoint_auth_method: "client_secret_post",
        scope_parameter_supported: false,
      }),
      grantedScopes: ["repo"],
      expiresAt: new Date(Date.now() - 60_000),
      metadata,
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "59779138",
      createdBySubjectId: subjectId,
      requireLiveUserAuthority: true,
      requiredLiveUserPermission: "connections:write",
      allowCanonicalPersonalWorkspaceOwner: false,
    });
    return { connectionId: created!.id, workspaceId: grant.workspaceId, subjectId };
  }

  async function storedRow(connectionId: string) {
    const [row] = await admin<
      {
        status: string;
        authority_generation: string;
        last_refresh_at: Date | null;
        expires_at: Date | null;
        last_error: string | null;
      }[]
    >`select status, authority_generation, last_refresh_at, expires_at, last_error
      from connections where id = ${connectionId}`;
    return row!;
  }

  function resolveOnce(
    stored: Awaited<ReturnType<typeof expiredPersonalGitHubConnection>>,
    outcome: "token" | "bad_refresh_token",
  ) {
    return buildConnectionTokenResolver(db, personalSettings, undefined, {
      refreshTransport: githubTokenTransport(outcome),
    })({
      workspaceId: stored.workspaceId,
      subjectId: stored.subjectId,
      serverId: "github:personal",
      destinationUrl: "https://api.github.com/user",
      credentialTarget: "http_api",
      connectionRef: {
        connectionId: stored.connectionId,
        providerDomain: "github.com",
        kind: "oauth2",
        subjectScope: "subject",
        scopes: ["repo"],
      },
    });
  }

  test("an expired token refreshes and keeps its authority generation", async () => {
    if (!available) return;
    const stored = await expiredPersonalGitHubConnection();
    const before = await storedRow(stored.connectionId);

    const result = await resolveOnce(stored, "token");

    expect(result).toMatchObject({
      status: "ok",
      headers: { authorization: "Bearer ghu_refreshed" },
    });
    const after = await storedRow(stored.connectionId);
    expect(after.status).toBe("active");
    expect(after.last_refresh_at).not.toBeNull();
    expect(after.expires_at!.getTime()).toBeGreaterThan(Date.now());
    expect(after.authority_generation).toBe(before.authority_generation);
  });

  test("a refresh GitHub rejects moves the stored connection to needs_reauth", async () => {
    if (!available) return;
    const stored = await expiredPersonalGitHubConnection();

    const result = await resolveOnce(stored, "bad_refresh_token");

    expect(result).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
    const after = await storedRow(stored.connectionId);
    expect(after.status).toBe("needs_reauth");
    expect(after.last_error).toBe("connection refresh refused by the provider (bad_refresh_token)");
    const metadata = await getConnectionMetadata(
      db,
      stored.workspaceId,
      stored.connectionId,
      stored.subjectId,
    );
    expect(metadata?.status).toBe("needs_reauth");
  });
});

describe("buildConnectionTokenResolver", () => {
  test("fails closed before credential lookup for repository-scoped provider bindings", async () => {
    const { deps, counts } = resolverDeps();
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      serverId: "github",
      destinationUrl: "https://github.com/mcp",
      connectionRef: {
        connectionId: "github-installation-one",
        provider: "github",
        providerDomain: "github.com",
        kind: "app_install",
        selectedResources: [{ kind: "repository", id: "101" }],
      },
    });
    expect(result).toEqual({
      status: "auth_needed",
      reason: "resource_scope_unavailable",
      connectionId: "github-installation-one",
      provider: "github",
      providerDomain: "github.com",
      selectedResources: [{ kind: "repository", id: "101" }],
    });
    expect(counts.load).toBe(0);
    expect(counts.recordUsed).toBe(0);
  });

  test("pins direct integration credential lookup to its frozen authority generation", async () => {
    const { deps, counts } = resolverDeps({
      loadCredential: async (_db, _settings, input) => {
        counts.load += 1;
        counts.loadInputs.push(input);
        return brokerCredential({
          id: authorityIds.connectionId,
          accountId: authorityIds.organizationId,
          workspaceId: authorityIds.workspaceId,
          authorityGeneration: 8,
        });
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: authorityIds.workspaceId,
      serverId: "direct-api-integration",
      destinationUrl: "https://api.example.com/v1/items",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "api_key",
      },
      credentialTarget: "http_api",
      expectedAuthorityGeneration: 7,
    });

    expect(counts.loadInputs).toEqual([
      {
        workspaceId: authorityIds.workspaceId,
        providerDomain: "api.example.com",
        allowSubjectOwned: false,
        expectedAuthorityGeneration: 7,
        connectionId: authorityIds.connectionId,
        kind: "api_key",
      },
    ]);
    expect(result).toEqual({
      status: "auth_needed",
      reason: "missing_connection",
      providerDomain: "api.example.com",
    });
    expect(counts.recordUsed).toBe(0);
  });

  test("revalidates immutable connection authority before credential lookup", async () => {
    const { deps, counts } = resolverDeps({
      authorizeAcceptedUse: async () => ({
        status: "denied",
        reason: "connection_generation_changed",
      }),
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: authorityIds.workspaceId,
      serverId: "authority-denied",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "api_key",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(result).toEqual({
      status: "auth_needed",
      reason: "missing_connection",
      providerDomain: "api.example.com",
      connectionId: authorityIds.connectionId,
    });
    expect(counts.load).toBe(0);
    expect(counts.recordUsed).toBe(0);
  });

  test("pins credential lookup to the authorized generation and preserves attribution", async () => {
    const attribution = {
      organizationId: authorityIds.organizationId,
      workspaceId: authorityIds.workspaceId,
      sessionId: authorityIds.sessionId,
      connectionId: authorityIds.connectionId,
      connectionGeneration: 7,
      scope: "workspace" as const,
      ownerSubjectId: null,
      authorityId: null,
      grantId: null,
    };
    const { deps, counts } = resolverDeps({
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        originWorkspaceId: authorityIds.workspaceId,
        connectionKind: "api_key",
        attribution,
      }),
      loadCredential: async (_db, _settings, input) => {
        counts.load += 1;
        counts.loadInputs.push(input);
        return brokerCredential({
          id: authorityIds.connectionId,
          accountId: authorityIds.organizationId,
          workspaceId: authorityIds.workspaceId,
          authorityGeneration: 7,
        });
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: authorityIds.workspaceId,
      serverId: "authority-allowed",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "api_key",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(counts.loadInputs).toEqual([
      {
        workspaceId: authorityIds.workspaceId,
        providerDomain: "api.example.com",
        allowSubjectOwned: false,
        expectedAuthorityGeneration: 7,
        connectionId: authorityIds.connectionId,
        kind: "api_key",
      },
    ]);
    expect(result).toMatchObject({
      status: "ok",
      connectionId: authorityIds.connectionId,
      connectionUseAttribution: attribution,
    });
    expect(counts.recordUsed).toBe(1);
  });

  test("loads an authorized personal connection from its frozen origin workspace", async () => {
    const authority = { ownerSubjectId: "user:owner" };
    const attribution = {
      organizationId: authorityIds.organizationId,
      workspaceId: authorityIds.workspaceId,
      sessionId: authorityIds.sessionId,
      connectionId: authorityIds.connectionId,
      connectionGeneration: 7,
      scope: "user" as const,
      ownerSubjectId: authority.ownerSubjectId,
      authorityId: "00000000-0000-4000-8000-000000000108",
      grantId: null,
    };
    const { deps, counts } = resolverDeps({
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        originWorkspaceId:
          attribution.scope === "user" ? authorityIds.originWorkspaceId : authorityIds.workspaceId,
        connectionKind: "api_key",
        attribution,
      }),
      loadCredential: async (_db, _settings, input) => {
        counts.load += 1;
        counts.loadInputs.push(input);
        return brokerCredential({
          id: authorityIds.connectionId,
          accountId: authorityIds.organizationId,
          workspaceId: authorityIds.originWorkspaceId,
          subjectId: authority.ownerSubjectId,
          authorityGeneration: 7,
        });
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: authorityIds.workspaceId,
      serverId: "personal-cross-workspace",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "api_key",
        subjectScope: "subject",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(counts.loadInputs).toEqual([
      {
        workspaceId: authorityIds.originWorkspaceId,
        providerDomain: "api.example.com",
        allowSubjectOwned: true,
        subjectId: authority.ownerSubjectId,
        expectedAuthorityGeneration: 7,
        connectionId: authorityIds.connectionId,
        kind: "api_key",
      },
    ]);
    expect(result).toMatchObject({
      status: "ok",
      connectionId: authorityIds.connectionId,
      connectionUseAttribution: attribution,
    });
  });

  test("rejects a credential whose authority generation changed after authorization", async () => {
    const { deps, counts } = resolverDeps({
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        originWorkspaceId: authorityIds.workspaceId,
        connectionKind: "api_key",
        attribution: {
          organizationId: authorityIds.organizationId,
          workspaceId: authorityIds.workspaceId,
          sessionId: authorityIds.sessionId,
          connectionId: authorityIds.connectionId,
          connectionGeneration: 7,
          scope: "workspace",
          ownerSubjectId: null,
          authorityId: null,
          grantId: null,
        },
      }),
      loadCredential: async (_db, _settings, input) => {
        counts.load += 1;
        counts.loadInputs.push(input);
        return brokerCredential({
          id: authorityIds.connectionId,
          accountId: authorityIds.organizationId,
          workspaceId: authorityIds.workspaceId,
          authorityGeneration: 8,
        });
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: authorityIds.workspaceId,
      serverId: "authority-raced",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "api_key",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(result).toEqual({
      status: "auth_needed",
      reason: "missing_connection",
      providerDomain: "api.example.com",
    });
    expect(counts.load).toBe(1);
    expect(counts.recordUsed).toBe(0);
  });

  test("materializes api_key headers and records usage", async () => {
    const { deps, counts } = resolverDeps();
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      subjectId: "subject-a",
      serverId: "srv_1",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: { providerDomain: "api.example.com", kind: "api_key", scopes: [] },
    });
    expect(result).toEqual({
      status: "ok",
      headers: { authorization: "Bearer A" },
      connectionId: "conn_1",
      connectionVersion: 1,
      expiresAt: null,
    });
    expect(counts.recordUsed).toBe(1);
    expect(counts.loadInputs[0]).toMatchObject({
      allowSubjectOwned: false,
      providerDomain: "api.example.com",
      kind: "api_key",
    });
    expect(counts.loadInputs[0]).not.toHaveProperty("subjectId");
  });

  test("preflights a still-valid OAuth credential without refreshing or recording usage", async () => {
    const now = new Date("2026-09-03T12:00:00.000Z");
    const credential = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(now.getTime() + 30_000),
    });
    const { deps, counts } = resolverDeps({
      now: () => now,
      loadCredential: async () => credential,
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);

    await expect(
      resolver({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
        credentialResolutionMode: "preflight",
      }),
    ).resolves.toMatchObject({
      status: "ok",
      headers: { authorization: "Bearer AC" },
      connectionId: "conn_oauth",
    });
    expect(counts.refresh).toBe(0);
    expect(counts.recordRefresh).toBe(0);
    expect(counts.recordUsed).toBe(0);
  });

  test("fails expired OAuth preflight without contacting the token endpoint or recording usage", async () => {
    const now = new Date("2026-09-03T12:00:00.000Z");
    const credential = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(now.getTime() - 1),
    });
    const { deps, counts } = resolverDeps({
      now: () => now,
      loadCredential: async () => credential,
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);

    await expect(
      resolver({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
        credentialResolutionMode: "preflight",
      }),
    ).resolves.toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
      connectionId: "conn_oauth",
    });
    expect(counts.refresh).toBe(0);
    expect(counts.recordRefresh).toBe(0);
    expect(counts.recordUsed).toBe(0);
  });

  test("materializes bounded query/cookie API-key placements but never sends them to MCP", async () => {
    const credential = brokerCredential({
      credential: {
        placements: [
          { carrier: "header", name: "X-Client", value: "client-secret" },
          { carrier: "query", name: "api_key", value: "query-secret" },
          { carrier: "cookie", name: "session_key", value: "cookie-secret" },
        ],
      },
    });
    const { deps, counts } = resolverDeps({ loadCredential: async () => credential });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const apiResult = await resolver({
      workspaceId: "ws_1",
      serverId: "inventory-api",
      destinationUrl: "https://api.example.com/v1/items",
      credentialTarget: "http_api",
      connectionRef: { providerDomain: "api.example.com", kind: "api_key" },
    });
    expect(apiResult).toEqual({
      status: "ok",
      headers: { "X-Client": "client-secret" },
      placements: [
        { carrier: "header", name: "X-Client", value: "client-secret" },
        { carrier: "query", name: "api_key", value: "query-secret" },
        { carrier: "cookie", name: "session_key", value: "cookie-secret" },
      ],
      connectionId: "conn_1",
      connectionVersion: 1,
      expiresAt: null,
    });
    expect(counts.recordUsed).toBe(1);

    const mcpResult = await resolver({
      workspaceId: "ws_1",
      serverId: "inventory-mcp",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: { providerDomain: "api.example.com", kind: "api_key" },
    });
    expect(mcpResult).toEqual({
      status: "auth_needed",
      reason: "unsupported_auth",
      providerDomain: "api.example.com",
      connectionId: "conn_1",
    });
    expect(counts.recordUsed).toBe(1);
  });

  test("rejects duplicate, forbidden, and injected stored placements without exposing secrets", async () => {
    for (const placements of [
      [
        { carrier: "query", name: "api_key", value: "first-secret" },
        { carrier: "query", name: "api_key", value: "second-secret" },
      ],
      [{ carrier: "header", name: "Host", value: "forbidden-secret" }],
      [{ carrier: "cookie", name: "session_key", value: "secret; injected=yes" }],
      [{ carrier: "query", name: "api_key", value: "secret\r\nleak" }],
    ]) {
      const { deps, counts } = resolverDeps({
        loadCredential: async () => brokerCredential({ credential: { placements } }),
      });
      const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
      const result = await resolver({
        workspaceId: "ws_1",
        serverId: "inventory-api",
        destinationUrl: "https://api.example.com/v1/items",
        credentialTarget: "http_api",
        connectionRef: { providerDomain: "api.example.com", kind: "api_key" },
      });
      expect(result).toEqual({
        status: "auth_needed",
        reason: "refresh_failed",
        providerDomain: "api.example.com",
        connectionId: "conn_1",
      });
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(counts.recordUsed).toBe(0);
    }
  });

  test("Slack API bridge keeps exact owner/resource binding and normalizes legacy comma grants", async () => {
    const credential = brokerCredential({
      id: "slack-personal",
      subjectId: "subject-a",
      providerDomain: "slack.com",
      kind: "oauth2",
      credential: {
        access_token: "slack-user-token",
        mcp_url: "https://mcp.slack.com/mcp",
        resource: "https://mcp.slack.com/mcp",
      },
      grantedScopes: ["channels:read,channels:history,chat:write"],
    });
    const { deps, counts } = resolverDeps({ loadCredential: async () => credential });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const connectionRef = {
      connectionId: credential.id,
      providerDomain: "slack.com",
      kind: "oauth2" as const,
      subjectScope: "subject" as const,
      resource: "https://mcp.slack.com/mcp",
      scopes: ["channels:history"],
    };
    const request = {
      workspaceId: "ws_1",
      subjectId: "subject-a",
      serverId: "slack",
      destinationUrl: "https://slack.com/api/conversations.history",
      connectionRef,
    };
    await expect(resolver(request)).resolves.toMatchObject({
      status: "ok",
      connectionId: "slack-personal",
      grantedScopes: ["channels:history", "channels:read", "chat:write"],
    });
    // Private bytes for a files.info result use the same reviewed user grant.
    for (const destinationUrl of [
      "https://slack.com/api/files.info",
      "https://files.slack.com/files-pri/T123-F123/download/report.pdf",
    ]) {
      await expect(resolver({ ...request, destinationUrl })).resolves.toMatchObject({
        status: "ok",
        connectionId: "slack-personal",
      });
    }
    const used = counts.recordUsed;
    for (const destinationUrl of [
      "https://slack.com/api/admin.users.remove",
      "https://slack.com/api/search.all",
      "https://slack.com/other",
      "https://evil.slack.com/api/chat.postMessage",
      "http://slack.com/api/chat.postMessage",
      "https://slack.com:444/api/chat.postMessage",
      "https://attacker@slack.com/api/chat.postMessage",
      "https://files.slack.com/other/T123-F123/report.pdf",
      "https://files.slack.com.evil.test/files-pri/T123-F123/report.pdf",
      "http://files.slack.com/files-pri/T123-F123/report.pdf",
      "https://files.slack.com:444/files-pri/T123-F123/report.pdf",
      "https://attacker@files.slack.com/files-pri/T123-F123/report.pdf",
      "https://slack-files.com/files-pri/T123-F123/report.pdf",
    ]) {
      await expect(resolver({ ...request, destinationUrl })).resolves.toMatchObject({
        status: "auth_needed",
      });
    }
    await expect(resolver({ ...request, subjectId: "subject-b" })).resolves.toMatchObject({
      status: "auth_needed",
    });
    await expect(
      resolver({
        ...request,
        connectionRef: { ...connectionRef, resource: "https://another.example/mcp" },
      }),
    ).resolves.toMatchObject({ status: "auth_needed" });
    expect(counts.recordUsed).toBe(used);
  });

  test("binds an official Gmail MCP OAuth row to only Gmail REST users/me", async () => {
    const gmailCredential = brokerCredential({
      id: "gmail-connection",
      subjectId: "subject-a",
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2",
      credential: {
        access_token: "gmail-access-token",
        token_type: "Bearer",
        mcp_url: "https://gmailmcp.googleapis.com/mcp/v1",
        resource: "https://gmailmcp.googleapis.com/mcp/v1",
      },
      grantedScopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.compose",
        "https://www.googleapis.com/auth/gmail.modify",
      ],
    });
    const { deps, counts } = resolverDeps({ loadCredential: async () => gmailCredential });
    // The Gmail REST bridge is the unconditional sole execution path (no
    // deployment flag): the exact users/me exception always applies.
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const connectionRef = {
      providerDomain: "gmailmcp.googleapis.com",
      kind: "oauth2" as const,
      subjectScope: "subject" as const,
    };

    await expect(
      resolver({
        workspaceId: "ws_1",
        subjectId: "subject-a",
        serverId: "gmail",
        toolName: "list_labels",
        destinationUrl: "https://gmail.googleapis.com/gmail/v1/users/me/labels",
        connectionRef,
      }),
    ).resolves.toMatchObject({
      status: "ok",
      connectionId: "gmail-connection",
      headers: { authorization: "Bearer gmail-access-token" },
    });
    expect(counts.recordUsed).toBe(1);

    for (const destinationUrl of [
      "https://gmail.googleapis.com/gmail/v1/users/another-user/labels",
      "https://gmail.googleapis.com/calendar/v3/calendars",
      "https://evil.gmail.googleapis.com/gmail/v1/users/me/labels",
    ]) {
      await expect(
        resolver({
          workspaceId: "ws_1",
          subjectId: "subject-a",
          serverId: "gmail",
          destinationUrl,
          connectionRef,
        }),
      ).resolves.toMatchObject({ status: "auth_needed", reason: "missing_connection" });
    }
    expect(counts.recordUsed).toBe(1);
  });

  test("subject refs require a concrete owner and reject a faulty cross-subject loader", async () => {
    const { deps, counts } = resolverDeps();
    deps.loadCredential = async (_db, _settings, input) => {
      counts.load += 1;
      counts.loadInputs.push(input);
      return brokerCredential({
        id: "conn-bob",
        subjectId: "subject-bob",
        providerDomain: "slack.com",
        kind: "oauth2",
      });
    };
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const noSubject = await resolver({
      workspaceId: "ws_1",
      serverId: "slack",
      destinationUrl: "https://slack.com/mcp",
      connectionRef: {
        providerDomain: "slack.com",
        kind: "oauth2",
        subjectScope: "subject",
      },
    });
    expect(noSubject).toMatchObject({
      status: "auth_needed",
      reason: "personal_authority_unavailable",
    });
    expect(counts.load).toBe(0);

    const wrongOwner = await resolver({
      workspaceId: "ws_1",
      subjectId: "subject-alice",
      serverId: "slack",
      destinationUrl: "https://slack.com/mcp",
      connectionRef: {
        providerDomain: "slack.com",
        kind: "oauth2",
        subjectScope: "subject",
      },
    });
    expect(wrongOwner).toMatchObject({ status: "auth_needed", reason: "missing_connection" });
    expect(counts.load).toBe(1);
    expect(counts.loadInputs[0]).toMatchObject({
      allowSubjectOwned: true,
      subjectId: "subject-alice",
      providerDomain: "slack.com",
      kind: "oauth2",
    });
    expect(counts.recordUsed).toBe(0);
  });

  test("returns auth_needed for missing scopes without exposing credential material", async () => {
    const { deps, counts } = resolverDeps({
      loadCredential: async () => brokerCredential({ grantedScopes: ["read"] }),
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      serverId: "srv_1",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        providerDomain: "api.example.com",
        kind: "api_key",
        scopes: ["read", "write"],
      },
    });
    expect(result).toEqual({
      status: "auth_needed",
      reason: "insufficient_scope",
      providerDomain: "api.example.com",
      connectionId: "conn_1",
      scopes: ["write"],
    });
    expect(JSON.stringify(result)).not.toContain("Bearer");
    expect(counts.recordUsed).toBe(0);
  });

  test("accepts canonical Google userinfo scopes for Gmail shorthand requests", async () => {
    const { deps, counts } = resolverDeps({
      loadCredential: async () =>
        brokerCredential({
          id: "gmail-connection",
          subjectId: "subject-a",
          providerDomain: "gmail.googleapis.com",
          kind: "oauth2",
          credential: { access_token: "gmail-access-token", token_type: "Bearer" },
          grantedScopes: [
            "openid",
            "https://www.googleapis.com/auth/userinfo.email",
            "https://www.googleapis.com/auth/userinfo.profile",
            "https://mail.google.com/",
          ],
        }),
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      subjectId: "subject-a",
      serverId: "gmail-account",
      destinationUrl: "https://gmail.googleapis.com/gmail/v1/users/me/profile",
      credentialTarget: "http_api",
      connectionRef: {
        connectionId: "gmail-connection",
        providerDomain: "gmail.googleapis.com",
        kind: "oauth2",
        subjectScope: "subject",
        scopes: ["email", "profile", "openid", "https://mail.google.com/"],
      },
    });

    expect(result).toMatchObject({
      status: "ok",
      connectionId: "gmail-connection",
      headers: { authorization: "Bearer gmail-access-token" },
    });
    expect(counts.recordUsed).toBe(1);
  });

  test("single-flight refresh coalesces concurrent forced oauth refreshes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let persisted = false;
    const stale = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(Date.now() - 1_000),
      grantedScopes: ["read"],
      version: 7,
    });
    const refreshed = brokerCredential({
      ...stale,
      credential: { access_token: "AC2", refresh_token: "RF2", token_type: "Bearer" },
      expiresAt: new Date(Date.now() + 3_600_000),
      version: 8,
    });
    const { deps, counts } = resolverDeps({
      loadCredential: async () => {
        return persisted ? refreshed : stale;
      },
      recordRefresh: async (_db, input) => {
        counts.recordRefresh += 1;
        counts.refreshInputs.push({ id: input.id, version: input.version });
        persisted = true;
        return true;
      },
      refresh: async (cred) => {
        counts.refresh += 1;
        await gate;
        return {
          credential: { ...cred.credential, access_token: "AC2", refresh_token: "RF2" },
          expiresAt: refreshed.expiresAt,
          grantedScopes: ["read"],
        };
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const both = Promise.all([
      resolver({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2", scopes: ["read"] },
        forceRefresh: true,
      }),
      resolver({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2", scopes: ["read"] },
        forceRefresh: true,
      }),
    ]);
    release();
    const results = await both;
    expect(counts.refresh).toBe(1);
    expect(counts.recordRefresh).toBe(1);
    expect(counts.refreshInputs).toEqual([{ id: "conn_oauth", version: 7 }]);
    expect(results).toEqual([
      {
        status: "ok",
        headers: { authorization: "Bearer AC2" },
        connectionId: "conn_oauth",
        connectionVersion: 8,
        // The provider's actual OAuth grants, for per-tool gating.
        grantedScopes: ["read"],
        expiresAt: refreshed.expiresAt,
      },
      {
        status: "ok",
        headers: { authorization: "Bearer AC2" },
        connectionId: "conn_oauth",
        connectionVersion: 8,
        grantedScopes: ["read"],
        expiresAt: refreshed.expiresAt,
      },
    ]);
  });

  test.each(["revoked", "replaced"] as const)(
    "refresh does not exchange credentials %s while waiting for the lease",
    async (change) => {
      const stale = brokerCredential({
        id: `waiting-${change}`,
        providerDomain: "oauth.example.com",
        kind: "oauth2",
        credential: { access_token: "old", refresh_token: "old-refresh" },
        expiresAt: new Date(Date.now() - 1_000),
        authorityGeneration: 1,
      });
      let current = stale;
      const { deps, counts } = resolverDeps({
        loadCredential: async () => current,
        withRefreshLease: async () => {
          current =
            change === "revoked"
              ? { ...stale, status: "revoked" }
              : { ...stale, authorityGeneration: 2, version: stale.version + 1 };
          return { status: "changed" };
        },
      });
      const result = await buildConnectionTokenResolver(
        {} as Database,
        settings,
        deps,
      )({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: {
          providerDomain: "oauth.example.com",
          kind: "oauth2",
          connectionId: stale.id,
        },
        forceRefresh: true,
      });
      expect(result.status).toBe("auth_needed");
      expect(counts.refresh).toBe(0);
      expect(counts.recordRefresh).toBe(0);
      expect(counts.recordUsed).toBe(0);
    },
  );

  test("a transient refresh failure (AS 5xx / network) does not poison the connection", async () => {
    const stale = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(Date.now() - 1_000),
      version: 3,
    });
    const { deps, counts } = resolverDeps({
      loadCredential: async () => stale,
      refresh: async () => {
        counts.refresh += 1;
        throw new ConnectionRefreshHttpError(503);
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      serverId: "srv_1",
      destinationUrl: "https://oauth.example.com/mcp",
      connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
    });
    expect(result).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
      connectionId: "conn_oauth",
    });
    expect(counts.status).toBe(0);
  });

  test.each([
    ["the token endpoint is down", new ConnectionRefreshHttpError(503), 30_000, "ok"],
    ["there is nothing to refresh with", new ConnectionNotRefreshableError("none"), 30_000, "ok"],
    ["the token ran out", new ConnectionRefreshHttpError(503), -1_000, "auth_needed"],
    [
      "the grant is refused",
      new ConnectionRefreshHttpError(400, "invalid_grant"),
      30_000,
      "auth_needed",
    ],
    ["the connection was revoked", new ConnectionRefreshHttpError(503), 30_000, "revoked"],
    ["another worker refreshed it", new ConnectionRefreshHttpError(503), -1_000, "newer"],
  ] as const)(
    "an early refresh failing because %s uses the token only while it is valid",
    async (_, error, remainingMs, expected) => {
      const stale = brokerCredential({
        id: "conn_oauth",
        providerDomain: "oauth.example.com",
        kind: "oauth2",
        credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
        expiresAt: new Date(Date.now() + remainingMs),
        version: 3,
      });
      let current = stale;
      const { deps, counts } = resolverDeps({
        now: () => new Date(),
        loadCredential: async () => current,
        refresh: async () => {
          counts.refresh += 1;
          if (expected === "revoked") current = { ...stale, status: "revoked" };
          if (expected === "newer")
            current = {
              ...stale,
              version: 4,
              credential: { ...stale.credential, access_token: "NEW" },
              expiresAt: new Date(Date.now() + 3_600_000),
            };
          throw error;
        },
      });
      const result = await buildConnectionTokenResolver(
        {} as Database,
        settings,
        deps,
      )({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
      });
      expect(counts.refresh).toBe(1);
      const token = { ok: "AC", newer: "NEW", auth_needed: null, revoked: null }[expected];
      expect(result.status).toBe(token ? "ok" : "auth_needed");
      if (result.status === "ok")
        expect(result.headers).toEqual({ authorization: `Bearer ${token}` });
    },
  );

  test("a 429 from the token endpoint is transient — no needs_reauth", async () => {
    const stale = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(Date.now() - 1_000),
      version: 3,
    });
    const { deps, counts } = resolverDeps({
      loadCredential: async () => stale,
      refresh: async () => {
        counts.refresh += 1;
        throw new ConnectionRefreshHttpError(429);
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      serverId: "srv_1",
      destinationUrl: "https://oauth.example.com/mcp",
      connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
    });
    expect(result).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
    expect(counts.status).toBe(0);
  });

  test.each([
    ["the token endpoint is down", true, new ConnectionRefreshHttpError(503)],
    ["the token endpoint is unreachable", true, new TypeError("fetch failed")],
    ["the grant is rejected", false, new ConnectionRefreshHttpError(400, "invalid_grant")],
    [
      "there is nothing to refresh with",
      false,
      new ConnectionNotRefreshableError("connection has no refresh token endpoint"),
    ],
  ] as const)(
    "a forced refresh failing because %s is transient: %p",
    async (_, transient, error) => {
      const stale = brokerCredential({
        id: "conn_oauth",
        providerDomain: "oauth.example.com",
        kind: "oauth2",
        credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
        version: 3,
      });
      const { deps } = resolverDeps({
        loadCredential: async () => stale,
        refresh: async () => {
          throw error;
        },
      });
      const reported: string[] = [];
      const result = await buildConnectionTokenResolver({} as Database, settings, deps, {
        onTransientRefreshFailure: ({ connectionId }) => reported.push(connectionId),
      })({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
        forceRefresh: true,
      });
      expect(result).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
      expect(reported).toEqual(transient ? ["conn_oauth"] : []);
    },
  );

  test("refresh token POST rejects redirects without marking needs_reauth", async () => {
    let redirectTargetHits = 0;
    const redirectTarget = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        redirectTargetHits += 1;
        return Response.json({
          access_token: "redirected-token",
          token_type: "Bearer",
          expires_in: 3600,
        });
      },
    });
    let tokenHits = 0;
    let tokenRequestBody: URLSearchParams | null = null;
    const tokenEndpoint = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        tokenHits += 1;
        tokenRequestBody = new URLSearchParams(await request.text());
        return new Response("", {
          status: 302,
          headers: { location: `http://127.0.0.1:${redirectTarget.port}/capture` },
        });
      },
    });
    try {
      const stale = brokerCredential({
        id: "conn_oauth",
        providerDomain: "oauth.example.com",
        kind: "oauth2",
        credential: {
          access_token: "AC",
          refresh_token: "RF",
          token_type: "Bearer",
          token_endpoint: `http://127.0.0.1:${tokenEndpoint.port}/token`,
        },
        expiresAt: new Date(Date.now() - 1_000),
        version: 3,
      });
      let observedError: unknown;
      const { deps, counts } = resolverDeps({
        loadCredential: async () => stale,
        refresh: async (cred, ref) => {
          counts.refresh += 1;
          try {
            return await refreshOAuthConnectionCredential(cred, ref, settings);
          } catch (error) {
            observedError = error;
            throw error;
          }
        },
      });
      const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
      const result = await resolver({
        workspaceId: "ws_1",
        serverId: "srv_1",
        destinationUrl: "https://oauth.example.com/mcp",
        connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
      });
      expect(result).toMatchObject({
        status: "auth_needed",
        reason: "refresh_failed",
        connectionId: "conn_oauth",
      });
      expect(observedError).toBeInstanceOf(ConnectionRefreshHttpError);
      expect((observedError as ConnectionRefreshHttpError).httpStatus).toBe(302);
      expect(counts.status).toBe(0);
      expect(tokenHits).toBe(1);
      expect(tokenRequestBody!.get("grant_type")).toBe("refresh_token");
      expect(tokenRequestBody!.get("refresh_token")).toBe("RF");
      expect(redirectTargetHits).toBe(0);
    } finally {
      tokenEndpoint.stop(true);
      redirectTarget.stop(true);
    }
  });

  test("public-client refresh sends client_id from the credential bundle", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: URLSearchParams | null = null;
    let capturedSignal: AbortSignal | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = new URLSearchParams(String(init?.body));
      capturedSignal = init?.signal ?? null;
      return new Response(
        JSON.stringify({ access_token: "AC2", token_type: "Bearer", expires_in: 3600 }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof fetch;
    try {
      const refreshed = await refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_type: "Bearer",
            token_endpoint: "https://as.example.com/token",
            client_id: "https://opengeni.example.com/v1/integrations/oauth/client-metadata.json",
          },
        }),
        { providerDomain: "oauth.example.com", kind: "oauth2" },
        settings,
        {
          fetchImpl: globalThis.fetch,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        },
      );
      expect(refreshed.credential).toMatchObject({ access_token: "AC2" });
      expect(capturedBody!.get("client_id")).toBe(
        "https://opengeni.example.com/v1/integrations/oauth/client-metadata.json",
      );
      expect(capturedBody!.get("grant_type")).toBe("refresh_token");
      expect(capturedSignal).toBeInstanceOf(AbortSignal);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Microsoft refresh preserves offline access without restoring missing API scopes", async () => {
    const refreshed = await refreshOAuthConnectionCredential(
      brokerCredential({
        kind: "oauth2",
        credential: {
          access_token: "AC",
          refresh_token: "RF",
          token_endpoint: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
          client_id: "microsoft-client",
          scope: "offline_access User.Read Mail.Send",
        },
      }),
      { providerDomain: "graph.microsoft.com", kind: "oauth2" },
      settings,
      {
        fetchImpl: async () =>
          Response.json({
            access_token: "AC2",
            scope: "User.Read",
            expires_in: 3600,
          }),
        dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      },
    );
    expect(refreshed.grantedScopes).toEqual(["User.Read", "offline_access"]);
    expect(refreshed.credential).toMatchObject({
      refresh_token: "RF",
      scope: "User.Read offline_access",
    });
  });

  test("provider credentials may request a JSON OAuth refresh body", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> | null = null;
    let capturedContentType: string | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedContentType = new Headers(init?.headers).get("content-type");
      return Response.json({
        access_token: "AC2",
        refresh_token: "RF2",
        token_type: "Bearer",
        expires_in: 3600,
      });
    }) as typeof fetch;
    try {
      const refreshed = await refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_endpoint: "https://auth.atlassian.com/oauth/token",
            client_id: "client-id",
            client_secret: "client-secret",
            token_endpoint_auth_method: "client_secret_post",
            token_request_encoding: "json",
          },
        }),
        { providerDomain: "api.atlassian.com", kind: "oauth2" },
        settings,
        {
          fetchImpl: globalThis.fetch,
          dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
        },
      );
      expect(String(capturedContentType)).toBe("application/json");
      expect(capturedBody as Record<string, unknown> | null).toEqual({
        grant_type: "refresh_token",
        refresh_token: "RF",
        client_id: "client-id",
        client_secret: "client-secret",
      });
      expect(refreshed.credential).toMatchObject({
        access_token: "AC2",
        refresh_token: "RF2",
        token_request_encoding: "json",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("Google-compatible refresh omits the unsupported resource parameter", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: URLSearchParams | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = new URLSearchParams(String(init?.body));
      return Response.json({ access_token: "AC2", token_type: "Bearer", expires_in: 3600 });
    }) as typeof fetch;
    try {
      const refreshed = await refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_type: "Bearer",
            token_endpoint: "https://oauth2.googleapis.com/token",
            client_id: "google-client-id",
            client_secret: "google-client-secret",
            token_endpoint_auth_method: "client_secret_post",
            resource: "https://gmailmcp.googleapis.com/mcp/v1",
            resource_parameter_supported: false,
          },
        }),
        {
          providerDomain: "gmailmcp.googleapis.com",
          kind: "oauth2",
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
        },
        settings,
        {
          fetchImpl: globalThis.fetch,
          dnsLookup: async () => [{ address: "142.250.74.106", family: 4 }],
        },
      );

      expect(capturedBody!.get("resource")).toBeNull();
      expect(capturedBody!.get("client_id")).toBe("google-client-id");
      expect(capturedBody!.get("client_secret")).toBe("google-client-secret");
      expect(refreshed.credential).toMatchObject({
        access_token: "AC2",
        resource: "https://gmailmcp.googleapis.com/mcp/v1",
        resource_parameter_supported: false,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("personal GitHub refresh is endpoint-bound and preserves the exact repo scope", async () => {
    const originalFetch = globalThis.fetch;
    let capturedBody: URLSearchParams | null = null;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBody = new URLSearchParams(String(init?.body));
      return Response.json({
        access_token: "AC2",
        refresh_token: "RF2",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token_expires_in: 7200,
        scope: "repo",
      });
    }) as typeof fetch;
    try {
      const refreshed = await refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_endpoint: "https://github.com/login/oauth/access_token",
            client_id: "github-client-id",
            token_endpoint_auth_method: "client_secret_post",
            scope_parameter_supported: false,
          },
          providerDomain: "github.com",
          metadata: {
            credentialRole: "opengeni_github_personal",
            providerFamily: "github",
            providerPrincipalId: "123456",
            githubUserId: "123456",
            githubLogin: "octocat",
            oauthEnvironment: settings.environment,
            oauthClientMarker: createHash("sha256")
              .update("github-client-id")
              .digest("hex")
              .slice(0, 32),
            credentialBindingId: "6acc52e1-2952-4da4-9e0e-f45872f661b2",
            connectedAt: "2026-08-21T00:00:00.000Z",
            lastVerifiedAt: "2026-08-21T00:00:00.000Z",
          },
        }),
        {
          providerDomain: "github.com",
          kind: "oauth2",
          scopes: ["repo"],
        },
        {
          ...settings,
          githubPersonalOauthEnabled: true,
          githubPersonalOauthClientId: "github-client-id",
          githubPersonalOauthClientSecret: "github-client-secret",
        },
        {
          fetchImpl: globalThis.fetch,
          dnsLookup: async () => [{ address: "140.82.121.3", family: 4 }],
        },
      );

      expect(capturedBody!.get("scope")).toBeNull();
      expect(capturedBody!.get("client_id")).toBe("github-client-id");
      expect(capturedBody!.get("client_secret")).toBe("github-client-secret");
      expect(refreshed.grantedScopes).toEqual(["repo"]);
      expect(refreshed.credential).toMatchObject({
        access_token: "AC2",
        refresh_token: "RF2",
        scope_parameter_supported: false,
      });
      expect(refreshed.credential.client_secret).toBeUndefined();
      expect(refreshed.credential.refresh_token_expires_at).toEqual(expect.any(String));
      expect(refreshed.metadata).toMatchObject({
        refreshTokenExpiresAt: expect.any(String),
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("personal GitHub refresh rejects hostile endpoints and widened scopes", async () => {
    let requests = 0;
    const personalMetadata = {
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "123456",
      githubUserId: "123456",
      githubLogin: "octocat",
      oauthEnvironment: settings.environment,
      oauthClientMarker: createHash("sha256").update("github-client-id").digest("hex").slice(0, 32),
      credentialBindingId: "6acc52e1-2952-4da4-9e0e-f45872f661b2",
      connectedAt: "2026-08-21T00:00:00.000Z",
      lastVerifiedAt: "2026-08-21T00:00:00.000Z",
    };
    const personalSettings = {
      ...settings,
      githubPersonalOauthEnabled: true,
      githubPersonalOauthClientId: "github-client-id",
      githubPersonalOauthClientSecret: "github-client-secret",
    };
    const input = {
      providerDomain: "github.com",
      kind: "oauth2" as const,
      scopes: ["repo"],
    };
    const transport = {
      fetchImpl: (async () => {
        requests += 1;
        return Response.json({
          access_token: "AC2",
          refresh_token: "RF2",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "repo,read:user",
        });
      }) as unknown as typeof fetch,
      dnsLookup: async () => [{ address: "140.82.121.3", family: 4 as const }],
    };

    await expect(
      refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          providerDomain: "github.com",
          metadata: personalMetadata,
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_endpoint: "https://attacker.example/token",
            client_id: "github-client-id",
            token_endpoint_auth_method: "client_secret_post",
            scope_parameter_supported: false,
          },
        }),
        input,
        personalSettings,
        transport,
      ),
    ).rejects.toBeInstanceOf(ConnectionRefreshHttpError);
    expect(requests).toBe(0);

    await expect(
      refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          providerDomain: "github.com",
          metadata: personalMetadata,
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_endpoint: "https://github.com/login/oauth/access_token",
            client_id: "github-client-id",
            token_endpoint_auth_method: "client_secret_post",
            scope_parameter_supported: false,
          },
        }),
        input,
        personalSettings,
        transport,
      ),
    ).rejects.toBeInstanceOf(ConnectionRefreshHttpError);
    expect(requests).toBe(1);
  });

  test("a rejected refresh grant (4xx) marks the connection needs_reauth", async () => {
    const stale = brokerCredential({
      id: "conn_oauth",
      providerDomain: "oauth.example.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(Date.now() - 1_000),
      version: 3,
    });
    const { deps, counts } = resolverDeps({
      loadCredential: async () => stale,
      refresh: async () => {
        counts.refresh += 1;
        throw new ConnectionRefreshHttpError(400);
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps);
    const result = await resolver({
      workspaceId: "ws_1",
      serverId: "srv_1",
      destinationUrl: "https://oauth.example.com/mcp",
      connectionRef: { providerDomain: "oauth.example.com", kind: "oauth2" },
    });
    expect(result).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
      connectionId: "conn_oauth",
    });
    expect(counts.status).toBe(1);
  });

  test("permanent refresh failure updates the exact personal connection in its origin workspace", async () => {
    const authority = {
      ...authorityIds,
      targetWorkspaceId: authorityIds.workspaceId,
      targetSessionId: authorityIds.sessionId,
      ownerSubjectId: "user:owner",
      connectionGeneration: 7,
      providerDomain: "api.example.com",
    };
    const stale = brokerCredential({
      id: authority.connectionId,
      accountId: authority.organizationId,
      workspaceId: authority.originWorkspaceId,
      subjectId: authority.ownerSubjectId,
      kind: "oauth2",
      credential: { access_token: "expired", refresh_token: "rejected" },
      expiresAt: new Date(Date.now() - 1_000),
      authorityGeneration: authority.connectionGeneration,
      version: 13,
    });
    const writes: Array<Parameters<ConnectionBrokerDeps["setStatus"]>> = [];
    const { deps, counts } = resolverDeps({
      authorizeAcceptedUse: async () => ({
        status: "authorized",
        originWorkspaceId: authority.originWorkspaceId,
        connectionKind: "oauth2",
        attribution: {
          organizationId: authority.organizationId,
          workspaceId: authority.targetWorkspaceId,
          sessionId: authority.targetSessionId,
          connectionId: authority.connectionId,
          connectionGeneration: authority.connectionGeneration,
          scope: "user",
          ownerSubjectId: authority.ownerSubjectId,
          authorityId: "00000000-0000-4000-8000-000000000108",
          grantId: null,
        },
      }),
      loadCredential: async () => stale,
      refresh: async () => {
        throw new ConnectionRefreshHttpError(400, "invalid_grant");
      },
      setStatus: async (...args) => {
        writes.push(args);
        return true;
      },
    });
    const database = {} as Database;
    const result = await buildConnectionTokenResolver(
      database,
      settings,
      deps,
    )({
      workspaceId: authority.targetWorkspaceId,
      serverId: "personal-cross-workspace",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authority.connectionId,
        providerDomain: authority.providerDomain,
        kind: "oauth2",
        subjectScope: "subject",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(result).toMatchObject({ status: "auth_needed", connectionId: stale.id });
    expect(writes).toHaveLength(1);
    expect(writes[0]![1]).toBe(authority.originWorkspaceId);
    expect(writes[0]![2]).toBe("needs_reauth");
    expect(writes[0]![4]).toEqual({
      id: stale.id,
      version: 13,
      subjectId: authority.ownerSubjectId,
    });
    expect(counts.recordUsed).toBe(0);
  });

  test("tells the owner hook once, only when this resolve moved the connection to needs_reauth", async () => {
    const stale = () =>
      brokerCredential({
        id: authorityIds.connectionId,
        accountId: authorityIds.organizationId,
        workspaceId: authorityIds.originWorkspaceId,
        subjectId: "user:owner",
        providerDomain: "api.example.com",
        kind: "oauth2",
        credential: { access_token: "expired", refresh_token: "rejected" },
        expiresAt: new Date(Date.now() - 1_000),
        authorityGeneration: 7,
        version: 13,
      });
    const authorizeAcceptedUse: ConnectionBrokerDeps["authorizeAcceptedUse"] = async () => ({
      status: "authorized",
      originWorkspaceId: authorityIds.originWorkspaceId,
      connectionKind: "oauth2",
      attribution: {
        organizationId: authorityIds.organizationId,
        workspaceId: authorityIds.workspaceId,
        sessionId: authorityIds.sessionId,
        connectionId: authorityIds.connectionId,
        connectionGeneration: 7,
        scope: "user",
        ownerSubjectId: "user:owner",
        authorityId: "00000000-0000-4000-8000-000000000108",
        grantId: null,
      },
    });
    const resolve = async (
      overrides: Partial<ConnectionBrokerDeps>,
      broken: Array<Record<string, unknown>>,
      withUse = true,
    ) =>
      await buildConnectionTokenResolver(
        {} as Database,
        settings,
        resolverDeps({ authorizeAcceptedUse, loadCredential: async () => stale(), ...overrides })
          .deps,
        {
          onConnectionNeedsReauth: async (event) => {
            broken.push(event);
          },
        },
      )({
        workspaceId: authorityIds.workspaceId,
        serverId: "personal-mail",
        destinationUrl: "https://api.example.com/mcp",
        // Outside a chat turn only a shared (workspace) reference resolves.
        connectionRef: withUse
          ? {
              connectionId: authorityIds.connectionId,
              providerDomain: "api.example.com",
              kind: "oauth2",
              subjectScope: "subject",
            }
          : { providerDomain: "api.example.com", kind: "oauth2" },
        ...(withUse ? { connectionUseContext: acceptedConnectionUseContext() } : {}),
      });
    const rejected = async () => {
      throw new ConnectionRefreshHttpError(400, "invalid_grant");
    };

    // The provider rejected the grant and this resolve made the transition.
    const transitioned: Array<Record<string, unknown>> = [];
    expect(await resolve({ refresh: rejected }, transitioned)).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
    });
    const use = acceptedConnectionUseContext();
    expect(transitioned).toEqual([
      {
        workspaceId: authorityIds.originWorkspaceId,
        connectionId: authorityIds.connectionId,
        subjectId: "user:owner",
        providerDomain: "api.example.com",
        httpStatus: 400,
        use: {
          workspaceId: use.workspaceId,
          sessionId: use.sessionId,
          turnId: use.turnId,
          attemptId: use.attemptId,
          executionGeneration: use.executionGeneration,
        },
      },
    ]);

    // Without an accepted chat turn the hook still hears it, with no chat.
    const outsideTurn: Array<Record<string, unknown>> = [];
    expect(
      await resolve(
        {
          refresh: rejected,
          loadCredential: async () => ({
            ...stale(),
            workspaceId: authorityIds.workspaceId,
            subjectId: null,
          }),
        },
        outsideTurn,
        false,
      ),
    ).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
    expect(outsideTurn).toHaveLength(1);
    expect(outsideTurn[0]).not.toHaveProperty("use");

    // Another resolve already moved it (the guarded status write lost): silent.
    const lostRace: Array<Record<string, unknown>> = [];
    await resolve({ refresh: rejected, setStatus: async () => false }, lostRace);
    expect(lostRace).toEqual([]);

    // A transient token-endpoint failure leaves it active: silent.
    const transient: Array<Record<string, unknown>> = [];
    await resolve(
      {
        refresh: async () => {
          throw new ConnectionRefreshHttpError(503);
        },
      },
      transient,
    );
    expect(transient).toEqual([]);

    // An already broken connection is reported to the caller, never again to the owner.
    const alreadyBroken: Array<Record<string, unknown>> = [];
    expect(
      await resolve(
        { loadCredential: async () => ({ ...stale(), status: "needs_reauth" }) },
        alreadyBroken,
      ),
    ).toMatchObject({ status: "auth_needed" });
    expect(alreadyBroken).toEqual([]);

    // A failing hook never changes the credential result.
    const failingHook = await buildConnectionTokenResolver(
      {} as Database,
      settings,
      resolverDeps({ authorizeAcceptedUse, loadCredential: async () => stale(), refresh: rejected })
        .deps,
      {
        onConnectionNeedsReauth: async () => {
          throw new Error("notice store down");
        },
      },
    )({
      workspaceId: authorityIds.workspaceId,
      serverId: "personal-mail",
      destinationUrl: "https://api.example.com/mcp",
      connectionRef: {
        connectionId: authorityIds.connectionId,
        providerDomain: "api.example.com",
        kind: "oauth2",
        subjectScope: "subject",
      },
      connectionUseContext: acceptedConnectionUseContext(),
    });
    expect(failingHook).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
  });

  test("a provider adapter owns a bounded permanent-refresh lifecycle transition", async () => {
    const stale = brokerCredential({
      id: "conn_google",
      workspaceId: "ws_google",
      subjectId: "subject-a",
      providerDomain: "googleapis.com",
      kind: "oauth2",
      credential: { access_token: "AC", refresh_token: "RF", token_type: "Bearer" },
      expiresAt: new Date(Date.now() - 1_000),
      version: 11,
    });
    const observed = [] as Array<Record<string, unknown>>;
    const { deps, counts } = resolverDeps({
      loadCredential: async () => stale,
      refresh: async () => {
        counts.refresh += 1;
        throw new ConnectionRefreshHttpError(400, "invalid_grant");
      },
    });
    const resolver = buildConnectionTokenResolver({} as Database, settings, deps, {
      transitionPermanentRefreshFailure: async (failure) => {
        observed.push(failure);
        return true;
      },
    });
    const result = await resolver({
      workspaceId: "ws_google",
      subjectId: "subject-a",
      serverId: "google-drive",
      destinationUrl: "https://www.googleapis.com/drive/v3/files",
      connectionRef: {
        providerDomain: "googleapis.com",
        kind: "oauth2",
        subjectScope: "subject",
      },
    });
    expect(result).toMatchObject({ status: "auth_needed", reason: "refresh_failed" });
    expect(observed).toEqual([
      {
        workspaceId: "ws_google",
        connectionId: "conn_google",
        connectionVersion: 11,
        subjectId: "subject-a",
        providerDomain: "googleapis.com",
        httpStatus: 400,
        oauthErrorCode: "invalid_grant",
      },
    ]);
    expect(counts.status).toBe(0);
  });

  test("refresh errors retain only a bounded OAuth code, never the provider description", async () => {
    let observedError: unknown;
    try {
      await refreshOAuthConnectionCredential(
        brokerCredential({
          kind: "oauth2",
          providerDomain: "googleapis.com",
          credential: {
            access_token: "AC",
            refresh_token: "RF",
            token_type: "Bearer",
            token_endpoint: "https://oauth2.googleapis.com/token",
            client_id: "client-id",
          },
        }),
        { providerDomain: "googleapis.com", kind: "oauth2" },
        settings,
        {
          fetchImpl: async () =>
            Response.json(
              {
                error: "invalid_grant",
                error_description: "sensitive provider detail must never escape",
              },
              { status: 400 },
            ),
          dnsLookup: async () => [{ address: "142.250.72.234", family: 4 }],
        },
      );
    } catch (error) {
      observedError = error;
    }
    expect(observedError).toBeInstanceOf(ConnectionRefreshHttpError);
    expect((observedError as ConnectionRefreshHttpError).oauthErrorCode).toBe("invalid_grant");
    expect((observedError as Error).message).toBe("connection refresh failed with HTTP 400");
    expect(JSON.stringify(observedError)).not.toContain("sensitive provider detail");
  });
});

describe("normalizeBearerScheme", () => {
  test('canonicalizes a lowercase/absent bearer scheme to "Bearer" (Linear MCP rejects lowercase)', () => {
    expect(normalizeBearerScheme("bearer")).toBe("Bearer");
    expect(normalizeBearerScheme("BEARER")).toBe("Bearer");
    expect(normalizeBearerScheme("Bearer")).toBe("Bearer");
    expect(normalizeBearerScheme(null)).toBe("Bearer");
    expect(normalizeBearerScheme("")).toBe("Bearer");
  });
  test("passes a non-bearer scheme through unchanged", () => {
    expect(normalizeBearerScheme("DPoP")).toBe("DPoP");
  });
});
