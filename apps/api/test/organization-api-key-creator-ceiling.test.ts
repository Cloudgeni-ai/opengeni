import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  ORGANIZATION_ADMIN_ONLY_PERMISSIONS,
  organizationAccessPresetPermissions,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import * as dbModule from "@opengeni/db";
import {
  acceptOrganizationInvitation,
  createDb,
  createManagedOrganization,
  createOrganizationInvitation,
  createWorkspace,
  OrganizationApiKeyChangedError,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* End to end through the real app and PostgreSQL: an organization key never
   gets a permission its creator doesn't hold. An organization admin who isn't
   the owner (or an agent acting for them) can't mint or widen a key that reads
   secret values unless they read them themselves in every workspace the key
   reaches, and a key for every workspace reaches ones created later; the
   owner and organization keys are unaffected, and everyday member-level keys
   still work. */

const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("organization-api-key-creator-ceiling");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function sessionCookie(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="));
  if (!cookie) throw new Error("Better Auth response did not set a session cookie");
  return cookie.split(";", 1)[0]!;
}

type Person = { cookie: string; email: string; subjectId: string };
type CreatedKey = {
  apiKey: { id: string; permissions: string[]; serviceAccount?: { id: string; role: string } };
  token: string;
};

/** Everything a member service account's key may hold: Full member access. */
const memberSet = organizationAccessPresetPermissions("full").filter(
  (permission) => !ORGANIZATION_ADMIN_ONLY_PERMISSIONS.includes(permission),
);

describe("organization API keys never exceed their creator's access", () => {
  test("non-owner admins and older full keys are capped; the owner is not", async () => {
    const app = createApp({
      settings: testSettings({
        databaseUrl: shared.adminUrl,
        productAccessMode: "managed",
        betterAuthSecret: "organization-key-creator-ceiling-secret-32-bytes",
        publicBaseUrl: origin,
        delegationSecret: "organization-key-creator-ceiling-delegation",
        sandboxBackend: "none",
        mcpServers: [
          { id: "opengeni", name: "Opengeni", url: `${origin}/mcp`, cacheToolsList: false },
        ],
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
    });

    const signUp = async (name: string): Promise<Person> => {
      const email = `key-ceiling-${crypto.randomUUID()}@example.test`;
      const password = "password1234";
      await app.request("/v1/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, email, password }),
      });
      await settleDeferredManagedAuthEmails();
      await shared.admin`update auth_users set email_verified = true where email = ${email}`;
      const cookie = sessionCookie(
        await app.request("/v1/auth/sign-in/email", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, password, rememberMe: true }),
        }),
      );
      const [user] = await shared.admin<
        { id: string }[]
      >`select id from auth_users where email = ${email}`;
      return { cookie, email, subjectId: `user:${user!.id}` };
    };
    const owner = await signUp("Maja Berg");
    const admin = await signUp("Ada Admin");
    await createManagedOrganization(client.db, {
      subjectId: owner.subjectId,
      subjectLabel: owner.email,
      name: "Acme Robotics",
      operationId: crypto.randomUUID(),
    });
    const ownerAccess = (await (
      await app.request("/v1/access/me", { headers: { cookie: owner.cookie } })
    ).json()) as { accountGrants: Array<{ accountId: string; role?: string }> };
    const organizationId = ownerAccess.accountGrants.find(
      (grant) => grant.role === "owner",
    )!.accountId;
    // Two shared workspaces: the admin works in Team and has no access in Ops,
    // so "all workspaces" reaches one where they read no secret values.
    const team = await createWorkspace(client.db, { accountId: organizationId, name: "Team" });
    const ops = await createWorkspace(client.db, { accountId: organizationId, name: "Ops" });
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: owner.subjectId,
      operationId: crypto.randomUUID(),
      targetSubjectId: admin.subjectId,
      targetEmail: admin.email,
      role: "admin",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: admin.subjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    const setAccess = async (workspaceId: string, permissions: string[]) => {
      await shared.admin`
        insert into workspace_memberships (
          account_id, workspace_id, subject_id, subject_label, role, permissions
        ) values (
          ${organizationId}, ${workspaceId}, ${admin.subjectId}, ${admin.email}, 'member',
          ${shared.admin.json(permissions)}
        ) on conflict (workspace_id, subject_id) do update set permissions = excluded.permissions`;
    };
    const setTeamAccess = async (permissions: string[]) => await setAccess(team.id, permissions);
    await setTeamAccess(["workspace:read", "sessions:read"]);

    const send = async (
      headers: Record<string, string>,
      path: string,
      method = "GET",
      body?: unknown,
    ) =>
      await app.request(`/v1/organizations/${organizationId}${path}`, {
        method,
        headers: { ...headers, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const browser = (person: Person) => ({
      cookie: person.cookie,
      origin,
      "sec-fetch-site": "same-origin",
    });
    const policy = (permissions: string[], workspaceIds?: string[]) => ({
      preset: "custom",
      permissions,
      workspaceScope: workspaceIds ? { kind: "selected", workspaceIds } : { kind: "all" },
    });
    const mint = (headers: Record<string, string>, body: Record<string, unknown>) =>
      send(headers, "/api-keys", "POST", {
        name: `Automation ${crypto.randomUUID().slice(0, 8)}`,
        ...body,
      });
    const created = async (response: Response): Promise<CreatedKey> => {
      expect(response.status).toBe(201);
      return (await response.json()) as CreatedKey;
    };
    const refusal = async (response: Response, permission: string) => {
      expect(response.status).toBe(403);
      const message = ((await response.json()) as { error?: { message?: string } }).error?.message;
      expect(message ?? "").toContain(permission);
      return message ?? "";
    };

    // The admin reads no secret values anywhere, so a key can't either.
    await refusal(
      await mint(browser(admin), { policy: policy(["workspace:read", "secrets:read"]) }),
      "secrets:read",
    );
    // One-click Full member access names exactly what was withheld.
    const withheld = await refusal(
      await mint(browser(admin), { policy: policy(memberSet) }),
      "secrets:read",
    );
    expect(withheld).not.toContain("sessions:create");
    // Everything else a member key may hold still works for the admin.
    const everyday = await created(
      await mint(browser(admin), {
        policy: policy(memberSet.filter((permission) => permission !== "secrets:read")),
      }),
    );
    expect(everyday.apiKey.permissions).not.toContain("secrets:read");
    expect(everyday.apiKey.serviceAccount?.role).toBe("member");
    // Widening that key to read secret values is refused the same way.
    await refusal(
      await send(browser(admin), `/api-keys/${everyday.apiKey.id}`, "PATCH", {
        policy: policy(memberSet),
      }),
      "secrets:read",
    );

    // Once the admin reads secrets in Team, a key for Team may too, but not
    // one also reaching Ops.
    await setTeamAccess(["workspace:read", "sessions:read", "secrets:read"]);
    await created(
      await mint(browser(admin), { policy: policy(["workspace:read", "secrets:read"], [team.id]) }),
    );
    await refusal(
      await mint(browser(admin), {
        policy: policy(["workspace:read", "secrets:read"], [team.id, ops.id]),
      }),
      "secrets:read",
    );
    // Even reading secrets in every workspace today, a key for every workspace
    // can't: it would also reach the ones created later.
    await setAccess(ops.id, ["workspace:read", "secrets:read"]);
    await created(
      await mint(browser(admin), {
        policy: policy(["workspace:read", "secrets:read"], [team.id, ops.id]),
      }),
    );
    expect(
      await refusal(
        await mint(browser(admin), { policy: policy(["workspace:read", "secrets:read"]) }),
        "secrets:read",
      ),
    ).toContain("created later");
    // The Console's older access tiers still work for an admin.
    await created(await mint(browser(admin), { access: "read" }));

    // The owner is unaffected.
    const ownerHeaders = browser(owner);
    const serviceAccount = (await (
      await send(ownerHeaders, "/service-accounts", "POST", { name: "CI bot" })
    ).json()) as { id: string; role: string };
    expect(serviceAccount.role).toBe("member");
    const ownerKey = await created(
      await mint(ownerHeaders, {
        serviceAccountId: serviceAccount.id,
        policy: policy(["workspace:read", "sessions:read", "secrets:read"]),
      }),
    );
    expect(ownerKey.apiKey.permissions).toContain("secrets:read");

    // An admin may still rename or narrow a member-level key the owner made,
    // keeping what it already had, but never widen it beyond their own access.
    const ownerKeyPath = `/api-keys/${ownerKey.apiKey.id}`;
    expect((await send(browser(admin), ownerKeyPath, "PATCH", { name: "Renamed" })).status).toBe(
      200,
    );
    expect(
      (
        await send(browser(admin), ownerKeyPath, "PATCH", {
          policy: policy(["workspace:read", "secrets:read"]),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await send(browser(admin), ownerKeyPath, "PATCH", {
          policy: policy(["workspace:read", "secrets:read"], [team.id]),
        })
      ).status,
    ).toBe(200);
    // Narrowed to Team, it can't reach every workspace with it again.
    await setTeamAccess(["workspace:read", "sessions:read"]);
    await refusal(
      await send(browser(admin), ownerKeyPath, "PATCH", {
        policy: policy(["workspace:read", "secrets:read"]),
      }),
      "secrets:read",
    );
    // An older key with legacy permissions can still be narrowed.
    const ownerRead = await created(await mint(ownerHeaders, { access: "read" }));
    expect(
      (
        await send(browser(admin), `/api-keys/${ownerRead.apiKey.id}`, "PATCH", {
          policy: policy(["account:read", "workspace:read", "sessions:read"]),
        })
      ).status,
    ).toBe(200);
    // A change checked against access that changed in between is refused.
    const changed = spyOn(dbModule, "updateOrganizationApiKey").mockRejectedValueOnce(
      new OrganizationApiKeyChangedError(),
    );
    try {
      expect(
        (
          await send(browser(admin), ownerKeyPath, "PATCH", {
            policy: policy(["workspace:read"]),
          })
        ).status,
      ).toBe(409);
    } finally {
      changed.mockRestore();
    }
    expect(
      (
        await send(browser(admin), ownerKeyPath, "PATCH", {
          policy: policy(["workspace:read"]),
        })
      ).status,
    ).toBe(200);

    // An agent acting as the admin (here a personal API key) also stays within
    // its own access setting, even where the admin could give more.
    const personal = (await (
      await send(browser(admin), "/personal-api-keys", "POST", {
        name: "Admin's agent",
        access: policy(["account:admin", "account:read", "workspace:read", "sessions:read"]),
      })
    ).json()) as { token: string };
    const asAgent = { authorization: `Bearer ${personal.token}` };
    await refusal(
      await mint(asAgent, { policy: policy(["workspace:read", "sessions:create"]) }),
      "sessions:create",
    );
    await created(await mint(asAgent, { policy: policy(["workspace:read", "sessions:read"]) }));
    // Organization powers outside its setting too.
    await refusal(
      await mint(asAgent, { policy: policy(["workspace:read", "workspace:create"]) }),
      "workspace:create",
    );

    // Organization keys keep their own limits, unchanged: a full key holds key
    // administration, which only the owner gives, and setup flows use it to
    // mint the product's keys (including ones that read secret values).
    const legacy = await created(await mint(ownerHeaders, { access: "full" }));
    const asLegacy = { authorization: `Bearer ${legacy.token}` };
    await created(await mint(asLegacy, { policy: policy(["workspace:read", "secrets:read"]) }));
    await created(await mint(asLegacy, { policy: policy(memberSet) }));
    await created(await mint(asLegacy, { access: "full" }));
    await created(await mint(asLegacy, { access: "developer_setup" }));
    await created(
      await mint(asLegacy, {
        policy: policy(["workspace:read", "sessions:create", "sessions:read"]),
      }),
    );

    // The owner's own agents are unchanged, whatever their setting. One saved
    // as Full before agents and tool credentials existed still mints the setup
    // flow's full and Developer setup keys.
    const ownersAgent = async (permissions: string[], workspaceIds?: string[]) => {
      const response = await send(ownerHeaders, "/personal-api-keys", "POST", {
        name: `Owner's agent ${crypto.randomUUID().slice(0, 8)}`,
        access: policy(permissions, workspaceIds),
      });
      expect(response.status).toBe(201);
      return { authorization: `Bearer ${((await response.json()) as { token: string }).token}` };
    };
    const olderFull = await ownersAgent(
      organizationAccessPresetPermissions("full").filter(
        (permission) =>
          !["agents:read", "agents:manage", "tool_credentials:write"].includes(permission),
      ),
    );
    await created(await mint(olderFull, { access: "full" }));
    await created(await mint(olderFull, { access: "developer_setup" }));
    // One that manages keys without administering the organization too, even
    // for a workspace the owner has no membership in.
    const keysOnly = await ownersAgent(
      organizationAccessPresetPermissions("full").filter(
        (permission) => permission !== "account:admin",
      ),
    );
    await created(await mint(keysOnly, { access: "read" }));
    await created(await mint(keysOnly, { policy: policy(["workspace:read"], [ops.id]) }));
    // Without the owner's administration, it stays within its own setting.
    const narrow = await ownersAgent(
      ["api_keys:manage", "workspace:read", "secrets:read"],
      [ops.id],
    );
    await created(
      await mint(narrow, { policy: policy(["workspace:read", "secrets:read"], [ops.id]) }),
    );
    await refusal(
      await mint(narrow, { policy: policy(["workspace:read", "secrets:read"]) }),
      "secrets:read",
    );

    // A Workspace admin who isn't the owner can't give a chat's agent the
    // owner's administration, which its token would carry to these routes.
    await setTeamAccess([...WORKSPACE_ADMIN_ROLE_PERMISSIONS]);
    const chat = await app.request(`/v1/workspaces/${team.id}/sessions`, {
      method: "POST",
      headers: { ...browser(admin), "content-type": "application/json" },
      body: JSON.stringify({
        initialMessage: "Make me an organization key.",
        firstPartyMcpPermissions: ["account:admin", "api_keys:manage", "goals:manage"],
      }),
    });
    await refusal(chat, "account:admin");

    // Over the workspace MCP endpoint (the tool gateway), the same rule uses
    // the caller's own authorization: the owner's agent gives a chat
    // `account:read`, and the admin's agent is refused `account:admin`.
    await shared.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${organizationId}, ${team.id}, ${owner.subjectId}, ${owner.email}, 'admin',
        ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
      ) on conflict (workspace_id, subject_id) do nothing`;
    const mcpCreateChat = async (headers: Record<string, string>, permissions: string[]) => {
      const response = await app.request(`/v1/workspaces/${team.id}/mcp`, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "opengeni__session_create",
            arguments: {
              initialMessage: "Check the organization.",
              firstPartyMcpPermissions: permissions,
            },
          },
        }),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        result?: { isError?: boolean; content: Array<{ text: string }> };
        error?: { message: string };
      };
      expect(body.error).toBeUndefined();
      return { isError: body.result!.isError === true, text: body.result!.content[0]!.text };
    };
    const ownerChat = await mcpCreateChat(
      await ownersAgent(organizationAccessPresetPermissions("full")),
      ["account:read", "workspace:read", "sessions:read", "goals:manage"],
    );
    expect(ownerChat.isError, ownerChat.text).toBe(false);
    expect(ownerChat.text).toContain('"committed": true');
    const adminChat = await mcpCreateChat(
      {
        authorization: `Bearer ${
          (
            (await (
              await send(browser(admin), "/personal-api-keys", "POST", {
                name: "Admin's chat agent",
                access: policy(
                  [
                    "account:admin",
                    "workspace:read",
                    "sessions:create",
                    "sessions:read",
                    "goals:manage",
                  ],
                  [team.id],
                ),
              })
            ).json()) as { token: string }
          ).token
        }`,
      },
      ["account:admin", "workspace:read", "sessions:read", "goals:manage"],
    );
    expect(adminChat.isError).toBe(true);
    expect(adminChat.text).toContain("organization permissions you don't hold");
  }, 120_000);
});
