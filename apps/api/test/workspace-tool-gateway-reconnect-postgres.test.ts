// One tool call through the API's workspace tool gateway uses one account from
// start to finish, on real connection rows and the real credential resolver.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  FIKEN_CREDENTIAL_LABEL,
  FIKEN_CREDENTIAL_ROLE,
  FIKEN_PROVIDER_DOMAIN,
  OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
  OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
  OPENGENI_SLACK_BOT_REQUIRED_SCOPES,
} from "@opengeni/contracts";
import {
  accessGrantAuthorizationFromContext,
  mcpAccountRouteId,
  type ApiRouteDeps,
} from "@opengeni/core";
import { CODEX_APPS_MCP_SERVER_ID, CODEX_APPS_MCP_URL } from "@opengeni/codex";
import {
  clearSubscriptionCoreCodexApps,
  connectSubscriptionCoreCodexConnection,
  createConnection,
  createDb,
  deleteWorkspace,
  designateSubscriptionCoreCodexApps,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  revokeConnection,
  updateConnection,
  updateConnectorToolPermissionPolicies,
  upsertSocialOAuthConnection,
  type DbClient,
} from "@opengeni/db";
import { digestToolGatewayDefinition } from "@opengeni/tool-gateway";
import { sessionMcpApprovalConnectionId } from "@opengeni/runtime/workspace-tool-gateway";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import type { AppSyncRunAccount } from "../src/app-sync/context";
import { callAppSyncToolThroughGateway } from "../src/app-sync/tool-routes";
import { toolServerAccountDigests } from "../src/workspace-tool-gateway/account-digests";
import {
  approveWorkspaceToolGatewayCall,
  callWorkspaceToolGateway,
} from "../src/workspace-tool-gateway/call";
import { prepareWorkspaceToolGatewayForGrant } from "../src/workspace-tool-gateway/prepare";
import {
  approveWorkspaceToolTarget,
  invokeWorkspaceToolTarget,
  resolveWorkspaceToolManifest,
  resolveWorkspaceToolTarget,
  reviewWorkspaceToolApproval,
} from "../src/workspace-tool-target";

const CALENDAR_URL = "https://calendarmcp.googleapis.com/mcp/v1";
const SCOPES = [
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
];

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("workspace-tool-gateway-reconnect");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1")
    throw new Error("Real PostgreSQL required");
  if (shared) client = createDb(shared.appUrl, { max: 4 });
}, 180_000);
afterAll(async () => {
  globalThis.fetch = realFetch;
  await client?.close();
  await shared?.release();
}, 180_000);

