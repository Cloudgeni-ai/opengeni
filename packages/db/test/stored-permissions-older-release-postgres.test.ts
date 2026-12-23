import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  OrganizationWorkspaceScope,
  organizationAccessPresetPermissions,
  Permission,
  type OrganizationAccessPolicy,
} from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { z } from "zod";
import {
  bootstrapWorkspace,
  consumeMcpOAuthAuthorizationRequest,
  createDb,
  createMcpOAuthAuthorizationRequest,
  createMcpTrustedIssuer,
  createOrganizationApiKey,
  createOrganizationServiceAccount,
  createPersonalApiKey,
  exchangeMcpOAuthAuthorizationCode,
  findActiveMcpTrustedIssuers,
  findActiveApiKeyByHash,
  getMcpOAuthAuthorizationRequest,
  listMcpTrustedIssuers,
  listOrganizationApiKeys,
  listOrganizationMcpConnections,
  listPersonalApiKeys,
  redeemMcpAssertion,
  registerMcpOAuthClient,
  resolveLiveMcpOAuthGrant,
  resolveMcpOAuthAccessToken,
  setMcpOAuthRequestOrganizationAccess,
  updateMcpTrustedIssuer,
  updateOrganizationApiKey,
  updateOrganizationMcpConnectionAccess,
  updateOrganizationServiceAccount,
  type DbClient,
} from "../src";
import {
  lockActiveExternalOrganizationKeyAuthority,
  readActiveExternalOrganizationKeyAuthority,
} from "../src/external-identities";

/**
 * During a rollout, and after going back a release, an older release reads the
 * rows this one writes. It parses permission names strictly, so one key with a
 * name it doesn't know breaks that key and the organization's whole key list.
 */
const available =
  process.env.OPENGENI_REQUIRE_REAL_DB === "1" ||
  !!process.env.OPENGENI_TEST_PG_URL ||
  !!Bun.which("docker");
const budget = 180_000;
const NARROW = ["connections:personal", "secrets:personal"] as const;

/** How a release that knows neither narrow name reads what is stored. */
const olderPermissions = z.array(Permission.exclude([...NARROW]));
const olderPolicy = z
  .object({
    preset: z.enum(["read_only", "full", "custom"]),
    permissions: olderPermissions,
    workspaceScope: OrganizationWorkspaceScope,
  })
  .strict();

const policyOf = (
  preset: OrganizationAccessPolicy["preset"],
  permissions: Permission[],
): OrganizationAccessPolicy => ({ preset, permissions, workspaceScope: { kind: "all" } });
const FULL = policyOf("full", organizationAccessPresetPermissions("full"));
const HELD: Permission[] = ["workspace:read", "connections:write", "secrets:write"];
const BROAD_READ: Permission[] = ["connections:personal", "secrets:personal"];
/** What a caller passes: its broad names together with the narrow ones they include. */
const BROAD = policyOf("custom", [...HELD, ...BROAD_READ]);

const hash = () => createHash("sha256").update(crypto.randomUUID()).digest("hex");

