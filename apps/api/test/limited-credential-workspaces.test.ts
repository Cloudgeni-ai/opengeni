import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  organizationAccessPresetPermissions,
  type OrganizationWorkspaceScope,
  type Permission,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import { stampDelegatedHumanAuthorization } from "@opengeni/core";
import { createDb, createManagedOrganization, createWorkspace, type DbClient } from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createApp } from "../src/app";
import type { OrganizationActionContext } from "../src/organization-mcp/caller";
import { callOrganizationAction } from "../src/organization-mcp/run";

/* End to end through the real app and PostgreSQL: an organization key,
   personal key or connected agent limited to selected workspaces stays inside
   them on organization routes too. The owner signed in, credentials for every
   workspace, and what the owner does from their own chat are unchanged. */

const origin = "http://opengeni.test";
const FULL = organizationAccessPresetPermissions("full");
const LIMITED = [403, "reaches further"];
const OUT_OF_SCOPE = [403, "another workspace"];

let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let owner: { cookie: string; subjectId: string };
let organizationId: string;
/** The workspace the limited credentials may use, and one they may not. */
let inside: string;
let outside: string;

type Result = { status: number; body: any };
type Caller = (method: string, path: string, body?: unknown) => Promise<Result>;

const outcome = ({ status, body }: Result) => {
  const message = String(body?.error?.message);
  return [
    status,
    message.includes("reaches workspaces outside the ones this access is limited to")
      ? "reaches further"
      : message.includes("this workspace isn't one of them")
        ? "another workspace"
        : message,
  ];
};
const selected = (...workspaceIds: string[]): OrganizationWorkspaceScope => ({
  kind: "selected",
  workspaceIds,
});

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("limited-credential-workspaces");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "limited-credential-workspaces-secret-32-bytes",
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
      publicBaseUrl: origin,
      sandboxBackend: "none",
      orgAgentsAccountIds: ["*"],
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  const email = `limited-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const json = { "content-type": "application/json" };
  await app.request("/v1/auth/sign-up/email", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ name: "Maja Berg", email, password }),
  });
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signedIn = await app.request("/v1/auth/sign-in/email", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ email, password, rememberMe: true }),
  });
  const cookie = signedIn.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  owner = { cookie, subjectId: `user:${user!.id}` };
  await createManagedOrganization(client.db, {
    subjectId: owner.subjectId,
    subjectLabel: email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const access = (await (
    await app.request("/v1/access/me", { headers: { cookie } })
  ).json()) as any;
  organizationId = access.accountGrants[0].accountId;
  inside = (await createWorkspace(client.db, { accountId: organizationId, name: "Inside" })).id;
  outside = (await createWorkspace(client.db, { accountId: organizationId, name: "Outside" })).id;
  // The owner works in the workspace the limited credentials may use.
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${organizationId}, ${inside}, ${owner.subjectId}, 'Maja Berg', 'admin',
      ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
    ) on conflict (workspace_id, subject_id) do nothing`;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function http(headers: Record<string, string>): Caller {
  return async (method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

/** The owner signed in to the app. */
const signedIn: Caller = (...args) =>
  http({ cookie: owner.cookie, origin, "sec-fetch-site": "same-origin" })(...args);

/** The owner's connected agent, or the owner acting from their own chat. */
function agent(
  workspaceScope: OrganizationWorkspaceScope,
  options: { inChat?: boolean; permissions?: readonly Permission[] } = {},
): Caller {
  const context: OrganizationActionContext = {
    caller: {
      kind: "person",
      accountId: organizationId,
      subjectId: owner.subjectId,
      access: {
        preset: "custom",
        permissions: [...(options.permissions ?? FULL)],
        workspaceScope,
      },
    },
    origin,
    ...(options.inChat ? { personInChat: true } : {}),
    dispatch: async (request) => await app.fetch(request),
  };
  return async (method, path, body) => {
    // Not an organization MCP action, so sent as the person's own request.
    if (path.endsWith("/tool-servers")) {
      const text = JSON.stringify(body);
      const request = new Request(`${origin}${path}`, {
        method,
        headers: { "content-type": "application/json", "content-length": String(text.length) },
        body: text,
      });
      stampDelegatedHumanAuthorization(
        request,
        {
          organizationId,
          subjectId: owner.subjectId,
          permissions: [...(options.permissions ?? FULL)],
          workspaceScope,
        },
        options.inChat ? { personInChat: true } : {},
      );
      const response = await app.fetch(request);
      return { status: response.status, body: await response.json() };
    }
    // The route patterns this file uses, by what each path segment follows.
    const names: Record<string, string> = {
      organizations: "organizationId",
      workspaces: "workspaceId",
      webhooks: "webhookId",
    };
    const pathParameters: Record<string, string> = {};
    const pattern = path
      .split("/")
      .map((segment, index, all) => {
        const name = names[all[index - 1] ?? ""];
        if (!name) return segment;
        pathParameters[name] = segment;
        return `:${name}`;
      })
      .join("/");
    const result = await callOrganizationAction(context, {
      id: `${method} ${pattern}`,
      pathParameters,
      query: {},
      ...(body === undefined ? {} : { body }),
    } as never);
    const text = (result.content[0] as { text: string }).text;
    if (!text.startsWith("{")) throw new Error(text);
    return JSON.parse(text) as Result;
  };
}

async function personalKey(workspaceScope: OrganizationWorkspaceScope): Promise<Caller> {
  const made = await signedIn("POST", `/v1/organizations/${organizationId}/personal-api-keys`, {
    name: `Personal ${crypto.randomUUID().slice(0, 8)}`,
    access: { preset: "custom", permissions: FULL, workspaceScope },
  });
  expect(made.status).toBe(201);
  return http({ authorization: `Bearer ${made.body.token}` });
}

const keyPolicy = (
  permissions: readonly Permission[],
  workspaceScope: OrganizationWorkspaceScope,
) => ({
  name: `Automation ${crypto.randomUUID().slice(0, 8)}`,
  policy: { preset: "custom", permissions, workspaceScope },
});

async function organizationKey(
  permissions: readonly Permission[],
  workspaceScope: OrganizationWorkspaceScope,
): Promise<Caller> {
  const made = await signedIn(
    "POST",
    `/v1/organizations/${organizationId}/api-keys`,
    keyPolicy(permissions, workspaceScope),
  );
  expect(made.status).toBe(201);
  return http({ authorization: `Bearer ${made.body.token}` });
}

const base = () => `/v1/organizations/${organizationId}`;
const webhook = (allowedWorkspaceIds: string[] | null | undefined) => ({
  url: "https://receiver.example/chats",
  workspaceFilter: null,
  eventTypes: ["turn.completed"],
  ...(allowedWorkspaceIds === undefined ? {} : { allowedWorkspaceIds }),
});
const provider = (
  allowedWorkspaceIds: string[] | null | undefined,
  allowPersonalWorkspaces = false,
) => ({
  url: "https://provider.example/credentials",
  workspaceFilter: null,
  allowPersonalWorkspaces,
  ...(allowedWorkspaceIds === undefined ? {} : { allowedWorkspaceIds }),
});

describe("credentials limited to selected workspaces", () => {
  test("an agent or personal key gives organization keys only within its workspaces", async () => {
    const mint = (caller: Caller, scope: OrganizationWorkspaceScope) =>
      caller("POST", `${base()}/api-keys`, keyPolicy(["workspace:read", "sessions:read"], scope));
    for (const limited of [await personalKey(selected(inside)), agent(selected(inside))]) {
      expect((await mint(limited, selected(inside))).status).toBe(201);
      for (const scope of [{ kind: "all" } as const, selected(outside), selected(inside, outside)])
        expect((await mint(limited, scope)).status).toBe(403);
      expect(
        (await limited("POST", `${base()}/api-keys`, { name: "Full", access: "full" })).status,
      ).toBe(403);
    }
    for (const unlimited of [
      signedIn,
      await personalKey({ kind: "all" }),
      agent({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
    ]) {
      expect((await mint(unlimited, { kind: "all" })).status).toBe(201);
      expect(
        (
          await unlimited("POST", `${base()}/api-keys`, {
            name: `Full ${crypto.randomUUID().slice(0, 8)}`,
            access: "full",
          })
        ).status,
      ).toBe(201);
    }
  }, 120_000);

  test("webhooks: a limited credential changes only ones that stay in its workspaces", async () => {
    const path = `${base()}/webhooks`;
    const everywhere = (await signedIn("POST", path, webhook(null))).body.webhook.id as string;
    const callers: Caller[] = [
      await organizationKey(FULL, selected(inside)),
      await personalKey(selected(inside)),
      agent(selected(inside)),
    ];
    for (const limited of callers) {
      for (const reach of [null, undefined, [outside], [inside, outside]])
        expect(outcome(await limited("POST", path, webhook(reach)))).toEqual(LIMITED);
      // One reaching every workspace is read, but not changed, not even narrowed.
      expect((await limited("GET", `${path}/${everywhere}`)).status).toBe(200);
      for (const [method, suffix, body] of [
        ["PATCH", "", { url: "https://elsewhere.example", workspaceFilter: null }],
        ["PATCH", "", { workspaceFilter: null, allowedWorkspaceIds: [inside] }],
        ["POST", "/rotate-secret", undefined],
        ["DELETE", "", undefined],
      ] as const)
        expect(outcome(await limited(method, `${path}/${everywhere}${suffix}`, body))).toEqual(
          LIMITED,
        );

      const made = await limited("POST", path, webhook([inside]));
      expect(made.status).toBe(201);
      const own = `${path}/${made.body.webhook.id}`;
      expect(
        outcome(await limited("PATCH", own, { workspaceFilter: null, allowedWorkspaceIds: null })),
      ).toEqual(LIMITED);
      expect(
        (await limited("PATCH", own, { workspaceFilter: null, enabled: false })).body.enabled,
      ).toBe(false);
      expect((await limited("POST", `${own}/rotate-secret`)).status).toBe(200);
      expect((await limited("DELETE", own)).status).toBe(204);
      expect((await limited("DELETE", own)).status).toBe(404);
    }
    expect((await signedIn("GET", `${path}/${everywhere}`)).body.url).toBe(
      "https://receiver.example/chats",
    );
    for (const unlimited of [
      await organizationKey(FULL, { kind: "all" }),
      agent({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
    ])
      expect(
        (
          await unlimited("PATCH", `${path}/${everywhere}`, {
            workspaceFilter: null,
            description: "Still editable",
          })
        ).status,
      ).toBe(200);
  }, 120_000);

  test("the credential provider follows the same rule", async () => {
    const path = `${base()}/credential-provider`;
    const limited = await organizationKey(FULL, selected(inside));
    for (const body of [
      provider(null),
      provider(undefined),
      provider([outside]),
      provider([inside], true),
    ])
      expect(outcome(await limited("PUT", path, body))).toEqual(LIMITED);
    expect((await limited("PUT", path, provider([inside]))).status).toBe(201);
    // Omitting the list keeps the stored one, which is within the limit.
    expect((await limited("PUT", path, provider(undefined))).status).toBe(200);
    expect((await limited("POST", `${path}/rotate-secret`)).status).toBe(200);
    expect((await signedIn("PUT", path, provider(null))).status).toBe(200);
    for (const [method, suffix, body] of [
      ["PUT", "", provider([inside])],
      ["POST", "/rotate-secret", undefined],
      ["DELETE", "", undefined],
    ] as const)
      expect(outcome(await limited(method, `${path}${suffix}`, body))).toEqual(LIMITED);
    expect((await limited("GET", path)).body.provider.allowedWorkspaceIds).toBeNull();
    expect((await signedIn("DELETE", path)).status).toBe(204);
    expect((await limited("DELETE", path)).status).toBe(204);
  }, 60_000);

  test("organization workspace administration stays in the agent's workspaces", async () => {
    const read = async (id: string) =>
      (await signedIn("GET", `${base()}/workspaces/${id}`)).body as { updatedAt: string };
    const rename = async (caller: Caller, id: string, name: string) =>
      caller("PATCH", `${base()}/workspaces/${id}`, {
        name,
        expectedUpdatedAt: (await read(id)).updatedAt,
        operationId: crypto.randomUUID(),
      });
    const invite = (caller: Caller, initialWorkspaceIds: string[]) =>
      caller("POST", `${base()}/invitations`, {
        email: `new-${crypto.randomUUID()}@example.test`,
        initialWorkspaceIds,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        operationId: crypto.randomUUID(),
      });
    const limited = agent(selected(inside));
    const doomed = (await createWorkspace(client.db, { accountId: organizationId, name: "Kept" }))
      .id;
    expect(outcome(await rename(limited, outside, "Renamed"))).toEqual(OUT_OF_SCOPE);
    expect(
      outcome(
        await limited("PATCH", `${base()}/workspaces/${outside}/settings`, {
          agentInstructions: "Changed",
        }),
      ),
    ).toEqual(OUT_OF_SCOPE);
    expect(outcome(await limited("DELETE", `${base()}/workspaces/${doomed}`))).toEqual(
      OUT_OF_SCOPE,
    );
    expect(outcome(await invite(limited, [inside, outside]))).toEqual(OUT_OF_SCOPE);
    expect((await read(doomed)).updatedAt).toBeTruthy();
    // Outside its workspaces the budget needs a workspace grant, which it has not.
    expect((await limited("GET", `/v1/workspaces/${outside}/allowance`)).status).toBe(403);

    expect((await rename(limited, inside, "Inside too")).status).toBe(200);
    expect((await limited("GET", `/v1/workspaces/${inside}/allowance`)).status).toBe(200);
    expect((await invite(limited, [inside])).status).toBe(201);
    for (const unlimited of [
      signedIn,
      agent({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
    ]) {
      expect((await rename(unlimited, outside, `Outside ${crypto.randomUUID()}`)).status).toBe(200);
      expect((await unlimited("GET", `/v1/workspaces/${outside}/allowance`)).status).toBe(200);
      expect((await invite(unlimited, [outside])).status).toBe(201);
    }
  }, 60_000);

  test("Console and organization-wide settings need every workspace", async () => {
    const console_ = `${base()}/console/sessions`;
    const toolServer = () => ({
      key: `crm-${crypto.randomUUID().slice(0, 8)}`,
      name: "CRM",
      url: "https://crm.example/mcp",
      authMode: "none",
    });
    const everywhere = [
      signedIn,
      agent({ kind: "all" }),
      await personalKey({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
    ];
    for (const limited of [agent(selected(inside)), await personalKey(selected(inside))]) {
      expect(outcome(await limited("GET", console_))).toEqual(LIMITED);
      expect(outcome(await limited("POST", `${base()}/agents/tool-servers`, toolServer()))).toEqual(
        LIMITED,
      );
      // Agents stay readable, as they are for a limited organization key.
      expect((await limited("GET", `${base()}/agents`)).status).toBe(200);
    }
    for (const unlimited of everywhere) {
      expect((await unlimited("GET", console_)).status).toBe(200);
      expect((await unlimited("POST", `${base()}/agents/tool-servers`, toolServer())).status).toBe(
        201,
      );
    }

    const policy = `${base()}/integration-policy`;
    const change = async (caller: Caller) =>
      caller("PUT", policy, {
        mode: "unrestricted",
        allowedIntegrationKeys: [],
        expectedRevision: (await signedIn("GET", policy)).body.revision,
        operationId: crypto.randomUUID(),
      });
    const administers: Permission[] = ["workspace:admin", "account:read"];
    const limitedKey = await organizationKey(administers, selected(inside));
    expect(outcome(await change(limitedKey))).toEqual(LIMITED);
    expect((await limitedKey("GET", policy)).status).toBe(200);
    expect((await change(await organizationKey(administers, { kind: "all" }))).status).toBe(200);
  }, 120_000);

  test("revoking a workspace key that isn't there answers 404", async () => {
    const made = await signedIn("POST", `/v1/workspaces/${inside}/api-keys`, {
      name: "Workspace key",
      permissions: ["workspace:read"],
    });
    expect(made.status).toBe(201);
    for (const id of [crypto.randomUUID(), "not-an-id"])
      expect((await signedIn("DELETE", `/v1/workspaces/${inside}/api-keys/${id}`)).status).toBe(
        404,
      );
    expect(
      (await signedIn("DELETE", `/v1/workspaces/${inside}/api-keys/${made.body.apiKey.id}`)).status,
    ).toBe(200);
  });
});