// A person's connection runs the built-in Calendar tools, which read several
// pages. A workspace connection runs a remote MCP server, where the tool list
// and the call are separate requests.
describe("a reconnect while one tool call is running", () => {
  for (const route of ["complete", "targeted"] as const)
    for (const owner of ["workspace", "person"] as const)
      for (const reconnect of ["another account", "the same account"] as const)
        test(`${route} gateway, ${owner} connection, ${reconnect}`, async () => {
          if (!client) return;
          const db = client.db;
          const sent: string[] = [];
          let reconnectOnce: (() => Promise<void>) | undefined;
          const remote =
            owner === "workspace"
              ? startTestMcpServer({
                  validateAuthorization: async (header) => {
                    const method = remote!.requests.at(-1)?.jsonRpcMethod;
                    if (method === "tools/call") sent.push(header ?? "none");
                    if (method === "tools/list") {
                      const run = reconnectOnce;
                      reconnectOnce = undefined;
                      await run?.();
                    }
                    return true;
                  },
                })
              : null;
          const mcpUrl = remote?.url ?? CALENDAR_URL;
          const domain = new URL(mcpUrl).hostname;
          const key = randomBytes(32);
          const userId = `gateway-reconnect-${crypto.randomUUID()}`;
          const access = await ensureManagedAccessForUser(db, {
            userId,
            email: `${userId}@example.test`,
            name: "Person",
          });
          const grant = access.workspaceGrants[0]!;
          const authorization = accessGrantAuthorizationFromContext(access, grant);
          authorization.canonicalManagedHumanSession = true;
          const subjectId = owner === "person" ? grant.subjectId : null;
          const credential = (token: string) =>
            encryptEnvironmentValue(
              key,
              JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: mcpUrl }),
            );
          const connection = await createConnection(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId,
            providerDomain: domain,
            kind: "oauth2",
            credentialEncrypted: credential("first-token"),
            grantedScopes: SCOPES,
            accountIdentityKey: "1".repeat(64),
            expiresAt: new Date(Date.now() + 3_600_000),
            metadata: { mcpUrl },
            createdBySubjectId: grant.subjectId,
          });
          reconnectOnce = async () => {
            await updateConnection(db, {
              workspaceId: grant.workspaceId,
              connectionId: connection.id,
              visibleToSubjectId: grant.subjectId,
              credentialEncrypted: credential("second-token"),
              grantedScopes: SCOPES,
              accountIdentityKey:
                reconnect === "the same account" ? "1".repeat(64) : "2".repeat(64),
              updatedBySubjectId: grant.subjectId,
            });
          };
          const settings = testSettings({
            environmentsEncryptionKey: key.toString("base64"),
            mcpServers: [
              {
                id: "calendar",
                url: mcpUrl,
                cacheToolsList: false,
                connectionRef: {
                  providerDomain: domain,
                  kind: "oauth2",
                  accountSelection: "all_eligible",
                },
              },
            ],
          }) as Settings;
          const deps = { db, settings } as ApiRouteDeps;
          const identity = {
            serverId: mcpAccountRouteId("calendar", connection.id),
            toolName: remote ? "search_documents" : "list_calendars",
          };
          const toolArguments: Record<string, unknown> = remote ? { query: "test" } : {};
          globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(input instanceof Request ? input.url : input);
            if (url.hostname !== "www.googleapis.com") return await realFetch(input, init);
            if (!url.pathname.endsWith("/calendarList"))
              return Response.json({ timeZone: "UTC", items: [] });
            sent.push(new Headers(init?.headers).get("authorization") ?? "none");
            if (url.searchParams.has("pageToken"))
              return Response.json({ items: [{ id: "second", summary: "Second page" }] });
            // The account is reconnected after the first page was read.
            await reconnectOnce?.();
            return Response.json({
              items: [{ id: "first", summary: "First page", primary: true, timeZone: "UTC" }],
              nextPageToken: "next",
            });
          }) as typeof fetch;
          const call = async () => {
            if (route === "targeted")
              return (
                await invokeWorkspaceToolTarget(
                  deps,
                  authorization,
                  {
                    identity,
                    target: { identity },
                    operationId: crypto.randomUUID(),
                    arguments: toolArguments,
                  },
                  { reauthorize: async () => undefined },
                )
              ).result;
            const prepared = await prepareWorkspaceToolGatewayForGrant(deps, grant, [identity]);
            try {
              return (
                await callWorkspaceToolGateway(
                  prepared,
                  grant,
                  {
                    catalogDigest: prepared.toolGatewayCatalog.digest,
                    identity,
                    arguments: toolArguments,
                  },
                  db,
                )
              ).result;
            } finally {
              await prepared.close();
            }
          };
          try {
            const outcome = await call().then(
              (result) => ({ result, failed: result.isError === true }),
              (error: unknown) => ({ result: String(error), failed: true }),
            );
            if (reconnect === "the same account") {
              expect(outcome.failed).toBe(false);
              expect(sent).toEqual(
                remote ? ["Bearer second-token"] : ["Bearer first-token", "Bearer second-token"],
              );
              if (!remote) expect(JSON.stringify(outcome.result)).toContain("Second page");
              return;
            }
            // Nothing is sent with the other account, and the first page is
            // not returned alone.
            expect(sent).toEqual(remote ? [] : ["Bearer first-token"]);
            expect(outcome.failed).toBe(true);
            expect(JSON.stringify(outcome.result)).not.toContain("First page");
          } finally {
            globalThis.fetch = realFetch;
            remote?.close();
            await deleteWorkspace(db, grant.workspaceId);
          }
        }, 60_000);
});