describe.skipIf(!available)("what an older release finds stored", () => {
  let shared: SharedTestDatabase;
  let client: DbClient;
  let accountId: string;
  let workspaceId: string;
  const subjectId = `user:stored-${crypto.randomUUID()}`;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("stored_permissions_older_release");
    if (!acquired) throw new Error("Real PostgreSQL required");
    shared = acquired;
    client = createDb(shared.appUrl, { max: 4 });
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "stored-permissions-test",
      accountExternalId: crypto.randomUUID(),
      workspaceExternalSource: "stored-permissions-test",
      workspaceExternalId: crypto.randomUUID(),
      accountName: "Stored permissions",
      workspaceName: "Stored permissions",
      subjectId,
      workspacePermissions: HELD,
    });
    accountId = access.workspaceGrants[0]!.accountId;
    workspaceId = access.workspaceGrants[0]!.workspaceId!;
    const personalWorkspaceId = crypto.randomUUID();
    await shared.admin`insert into workspaces (id, account_id, name)
      values (${personalWorkspaceId}, ${accountId}, 'Personal')`;
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
      values (${accountId}, ${subjectId}, 'owner', 'active', ${personalWorkspaceId})
      on conflict (account_id, subject_id)
        do update set role = excluded.role, status = excluded.status`;
  }, budget);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, budget);

  const storedKey = async (id: string) => {
    const [row] = await shared.admin<{ permissions: string[]; owner_permissions: string[] }[]>`
      select permissions, owner_permissions from api_keys where id = ${id}`;
    return row!;
  };
  const organizationKey = (access: OrganizationAccessPolicy, serviceAccountId?: string) => {
    const keyHash = hash();
    return createOrganizationApiKey(client.db, {
      accountId,
      name: "Stored permissions",
      prefix: "stored",
      keyHash,
      permissions: [],
      policy: access,
      ...(serviceAccountId ? { serviceAccountId } : {}),
    }).then((key) => ({ ...key, keyHash }));
  };

  test(
    "organization keys, made and changed",
    async () => {
      for (const access of [FULL, BROAD]) {
        const made = await organizationKey(access);
        expect(olderPermissions.safeParse((await storedKey(made.id)).permissions).success).toBe(
          true,
        );
        // Readers of this release see the same access as before.
        for (const read of [
          made,
          await findActiveApiKeyByHash(client.db, made.keyHash),
          (await listOrganizationApiKeys(client.db, accountId)).find((key) => key.id === made.id),
        ]) {
          expect(read?.permissions).toEqual(expect.arrayContaining(BROAD_READ));
          expect(read?.policy?.permissions).toEqual(expect.arrayContaining(BROAD_READ));
          expect(read?.policy?.preset).toBe(access.preset);
        }
      }
      const changed = await organizationKey(policyOf("custom", ["workspace:read"]));
      const updated = await updateOrganizationApiKey(client.db, accountId, changed.id, {
        policy: BROAD,
      });
      expect(updated?.permissions).toEqual(expect.arrayContaining(BROAD_READ));
      expect(olderPermissions.parse((await storedKey(changed.id)).permissions)).toEqual(
        expect.arrayContaining(["connections:write", "secrets:write"]),
      );
    },
    budget,
  );

  test(
    "a key whose service account becomes a member",
    async () => {
      const holder = await createOrganizationServiceAccount(client.db, {
        accountId,
        name: "Narrowed",
        role: "admin",
        createdBySubjectId: subjectId,
      });
      const key = await organizationKey(FULL, holder.id);
      await updateOrganizationServiceAccount(client.db, accountId, holder.id, { role: "member" });
      const stored = (await storedKey(key.id)).permissions;
      expect(olderPermissions.safeParse(stored).success).toBe(true);
      expect(stored.length).toBeGreaterThan(0);
      expect(stored.length).toBeLessThan(FULL.permissions.length);
    },
    budget,
  );

  test(
    "personal keys",
    async () => {
      const keyHash = hash();
      const made = await createPersonalApiKey(client.db, {
        accountId,
        ownerSubjectId: subjectId,
        name: "Mine",
        prefix: "stored",
        keyHash,
        access: BROAD,
      });
      expect(olderPermissions.safeParse((await storedKey(made.id)).owner_permissions).success).toBe(
        true,
      );
      const found = await findActiveApiKeyByHash(client.db, keyHash);
      expect(found?.ownerPermissions).toEqual(expect.arrayContaining(BROAD_READ));
      const [listed] = await listPersonalApiKeys(client.db, { accountId, apiKeyId: made.id });
      expect(listed?.access.permissions).toEqual(expect.arrayContaining(BROAD_READ));
    },
    budget,
  );

  const redirectUri = "https://client.example.test/callback";
  async function registerClient() {
    const clientId = `ogmcp_client_${crypto.randomUUID()}`;
    await registerMcpOAuthClient(client.db, {
      clientId,
      redirectUris: [redirectUri],
      clientName: "Stored permissions",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
      registrationScopeHash: hash(),
    });
    return clientId;
  }
  async function signIn(input: {
    workspaceId: string | null;
    permissions: Permission[];
    organizationAccess: OrganizationAccessPolicy | null;
  }) {
    const clientId = await registerClient();
    const request = {
      ...input,
      accountId,
      subjectId,
      clientId,
      redirectUri,
      requestHash: hash(),
      resource: `https://api.example.test/${input.workspaceId ?? "organization"}/mcp`,
      codeChallenge: "a".repeat(43),
    };
    await createMcpOAuthAuthorizationRequest(client.db, {
      ...request,
      toolIdentities: [],
      state: null,
      expiresAt: new Date(Date.now() + 600_000),
    });
    return request;
  }
  async function finish(request: Awaited<ReturnType<typeof signIn>>) {
    const codeHash = hash();
    const accessTokenHash = hash();
    await consumeMcpOAuthAuthorizationRequest(client.db, {
      ...request,
      codeHash,
      codeExpiresAt: new Date(Date.now() + 300_000),
    });
    const access = await exchangeMcpOAuthAuthorizationCode(client.db, {
      ...request,
      codeHash,
      accessTokenHash,
      refreshTokenHash: hash(),
      accessExpiresAt: new Date(Date.now() + 900_000),
      refreshExpiresAt: new Date(Date.now() + 86_400_000),
    });
    return { ...access!, accessTokenHash };
  }
  const storedTokens = async (familyId: string) =>
    await shared.admin<{ permissions: unknown; organization_access: unknown }[]>`
      select permissions, organization_access from mcp_oauth_refresh_tokens
        where family_id = ${familyId}
      union all select permissions, organization_access from mcp_oauth_access_tokens
        where refresh_family_id = ${familyId}`;

  test(
    "an organization's MCP connection, from the request to a later change",
    async () => {
      const request = await signIn({
        workspaceId: null,
        permissions: [],
        organizationAccess: FULL,
      });
      const storedRequest = async () => {
        const [row] = await shared.admin<{ organization_access: unknown }[]>`
          select organization_access from mcp_oauth_authorization_requests
          where request_hash = ${request.requestHash}`;
        return row!.organization_access;
      };
      expect(olderPolicy.safeParse(await storedRequest()).success).toBe(true);
      await setMcpOAuthRequestOrganizationAccess(client.db, {
        requestHash: request.requestHash,
        subjectId,
        accountId,
        organizationAccess: BROAD,
      });
      expect(olderPolicy.safeParse(await storedRequest()).success).toBe(true);
      const pending = await getMcpOAuthAuthorizationRequest(client.db, request.requestHash);
      expect(pending?.organizationAccess?.permissions).toEqual(expect.arrayContaining(BROAD_READ));

      const access = await finish(request);
      for (const change of [null, FULL]) {
        if (change)
          await updateOrganizationMcpConnectionAccess(client.db, {
            accountId,
            connectionId: access.refreshFamilyId,
            organizationAccess: change,
          });
        const rows = await storedTokens(access.refreshFamilyId);
        expect(rows).toHaveLength(2);
        for (const row of rows)
          expect(olderPolicy.safeParse(row.organization_access).success).toBe(true);
        const read = await resolveMcpOAuthAccessToken(client.db, access.accessTokenHash);
        expect(read?.organizationAccess?.permissions).toEqual(expect.arrayContaining(BROAD_READ));
      }
      const [listed] = await listOrganizationMcpConnections(client.db, { accountId, subjectId });
      expect(listed?.organizationAccess.permissions).toEqual(expect.arrayContaining(BROAD_READ));
    },
    budget,
  );

  test(
    "a workspace's MCP connection keeps what its person may still do",
    async () => {
      const access = await finish(
        await signIn({
          workspaceId,
          permissions: [...HELD, ...BROAD_READ],
          organizationAccess: null,
        }),
      );
      const rows = await storedTokens(access.refreshFamilyId);
      expect(rows).toHaveLength(2);
      for (const row of rows)
        expect(olderPermissions.safeParse(row.permissions).success).toBe(true);
      const live = async (held: string[]) => {
        await shared.admin`update workspace_memberships set permissions = ${shared.admin.json(held)}
          where workspace_id = ${workspaceId} and subject_id = ${subjectId}`;
        return (await resolveLiveMcpOAuthGrant(client.db, access))?.permissions.sort();
      };
      expect(await live(HELD)).toEqual([...HELD, ...BROAD_READ].sort());
      expect(await live(["workspace:read", "secrets:personal"])).toEqual([
        "secrets:personal",
        "workspace:read",
      ]);
      // A name only a newer release knows gives nothing and breaks nothing.
      expect(await live(["workspace:read", "later:permission"])).toEqual(["workspace:read"]);
    },
    budget,
  );

  test(
    "a trusted issuer",
    async () => {
      const authorize = async () => ({ accountId, subjectId });
      const made = await createMcpTrustedIssuer(
        client.db,
        { accountId },
        {
          name: "Issuer",
          provider: "other",
          issuer: "https://issuer.example.test",
          jwksUri: "https://issuer.example.test/jwks",
          allowedClientIds: null,
          organizationAccess: FULL,
        },
        authorize,
      );
      for (const change of [null, BROAD]) {
        if (change)
          await updateMcpTrustedIssuer(
            client.db,
            { accountId, trustedIssuerId: made.id },
            { organizationAccess: change },
            authorize,
          );
        const [row] = await shared.admin<{ organization_access: unknown }[]>`
          select organization_access from organization_mcp_trusted_issuers where id = ${made.id}`;
        expect(olderPolicy.safeParse(row!.organization_access).success).toBe(true);
        const [listed] = await listMcpTrustedIssuers(client.db, { accountId }, authorize);
        expect(listed?.organizationAccess.permissions).toEqual(expect.arrayContaining(BROAD_READ));
      }

      // The connections it makes: a new one, a renewed one, and after a change.
      const clientId = await registerClient();
      const redeem = async () => {
        const [trust] = await findActiveMcpTrustedIssuers(client.db, made.issuer);
        const redeemed = await redeemMcpAssertion(client.db, {
          trust: trust!,
          subjectId,
          assertionSubject: "person-1",
          email: null,
          jti: crypto.randomUUID(),
          assertionExpiresAt: new Date(Date.now() + 300_000),
          clientId,
          clientName: null,
          resource: "https://api.example.test/organization/mcp",
          accessTokenHash: hash(),
          accessExpiresAt: new Date(Date.now() + 900_000),
          connectionExpiresAt: new Date(Date.now() + 86_400_000),
        });
        if (redeemed.status !== "connected") throw new Error(redeemed.reason);
        expect(redeemed.organizationAccess.permissions).toEqual(expect.arrayContaining(BROAD_READ));
        return redeemed.connectionId;
      };
      const connectionId = await redeem();
      const expectReadable = async (tokens: number) => {
        const rows = await storedTokens(connectionId);
        expect(rows).toHaveLength(tokens);
        for (const row of rows)
          expect(olderPolicy.safeParse(row.organization_access).success).toBe(true);
      };
      await expectReadable(2);
      expect(await redeem()).toBe(connectionId);
      await expectReadable(3);
      await updateMcpTrustedIssuer(
        client.db,
        { accountId, trustedIssuerId: made.id },
        { organizationAccess: FULL },
        authorize,
      );
      await expectReadable(3);
    },
    budget,
  );

  test(
    "a name only a newer release knows breaks neither the key list nor the key",
    async () => {
      const key = await organizationKey(BROAD);
      const later = ["workspace:read", "secrets:write", "later:permission"];
      await shared.admin`update api_keys set permissions = ${shared.admin.json(later)}
        where id = ${key.id}`;
      const expected: Permission[] = ["secrets:personal", "secrets:write", "workspace:read"];
      const listed = (await listOrganizationApiKeys(client.db, accountId)).find(
        (candidate) => candidate.id === key.id,
      );
      expect(listed?.permissions.sort()).toEqual(expected);
      const found = await findActiveApiKeyByHash(client.db, key.keyHash);
      expect(found?.permissions.sort()).toEqual(expected);
      for (const authority of [
        await lockActiveExternalOrganizationKeyAuthority(client.db, accountId, key.id),
        await readActiveExternalOrganizationKeyAuthority(client.db, accountId, key.id, workspaceId),
      ])
        expect(authority?.permissions).toEqual(["workspace:read", "secrets:write"]);
    },
    budget,
  );
});
