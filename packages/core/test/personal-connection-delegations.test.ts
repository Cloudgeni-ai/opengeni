import { describe, expect, test } from "bun:test";
import { acquireBlankTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import type { ConnectionMetadata, McpPersonalConnectionDelegation } from "@opengeni/contracts";
import {
  GOOGLE_DRIVE_CREDENTIAL_LABEL,
  GOOGLE_DRIVE_CREDENTIAL_ROLE,
  GOOGLE_DRIVE_FILE_SCOPE,
  GOOGLE_DRIVE_PROVIDER_DOMAIN,
  GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
} from "@opengeni/contracts/google-drive";
import type { ResolveConnectionCredentialInput } from "@opengeni/db";
import {
  createDb,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  ensureManagedAccessForUser,
  getPersonalGitHubRepositorySelectionState,
  getSessionTurnPersonalConnectionDelegations,
  issueSelfUserResourceGrant,
  persistProviderOAuthConnection,
  replacePersonalGitHubRepositorySelections,
  revokeSelfUserResourceGrant,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import {
  PersonalGitHubAccountUnavailableError,
  freezePersonalConnectionDelegations,
  listOwnConnectionAccountsForGrant,
  personalConnectionDelegationSourceForGrant,
  personalConnectionDelegationsFromParent,
  personalConnectionDelegationsFromVisibleConnections,
  selectedPersonalConnectionServers,
  withFrozenPersonalConnectionDelegations,
} from "../src/domain/personal-connection-delegations";
import { turnOnOwnLoginHere } from "../src/domain/own-connection-metadata";
import { validatedScheduledTaskUpdate } from "../src/domain/scheduled-tasks/update";

const personalServer = {
  id: "linear",
  url: "https://mcp.linear.app/mcp",
  cacheToolsList: false,
  connectionRef: {
    providerDomain: "linear.app",
    kind: "oauth2" as const,
    subjectScope: "subject" as const,
  },
};

function googleDriveConnection(overrides: Partial<ConnectionMetadata> = {}): ConnectionMetadata {
  const now = "2026-08-14T00:00:00.000Z";
  return {
    id: crypto.randomUUID(),
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    subjectId: "user:owner",
    authorityId: crypto.randomUUID(),
    providerDomain: GOOGLE_DRIVE_PROVIDER_DOMAIN,
    kind: "oauth2",
    status: "active",
    grantedScopes: [GOOGLE_DRIVE_FILE_SCOPE],
    expiresAt: null,
    lastRefreshAt: null,
    lastUsedAt: null,
    lastError: null,
    version: 1,
    metadata: {
      credentialRole: GOOGLE_DRIVE_CREDENTIAL_ROLE,
      credentialLabel: GOOGLE_DRIVE_CREDENTIAL_LABEL,
      googlePermissionId: "permission-1",
      googleEmail: "owner@example.com",
      googleDisplayName: "Owner",
      verifiedAt: now,
      accessMode: "file_only",
      lifecycle: { state: "active", recoverable: true, observedAt: now },
      outputDestination: {
        folderId: "folder-1",
        folderName: "Published",
        driveId: null,
        location: "my_drive",
        selectedAt: now,
      },
    },
    createdBySubjectId: "user:owner",
    updatedBySubjectId: "user:owner",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("personal MCP connection delegation", () => {
  test("never freezes, inherits, or rewrites subject-scoped host authority", async () => {
    const hostServer = {
      id: "host-tools",
      url: "https://host-tools.example/mcp",
      cacheToolsList: false,
      connectionRef: {
        authoritySource: "host" as const,
        connectionId: "11111111-1111-4111-8111-111111111111",
        providerDomain: "host-tools.example",
        kind: "delegated" as const,
        subjectScope: "subject" as const,
      },
    };
    expect(
      selectedPersonalConnectionServers({ mcpServers: [hostServer, personalServer] }, [
        { kind: "mcp", id: hostServer.id },
        { kind: "mcp", id: personalServer.id },
      ]).map((server) => server.id),
    ).toEqual([personalServer.id]);
    expect(
      personalConnectionDelegationsFromVisibleConnections({
        servers: [hostServer],
        subjectId: "user:owner",
        connections: [
          googleDriveConnection({
            id: hostServer.connectionRef.connectionId,
            providerDomain: hostServer.connectionRef.providerDomain,
            kind: "delegated",
          }),
        ],
      }),
    ).toEqual([]);
    expect(
      personalConnectionDelegationsFromParent({
        servers: [hostServer],
        parentDelegations: [
          {
            serverId: hostServer.id,
            connectionId: hostServer.connectionRef.connectionId,
            ownerSubjectId: "user:owner",
            providerDomain: hostServer.connectionRef.providerDomain,
            kind: "delegated",
          },
        ],
      }),
    ).toEqual([]);

    const received: ResolveConnectionCredentialInput[] = [];
    let membershipChecks = 0;
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [hostServer] },
      personalConnectionDelegations: [],
      ownerHasWorkspaceMembership: async () => {
        membershipChecks += 1;
        return true;
      },
      resolveCredential: async (request) => {
        received.push(request);
        return {
          status: "auth_needed",
          reason: "unsupported_auth",
          providerDomain: request.connectionRef.providerDomain,
          connectionId: request.connectionRef.connectionId,
        };
      },
    });
    const request: ResolveConnectionCredentialInput = {
      workspaceId: "workspace-1",
      subjectId: "user:owner",
      serverId: hostServer.id,
      destinationUrl: hostServer.url,
      connectionRef: hostServer.connectionRef,
    };
    await expect(resolver(request)).resolves.toEqual({
      status: "auth_needed",
      reason: "unsupported_auth",
      providerDomain: hostServer.connectionRef.providerDomain,
      connectionId: hostServer.connectionRef.connectionId,
    });
    expect(received).toEqual([request]);
    expect(membershipChecks).toBe(0);
  });

  test("resolves Your GitHub REST tools through the exact frozen GitHub connection", async () => {
    const connectionId = "11111111-1111-4111-8111-111111111111";
    const otherConnectionId = "22222222-2222-4222-8222-222222222222";
    const delegation: McpPersonalConnectionDelegation = {
      serverId: "github:personal",
      connectionId,
      ownerSubjectId: "user:owner",
      providerDomain: "github.com",
      kind: "oauth2",
      connectionType: "github_personal",
    };
    const received: ResolveConnectionCredentialInput[] = [];
    const resolver = withFrozenPersonalConnectionDelegations({
      // Your GitHub is never an MCP server in settings.
      settings: { mcpServers: [] },
      personalConnectionDelegations: [delegation],
      ownerHasWorkspaceMembership: async () => true,
      resolveCredential: async (request) => {
        received.push(request);
        return {
          status: "ok",
          headers: { authorization: "Bearer personal" },
          connectionId: request.connectionRef.connectionId!,
        } as unknown as Awaited<
          ReturnType<
            Parameters<typeof withFrozenPersonalConnectionDelegations>[0]["resolveCredential"]
          >
        >;
      },
    });
    const request = (id: string): ResolveConnectionCredentialInput => ({
      workspaceId: "workspace-1",
      subjectId: "user:owner",
      serverId: "github:personal",
      destinationUrl: "https://api.github.com/repos/octo/repo/pulls",
      credentialTarget: "http_api",
      connectionRef: {
        connectionId: id,
        provider: "github",
        providerDomain: "github.com",
        kind: "oauth2",
        scopes: ["repo"],
        subjectScope: "subject",
      },
    });

    await expect(resolver(request(connectionId))).resolves.toMatchObject({ status: "ok" });
    expect(received).toHaveLength(1);
    expect(received[0]!.subjectId).toBe("user:owner");
    expect(received[0]!.connectionRef.connectionId).toBe(connectionId);

    // Another GitHub connection than the one frozen on the turn stays refused.
    await expect(resolver(request(otherConnectionId))).resolves.toMatchObject({
      status: "auth_needed",
      reason: "personal_authority_unavailable",
    });
    expect(received).toHaveLength(1);
  });

  test("admits an exact same-organization portable selection and membershipless personal owner", async () => {
    const blank = await acquireBlankTestDatabase("core-portable-connection-authority");
    if (!blank) return;
    await migrate(blank.databaseUrl);
    const sql = postgres(blank.databaseUrl, { max: 2, onnotice: () => undefined });
    const client = createDb(blank.databaseUrl, { max: 2 });
    try {
      const [account] = await sql<{ id: string }[]>`
        insert into managed_accounts (name) values ('portable connection authority') returning id
      `;
      const [origin] = await sql<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${account!.id}, 'owner personal')
        returning id
      `;
      const [target] = await sql<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${account!.id}, 'shared target')
        returning id
      `;
      await sql`
        insert into workspace_inference_controls (workspace_id, account_id)
        values (${origin!.id}, ${account!.id}), (${target!.id}, ${account!.id})
      `;
      const subjectId = `user:${crypto.randomUUID()}`;
      await sql`
        insert into organization_memberships (
          account_id, subject_id, status, personal_workspace_id
        ) values (${account!.id}, ${subjectId}, 'active', ${origin!.id})
      `;
      await sql`
        insert into workspace_memberships (account_id, workspace_id, subject_id)
        values (${account!.id}, ${target!.id}, ${subjectId})
      `;
      const connection = await sql.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${account!.id}, true)`;
        await tx`select set_config('opengeni.workspace_id', ${origin!.id}, true)`;
        await tx`select set_config('opengeni.subject_id', ${subjectId}, true)`;
        const [row] = await tx<Array<{ id: string; authorityId: string }>>`
          insert into connections (
            account_id, workspace_id, subject_id, provider_domain, kind,
            credential_encrypted
          ) values (
            ${account!.id}, ${origin!.id}, ${subjectId}, 'linear.app', 'oauth2', 'ciphertext'
          ) returning id, authority_id as "authorityId"
        `;
        return row!;
      });
      const selection = { serverId: "linear", connectionId: connection.id };
      const inactive = await sql.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${account!.id}, true)`;
        await tx`select set_config('opengeni.workspace_id', ${origin!.id}, true)`;
        await tx`select set_config('opengeni.subject_id', ${subjectId}, true)`;
        const [row] = await tx<{ id: string }[]>`
          insert into connections (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted, status)
          values (${account!.id}, ${origin!.id}, ${subjectId}, 'slack.example.test', 'oauth2', 'ciphertext', 'needs_reauth') returning id
        `;
        return row!;
      });
      const inventoryGrant = {
        accountId: account!.id,
        workspaceId: target!.id,
        subjectId,
      } as Parameters<typeof listOwnConnectionAccountsForGrant>[1];
      expect(
        (await listOwnConnectionAccountsForGrant(client.db, inventoryGrant)).map((row) => row.id),
      ).toEqual([connection.id]);
      const settingsInventory = await listOwnConnectionAccountsForGrant(client.db, inventoryGrant, {
        includeInactive: true,
      });
      expect(settingsInventory.map((row) => row.id).sort()).toEqual(
        [connection.id, inactive.id].sort(),
      );
      expect(settingsInventory.find((row) => row.id === inactive.id)?.status).toBe("needs_reauth");
      expect(settingsInventory.every((row) => row.workspaceId === origin!.id)).toBe(true);
      // Added in the owner's Personal workspace, so it is listed in the shared
      // workspace for reuse but not turned on there yet (D-54).
      expect(settingsInventory.find((row) => row.id === connection.id)?.turnedOnHere).toBe(false);
      expect(
        await listOwnConnectionAccountsForGrant(
          client.db,
          { ...inventoryGrant, principalKind: "service" },
          { includeInactive: true },
        ),
      ).toEqual([]);
      const sharedFreeze = {
        db: client.db,
        workspaceId: target!.id,
        settings: { mcpServers: [personalServer] },
        tools: [{ kind: "mcp" as const, id: "linear" }],
        source: { kind: "subject" as const, subjectId, accountId: account!.id },
      };
      // Off here: an explicit pick fails closed and the default binds nothing.
      await expect(
        freezePersonalConnectionDelegations({ ...sharedFreeze, authoritySelections: [selection] }),
      ).rejects.toMatchObject({ diagnostic: { reason: "selected_account_unavailable" } });
      expect(await freezePersonalConnectionDelegations(sharedFreeze)).toEqual([]);
      await turnOnOwnLoginHere(client.db, {
        accountId: account!.id,
        workspaceId: target!.id,
        subjectId,
        authorityId: connection.authorityId,
      });
      const turnedOn = await listOwnConnectionAccountsForGrant(client.db, inventoryGrant);
      expect(turnedOn.find((row) => row.id === connection.id)).toMatchObject({
        turnedOnHere: true,
        turnedOnHereGrantId: expect.any(String),
      });
      const frozen = await freezePersonalConnectionDelegations({
        ...sharedFreeze,
        authoritySelections: [selection],
      });
      expect(frozen).toEqual([
        {
          serverId: "linear",
          connectionId: connection.id,
          originWorkspaceId: origin!.id,
          ownerSubjectId: subjectId,
          providerDomain: "linear.app",
          kind: "oauth2",
        },
      ]);
      // Turning a login on is a standing choice for the workspace, never a
      // per-chat approval.
      await expect(
        issueSelfUserResourceGrant(client.db, {
          accountId: account!.id,
          workspaceId: target!.id,
          subjectId,
          authorityId: connection.authorityId,
          resourceKind: "connection",
          mode: "session",
          context: "workspace_shared",
          workspaceSharedAcknowledged: true,
        }),
      ).rejects.toBeTruthy();
      // A login added from a shared workspace starts on there.
      const addedHere = await sql.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${account!.id}, true)`;
        await tx`select set_config('opengeni.workspace_id', ${target!.id}, true)`;
        await tx`select set_config('opengeni.subject_id', ${subjectId}, true)`;
        const [row] = await tx<{ id: string }[]>`
          insert into connections (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
          values (${account!.id}, ${target!.id}, ${subjectId}, 'notion.example.test', 'oauth2', 'ciphertext')
          returning id
        `;
        return row!;
      });
      const addedHereListed = (
        await listOwnConnectionAccountsForGrant(client.db, inventoryGrant)
      ).find((row) => row.id === addedHere.id);
      expect(addedHereListed?.turnedOnHere).toBe(true);
      // Stopping it here revokes that standing grant; it is off here again.
      await revokeSelfUserResourceGrant(client.db, {
        accountId: account!.id,
        workspaceId: target!.id,
        subjectId,
        grantId: addedHereListed!.turnedOnHereGrantId!,
      });
      expect(
        (await listOwnConnectionAccountsForGrant(client.db, inventoryGrant)).find(
          (row) => row.id === addedHere.id,
        )?.turnedOnHere,
      ).toBe(false);
      // Every own login works in its owner's Personal workspace.
      expect(
        (
          await listOwnConnectionAccountsForGrant(client.db, {
            ...inventoryGrant,
            workspaceId: origin!.id,
          })
        ).find((row) => row.id === addedHere.id)?.turnedOnHere,
      ).toBe(true);
      // It stays off in another shared workspace until its owner turns it on.
      const [other] = await sql<{ id: string }[]>`
        insert into workspaces (account_id, name) values (${account!.id}, 'other shared')
        returning id
      `;
      await sql`
        insert into workspace_inference_controls (workspace_id, account_id)
        values (${other!.id}, ${account!.id})
      `;
      await sql`
        insert into workspace_memberships (account_id, workspace_id, subject_id)
        values (${account!.id}, ${other!.id}, ${subjectId})
      `;
      expect(
        (
          await listOwnConnectionAccountsForGrant(client.db, {
            ...inventoryGrant,
            workspaceId: other!.id,
          })
        ).find((row) => row.id === addedHere.id)?.turnedOnHere,
      ).toBe(false);

      const personalFrozen = await freezePersonalConnectionDelegations({
        db: client.db,
        workspaceId: origin!.id,
        settings: { mcpServers: [personalServer] },
        tools: [{ kind: "mcp", id: "linear" }],
        source: { kind: "subject", subjectId, accountId: account!.id },
        authoritySelections: [selection],
      });
      expect(personalFrozen[0]?.originWorkspaceId).toBe(origin!.id);
      const defaultInput = {
        db: client.db,
        workspaceId: origin!.id,
        settings: { mcpServers: [personalServer] },
        tools: [{ kind: "mcp" as const, id: "linear" }],
        source: { kind: "subject" as const, subjectId, accountId: account!.id },
        visibility: "workspace_shared" as const,
      };
      // A sole owned account is selected without conversation grants, in either
      // visibility. An empty preference list does not remove sender authority.
      expect(await freezePersonalConnectionDelegations(defaultInput)).toEqual(personalFrozen);
      expect(
        await freezePersonalConnectionDelegations({
          ...defaultInput,
          authoritySelections: [],
        }),
      ).toEqual(personalFrozen);
      expect(
        await freezePersonalConnectionDelegations({
          ...defaultInput,
          visibility: "user_private",
        }),
      ).toEqual(personalFrozen);
      const scopedSession = await createSession(client.db, {
        accountId: account!.id,
        workspaceId: origin!.id,
        initialMessage: "sender account capture",
        resources: [],
        tools: [{ kind: "mcp", id: "linear" }],
        metadata: {},
        createdBy: { kind: "subject", subjectId },
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        subjectId,
      });
      const [scopedAuthority] = await sql<
        Array<{ visibility: "user_private" | "workspace_shared"; epoch: number }>
      >`select visibility, authority_epoch::int as epoch from sessions where id = ${scopedSession.id}`;
      const scopedInput = {
        ...defaultInput,
        targetSessionId: scopedSession.id,
        visibility: scopedAuthority!.visibility,
      };
      const automaticallyFrozen = await freezePersonalConnectionDelegations(scopedInput);
      expect(automaticallyFrozen).toEqual(
        await freezePersonalConnectionDelegations({
          ...scopedInput,
          authoritySelections: [selection],
        }),
      );
      expect(automaticallyFrozen).toEqual(personalFrozen);
      expect(
        await freezePersonalConnectionDelegations({ ...scopedInput, authoritySelections: [] }),
      ).toEqual(personalFrozen);
      const acceptedScoped = await withWorkspaceSubjectSessionActivityRls(
        client.db,
        origin!.id,
        subjectId,
        (db) =>
          submitHumanPromptInTransaction(db, {
            accountId: account!.id,
            workspaceId: origin!.id,
            sessionId: scopedSession.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "use the sender account",
            resources: [],
            model: "test-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
            personalConnectionDelegations: automaticallyFrozen,
          }),
      );
      expect(
        await getSessionTurnPersonalConnectionDelegations(
          client.db,
          origin!.id,
          scopedSession.id,
          acceptedScoped.turnId,
        ),
      ).toEqual(automaticallyFrozen);
      expect(
        await sql`
          select 1 from workspace_memberships
          where workspace_id = ${origin!.id} and subject_id = ${subjectId}
        `,
      ).toHaveLength(0);

      await expect(
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [personalServer] },
          tools: [{ kind: "mcp", id: "linear" }],
          source: {
            kind: "subject",
            subjectId: `user:${crypto.randomUUID()}`,
            accountId: account!.id,
          },
          authoritySelections: [selection],
        }),
      ).rejects.toBeTruthy();

      const ambientAdminSubjectId = `user:${crypto.randomUUID()}`;
      await sql`
        insert into workspace_memberships (account_id, workspace_id, subject_id, role)
        values
          (${account!.id}, ${origin!.id}, ${ambientAdminSubjectId}, 'admin'),
          (${account!.id}, ${target!.id}, ${ambientAdminSubjectId}, 'admin')
      `;
      await expect(
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [personalServer] },
          tools: [{ kind: "mcp", id: "linear" }],
          source: {
            kind: "subject",
            subjectId: ambientAdminSubjectId,
            accountId: account!.id,
          },
          authoritySelections: [selection],
        }),
      ).rejects.toBeTruthy();

      const replaySession = await createSession(client.db, {
        accountId: account!.id,
        workspaceId: target!.id,
        initialMessage: "sender transport replay",
        resources: [],
        tools: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId },
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        subjectId,
      });
      const freezeAccounts = () =>
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [personalServer] },
          tools: [{ kind: "mcp", id: "linear" }],
          source: { kind: "subject", subjectId, accountId: account!.id },
          authoritySelections: [selection],
        });
      const frozenAccounts = await freezeAccounts();
      const operationKey = crypto.randomUUID();
      const submitMessage = (key = operationKey) =>
        withWorkspaceSubjectSessionActivityRls(client.db, target!.id, subjectId, (db) =>
          submitHumanPromptInTransaction(db, {
            accountId: account!.id,
            workspaceId: target!.id,
            sessionId: replaySession.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: key,
            delivery: "send",
            text: "one replayable accepted use",
            resources: [],
            model: "test-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
            personalConnectionDelegations: frozenAccounts,
          }),
        );
      const accepted = await submitMessage();
      expect(await freezeAccounts()).toEqual(frozenAccounts);
      const replayed = await submitMessage();
      expect(replayed).toMatchObject({ turnId: accepted.turnId, replay: true });
      expect((await submitMessage(crypto.randomUUID())).turnId).not.toBe(accepted.turnId);

      await sql`
        update connections set status = 'revoked' where id = ${connection.id}
      `;
      await expect(
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [personalServer] },
          tools: [{ kind: "mcp", id: "linear" }],
          source: { kind: "subject", subjectId, accountId: account!.id },
          authoritySelections: [selection],
        }),
      ).rejects.toBeTruthy();
    } finally {
      await client.close();
      await sql.end({ timeout: 1 });
      await blank.release();
    }
  }, 120_000);

  test("freezes exact personal GitHub repository authority for a portable accepted turn", async () => {
    const blank = await acquireBlankTestDatabase("core-personal-github-repository-authority");
    if (!blank) {
      if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
        throw new Error("Personal GitHub schedule authority verification requires PostgreSQL");
      }
      return;
    }
    await migrate(blank.databaseUrl);
    const sql = postgres(blank.databaseUrl, { max: 2, onnotice: () => undefined });
    const client = createDb(blank.databaseUrl, { max: 2 });
    try {
      const userId = `personal-github-${crypto.randomUUID()}`;
      const subjectId = `user:${userId}`;
      const access = await ensureManagedAccessForUser(client.db, {
        userId,
        email: `${userId}@example.test`,
        name: "Personal GitHub owner",
      });
      const originGrant = access.workspaceGrants.find(
        (grant) => grant.workspaceId === access.defaultWorkspaceId,
      );
      if (!originGrant) throw new Error("managed personal workspace grant was not projected");
      const [target] = await sql<{ id: string }[]>`
        insert into workspaces (account_id, name)
        values (${originGrant.accountId}, 'Personal GitHub target') returning id
      `;
      await sql`
        insert into workspace_inference_controls (workspace_id, account_id)
        values (${target!.id}, ${originGrant.accountId})
      `;
      await sql`
        insert into workspace_memberships (account_id, workspace_id, subject_id)
        values (${originGrant.accountId}, ${target!.id}, ${subjectId})
      `;

      const credentialBindingId = crypto.randomUUID();
      const now = new Date().toISOString();
      const connection = await persistProviderOAuthConnection(client.db, {
        accountId: originGrant.accountId,
        workspaceId: originGrant.workspaceId,
        subjectId,
        visibleToSubjectId: subjectId,
        providerDomain: "github.com",
        kind: "oauth2",
        status: "active",
        credentialEncrypted: "test-ciphertext-never-resolved",
        grantedScopes: ["repo"],
        expiresAt: null,
        metadata: {
          credentialRole: "opengeni_github_personal",
          providerFamily: "github",
          providerPrincipalId: "9876543210987654321",
          githubUserId: "9876543210987654321",
          githubLogin: "octocat",
          oauthEnvironment: "test",
          oauthClientMarker: "a".repeat(32),
          credentialBindingId,
          connectedAt: now,
          lastVerifiedAt: now,
        },
        createdBySubjectId: subjectId,
        updatedBySubjectId: subjectId,
        credentialRole: "opengeni_github_personal",
        providerFamily: "github",
        providerPrincipalId: "9876543210987654321",
        requireLiveUserAuthority: true,
        requiredLiveUserPermission: "connections:write",
        exclusiveProviderPrincipalPerOwner: true,
      });
      if (!connection?.authorityId) throw new Error("personal GitHub connection was not created");
      const initialSelection = await getPersonalGitHubRepositorySelectionState(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
      });
      if (!initialSelection) throw new Error("personal GitHub selection head was not created");
      const repository = {
        repositoryId: "9007199254740993123",
        fullName: "octocat/private-repository",
        canonicalUrl: "https://github.com/octocat/private-repository",
        defaultBranch: "main",
        visibility: "private" as const,
        private: true,
        archived: false,
        disabled: false,
        permissions: {
          pull: true,
          push: true,
          admin: false,
          maintain: false,
          triage: false,
        },
        selectedAccess: "write" as const,
        lastVerifiedAt: now,
      };
      const selected = await replacePersonalGitHubRepositorySelections(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
        expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        expectedSelectionGeneration: 0,
        idempotencyKey: crypto.randomUUID(),
        repositories: [repository],
      });
      const resource = {
        kind: "repository" as const,
        uri: repository.canonicalUrl,
        ref: repository.defaultBranch,
        provider: "github" as const,
        connectionType: "github_personal" as const,
        credentialBindingId,
        repositoryId: repository.repositoryId,
        access: "write" as const,
      };
      const authoritySelection = { serverId: "github:personal", connectionId: connection.id };
      const freeze = () =>
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [], githubPersonalOauthEnabled: true },
          tools: [],
          resources: [resource],
          source: { kind: "subject" as const, subjectId, accountId: originGrant.accountId },
          authoritySelections: [authoritySelection],
        });
      const frozen = await freeze();
      expect(frozen).toEqual([
        {
          serverId: "github:personal",
          connectionId: connection.id,
          originWorkspaceId: originGrant.workspaceId,
          ownerSubjectId: subjectId,
          providerDomain: "github.com",
          kind: "oauth2",
          connectionType: "github_personal",
          personalGitHubRepositorySelection: {
            credentialBindingId,
            connectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
            selectionGeneration: selected.selectionGeneration,
            repositories: [
              {
                repositoryId: repository.repositoryId,
                fullName: repository.fullName,
                canonicalUrl: repository.canonicalUrl,
                ref: repository.defaultBranch,
                access: "write",
                selectionGeneration: selected.selectionGeneration,
              },
            ],
          },
        },
      ]);

      const session = await createSession(client.db, {
        accountId: originGrant.accountId,
        workspaceId: target!.id,
        initialMessage: "personal GitHub authority persistence",
        resources: [resource],
        tools: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId },
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        subjectId,
      });
      const accepted = await withWorkspaceSubjectSessionActivityRls(
        client.db,
        target!.id,
        subjectId,
        (db) =>
          submitHumanPromptInTransaction(db, {
            accountId: originGrant.accountId,
            workspaceId: target!.id,
            sessionId: session.id,
            subjectId,
            actor: { type: "human", subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "use the selected repository",
            resources: [],
            model: "test-model",
            reasoningEffort: "low",
            reasoningEffortFallback: "medium",
            source: "user",
            personalConnectionDelegations: frozen,
          }),
      );
      expect(
        await getSessionTurnPersonalConnectionDelegations(
          client.db,
          target!.id,
          session.id,
          accepted.turnId,
        ),
      ).toEqual(frozen);

      const task = await createScheduledTask(client.db, {
        id: crypto.randomUUID(),
        accountId: originGrant.accountId,
        workspaceId: target!.id,
        name: "personal GitHub authority persistence",
        status: "active",
        schedule: { type: "manual" },
        temporalScheduleId: `personal-github-${crypto.randomUUID()}`,
        runMode: "new_session_per_run",
        overlapPolicy: "allow_concurrent",
        agentConfig: {
          prompt: "use the selected repository",
          resources: [resource],
          tools: [],
          metadata: {},
        },
        createdBy: { kind: "subject", subjectId },
        metadata: {},
      });
      const [persistedTask] = await sql<Array<{ delegations: unknown }>>`
        select personal_connection_delegations as delegations
        from scheduled_tasks where id = ${task.id}
      `;
      expect(persistedTask?.delegations).toEqual([]);
      expect(task.ownerSubjectId).toBe(subjectId);

      const [revisionAuthority] = await sql<
        Array<{
          organizationMembershipId: string;
          membershipAuthorizationRevision: number;
        }>
      >`
        select organization_membership_id as "organizationMembershipId",
          membership_authorization_revision::int as "membershipAuthorizationRevision"
        from scheduled_task_revision_authorities
        where task_id = ${task.id} and task_authority_revision = ${task.authorityRevision}
      `;
      if (!revisionAuthority) throw new Error("scheduled task revision authority was not frozen");
      const [depthPolicy] = await sql<
        Array<{ maxNestedAgentDepth: number; policySource: "deployment" | "default" }>
      >`
        select max_nested_agent_depth::int as "maxNestedAgentDepth",
          policy_source as "policySource"
        from nested_agent_depth_configuration where singleton
      `;
      if (!depthPolicy) throw new Error("nested-agent depth policy is unavailable");
      const scheduledRun = await createScheduledTaskRun(client.db, {
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
        taskExecutionDigest: task.executionDigest,
        triggerType: "manual",
        producerKey: `personal-github-sender-${crypto.randomUUID()}`,
        acceptedExecutionSnapshot: {
          version: 1,
          task,
          resolvedModel: "test-model",
          resolvedReasoningEffort: "medium",
          resolvedLatencyMode: "standard",
          resolvedSandboxBackend: "none",
          resolvedSandboxOs: "linux",
          resolvedTools: [],
          resolvedFirstPartyMcpTools: [],
          resolvedFirstPartyMcpPermissions: [],
          resolvedVariableSet: null,
          resolvedRig: null,
          resolvedSlackBotConnection: null,
          targetSessionExecution: null,
          generatedSessionBinding: {
            createIdempotencyKey: `personal-github-sender:${task.id}`,
            effectiveMaxNestedAgentDepth: depthPolicy.maxNestedAgentDepth,
            nestedAgentDepthPolicySource: depthPolicy.policySource,
            codexCompactionMode: "portable",
          },
          personalConnectionDelegations: frozen,
          personalResourceAuthoritySubjectId: null,
          causalHumanSubjectId: subjectId,
          causalHumanAuthority: {
            subjectId,
            organizationMembershipId: revisionAuthority.organizationMembershipId,
            membershipAuthorizationRevision: revisionAuthority.membershipAuthorizationRevision,
          },
          xaiProviderAccountAuthoritySnapshot: { version: 1, scope: "workspace" },
          xaiAuthoritySubjectId: null,
          connectionAuthoritySubjectId: subjectId,
          triggerInitiator: { kind: "service", subjectId: "scheduler" },
          agentRunUsageIdempotencyKey: null,
          incidentPreflightRequired: false,
          alertOccurrenceLabels: null,
        },
      });
      expect(scheduledRun.status).toBe("queued");
      const [scheduledOccurrence] = await sql<Array<{ count: number }>>`
        select count(*)::int as count from scheduled_task_runs where task_id = ${task.id}
      `;
      expect(scheduledOccurrence?.count).toBe(1);

      await expect(
        validatedScheduledTaskUpdate({
          settings: testSettings({ githubPersonalOauthEnabled: true }),
          db: client.db,
          objectStorage: null,
          grant: {
            ...originGrant,
            workspaceId: target!.id,
            principalKind: "human_session",
          },
          existing: task,
          payload: {
            agentConfig: {
              ...task.agentConfig,
              resources: [{ ...resource, access: "read" }],
            },
          },
          toolsProvided: true,
        }),
      ).resolves.toMatchObject({
        agentConfig: { resources: [{ ...resource, access: "read" }] },
      });
      await expect(
        validatedScheduledTaskUpdate({
          settings: testSettings({ githubPersonalOauthEnabled: true }),
          db: client.db,
          objectStorage: null,
          grant: {
            ...originGrant,
            workspaceId: target!.id,
            principalKind: "human_session",
          },
          existing: task,
          payload: {
            agentConfig: {
              ...task.agentConfig,
              prompt: "materially changed instructions for the same repository",
            },
          },
          toolsProvided: true,
        }),
      ).resolves.toMatchObject({
        agentConfig: { prompt: "materially changed instructions for the same repository" },
      });
      const resetSelectionTask = await validatedScheduledTaskUpdate({
        settings: testSettings({ githubPersonalOauthEnabled: true }),
        db: client.db,
        objectStorage: null,
        grant: {
          ...originGrant,
          workspaceId: target!.id,
          principalKind: "human_session",
        },
        existing: task,
        payload: { pinnedAccounts: [] },
      });
      // Unpinning stores no account at all: later occurrences resolve the
      // still-selected repository's account live, and the repository's write
      // boundary is kept.
      expect(resetSelectionTask.agentConfig).not.toHaveProperty("pinnedAccounts");
      expect(resetSelectionTask.agentConfig).not.toHaveProperty("connectionAccounts");
      expect(resetSelectionTask.agentConfig.resources).toEqual([resource]);
      const freezeResetSchedule = () =>
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [], githubPersonalOauthEnabled: true },
          tools: resetSelectionTask.agentConfig.tools,
          resources: resetSelectionTask.agentConfig.resources,
          source: { kind: "subject", subjectId, accountId: originGrant.accountId },
          authoritySelections: resetSelectionTask.agentConfig.pinnedAccounts ?? [],
        });
      expect(await freezeResetSchedule()).toEqual(frozen);

      await replacePersonalGitHubRepositorySelections(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
        expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        expectedSelectionGeneration: selected.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories: [],
      });
      await expect(freeze()).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );
      await expect(freezeResetSchedule()).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );

      // All my repositories (read): every chat of the person gets Your
      // GitHub, any repository can be attached for reading, and the saved
      // per-repository list comes back when the mode is turned off.
      const emptied = await getPersonalGitHubRepositorySelectionState(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
      });
      const allOn = await replacePersonalGitHubRepositorySelections(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
        expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        expectedSelectionGeneration: emptied!.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories: [repository],
        allRepositoriesAccess: "read",
      });
      expect(allOn.allRepositoriesAccess).toBe("read");
      expect(allOn.repositories.map((entry) => entry.repositoryId)).toEqual([
        repository.repositoryId,
      ]);
      const freezeWith = (
        resources: (typeof resource)[],
        selections = [authoritySelection],
        allRepositoriesEnabled = true,
      ) =>
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: {
            mcpServers: [],
            githubPersonalOauthEnabled: true,
            githubPersonalAllRepositoriesEnabled: allRepositoriesEnabled,
          },
          tools: [],
          resources,
          source: { kind: "subject" as const, subjectId, accountId: originGrant.accountId },
          authoritySelections: selections,
        });
      const allSnapshot = {
        credentialBindingId,
        connectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        selectionGeneration: allOn.selectionGeneration,
        allRepositoriesAccess: "read",
      };
      expect(await freezeWith([], [])).toEqual([
        expect.objectContaining({
          connectionId: connection.id,
          connectionType: "github_personal",
          personalGitHubRepositorySelection: { ...allSnapshot, repositories: [] },
        }),
      ]);
      const unlisted = {
        ...resource,
        uri: "https://github.com/someone/else",
        repositoryId: "123",
        access: "read" as const,
      };
      expect((await freezeWith([unlisted]))[0]?.personalGitHubRepositorySelection).toEqual({
        ...allSnapshot,
        repositories: [
          {
            repositoryId: "123",
            fullName: "someone/else",
            canonicalUrl: "https://github.com/someone/else",
            ref: "main",
            access: "read",
            selectionGeneration: allOn.selectionGeneration,
          },
        ],
      });
      await expect(freezeWith([{ ...unlisted, access: "write" }])).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );
      // Until the deployment allows the mode, a stored mode is ignored.
      expect(await freezeWith([], [], false)).toEqual([]);
      await expect(freezeWith([unlisted], [authoritySelection], false)).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );
      // Children keep All my repositories without attached repositories.
      expect(
        personalConnectionDelegationsFromParent({
          servers: [],
          parentDelegations: await freezeWith([], []),
          personalGitHubResources: [],
        })[0]?.personalGitHubRepositorySelection?.allRepositoriesAccess,
      ).toBe("read");
      // Turning it off keeps the saved list and leaves other chats without Your GitHub.
      const allOff = await replacePersonalGitHubRepositorySelections(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
        expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        expectedSelectionGeneration: allOn.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories: [repository],
        allRepositoriesAccess: null,
      });
      expect(allOff.allRepositoriesAccess).toBeNull();
      expect(allOff.selectionGeneration).toBeGreaterThan(allOn.selectionGeneration);
      expect(allOff.repositories).toHaveLength(1);
      expect(await freezeWith([], [])).toEqual([]);
      await expect(freezeWith([unlisted])).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );

      // A chat that already has repositories the person can't use: only the
      // covered ones are frozen, once the deployment allows it.
      const freezeAttached = async (
        resources: (typeof resource | typeof unlisted)[],
        partialAccess: boolean,
        unusablePersonalRepositories: "reject" | "omit" = "omit",
      ) =>
        (
          await freezePersonalConnectionDelegations({
            db: client.db,
            workspaceId: target!.id,
            settings: {
              mcpServers: [],
              githubPersonalOauthEnabled: true,
              githubPersonalAllRepositoriesEnabled: true,
              githubPersonalPartialAccessEnabled: partialAccess,
            },
            tools: [],
            resources,
            source: { kind: "subject" as const, subjectId, accountId: originGrant.accountId },
            authoritySelections: [],
            unusablePersonalRepositories,
          })
        ).map((delegation) => ({
          connectionId: delegation.connectionId,
          repositories: delegation.personalGitHubRepositorySelection?.repositories.map((entry) => [
            entry.canonicalUrl,
            entry.access,
          ]),
        }));
      const onlySaved = [
        { connectionId: connection.id, repositories: [[repository.canonicalUrl, "write"]] },
      ];
      expect(await freezeAttached([unlisted, resource], true)).toEqual(onlySaved);
      expect(await freezeAttached([resource], true)).toEqual(onlySaved);
      expect(await freezeAttached([unlisted], true)).toEqual([]);
      expect(await freezeAttached([unlisted, resource], false)).toEqual([]);
      await expect(freezeAttached([unlisted, resource], true, "reject")).rejects.toThrow(
        "Your GitHub access doesn't cover every personal repository here",
      );
      // Reading everything doesn't cover a repository the chat writes to.
      await replacePersonalGitHubRepositorySelections(client.db, {
        accountId: originGrant.accountId,
        originWorkspaceId: originGrant.workspaceId,
        subjectId,
        connectionId: connection.id,
        expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
        expectedSelectionGeneration: allOff.selectionGeneration,
        idempotencyKey: crypto.randomUUID(),
        repositories: [repository],
        allRepositoriesAccess: "read",
      });
      expect(await freezeAttached([unlisted, resource], true)).toEqual([
        { connectionId: connection.id, repositories: [[unlisted.uri, "read"]] },
      ]);
      expect(await freezeAttached([resource], true)).toEqual([]);

      await sql`
        delete from workspace_memberships
        where workspace_id = ${target!.id} and subject_id = ${subjectId}
      `;
      await expect(
        freezePersonalConnectionDelegations({
          db: client.db,
          workspaceId: target!.id,
          settings: { mcpServers: [], githubPersonalOauthEnabled: true },
          tools: [],
          resources: [resource],
          source: { kind: "subject", subjectId, accountId: originGrant.accountId },
          authoritySelections: [],
        }),
      ).rejects.toThrow("needs your access to this workspace");
    } finally {
      await client.close();
      await sql.end({ timeout: 1 });
      await blank.release();
    }
  }, 120_000);

  test("uses human/API subjects but copies authority for agent attempts", () => {
    const humanAccountId = crypto.randomUUID();
    expect(
      personalConnectionDelegationSourceForGrant({
        accountId: humanAccountId,
        workspaceId: crypto.randomUUID(),
        subjectId: "user:owner",
        principalKind: "human_session",
        permissions: [],
      }),
      // The grant's organization travels with the subject: the owner-only
      // personal-workspace pointer lives on an organization membership, so a
      // subject alone cannot answer "does this human still belong here".
    ).toEqual({ kind: "subject", subjectId: "user:owner", accountId: humanAccountId });
    expect(
      personalConnectionDelegationSourceForGrant({
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        subjectId: "worker:first-party-mcp",
        principalKind: "agent_attempt",
        permissions: [],
        metadata: { sessionId: "parent-session", turnId: "parent-turn" },
      }),
    ).toEqual({ kind: "turn", sessionId: "parent-session", turnId: "parent-turn" });
    expect(
      personalConnectionDelegationSourceForGrant({
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        subjectId: "worker:first-party-mcp",
        principalKind: "agent_attempt",
        permissions: [],
        metadata: { sessionId: "parent-session" },
      }),
    ).toEqual({ kind: "none" });
  });

  test("narrows inherited personal GitHub authority to the child resources", () => {
    const credentialBindingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const parent: McpPersonalConnectionDelegation = {
      serverId: "github:personal",
      connectionId: crypto.randomUUID(),
      originWorkspaceId: crypto.randomUUID(),
      ownerSubjectId: "user:owner",
      providerDomain: "github.com",
      kind: "oauth2",
      connectionType: "github_personal",
      userDelegation: {
        organizationId: crypto.randomUUID(),
        authorityId: crypto.randomUUID(),
        authorityGeneration: 1,
        workspaceId: crypto.randomUUID(),
        sessionId: null,
        action: "connection.use",
        mode: "always",
        context: "workspace_shared",
        authorityEpoch: null,
        grantId: crypto.randomUUID(),
        grantGeneration: 1,
      },
      personalGitHubRepositorySelection: {
        credentialBindingId,
        connectionAuthorityGeneration: 1,
        selectionGeneration: 2,
        repositories: [
          {
            repositoryId: "9007199254740993123",
            fullName: "octocat/private-repository",
            canonicalUrl: "https://github.com/octocat/private-repository",
            ref: "main",
            access: "write",
            selectionGeneration: 2,
          },
        ],
      },
    };
    const inherited = personalConnectionDelegationsFromParent({
      servers: [],
      parentDelegations: [parent],
      personalGitHubResources: [
        {
          kind: "repository",
          uri: "https://github.com/octocat/private-repository",
          ref: "main",
          provider: "github",
          connectionType: "github_personal",
          credentialBindingId,
          repositoryId: "9007199254740993123",
          access: "read",
        },
      ],
    });
    expect(inherited).toEqual([
      {
        ...parent,
        personalGitHubRepositorySelection: {
          ...parent.personalGitHubRepositorySelection!,
          repositories: [
            { ...parent.personalGitHubRepositorySelection!.repositories[0]!, access: "read" },
          ],
        },
      },
    ]);
    // Of repositories a child only inherits, it gets those the parent turn has.
    const covered = {
      kind: "repository" as const,
      uri: "https://github.com/octocat/private-repository",
      ref: "main",
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId,
      repositoryId: "9007199254740993123",
      access: "write" as const,
    };
    const uncovered = { ...covered, uri: "https://github.com/octocat/other", repositoryId: "7" };
    const otherPerson = { ...covered, credentialBindingId: crypto.randomUUID() };
    const inheritedBy = (
      personalGitHubResources: (typeof covered)[],
      omitUnusableRepositories: boolean,
    ) =>
      personalConnectionDelegationsFromParent({
        servers: [],
        parentDelegations: [parent],
        personalGitHubResources,
        omitUnusableRepositories,
      });
    expect(inheritedBy([uncovered, covered], true)).toEqual([parent]);
    expect(inheritedBy([uncovered, otherPerson], true)).toEqual([]);
    expect(() => inheritedBy([uncovered, covered], false)).toThrow(
      PersonalGitHubAccountUnavailableError,
    );
    // A parent listing the repository for reading, under All my repositories
    // at write, still lets a child write there.
    const allParent: McpPersonalConnectionDelegation = {
      ...parent,
      personalGitHubRepositorySelection: {
        ...parent.personalGitHubRepositorySelection!,
        allRepositoriesAccess: "write",
        repositories: [
          { ...parent.personalGitHubRepositorySelection!.repositories[0]!, access: "read" },
        ],
      },
    };
    const writeRequest = {
      kind: "repository" as const,
      uri: "https://github.com/octocat/private-repository",
      ref: "main",
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId,
      repositoryId: "9007199254740993123",
      access: "write" as const,
    };
    expect(
      personalConnectionDelegationsFromParent({
        servers: [],
        parentDelegations: [allParent],
        personalGitHubResources: [writeRequest],
      })[0]?.personalGitHubRepositorySelection?.repositories,
    ).toEqual([expect.objectContaining({ repositoryId: "9007199254740993123", access: "write" })]);
    expect(() =>
      personalConnectionDelegationsFromParent({
        servers: [],
        parentDelegations: [
          {
            ...allParent,
            personalGitHubRepositorySelection: {
              ...allParent.personalGitHubRepositorySelection!,
              allRepositoriesAccess: "read",
            },
          },
        ],
        personalGitHubResources: [writeRequest],
      }),
    ).toThrow("no Your GitHub access to pass on");
  });

  test("fails closed instead of dropping personal GitHub authority without a causal human", async () => {
    await expect(
      freezePersonalConnectionDelegations({
        db: null as never,
        workspaceId: crypto.randomUUID(),
        settings: { mcpServers: [], githubPersonalOauthEnabled: true },
        tools: [],
        resources: [
          {
            kind: "repository",
            uri: "https://github.com/octocat/private-repository",
            ref: "main",
            provider: "github",
            connectionType: "github_personal",
            credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            repositoryId: "9007199254740993123",
            access: "read",
          },
        ],
        source: { kind: "none" },
      }),
    ).rejects.toThrow("can only be used by a signed-in person");
  });

  test("keeps personal GitHub repository admission default-off", async () => {
    await expect(
      freezePersonalConnectionDelegations({
        db: null as never,
        workspaceId: crypto.randomUUID(),
        settings: { mcpServers: [] },
        tools: [],
        resources: [
          {
            kind: "repository",
            uri: "https://github.com/octocat/private-repository",
            ref: "main",
            provider: "github",
            connectionType: "github_personal",
            credentialBindingId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            repositoryId: "9007199254740993123",
            access: "read",
          },
        ],
        source: {
          kind: "subject",
          subjectId: "user:owner",
          accountId: crypto.randomUUID(),
        },
      }),
    ).rejects.toThrow("Your GitHub is not enabled on this deployment");
  });

  test("freezes only an active exact subject connection", () => {
    const active: ConnectionMetadata = {
      id: crypto.randomUUID(),
      accountId: crypto.randomUUID(),
      authorityId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      subjectId: "user:owner",
      providerDomain: "linear.app",
      kind: "oauth2",
      status: "active",
      grantedScopes: [],
      expiresAt: null,
      lastRefreshAt: null,
      lastUsedAt: null,
      lastError: null,
      version: 1,
      metadata: {},
      createdBySubjectId: "user:owner",
      updatedBySubjectId: "user:owner",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const result = personalConnectionDelegationsFromVisibleConnections({
      servers: [personalServer],
      subjectId: "user:owner",
      connections: [
        { ...active, id: crypto.randomUUID(), status: "revoked" },
        { ...active, id: crypto.randomUUID(), subjectId: "someone-else" },
        active,
      ],
    });
    expect(result).toEqual([
      {
        serverId: "linear",
        connectionId: active.id,
        originWorkspaceId: active.workspaceId,
        ownerSubjectId: "user:owner",
        providerDomain: "linear.app",
        kind: "oauth2",
      },
    ]);
  });

  test("children copy only selected server-bound grants", () => {
    const parent: McpPersonalConnectionDelegation[] = [
      {
        serverId: "linear",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: "user:owner",
        providerDomain: "linear.app",
        kind: "oauth2",
      },
      {
        serverId: "other",
        connectionId: crypto.randomUUID(),
        ownerSubjectId: "user:owner",
        providerDomain: "other.example",
        kind: "oauth2",
      },
    ];
    expect(
      personalConnectionDelegationsFromParent({
        servers: [personalServer],
        parentDelegations: parent,
      }),
    ).toEqual([parent[0]]);
  });

  test("children retain frozen first-party social authority alongside selected MCP grants", () => {
    const social: McpPersonalConnectionDelegation = {
      serverId: "social:x",
      connectionId: crypto.randomUUID(),
      ownerSubjectId: "user:owner",
      providerDomain: "x.com",
      kind: "oauth2",
      connectionType: "social",
    };
    expect(
      personalConnectionDelegationsFromParent({
        servers: [personalServer],
        parentDelegations: [social],
      }),
    ).toEqual([social]);
  });

  test("children drop native Atlassian authority while retaining the hosted MCP binding", () => {
    const hosted = {
      ...personalServer,
      id: "atlassian",
      url: "https://mcp.atlassian.com/v1/mcp",
      connectionRef: { ...personalServer.connectionRef, providerDomain: "mcp.atlassian.com" },
    };
    const native = {
      ...hosted,
      id: "old-native",
      connectionRef: { ...hosted.connectionRef, providerDomain: "api.atlassian.com" },
    };
    const hostedGrant: McpPersonalConnectionDelegation = {
      serverId: hosted.id,
      connectionId: crypto.randomUUID(),
      ownerSubjectId: "user:owner",
      providerDomain: "mcp.atlassian.com",
      kind: "oauth2",
    };
    const nativeGrant: McpPersonalConnectionDelegation = {
      ...hostedGrant,
      serverId: native.id,
      providerDomain: "api.atlassian.com",
      connectionType: "atlassian",
    };
    expect(
      personalConnectionDelegationsFromParent({
        servers: [hosted, native],
        parentDelegations: [hostedGrant, nativeGrant],
      }),
    ).toEqual([hostedGrant]);
  });

  test("an explicit retired publication selection is rejected before reading credentials", async () => {
    await expect(
      freezePersonalConnectionDelegations({
        db: {} as Parameters<typeof freezePersonalConnectionDelegations>[0]["db"],
        workspaceId: "workspace-1",
        settings: { mcpServers: [] },
        tools: [],
        source: { kind: "subject", subjectId: "user:owner", accountId: "account-1" },
        authoritySelections: [
          {
            serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
            connectionId: "11111111-1111-4111-8111-111111111111",
          },
        ],
      }),
    ).rejects.toMatchObject({
      diagnostic: {
        reason: "selected_account_unavailable",
        accounts: [
          {
            serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
            connectionId: "11111111-1111-4111-8111-111111111111",
            reason: "connector_unavailable",
          },
        ],
      },
    });
  });

  test("pins every caller surface to the same exact owner, UUID, provider, and kind", async () => {
    const frozenConnectionId = "11111111-1111-4111-8111-111111111111";
    const received: ResolveConnectionCredentialInput[] = [];
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [personalServer] },
      personalConnectionDelegations: [
        {
          serverId: "linear",
          connectionId: frozenConnectionId,
          ownerSubjectId: "user:owner",
          providerDomain: "linear.app",
          kind: "oauth2",
        },
      ],
      ownerHasWorkspaceMembership: async (subjectId) => subjectId === "user:owner",
      resolveCredential: async (input) => {
        received.push(input);
        return {
          status: "ok",
          headers: { "x-test-credential": "frozen" },
          connectionId: input.connectionRef.connectionId!,
        };
      },
    });
    const request = {
      workspaceId: "workspace-1",
      serverId: "linear",
      destinationUrl: "https://mcp.linear.app/mcp",
      connectionRef: personalServer.connectionRef,
    };

    await resolver({ ...request, subjectId: "user:owner", toolName: "model_issue_create" });
    await resolver({
      ...request,
      subjectId: "worker:first-party-mcp",
      toolName: "codemode_issue_create",
    });

    expect(received).toHaveLength(2);
    for (const input of received) {
      expect(input.subjectId).toBe("user:owner");
      expect(input.connectionRef).toMatchObject({
        providerDomain: "linear.app",
        connectionId: frozenConnectionId,
        kind: "oauth2",
        subjectScope: "subject",
      });
    }
  });

  test("never falls forward when the exact frozen connection is unavailable", async () => {
    const frozenConnectionId = "11111111-1111-4111-8111-111111111111";
    const replacementConnectionId = "22222222-2222-4222-8222-222222222222";
    const received: ResolveConnectionCredentialInput[] = [];
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [personalServer] },
      personalConnectionDelegations: [
        {
          serverId: "linear",
          connectionId: frozenConnectionId,
          ownerSubjectId: "user:owner",
          providerDomain: "linear.app",
          kind: "oauth2",
        },
      ],
      ownerHasWorkspaceMembership: async () => true,
      resolveCredential: async (input) => {
        received.push(input);
        if (input.connectionRef.connectionId === frozenConnectionId) {
          return {
            status: "auth_needed",
            reason: "missing_connection",
            providerDomain: "linear.app",
            connectionId: frozenConnectionId,
          };
        }
        return {
          status: "ok",
          headers: { "x-test-credential": "replacement" },
          connectionId: replacementConnectionId,
        };
      },
    });

    const result = await resolver({
      workspaceId: "workspace-1",
      subjectId: "user:owner",
      serverId: "linear",
      destinationUrl: "https://mcp.linear.app/mcp",
      connectionRef: personalServer.connectionRef,
    });

    expect(result).toEqual({
      status: "auth_needed",
      reason: "personal_authority_unavailable",
      providerDomain: "linear.app",
    });
    expect(received.map((input) => input.connectionRef.connectionId)).toEqual([frozenConnectionId]);
    expect(
      received.some((input) => input.connectionRef.connectionId === replacementConnectionId),
    ).toBe(false);
  });

  test("a lapsed frozen account keeps its reason and names itself for the rest of the turn", async () => {
    const connectionId = "11111111-1111-4111-8111-111111111111";
    const outcomes = [
      // Refused before the account was found to have lapsed: nothing to name.
      { reason: "personal_authority_unavailable", connectionId },
      // Another account's failure is never reported as this one's.
      { reason: "refresh_failed", connectionId: "22222222-2222-4222-8222-222222222222" },
      { reason: "refresh_failed", connectionId },
      // The lapse advanced the account's generation, so it no longer matches.
      { reason: "personal_authority_unavailable", connectionId },
    ] as const;
    let call = 0;
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [personalServer] },
      personalConnectionDelegations: [
        {
          serverId: "linear",
          connectionId,
          ownerSubjectId: "user:owner",
          providerDomain: "linear.app",
          kind: "oauth2",
        },
      ],
      ownerHasWorkspaceMembership: async () => true,
      resolveCredential: async () => ({
        status: "auth_needed",
        providerDomain: "linear.app",
        ...outcomes[call++]!,
      }),
    });
    const resolve = () =>
      resolver({
        workspaceId: "workspace-1",
        subjectId: "user:owner",
        serverId: "linear",
        destinationUrl: "https://mcp.linear.app/mcp",
        connectionRef: personalServer.connectionRef,
      });
    const generic = {
      status: "auth_needed",
      reason: "personal_authority_unavailable",
      providerDomain: "linear.app",
    } as const;
    const lapse = { ...generic, reason: "refresh_failed", connectionId } as const;
    expect(await resolve()).toEqual(generic);
    expect(await resolve()).toEqual(generic);
    expect(await resolve()).toEqual(lapse);
    expect(await resolve()).toEqual(lapse);
  });

  test("resolves the private Google Drive publication server only through its frozen UUID", async () => {
    const frozenConnectionId = "11111111-1111-4111-8111-111111111111";
    const received: ResolveConnectionCredentialInput[] = [];
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [] },
      personalConnectionDelegations: [
        {
          serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
          connectionId: frozenConnectionId,
          ownerSubjectId: "user:owner",
          providerDomain: GOOGLE_DRIVE_PROVIDER_DOMAIN,
          kind: "oauth2",
        },
      ],
      ownerHasWorkspaceMembership: async (subjectId) => subjectId === "user:owner",
      resolveCredential: async (input) => {
        received.push(input);
        return {
          status: "ok",
          headers: { "x-test-credential": "frozen" },
          connectionId: input.connectionRef.connectionId!,
        };
      },
    });

    await resolver({
      workspaceId: "workspace-1",
      subjectId: "worker:first-party-mcp",
      serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
      toolName: "google_drive_publish_file",
      destinationUrl: "https://www.googleapis.com/upload/drive/v3/files",
      connectionRef: {
        providerDomain: GOOGLE_DRIVE_PROVIDER_DOMAIN,
        kind: "oauth2",
        subjectScope: "subject",
        scopes: [GOOGLE_DRIVE_FILE_SCOPE],
      },
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      subjectId: "user:owner",
      connectionRef: { connectionId: frozenConnectionId },
    });
  });

  test("rejects ambiguous frozen Google Drive publication delegations", async () => {
    const delegation = {
      serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
      connectionId: "11111111-1111-4111-8111-111111111111",
      ownerSubjectId: "user:owner",
      providerDomain: GOOGLE_DRIVE_PROVIDER_DOMAIN,
      kind: "oauth2" as const,
    };
    const resolver = withFrozenPersonalConnectionDelegations({
      settings: { mcpServers: [] },
      personalConnectionDelegations: [
        delegation,
        { ...delegation, connectionId: "22222222-2222-4222-8222-222222222222" },
      ],
      ownerHasWorkspaceMembership: async () => true,
      resolveCredential: async () => {
        throw new Error("must not resolve an ambiguous delegation");
      },
    });
    await expect(
      resolver({
        workspaceId: "workspace-1",
        subjectId: "worker:first-party-mcp",
        serverId: GOOGLE_DRIVE_PUBLICATION_SERVER_ID,
        toolName: "google_drive_publish_file",
        destinationUrl: "https://www.googleapis.com/upload/drive/v3/files",
        connectionRef: {
          providerDomain: GOOGLE_DRIVE_PROVIDER_DOMAIN,
          kind: "oauth2",
          subjectScope: "subject",
          scopes: [GOOGLE_DRIVE_FILE_SCOPE],
        },
      }),
    ).resolves.toMatchObject({
      status: "auth_needed",
      reason: "personal_authority_unavailable",
    });
  });
});