// The person approves a call, and the connection is reconnected before the
// approved call runs.
describe("a reconnect between an approval and its call", () => {
  for (const route of ["complete", "targeted"] as const)
    for (const owner of ["workspace", "person"] as const)
      for (const reconnect of ["another account", "the same account"] as const)
        test(`${route} gateway, ${owner} connection, ${reconnect}`, async () => {
          if (!client) return;
          const db = client.db;
          const sent: string[] = [];
          const remote = startTestMcpServer({
            validateAuthorization: (header) => {
              if (remote.requests.at(-1)?.jsonRpcMethod === "tools/call")
                sent.push(header ?? "none");
              return true;
            },
          });
          const mcpUrl = remote.url;
          const domain = new URL(mcpUrl).hostname;
          const key = randomBytes(32);
          const userId = `gateway-approval-${crypto.randomUUID()}`;
          const access = await ensureManagedAccessForUser(db, {
            userId,
            email: `${userId}@example.test`,
            name: "Person",
          });
          const grant = access.workspaceGrants[0]!;
          const authorization = accessGrantAuthorizationFromContext(access, grant);
          authorization.canonicalManagedHumanSession = true;
          const credential = (token: string) =>
            encryptEnvironmentValue(
              key,
              JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: mcpUrl }),
            );
          const connection = await createConnection(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: owner === "person" ? grant.subjectId : null,
            providerDomain: domain,
            kind: "oauth2",
            credentialEncrypted: credential("first-token"),
            grantedScopes: SCOPES,
            accountIdentityKey: "1".repeat(64),
            expiresAt: new Date(Date.now() + 3_600_000),
            metadata: { mcpUrl },
            createdBySubjectId: grant.subjectId,
          });
          const settings = testSettings({
            environmentsEncryptionKey: key.toString("base64"),
            mcpServers: [
              {
                id: "documents",
                url: mcpUrl,
                cacheToolsList: false,
                connectionRef: {
                  providerDomain: domain,
                  kind: "oauth2",
                  accountSelection: "all_eligible",
                },
              },
            ],
          }) as Settings;
          const deps = { db, settings } as ApiRouteDeps;
          const identity = {
            serverId: mcpAccountRouteId("documents", connection.id),
            toolName: "search_documents",
          };
          const live = { reauthorize: async () => undefined };
          const request = {
            identity,
            operationId: crypto.randomUUID(),
            arguments: { query: "test" },
          };
          const withGateway = async <T>(
            run: (
              prepared: Awaited<ReturnType<typeof prepareWorkspaceToolGatewayForGrant>>,
            ) => Promise<T>,
          ) => {
            const prepared = await prepareWorkspaceToolGatewayForGrant(deps, grant, [identity]);
            try {
              return await run(prepared);
            } finally {
              await prepared.close();
            }
          };
          const approve = async () =>
            route === "targeted"
              ? await approveWorkspaceToolTarget(deps, authorization, request, live)
              : await withGateway((prepared) =>
                  approveWorkspaceToolGatewayCall(prepared, grant, db, {
                    ...request,
                    catalogDigest: prepared.toolGatewayCatalog.digest,
                  }),
                );
          const call = async (approvalToken: string) =>
            route === "targeted"
              ? await invokeWorkspaceToolTarget(
                  deps,
                  authorization,
                  { ...request, target: { identity }, approvalToken },
                  live,
                )
              : await withGateway((prepared) =>
                  callWorkspaceToolGateway(
                    prepared,
                    grant,
                    {
                      ...request,
                      catalogDigest: prepared.toolGatewayCatalog.digest,
                      approvalToken,
                    },
                    db,
                  ),
                );
          try {
            await updateConnectorToolPermissionPolicies(db, {
              ...grant,
              connectionId: connection.id,
              serverId: "documents",
              toolNames: [identity.toolName],
              policy: "ask",
            });
            const { approvalToken } = await approve();
            await updateConnection(db, {
              workspaceId: grant.workspaceId,
              connectionId: connection.id,
              visibleToSubjectId: grant.subjectId,
              credentialEncrypted: credential("second-token"),
              grantedScopes: SCOPES,
              accountIdentityKey:
                reconnect === "the same account" ? "1".repeat(64) : "2".repeat(64),
              updatedBySubjectId: grant.subjectId,
            });
            if (reconnect === "the same account") {
              expect((await call(approvalToken)).result.isError).not.toBe(true);
              expect(sent).toEqual(["Bearer second-token"]);
              return;
            }
            await expect(call(approvalToken)).rejects.toMatchObject({ status: 409 });
            expect(sent).toEqual([]);
            // Approving again, for the new account, works.
            request.operationId = crypto.randomUUID();
            const again = await approve();
            expect((await call(again.approvalToken)).result.isError).not.toBe(true);
            expect(sent).toEqual(["Bearer second-token"]);
          } finally {
            remote.close();
            await deleteWorkspace(db, grant.workspaceId);
          }
        }, 60_000);
});

// The approval page shows a tool and its account; the person approves what it
// shows. A caller that pins what it resolved holds the same digest.
describe("a reconnect between showing a call and approving it", () => {
  for (const owner of ["workspace", "person"] as const)
    for (const reconnect of ["another account", "the same account"] as const)
      test(`${owner} connection, ${reconnect}`, async () => {
        if (!client) return;
        const db = client.db;
        const sent: string[] = [];
        const remote = startTestMcpServer({
          validateAuthorization: (header) => {
            if (remote.requests.at(-1)?.jsonRpcMethod === "tools/call") sent.push(header ?? "none");
            return true;
          },
        });
        const mcpUrl = remote.url;
        const domain = new URL(mcpUrl).hostname;
        const key = randomBytes(32);
        const userId = `gateway-shown-${crypto.randomUUID()}`;
        const access = await ensureManagedAccessForUser(db, {
          userId,
          email: `${userId}@example.test`,
          name: "Person",
        });
        const grant = access.workspaceGrants[0]!;
        const authorization = accessGrantAuthorizationFromContext(access, grant);
        authorization.canonicalManagedHumanSession = true;
        const credential = (token: string) =>
          encryptEnvironmentValue(
            key,
            JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: mcpUrl }),
          );
        const connection = await createConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: owner === "person" ? grant.subjectId : null,
          providerDomain: domain,
          kind: "oauth2",
          credentialEncrypted: credential("first-token"),
          grantedScopes: SCOPES,
          accountIdentityKey: "1".repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000),
          metadata: { mcpUrl, email: "ada@example.test" },
          createdBySubjectId: grant.subjectId,
        });
        const settings = testSettings({
          environmentsEncryptionKey: key.toString("base64"),
          mcpServers: [
            {
              id: "documents",
              url: mcpUrl,
              cacheToolsList: false,
              connectionRef: {
                providerDomain: domain,
                kind: "oauth2",
                accountSelection: "all_eligible",
              },
            },
          ],
        }) as Settings;
        const deps = { db, settings } as ApiRouteDeps;
        const identity = {
          serverId: mcpAccountRouteId("documents", connection.id),
          toolName: "search_documents",
        };
        const live = { reauthorize: async () => undefined };
        const request = {
          identity,
          operationId: crypto.randomUUID(),
          arguments: { query: "test" },
        };
        const review = async () =>
          await reviewWorkspaceToolApproval(deps, authorization, { identity }, live);
        const approve = async (expectedDefinitionDigest: string) =>
          await approveWorkspaceToolTarget(
            deps,
            authorization,
            { ...request, expectedDefinitionDigest },
            live,
          );
        const invoke = async (input: { approvalToken?: string; digest?: string }) =>
          await invokeWorkspaceToolTarget(
            deps,
            authorization,
            {
              target: { identity },
              operationId: request.operationId,
              arguments: request.arguments,
              ...(input.approvalToken ? { approvalToken: input.approvalToken } : {}),
              ...(input.digest ? { expectedDefinitionDigest: input.digest } : {}),
            },
            live,
          );
        const stale = { status: 409, details: { code: "tool_definition_stale" } };
        try {
          await updateConnectorToolPermissionPolicies(db, {
            ...grant,
            connectionId: connection.id,
            serverId: "documents",
            toolNames: [identity.toolName],
            policy: "ask",
          });
          const shown = await review();
          expect(shown.account).toContain("ada@example.test");
          const resolved = await resolveWorkspaceToolTarget(
            deps,
            authorization,
            { target: { identity } },
            live,
          );
          expect(resolved).toEqual(shown.tool);
          const manifest = await resolveWorkspaceToolManifest(
            deps,
            authorization,
            { identities: [identity] },
            live,
          );
          expect(manifest.tools[0]?.definitionDigest).toBe(shown.tool.definitionDigest);

          const same = reconnect === "the same account";
          await updateConnection(db, {
            workspaceId: grant.workspaceId,
            connectionId: connection.id,
            visibleToSubjectId: grant.subjectId,
            credentialEncrypted: credential("second-token"),
            grantedScopes: SCOPES,
            accountIdentityKey: same ? "1".repeat(64) : "2".repeat(64),
            metadata: {
              mcpUrl,
              email: same ? "ada@example.test" : "grace@example.test",
            },
            updatedBySubjectId: grant.subjectId,
          });

          if (same) {
            const { approvalToken } = await approve(shown.tool.definitionDigest);
            const response = await invoke({ approvalToken, digest: shown.tool.definitionDigest });
            expect(response.result.isError).not.toBe(true);
            expect(response.tool).toEqual(shown.tool);
            expect(sent).toEqual(["Bearer second-token"]);
            return;
          }

          await expect(approve(shown.tool.definitionDigest)).rejects.toMatchObject(stale);
          // Nothing was approved, and the pinned call doesn't run either.
          await expect(invoke({})).rejects.toMatchObject({
            status: 409,
            details: { code: "tool_gateway_approval_required" },
          });
          await expect(invoke({ digest: shown.tool.definitionDigest })).rejects.toMatchObject(
            stale,
          );
          expect(sent).toEqual([]);

          // The page shows the new account, and approving that works.
          const next = await review();
          expect(next.account).toContain("grace@example.test");
          expect(next.account).not.toContain("ada@example.test");
          expect(next.tool.definitionDigest).not.toBe(shown.tool.definitionDigest);
          const { approvalToken, tool } = await approve(next.tool.definitionDigest);
          expect(tool.definitionDigest).toBe(next.tool.definitionDigest);
          // A digest kept from an older server names the definition alone. It
          // still works for a call, where the approval itself names the account.
          const plain = await withPlainDigest(deps, grant, identity);
          expect(plain).not.toBe(next.tool.definitionDigest);
          await expect(approve(plain)).rejects.toMatchObject(stale);
          const response = await invoke({ approvalToken, digest: plain });
          expect(response.result.isError).not.toBe(true);
          expect(response.tool.definitionDigest).toBe(plain);
          expect(sent).toEqual(["Bearer second-token"]);
        } finally {
          remote.close();
          await deleteWorkspace(db, grant.workspaceId);
        }
      }, 60_000);
});

async function withPlainDigest(
  deps: ApiRouteDeps,
  grant: Parameters<typeof prepareWorkspaceToolGatewayForGrant>[1],
  identity: { serverId: string; toolName: string },
): Promise<string> {
  return await withPrepared(deps, grant, identity, async (prepared) =>
    digestToolGatewayDefinition(
      prepared.toolGatewayCatalog,
      prepared.toolGatewayCatalog.entries.find(
        (entry) => entry.identity.toolName === identity.toolName,
      )!,
    ),
  );
}

async function withPrepared<T>(
  deps: ApiRouteDeps,
  grant: Parameters<typeof prepareWorkspaceToolGatewayForGrant>[1],
  identity: { serverId: string; toolName: string },
  run: (prepared: Awaited<ReturnType<typeof prepareWorkspaceToolGatewayForGrant>>) => Promise<T>,
): Promise<T> {
  const prepared = await prepareWorkspaceToolGatewayForGrant(deps, grant, [identity]);
  try {
    return await run(prepared);
  } finally {
    await prepared.close();
  }
}

// The older approval path pins the catalog, which doesn't cover the account.
// The value the catalog gave for the account does.
describe("a reconnect between loading the catalog and approving from it", () => {
  for (const owner of ["workspace", "person"] as const)
    for (const reconnect of ["another account", "the same account"] as const)
      test(`${owner} connection, ${reconnect}`, async () => {
        if (!client) return;
        const db = client.db;
        const sent: string[] = [];
        const remote = startTestMcpServer({
          validateAuthorization: (header) => {
            if (remote.requests.at(-1)?.jsonRpcMethod === "tools/call") sent.push(header ?? "none");
            return true;
          },
        });
        const mcpUrl = remote.url;
        const domain = new URL(mcpUrl).hostname;
        const key = randomBytes(32);
        const userId = `gateway-catalog-${crypto.randomUUID()}`;
        const access = await ensureManagedAccessForUser(db, {
          userId,
          email: `${userId}@example.test`,
          name: "Person",
        });
        const grant = access.workspaceGrants[0]!;
        const credential = (token: string) =>
          encryptEnvironmentValue(
            key,
            JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: mcpUrl }),
          );
        const connection = await createConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: owner === "person" ? grant.subjectId : null,
          providerDomain: domain,
          kind: "oauth2",
          credentialEncrypted: credential("first-token"),
          grantedScopes: SCOPES,
          accountIdentityKey: "1".repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000),
          metadata: { mcpUrl },
          createdBySubjectId: grant.subjectId,
        });
        const settings = testSettings({
          environmentsEncryptionKey: key.toString("base64"),
          mcpServers: [
            {
              id: "documents",
              url: mcpUrl,
              cacheToolsList: false,
              connectionRef: {
                providerDomain: domain,
                kind: "oauth2",
                accountSelection: "all_eligible",
              },
            },
          ],
        }) as Settings;
        const deps = { db, settings } as ApiRouteDeps;
        const identity = {
          serverId: mcpAccountRouteId("documents", connection.id),
          toolName: "search_documents",
        };
        const catalog = async () =>
          await withPrepared(deps, grant, identity, async (prepared) => ({
            digest: prepared.toolGatewayCatalog.digest,
            account: toolServerAccountDigests(prepared)[identity.serverId]!,
          }));
        const approve = async (catalogDigest: string, account?: string) => {
          const request = {
            identity,
            operationId: crypto.randomUUID(),
            arguments: { query: "test" },
            catalogDigest,
          };
          const { approvalToken } = await withPrepared(deps, grant, identity, (prepared) =>
            approveWorkspaceToolGatewayCall(
              prepared,
              grant,
              db,
              request,
              undefined,
              undefined,
              account,
            ),
          );
          return { ...request, approvalToken };
        };
        const run = async (request: Awaited<ReturnType<typeof approve>>) =>
          await withPrepared(deps, grant, identity, (prepared) =>
            callWorkspaceToolGateway(prepared, grant, request, db),
          );
        try {
          await updateConnectorToolPermissionPolicies(db, {
            ...grant,
            connectionId: connection.id,
            serverId: "documents",
            toolNames: [identity.toolName],
            policy: "ask",
          });
          const shown = await catalog();
          expect(shown.account).toMatch(/^[a-f0-9]{64}$/);
          const same = reconnect === "the same account";
          await updateConnection(db, {
            workspaceId: grant.workspaceId,
            connectionId: connection.id,
            visibleToSubjectId: grant.subjectId,
            credentialEncrypted: credential("second-token"),
            grantedScopes: SCOPES,
            accountIdentityKey: same ? "1".repeat(64) : "2".repeat(64),
            updatedBySubjectId: grant.subjectId,
          });
          const current = await catalog();
          expect(current.digest).toBe(shown.digest);
          if (same) {
            expect(current.account).toBe(shown.account);
          } else {
            expect(current.account).not.toBe(shown.account);
            await expect(approve(shown.digest, shown.account)).rejects.toMatchObject({
              status: 409,
              details: { code: "catalog_stale" },
            });
            expect(sent).toEqual([]);
          }
          const approved = await approve(current.digest, current.account);
          expect((await run(approved)).result.isError).not.toBe(true);
          expect(sent).toEqual(["Bearer second-token"]);
          // An earlier SDK sends no value, and approves as before.
          await expect(approve(shown.digest)).resolves.toMatchObject({
            approvalToken: expect.stringMatching(/^ogta_/),
          });
        } finally {
          remote.close();
          await deleteWorkspace(db, grant.workspaceId);
        }
      }, 60_000);
});

// A sync reads each page with its own tool call. All of one run's pages come
// from one account.
describe("a reconnect between two pages of an app's data sync", () => {
  for (const owner of ["workspace", "person"] as const)
    for (const reconnect of ["another account", "the same account"] as const)
      test(`${owner} connection, ${reconnect}`, async () => {
        if (!client) return;
        const db = client.db;
        const sent: string[] = [];
        const remote = startTestMcpServer({
          validateAuthorization: (header) => {
            if (remote.requests.at(-1)?.jsonRpcMethod === "tools/call") sent.push(header ?? "none");
            return true;
          },
        });
        const mcpUrl = remote.url;
        const domain = new URL(mcpUrl).hostname;
        const key = randomBytes(32);
        const userId = `sync-reconnect-${crypto.randomUUID()}`;
        const access = await ensureManagedAccessForUser(db, {
          userId,
          email: `${userId}@example.test`,
          name: "Person",
        });
        const grant = access.workspaceGrants[0]!;
        const credential = (token: string) =>
          encryptEnvironmentValue(
            key,
            JSON.stringify({ access_token: token, token_type: "Bearer", mcp_url: mcpUrl }),
          );
        const connection = await createConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: owner === "person" ? grant.subjectId : null,
          providerDomain: domain,
          kind: "oauth2",
          credentialEncrypted: credential("first-token"),
          grantedScopes: SCOPES,
          accountIdentityKey: "1".repeat(64),
          expiresAt: new Date(Date.now() + 3_600_000),
          metadata: { mcpUrl },
          createdBySubjectId: grant.subjectId,
        });
        const settings = testSettings({
          environmentsEncryptionKey: key.toString("base64"),
          mcpServers: [
            {
              id: "documents",
              url: mcpUrl,
              cacheToolsList: false,
              connectionRef: {
                providerDomain: domain,
                kind: "oauth2",
                accountSelection: "all_eligible",
              },
            },
          ],
        }) as Settings;
        const page = async (account: AppSyncRunAccount) =>
          await callAppSyncToolThroughGateway({
            deps: { db, settings } as ApiRouteDeps,
            grant,
            identity: {
              serverId: mcpAccountRouteId("documents", connection.id),
              toolName: "search_documents",
            },
            arguments: { query: "test" },
            account,
          });
        try {
          const run: AppSyncRunAccount = {};
          expect((await page(run)).isError).not.toBe(true);
          await updateConnection(db, {
            workspaceId: grant.workspaceId,
            connectionId: connection.id,
            visibleToSubjectId: grant.subjectId,
            credentialEncrypted: credential("second-token"),
            grantedScopes: SCOPES,
            accountIdentityKey: reconnect === "the same account" ? "1".repeat(64) : "2".repeat(64),
            updatedBySubjectId: grant.subjectId,
          });
          if (reconnect === "the same account") {
            expect((await page(run)).isError).not.toBe(true);
          } else {
            await expect(page(run)).rejects.toThrow("The connected account changed");
            expect(sent).toEqual(["Bearer first-token"]);
            // The next run uses the new account.
            expect((await page({})).isError).not.toBe(true);
          }
          expect(sent).toEqual(["Bearer first-token", "Bearer second-token"]);
        } finally {
          remote.close();
          await deleteWorkspace(db, grant.workspaceId);
        }
      }, 60_000);
});

// Fiken, X and Reddit tools run on Opengeni's own server and pick the account
// themselves, so the server says nothing about whose data a page holds.
describe("a built-in tool's account changes between two pages of an app's data sync", () => {
  const syncFixture = async (toolName: string, extraDeps: object) => {
    const db = client!.db;
    const key = randomBytes(32);
    const userId = `sync-built-in-${crypto.randomUUID()}`;
    const access = await ensureManagedAccessForUser(db, {
      userId,
      email: `${userId}@example.test`,
      name: "Person",
    });
    const grant = access.workspaceGrants[0]!;
    const url = "https://api.opengeni.test/mcp";
    const settings = testSettings({
      environmentsEncryptionKey: key.toString("base64"),
      slackClientId: "test-client",
      mcpServers: [{ id: "opengeni", url, cacheToolsList: false }],
    }) as Settings;
    return {
      db,
      grant,
      encrypt: (value: unknown) => encryptEnvironmentValue(key, JSON.stringify(value)),
      page: async (account: AppSyncRunAccount, args: Record<string, unknown>) =>
        await callAppSyncToolThroughGateway({
          deps: { db, settings, ...extraDeps } as unknown as ApiRouteDeps,
          grant,
          identity: { serverId: "opengeni", toolName },
          arguments: args,
          account,
        }),
    };
  };

  for (const change of ["another connection", "another API key", "nothing"] as const)
    test(`Fiken, ${change}`, async () => {
      if (!client) return;
      const sent: string[] = [];
      const { db, grant, encrypt, page } = await syncFixture("fiken_contacts_list", {
        fikenFetch: async (_input: unknown, init?: RequestInit) => {
          sent.push(new Headers(init?.headers).get("authorization") ?? "none");
          return Response.json([{ contactId: 1, name: "Contact" }]);
        },
      });
      const credential = (token: string) =>
        encrypt({ headers: { authorization: `Bearer ${token}` } });
      const connect = async (token: string) =>
        await createConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: null,
          providerDomain: FIKEN_PROVIDER_DOMAIN,
          kind: "api_key",
          credentialEncrypted: credential(token),
          metadata: {
            credentialRole: FIKEN_CREDENTIAL_ROLE,
            credentialLabel: FIKEN_CREDENTIAL_LABEL,
            companies: [{ slug: "demo-as", name: "Demo AS", organizationNumber: "999999999" }],
            defaultCompanySlug: "demo-as",
            verifiedAt: new Date().toISOString(),
          },
          createdBySubjectId: grant.subjectId,
        });
      try {
        const first = await connect("first");
        // The connection is named except where a new one is to take its place.
        const args = change === "another connection" ? {} : { connectionId: first.id };
        const run: AppSyncRunAccount = {};
        expect((await page(run, args)).isError).not.toBe(true);
        if (change === "another connection") await connect("second");
        if (change === "another API key")
          await updateConnection(db, {
            workspaceId: grant.workspaceId,
            connectionId: first.id,
            visibleToSubjectId: grant.subjectId,
            credentialEncrypted: credential("second"),
            updatedBySubjectId: grant.subjectId,
          });
        if (change === "nothing") {
          expect((await page(run, args)).isError).not.toBe(true);
          expect(sent).toEqual(["Bearer first", "Bearer first"]);
          return;
        }
        await expect(page(run, args)).rejects.toThrow("The connected account changed");
        expect(sent).toEqual(["Bearer first"]);
        // The next run uses the new account.
        expect((await page({}, args)).isError).not.toBe(true);
        expect(sent).toEqual(["Bearer first", "Bearer second"]);
      } finally {
        await deleteWorkspace(db, grant.workspaceId);
      }
    }, 60_000);

  for (const reconnect of ["another account", "the same account"] as const)
    test(`X, ${reconnect}`, async () => {
      if (!client) return;
      const sent: string[] = [];
      const { db, grant, encrypt, page } = await syncFixture("social_mentions_live", {
        providerFetch: async (_url: string, init: RequestInit) => {
          sent.push(new Headers(init.headers).get("authorization") ?? "none");
          return Response.json({ data: [{ id: "1", text: "Hello", author_id: "u" }] });
        },
      });
      const connect = async (account: string, token: string) =>
        await upsertSocialOAuthConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          provider: "x",
          accountHandle: account,
          externalAccountId: `id-${account}`,
          scopes: ["tweet.read"],
          credentialEncrypted: encrypt({ provider: "x", accessToken: token, tokenType: "Bearer" }),
        });
      try {
        const args = { connectionId: (await connect("first", "first")).id };
        const run: AppSyncRunAccount = {};
        expect((await page(run, args)).isError).not.toBe(true);
        await connect(reconnect === "the same account" ? "first" : "second", "second");
        if (reconnect === "the same account") {
          expect((await page(run, args)).isError).not.toBe(true);
        } else {
          await expect(page(run, args)).rejects.toThrow("The connected account changed");
          expect(sent).toEqual(["Bearer first"]);
          expect((await page({}, args)).isError).not.toBe(true);
        }
        expect(sent).toEqual(["Bearer first", "Bearer second"]);
      } finally {
        await deleteWorkspace(db, grant.workspaceId);
      }
    }, 60_000);

  for (const change of ["another team", "the same bot again", "nothing"] as const)
    test(`Slack bot, ${change}`, async () => {
      if (!client) return;
      const sent: string[] = [];
      const { db, grant, encrypt, page } = await syncFixture("slack_bot_list_users", {
        slackFetch: async (_input: unknown, init?: RequestInit) => {
          sent.push(new Headers(init?.headers).get("authorization") ?? "none");
          return Response.json({ ok: true, members: [], response_metadata: { next_cursor: "" } });
        },
      });
      const teams = { first: crypto.randomUUID(), second: crypto.randomUUID() };
      const install = async (team: "first" | "second", token: string) => {
        const suffix = teams[team].slice(0, 8).toUpperCase();
        return await createConnection(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: null,
          providerDomain: "slack.com",
          kind: "app_install",
          credentialEncrypted: encrypt({ headers: { authorization: `Bearer ${token}` } }),
          grantedScopes: [...OPENGENI_SLACK_BOT_REQUIRED_SCOPES],
          verifiedInstallAt: new Date(),
          verifiedInstallVersion: 1,
          metadata: {
            credentialRole: OPENGENI_SLACK_BOT_CREDENTIAL_ROLE,
            credentialLabel: OPENGENI_SLACK_BOT_CREDENTIAL_LABEL,
            slackTeamId: `T${suffix}`,
            slackTeamName: team,
            botId: `B${suffix}`,
            botUserId: `U${suffix}`,
            botDisplayName: "Opengeni",
            verifiedAt: new Date().toISOString(),
          },
        });
      };
      try {
        const bot = await install("first", "first");
        const run: AppSyncRunAccount = {};
        expect((await page(run, {})).isError).not.toBe(true);
        if (change === "another team") {
          await revokeConnection(db, grant.workspaceId, bot.id, grant.subjectId);
          await install("second", "second");
        }
        if (change === "the same bot again")
          await updateConnection(db, {
            workspaceId: grant.workspaceId,
            connectionId: bot.id,
            visibleToSubjectId: grant.subjectId,
            credentialEncrypted: encrypt({ headers: { authorization: "Bearer second" } }),
            verifiedInstallAt: new Date(),
            verifiedInstallVersion: bot.version + 1,
            updatedBySubjectId: grant.subjectId,
          });
        if (change === "another team") {
          await expect(page(run, {})).rejects.toThrow("The connected account changed");
          expect(sent).toEqual(["Bearer first"]);
          // The next run uses the new account.
          expect((await page({}, {})).isError).not.toBe(true);
        } else expect((await page(run, {})).isError).not.toBe(true);
        expect(sent).toEqual([
          "Bearer first",
          change === "nothing" ? "Bearer first" : "Bearer second",
        ]);
      } finally {
        await deleteWorkspace(db, grant.workspaceId);
      }
    }, 60_000);
});

// ChatGPT's connected apps keep one server id, whichever account the workspace
// designated for them.
describe("ChatGPT's connected apps change account between an approval and its call", () => {
  for (const route of ["complete", "targeted"] as const)
    for (const designated of ["another account", "the same account"] as const)
      test(`${route} gateway, ${designated}`, async () => {
        if (!client) return;
        const db = client.db;
        const sent: string[] = [];
        const remote = startTestMcpServer({
          validateAuthorization: (header) => {
            if (remote.requests.at(-1)?.jsonRpcMethod === "tools/call") sent.push(header ?? "none");
            return true;
          },
        });
        const key = randomBytes(32);
        const userId = `gateway-chatgpt-${crypto.randomUUID()}`;
        const access = await ensureManagedAccessForUser(db, {
          userId,
          email: `${userId}@example.test`,
          name: "Person",
        });
        const grant = access.workspaceGrants[0]!;
        const authorization = accessGrantAuthorizationFromContext(access, grant);
        authorization.canonicalManagedHumanSession = true;
        const connect = async (name: string) => {
          const connected = await connectSubscriptionCoreCodexConnection(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            credentialEncrypted: encryptEnvironmentValue(
              key,
              JSON.stringify({ access_token: name, refresh_token: "refresh", id_token: "id" }),
            ),
            providerAccountId: `${name}-${crypto.randomUUID()}`,
            providerSubjectId: `${name}-${crypto.randomUUID()}`,
            accountEmail: null,
            label: null,
            planType: "pro",
            isFedramp: false,
            expiresAt: new Date(Date.now() + 3_600_000),
            lastRefreshAt: new Date(),
            subjectId: grant.subjectId,
          });
          if (connected.kind !== "connected") throw new Error(`refused: ${connected.reason}`);
          return connected.id;
        };
        const designate = async (connectionId: string) => {
          const designation = await designateSubscriptionCoreCodexApps(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            connectionId,
            expectedVersion: 0,
          });
          if (designation.kind !== "updated") throw new Error(`refused: ${designation.kind}`);
          return designation.version;
        };
        const settings = testSettings({
          codexConnectedAppsEnabled: true,
          environmentsEncryptionKey: key.toString("base64"),
          mcpServers: [],
        }) as Settings;
        const deps = { db, settings } as ApiRouteDeps;
        const identity = { serverId: CODEX_APPS_MCP_SERVER_ID, toolName: "search_documents" };
        const live = { reauthorize: async () => undefined };
        const request = {
          identity,
          operationId: crypto.randomUUID(),
          arguments: { query: "test" },
        };
        const withGateway = async <T>(
          run: (
            prepared: Awaited<ReturnType<typeof prepareWorkspaceToolGatewayForGrant>>,
          ) => Promise<T>,
        ) => {
          const prepared = await prepareWorkspaceToolGatewayForGrant(deps, grant, [identity]);
          try {
            return await run(prepared);
          } finally {
            await prepared.close();
          }
        };
        const approve = async () =>
          route === "targeted"
            ? await approveWorkspaceToolTarget(deps, authorization, request, live)
            : await withGateway((prepared) =>
                approveWorkspaceToolGatewayCall(prepared, grant, db, {
                  ...request,
                  catalogDigest: prepared.toolGatewayCatalog.digest,
                }),
              );
        const call = async (approvalToken: string) =>
          route === "targeted"
            ? await invokeWorkspaceToolTarget(
                deps,
                authorization,
                { ...request, target: { identity }, approvalToken },
                live,
              )
            : await withGateway((prepared) =>
                callWorkspaceToolGateway(
                  prepared,
                  grant,
                  { ...request, catalogDigest: prepared.toolGatewayCatalog.digest, approvalToken },
                  db,
                ),
              );
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url !== CODEX_APPS_MCP_URL) return await realFetch(input, init);
          return await realFetch(
            input instanceof Request ? new Request(remote.url, input) : remote.url,
            init,
          );
        }) as typeof fetch;
        try {
          const first = await connect("first-token");
          const second = await connect("second-token");
          const version = await designate(first);
          await updateConnectorToolPermissionPolicies(db, {
            ...grant,
            connectionId: sessionMcpApprovalConnectionId(identity.serverId, CODEX_APPS_MCP_URL),
            serverId: identity.serverId,
            toolNames: [identity.toolName],
            policy: "ask",
          });
          const { approvalToken } = await approve();
          await clearSubscriptionCoreCodexApps(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            expectedVersion: version,
          });
          await designate(designated === "the same account" ? first : second);
          if (designated === "the same account") {
            expect((await call(approvalToken)).result.isError).not.toBe(true);
            expect(sent).toEqual(["Bearer first-token"]);
            return;
          }
          await expect(call(approvalToken)).rejects.toMatchObject({ status: 409 });
          expect(sent).toEqual([]);
        } finally {
          globalThis.fetch = realFetch;
          remote.close();
        }
      }, 60_000);
});
