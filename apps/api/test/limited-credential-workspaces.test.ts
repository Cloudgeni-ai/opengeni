import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  MCP_OAUTH_SCOPE,
  organizationAccessPresetPermissions,
  type OrganizationWorkspaceScope,
  type Permission,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import { externalVaultConnectionMetadata, stampDelegatedHumanAuthorization } from "@opengeni/core";
import {
  createDb,
  createManagedOrganization,
  createMcpOAuthAuthorizationRequest,
  createWorkspace,
  installTeamsBot,
  saveEntraSsoConnection,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { providerOperations } from "@opengeni/vaults";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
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

type Result = { status: number; body: any; location?: string | null };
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
      onePasswordFakeTokens: true,
      mcpOauthEnabled: true,
      orgAgentsAccountIds: ["*"],
      managedAuthMicrosoftClientId: "limited-credential-workspaces",
      managedAuthMicrosoftClientSecret: "limited-credential-workspaces",
      entraSsoForAllOrganizations: true,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
    objectStorage: { bucket: "documents", putObject: async () => undefined } as never,
    documentIndexer: { indexDocument: async () => null } as never,
  });
  const email = `limited-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const json = { "content-type": "application/json" };
  await app.request("/v1/auth/sign-up/email", {
    method: "POST",
    headers: json,
    body: JSON.stringify({ name: "Maja Berg", email, password }),
  });
  await settleDeferredManagedAuthEmails();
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
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      location: response.headers.get("location"),
    };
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
    if (path.endsWith("/tool-servers") || path === "/v1/workspaces/external") {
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
      members: "membershipId",
      "api-keys": "apiKeyId",
      "mcp-trusted-issuers": "trustedIssuerId",
      entries: "entryId",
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
  test("a product's workspace is returned only to a credential that may use it", async () => {
    const ensure = (caller: Caller, externalId: string) =>
      caller("PUT", "/v1/workspaces/external", {
        accountId: organizationId,
        externalSource: "acme-product",
        externalId,
        name: `Product ${externalId}`,
      });
    const usable = (await ensure(signedIn, "usable")).body.workspace.id;
    const other = (await ensure(signedIn, "other")).body.workspace.id;
    const scope = selected(inside, usable);

    for (const [index, limited] of [await personalKey(scope), agent(scope)].entries()) {
      const allowed = await ensure(limited, "usable");
      expect([allowed.status, allowed.body.created, allowed.body.workspace?.id]).toEqual([
        200,
        false,
        usable,
      ]);
      const refused = await ensure(limited, "other");
      expect(outcome(refused)).toEqual(OUT_OF_SCOPE);
      expect(refused.body.workspace).toBeUndefined();
      // Creating works; the new workspace is then outside the selected ones.
      const made = await ensure(limited, `made-${index}`);
      expect([made.status, made.body.created]).toEqual([201, true]);
      expect(outcome(await ensure(limited, `made-${index}`))).toEqual(OUT_OF_SCOPE);
    }

    // Organization keys keep their own refusal.
    const key = await organizationKey(FULL, scope);
    expect((await ensure(key, "usable")).status).toBe(200);
    expect(outcome(await ensure(key, "other"))).toEqual([
      403,
      "workspace is outside organization key scope",
    ]);

    const everywhere = { kind: "all" } as const;
    for (const [index, caller] of [
      await personalKey(everywhere),
      agent(everywhere),
      agent(scope, { inChat: true }),
      await organizationKey(FULL, everywhere),
      signedIn,
    ].entries()) {
      const found = await ensure(caller, "other");
      expect([found.status, found.body.workspace?.id]).toEqual([200, other]);
      const made = await ensure(caller, `everywhere-${index}`);
      expect([made.status, made.body.created]).toEqual([201, true]);
      const again = await ensure(caller, `everywhere-${index}`);
      expect([again.status, again.body.created, again.body.workspace?.id]).toEqual([
        200,
        false,
        made.body.workspace.id,
      ]);
    }
  }, 120_000);

  // With a slug, the call can clash on the slug before the external ID.
  for (const slug of [null, "raced-slug"])
    test(`a product's workspace created by someone else during the call stays outside the limit (${slug ? "with" : "without"} a slug)`, async () => {
      const callers = [await personalKey(selected(inside)), signedIn];
      const id = crypto.randomUUID();
      const externalId = `raced-${slug}`;
      let answers!: Promise<Result[]>;
      await shared.admin.begin(async (other) => {
        await other`
          insert into workspaces (id, account_id, name, slug, external_source, external_id)
          values (${id}, ${organizationId}, 'Raced', ${slug}, 'acme-product', ${externalId})`;
        await other`
          insert into workspace_inference_controls (workspace_id, account_id)
          values (${id}, ${organizationId})`;
        // The calls find no workspace yet, then wait for this one to be saved.
        answers = Promise.all(
          callers.map((caller) =>
            caller("PUT", "/v1/workspaces/external", {
              accountId: organizationId,
              externalSource: "acme-product",
              externalId,
              name: "Raced",
              ...(slug ? { slug } : {}),
            }),
          ),
        );
        const deadline = Date.now() + 30_000;
        for (let waiting = 0; waiting < callers.length;) {
          if (Date.now() > deadline) throw new Error("the calls never waited for the other create");
          await Bun.sleep(50);
          const [row] = await shared.admin<{ waiting: number }[]>`
            select count(*)::int as waiting from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'
              and query ilike 'insert into "workspaces"%'`;
          waiting = row!.waiting;
        }
      });
      const [limited, unrestricted] = await answers;
      expect(outcome(limited!)).toEqual(OUT_OF_SCOPE);
      expect([
        unrestricted!.status,
        unrestricted!.body.created,
        unrestricted!.body.workspace?.id,
      ]).toEqual([200, false, id]);
    }, 60_000);

  test("a slug or external ID another workspace uses is a clear conflict", async () => {
    const accountId = organizationId;
    const product = { accountId, externalSource: "acme-product", name: "Conflict" };
    const first = await signedIn("PUT", "/v1/workspaces/external", {
      ...product,
      externalId: "conflict-first",
      slug: "conflict-taken",
    });
    expect(first.status).toBe(201);
    const slugTaken = "workspace slug is already in use";
    const limited = await personalKey(selected(inside));
    for (const [caller, method, path, body, message] of [
      ...[signedIn, limited].map(
        (refusedCaller) =>
          [
            refusedCaller,
            "PUT",
            "/v1/workspaces/external",
            { ...product, externalId: "conflict-second", slug: "conflict-taken" },
            slugTaken,
          ] as const,
      ),
      [
        signedIn,
        "POST",
        "/v1/workspaces",
        { accountId, name: "Conflict", slug: "conflict-taken" },
        slugTaken,
      ],
      [
        signedIn,
        "POST",
        "/v1/workspaces",
        { ...product, externalId: "conflict-first" },
        "external workspace identity is already in use",
      ],
      [signedIn, "PATCH", `/v1/workspaces/${inside}`, { slug: "conflict-taken" }, slugTaken],
    ] as const) {
      const refused = await caller(method, path, body);
      expect([refused.status, refused.body.error], `${method} ${path}`).toEqual([
        409,
        expect.objectContaining({ code: "conflict", message, retryable: false }),
      ]);
      expect(JSON.stringify(refused.body)).not.toContain(first.body.workspace.id);
    }
  });

  test("only a credential for every workspace changes who the organization trusts to sign people in", async () => {
    const issuers = `${base()}/mcp-trusted-issuers`;
    const issuer = (workspaceScope: OrganizationWorkspaceScope) => ({
      name: "Identity",
      provider: "other",
      issuer: `https://${crypto.randomUUID()}.example.test`,
      jwksUri: "https://identity.example.test/jwks",
      access: { preset: "custom", permissions: ["workspace:read"], workspaceScope },
    });
    const kept = await signedIn("POST", issuers, issuer(selected(inside)));
    expect(kept.status, JSON.stringify(kept.body)).toBe(201);
    const one = `${issuers}/${kept.body.id}`;
    for (const limited of [await personalKey(selected(inside)), agent(selected(inside))]) {
      for (const [method, path, body] of [
        ["POST", issuers, issuer({ kind: "all" })],
        // Even here it signs in as any member, not only the credential's person.
        ["POST", issuers, issuer(selected(inside))],
        ["PATCH", one, { jwksUri: "https://elsewhere.example.test/jwks" }],
        ["DELETE", one, undefined],
        ["POST", `${base()}/identity/rotate`, undefined],
      ] as const)
        expect(outcome(await limited(method, path, body)), `${method} ${path}`).toEqual(LIMITED);
      expect((await limited("GET", issuers)).body.trustedIssuers).toEqual([kept.body]);
    }
    for (const everywhere of [
      await personalKey({ kind: "all" }),
      agent({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
      signedIn,
    ]) {
      const made = await everywhere("POST", issuers, issuer({ kind: "all" }));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const path = `${issuers}/${made.body.id}`;
      expect((await everywhere("PATCH", path, { status: "disabled" })).status).toBe(200);
      expect((await everywhere("DELETE", path)).status).toBe(204);
    }
  }, 120_000);

  test("a vault connection changes only when every vault it links stays in its workspaces", async () => {
    const limited = await personalKey(selected(inside));
    const at = `/v1/workspaces/${inside}`;
    // Built at runtime so no token-shaped literal sits in the source.
    const token = ["ops", "fake", "healthy"].join("_");
    const installed = await signedIn("POST", `${at}/connections/1password/install`, {
      token,
      ownership: "organization",
    });
    expect(installed.status, JSON.stringify(installed.body)).toBeLessThan(300);
    const { connectionId } = installed.body;
    const linked = await signedIn("POST", `${at}/vaults/link`, {
      provider: "onepassword",
      connectionId,
      externalVaultId: installed.body.vaults[0].externalVaultId,
      ownerKind: "organization",
      mode: "read_only",
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    // Set directly: the vault may not reach the workspace the request names.
    const reachOf = (workspaceIds: string[] | null) =>
      shared.admin`update vaults set allow_personal_workspaces = false,
        allowed_workspace_ids = ${workspaceIds}::uuid[] where id = ${linked.body.id}`;
    const connection = `${at}/connections/${connectionId}/1password`;
    const refusedEverywhere = async () => {
      // PostgreSQL reads each of these as the same connection.
      for (const id of [
        connectionId,
        connectionId.toUpperCase(),
        connectionId.replaceAll("-", ""),
        encodeURIComponent(`{${connectionId}}`),
      ])
        for (const [method, path, body] of [
          ["PUT", `/connections/${id}/1password/token`, { token }],
          ["DELETE", `/connections/${id}/1password`, undefined],
          ["DELETE", `/vault-providers/connections/${id}`, undefined],
          ["DELETE", `/connections/${id}`, undefined],
        ] as const)
          expect(outcome(await limited(method, `${at}${path}`, body)), `${method} ${path}`).toEqual(
            LIMITED,
          );
    };
    for (const reach of [null, [outside], [inside, outside]]) {
      await reachOf(reach);
      await refusedEverywhere();
    }
    // Without organization administration, the general route refuses it too.
    const manager = await organizationKey(
      ["workspace:read", "connections:write", "secrets:write"],
      { kind: "all" },
    );
    expect(outcome(await manager("DELETE", `${at}/connections/${connectionId}`))).toEqual([
      403,
      "Only an organization admin can change this 1Password connection",
    ]);
    const [kept] = await shared.admin`select status from connections
      where id = ${connectionId}`;
    expect(kept!.status).toBe("active");
    await reachOf([inside]);
    expect((await limited("PUT", `${connection}/token`, { token })).status).toBe(200);
    // However the id is written, its vaults are unlinked with it.
    const gone = await limited(
      "DELETE",
      connection.replace(connectionId, connectionId.toUpperCase()),
    );
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(gone.body.unlinkedVaultIds).toEqual([linked.body.id]);

    // The general route still disconnects for the owner.
    const again = await signedIn("POST", `${at}/connections/1password/install`, {
      token,
      ownership: "organization",
    });
    expect(again.status, JSON.stringify(again.body)).toBeLessThan(300);
    const removed = await signedIn("DELETE", `${at}/connections/${again.body.connectionId}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.connection.status).toBe("revoked");
  }, 60_000);

  test("another provider's vault connection follows the same rule", async () => {
    const limited = await personalKey(selected(inside));
    const at = `/v1/workspaces/${inside}`;
    const token = ["ops", "fake", "healthy"].join("_");
    const installed = await signedIn("POST", `${at}/connections/1password/install`, {
      token,
      ownership: "organization",
    });
    const linked = await signedIn("POST", `${at}/vaults/link`, {
      provider: "onepassword",
      connectionId: installed.body.connectionId,
      externalVaultId: installed.body.vaults[0].externalVaultId,
      ownerKind: "organization",
      mode: "read_only",
    });
    expect(linked.status, JSON.stringify(linked.body)).toBe(201);
    const { connectionId } = installed.body;
    // The same stored rows as another provider's, which has no fake here.
    const metadata = externalVaultConnectionMetadata({
      version: 1,
      provider: "external",
      ownership: "organization",
      label: "Vault service",
      accountId: null,
      accountName: "Vault service",
      verificationStatus: "ready",
      verifiedAt: new Date().toISOString(),
      operations: providerOperations({
        write: true,
        createVault: true,
        totp: true,
        files: false,
        groupGrants: false,
        passkeys: false,
      }),
    });
    await shared.admin`update connections set provider_domain = 'vault:external',
      metadata = ${shared.admin.json(metadata as never)} where id = ${connectionId}`;
    await shared.admin`update vaults set allow_personal_workspaces = false,
      allowed_workspace_ids = null where id = ${linked.body.id}`;
    for (const id of [connectionId, connectionId.replaceAll("-", "")])
      for (const [method, suffix] of [
        ["PUT", "/credentials"],
        ["DELETE", ""],
      ] as const)
        expect(
          outcome(
            await limited(method, `${at}/vault-providers/connections/${id}${suffix}`, undefined),
          ),
        ).toEqual(LIMITED);
    const gone = await signedIn(
      "DELETE",
      `${at}/vault-providers/connections/${connectionId.replaceAll("-", "")}`,
    );
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    expect(gone.body.unlinkedVaultIds).toEqual([linked.body.id]);
  }, 60_000);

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
    const invite = (caller: Caller, initialWorkspaceIds: string[], role = "member") =>
      caller("POST", `${base()}/invitations`, {
        role,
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
    // Owners and admins administer every workspace, whatever they start in.
    for (const role of ["admin", "owner"])
      for (const workspaceIds of [[], [inside]])
        expect(outcome(await invite(limited, workspaceIds, role))).toEqual(LIMITED);
    for (const unlimited of [
      signedIn,
      agent({ kind: "all" }),
      agent(selected(inside), { inChat: true }),
    ]) {
      expect((await rename(unlimited, outside, `Outside ${crypto.randomUUID()}`)).status).toBe(200);
      expect((await unlimited("GET", `/v1/workspaces/${outside}/allowance`)).status).toBe(200);
      expect((await invite(unlimited, [outside])).status).toBe(201);
      expect((await invite(unlimited, [], "admin")).status).toBe(201);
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
      expect((await limited("GET", `${base()}/console/access`)).body.access).toBe("none");
      expect(outcome(await limited("POST", `${base()}/agents/tool-servers`, toolServer()))).toEqual(
        LIMITED,
      );
      // Agents stay readable, as they are for a limited organization key.
      expect((await limited("GET", `${base()}/agents`)).status).toBe(200);
    }
    for (const unlimited of everywhere) {
      expect((await unlimited("GET", console_)).status).toBe(200);
      expect((await unlimited("GET", `${base()}/console/access`)).body.access).not.toBe("none");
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

  test("organization administration limited to selected workspaces reads organization-wide settings but doesn't change them", async () => {
    await saveEntraSsoConnection(client.db, {
      accountId: organizationId,
      tenantId: crypto.randomUUID(),
      tenantName: null,
      verifiedDomains: ["acme.example"],
      connectedBySubjectId: owner.subjectId,
      connectedByLabel: null,
    });
    const operationId = () => crypto.randomUUID();
    const read = async (name: string) => (await signedIn("GET", `${base()}/${name}`)).body;
    /** Each setting's change, saving what a signed-in owner reads now. */
    const changes: Record<string, (caller: Caller) => Promise<Result>> = {
      "sso/microsoft": async (caller) =>
        caller("PATCH", `${base()}/sso/microsoft`, {
          expectedRevision: (await read("sso/microsoft")).connection.revision,
          enabled: false,
        }),
      "integration-policy": async (caller) =>
        caller("PUT", `${base()}/integration-policy`, {
          mode: "unrestricted",
          allowedIntegrationKeys: [],
          expectedRevision: (await read("integration-policy")).revision,
          operationId: operationId(),
        }),
      "private-session-settings": async (caller) =>
        caller("PATCH", `${base()}/private-session-settings`, {
          enabled: true,
          expectedVersion: (await read("private-session-settings")).version,
          operationId: operationId(),
        }),
      "privacy-settings": async (caller) =>
        caller("PATCH", `${base()}/privacy-settings`, { defaultVisibility: "workspace" }),
      "retention-policy": async (caller) =>
        caller("PATCH", `${base()}/retention-policy`, {
          mode: "delete_after",
          retentionDays: 90,
          expectedVersion: (await read("retention-policy")).version,
          operationId: operationId(),
        }),
      "inference-residency": async (caller) =>
        caller("PATCH", `${base()}/inference-residency`, {
          euOnly: true,
          expectedVersion: (await read("inference-residency")).version,
          operationId: operationId(),
        }),
    };
    // Organization keys never read or change how long chats are kept.
    const people = Object.keys(changes);
    const keys = people.filter((name) => name !== "retention-policy");
    const settings = async () => await Promise.all(people.map(read));

    const before = await settings();
    for (const [limited, names] of [
      [await personalKey(selected(inside)), people],
      [agent(selected(inside)), people],
      [await organizationKey(FULL, selected(inside)), keys],
    ] as const) {
      for (const name of names) {
        expect([name, (await limited("GET", `${base()}/${name}`)).status]).toEqual([name, 200]);
        expect([name, outcome(await changes[name]!(limited))]).toEqual([name, LIMITED]);
      }
      for (const [method, path] of [
        ["DELETE", "sso/microsoft"],
        ["POST", "sso/microsoft/connect"],
      ] as const)
        expect(outcome(await limited(method, `${base()}/${path}`))).toEqual(LIMITED);
    }
    expect(await settings()).toEqual(before);

    const everywhere = { kind: "all" } as const;
    for (const [index, [caller, names]] of (
      [
        [signedIn, people],
        [await personalKey(everywhere), people],
        [agent(everywhere), people],
        [agent(selected(inside), { inChat: true }), people],
        [await organizationKey(FULL, everywhere), keys],
      ] as const
    ).entries())
      for (const name of names) {
        const changed = await changes[name]!(caller);
        expect([index, name, changed.status, changed.body?.error]).toEqual([
          index,
          name,
          200,
          undefined,
        ]);
      }
    expect((await signedIn("DELETE", `${base()}/sso/microsoft`)).status).toBe(204);

    // Connecting comes back from Microsoft to a callback, which checks again.
    const limited = await personalKey(selected(inside));
    for (const caller of [signedIn, await personalKey(everywhere)]) {
      const started = await caller("POST", `${base()}/sso/microsoft/connect`, {});
      expect(started.status).toBe(200);
      const callback = `/v1/sso/microsoft/callback?${new URLSearchParams({
        state: new URL(started.body.url).searchParams.get("state")!,
        admin_consent: "True",
        tenant: crypto.randomUUID(),
      })}`;
      const refused = await limited("GET", callback);
      expect([refused.status, new URL(refused.location!).searchParams.get("entra_sso")]).toEqual([
        303,
        "not_organization_admin",
      ]);
      const allowed = await caller("GET", callback);
      expect([allowed.status, new URL(allowed.location!).hostname]).toEqual([
        303,
        "login.microsoftonline.com",
      ]);
    }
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

  test("organization keys and service accounts change only within the caller's workspaces", async () => {
    const path = `${base()}/api-keys`;
    const make = async (scope: OrganizationWorkspaceScope, serviceAccountId?: string) =>
      (
        await signedIn("POST", path, {
          ...keyPolicy(["workspace:read"], scope),
          ...(serviceAccountId ? { serviceAccountId } : {}),
        })
      ).body.apiKey.id as string;
    const account = async () =>
      (
        await signedIn("POST", `${base()}/service-accounts`, {
          name: `Robot ${crypto.randomUUID().slice(0, 8)}`,
        })
      ).body.id as string;
    const everywhere = await make({ kind: "all" });
    const elsewhere = await make(selected(outside));
    for (const limited of [
      await personalKey(selected(inside)),
      await organizationKey(FULL, selected(inside)),
      agent(selected(inside)),
    ]) {
      for (const id of [everywhere, elsewhere]) {
        for (const body of [
          { name: "Renamed" },
          { policy: keyPolicy(["workspace:read"], selected(inside)).policy },
        ])
          expect(outcome(await limited("PATCH", `${path}/${id}`, body))).toEqual(LIMITED);
        expect(outcome(await limited("DELETE", `${path}/${id}`))).toEqual(LIMITED);
      }
      const own = await make(selected(inside));
      expect((await limited("PATCH", `${path}/${own}`, { name: "Renamed" })).status).toBe(200);
      expect((await limited("DELETE", `${path}/${own}`)).status).toBe(200);
      expect((await limited("DELETE", `${path}/${crypto.randomUUID()}`)).status).toBe(404);
    }
    const limited = await personalKey(selected(inside));
    const accounts = `${base()}/service-accounts`;
    const robot = await account();
    await make(selected(inside), robot);
    expect((await limited("PATCH", `${accounts}/${robot}`, { name: "Renamed" })).status).toBe(200);
    await make(selected(outside), robot);
    expect(outcome(await limited("PATCH", `${accounts}/${robot}`, { name: "Again" }))).toEqual(
      LIMITED,
    );
    expect(outcome(await limited("DELETE", `${accounts}/${robot}`))).toEqual(LIMITED);
    expect((await limited("DELETE", `${accounts}/${await account()}`)).status).toBeLessThan(300);

    // Everyone without a limit still can.
    expect((await signedIn("PATCH", `${path}/${everywhere}`, { name: "Renamed" })).status).toBe(
      200,
    );
    expect((await signedIn("DELETE", `${accounts}/${robot}`)).status).toBeLessThan(300);
    const unlimited = await organizationKey(FULL, { kind: "all" });
    expect((await unlimited("DELETE", `${path}/${elsewhere}`)).status).toBe(200);
  }, 120_000);

  test("a limited organization key may rename and revoke itself", async () => {
    const made = await signedIn(
      "POST",
      `${base()}/api-keys`,
      keyPolicy(["workspace:read", "account:admin"], selected(inside)),
    );
    const itself = http({ authorization: `Bearer ${made.body.token}` });
    const path = `${base()}/api-keys/${made.body.apiKey.id}`;
    expect((await itself("PATCH", path, { name: `Me ${crypto.randomUUID()}` })).status).toBe(200);
    expect((await itself("DELETE", path)).status).toBe(200);
  }, 60_000);

  test("organization membership needs every workspace", async () => {
    const [row] = await shared.admin<{ id: string; revision: number }[]>`
      select id, authorization_revision::int as revision from organization_memberships
      where account_id = ${organizationId} and subject_id = ${owner.subjectId}`;
    const suspend = (caller: Caller) =>
      caller("PATCH", `${base()}/members/${row!.id}`, {
        kind: "suspend",
        expectedAuthorizationRevision: row!.revision,
        operationId: crypto.randomUUID(),
      });
    for (const limited of [agent(selected(inside)), await personalKey(selected(inside))])
      expect(outcome(await suspend(limited))).toEqual(LIMITED);
    // Others reach the rule that an organization keeps an active owner.
    for (const unlimited of [signedIn, agent({ kind: "all" })]) {
      const answer = outcome(await suspend(unlimited));
      expect(answer).not.toEqual(LIMITED);
      expect(answer[0]).not.toBe(200);
    }
  }, 60_000);

  test("a workspace outside a limited key's scope answers the same whether or not it exists", async () => {
    const limited = await organizationKey(["workspace:admin", "account:read"], selected(inside));
    const [real, unknown] = [
      await limited("DELETE", `${base()}/workspaces/${outside}`),
      await limited("DELETE", `${base()}/workspaces/${crypto.randomUUID()}`),
    ];
    expect(outcome(real)).toEqual([403, "workspace is outside organization key scope"]);
    expect(outcome(unknown)).toEqual(outcome(real));
  });

  test("connectors, vaults, the Teams bot and organization Skills stay in its workspaces", async () => {
    const limited = await personalKey(selected(inside));
    const everywhereKey = await personalKey({ kind: "all" });
    const within = { allowedWorkspaceIds: [inside], allowPersonalWorkspaces: false };
    const tooFar = [
      { allowedWorkspaceIds: null, allowPersonalWorkspaces: false },
      { allowedWorkspaceIds: [inside, outside], allowPersonalWorkspaces: false },
      { allowedWorkspaceIds: [inside], allowPersonalWorkspaces: true },
    ];

    const connectors = `${base()}/connectors`;
    const connector = (availability: object) => {
      const name = `CRM ${crypto.randomUUID().slice(0, 8)}`;
      return {
        custom: {
          name,
          endpointUrl: `https://${name.replace(" ", "-").toLowerCase()}.example/mcp`,
        },
        login: "each_person",
        availability,
      };
    };
    for (const availability of tooFar)
      expect(outcome(await limited("POST", connectors, connector(availability)))).toEqual(LIMITED);
    const ownConnector = await limited("POST", connectors, connector(within));
    expect(ownConnector.status, JSON.stringify(ownConnector.body)).toBe(201);
    const ownPath = `${connectors}/${ownConnector.body.id}`;
    const generation = ownConnector.body.generation as number;
    expect(
      outcome(
        await limited("PATCH", ownPath, {
          expectedGeneration: generation,
          availability: tooFar[0],
        }),
      ),
    ).toEqual(LIMITED);
    expect(
      (await limited("PATCH", ownPath, { expectedGeneration: generation, status: "disabled" }))
        .status,
    ).toBe(200);
    expect((await limited("DELETE", ownPath)).status).toBe(204);
    const wideConnector = await everywhereKey("POST", connectors, connector(tooFar[0]!));
    expect(wideConnector.status, JSON.stringify(wideConnector.body)).toBe(201);
    const widePath = `${connectors}/${wideConnector.body.id}`;
    expect(
      outcome(
        await limited("PATCH", widePath, {
          expectedGeneration: wideConnector.body.generation,
          availability: within,
        }),
      ),
    ).toEqual(LIMITED);
    expect(outcome(await limited("DELETE", widePath))).toEqual(LIMITED);
    expect((await signedIn("DELETE", widePath)).status).toBe(204);

    const vaults = `/v1/workspaces/${inside}/vaults`;
    const vault = (availability?: object) => ({
      name: `Vault ${crypto.randomUUID().slice(0, 8)}`,
      ownerKind: "organization",
      ...(availability ? { availability } : {}),
    });
    for (const availability of [undefined, ...tooFar])
      expect(outcome(await limited("POST", vaults, vault(availability)))).toEqual(LIMITED);
    const own = await limited("POST", vaults, vault(within));
    expect(own.status, JSON.stringify(own.body)).toBe(201);
    expect(
      outcome(
        await limited("PATCH", `${vaults}/${own.body.id}`, {
          expectedGeneration: own.body.generation,
          availability: tooFar[0],
        }),
      ),
    ).toEqual(LIMITED);
    const wide = await signedIn("POST", vaults, vault());
    const hidden = await signedIn(
      "POST",
      vaults,
      vault({ allowedWorkspaceIds: [outside], allowPersonalWorkspaces: false }),
    );
    expect([wide.status, hidden.status]).toEqual([201, 201]);
    // The database reads an id in any letter case, so the limit does too.
    for (const [made, id] of [
      [wide, wide.body.id],
      [wide, wide.body.id.toUpperCase()],
      [hidden, hidden.body.id],
      [hidden, hidden.body.id.toUpperCase()],
    ] as const) {
      const path = `${vaults}/${id}`;
      expect(
        outcome(
          await limited("PATCH", path, {
            expectedGeneration: made.body.generation,
            description: "Changed",
          }),
        ),
      ).toEqual(LIMITED);
      expect(outcome(await limited("DELETE", path, { confirmName: made.body.name }))).toEqual(
        LIMITED,
      );
    }
    const missing = `${vaults}/${crypto.randomUUID()}`;
    expect((await limited("DELETE", missing, { confirmName: "Gone" })).status).toBe(404);
    const workspaceVault = await limited("POST", vaults, {
      name: `Vault ${crypto.randomUUID().slice(0, 8)}`,
      ownerKind: "workspace",
    });
    expect(workspaceVault.status, JSON.stringify(workspaceVault.body)).toBe(201);
    expect(
      (
        await limited("DELETE", `${vaults}/${workspaceVault.body.id}`, {
          confirmName: workspaceVault.body.name,
        })
      ).status,
    ).toBe(204);
    const listed = async (caller: Caller) =>
      (await caller("GET", `/v1/workspaces/${inside}/organization-vaults`)).body.vaults.map(
        ({ id }: { id: string }) => id,
      ) as string[];
    expect(await listed(limited)).toEqual(expect.arrayContaining([own.body.id, wide.body.id]));
    expect(await listed(limited)).not.toContain(hidden.body.id);
    expect(await listed(signedIn)).toContain(hidden.body.id);
    expect(
      (await limited("DELETE", `${vaults}/${own.body.id}`, { confirmName: own.body.name })).status,
    ).toBe(204);

    await installTeamsBot(client.db, {
      actorId: crypto.randomUUID(),
      accountId: organizationId,
      workspaceId: inside,
      tenantId: crypto.randomUUID(),
      subjectId: owner.subjectId,
      nonce: crypto.randomUUID(),
    });
    const teams = `/v1/workspaces/${inside}/integrations/teams/reach`;
    const limitedKey = await organizationKey(FULL, selected(inside));
    const reach = (workspaceIds: string[] | null, personalWorkspaces = false) => ({
      workspaceIds,
      personalWorkspaces,
    });
    const teamsOutcome = async (caller: Caller, body: unknown) =>
      outcome(await caller("PUT", teams, body));
    expect((await teamsOutcome(signedIn, reach([inside])))[0]).toBe(200);
    for (const caller of [limited, limitedKey]) {
      for (const body of [reach(null), reach([outside]), reach([inside], true)])
        expect(await teamsOutcome(caller, body)).toEqual(LIMITED);
      expect((await teamsOutcome(caller, reach([inside])))[0]).toBe(200);
    }
    expect((await teamsOutcome(signedIn, reach(null)))[0]).toBe(200);
    expect(await teamsOutcome(limited, reach([inside]))).toEqual(LIMITED);

    const skill = (scope: string) => ({
      operationId: crypto.randomUUID(),
      skillId: crypto.randomUUID(),
      expectedRevisionId: null,
      expectedScopeVersion: 1,
      scope,
      stableKey: `skill-${crypto.randomUUID().slice(0, 8)}`,
      files: [
        { path: "SKILL.md", content: "---\nname: tone\ndescription: How we write\n---\nPlainly." },
      ],
      reason: "Added",
    });
    const skills = `/v1/workspaces/${inside}/skills/content/save`;
    expect(outcome(await limited("POST", skills, skill("organization")))).toEqual(LIMITED);
    for (const [caller, scope] of [
      [limited, "workspace"],
      [everywhereKey, "organization"],
      [signedIn, "organization"],
    ] as const) {
      const saved = await caller("POST", skills, skill(scope));
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    }

    const drops = `/v1/workspaces/${inside}/knowledge/drops`;
    const drop = (authorityKind: string) => ({ text: "We ship weekly.", authorityKind });
    expect((await limited("POST", drops, drop("organization"))).status).toBe(403);
    for (const [caller, authorityKind] of [
      [limited, "workspace"],
      [everywhereKey, "organization"],
      [signedIn, "organization"],
    ] as const) {
      const saved = await caller("POST", drops, drop(authorityKind));
      expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
      const reclassify = (by: Caller, targetAuthorityKind: string) =>
        by(
          "POST",
          `/v1/workspaces/${inside}/documents/${saved.body.id}/authority-reclassifications`,
          {
            operationId: crypto.randomUUID(),
            expectedAuthority: {
              kind: saved.body.authorityKind,
              authorityId: saved.body.authorityId ?? null,
              workspaceId: saved.body.authorityWorkspaceId,
              subjectId: saved.body.authoritySubjectId,
            },
            targetAuthorityKind,
          },
        );
      const target = authorityKind === "workspace" ? "organization" : "workspace";
      expect((await reclassify(limited, target)).status).toBe(403);
    }
  }, 120_000);

  test("organization Knowledge is written only with every workspace", async () => {
    const entries = `/v1/workspaces/${inside}/knowledge/entries`;
    const entry = (scope: string, content = "We ship on Tuesdays.") => ({
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
      scope,
      entry: { title: "Shipping day", kind: "fact", content },
    });
    const saved = await signedIn("POST", entries, entry("organization"));
    expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    const { entryId, version, revisionId } = saved.body;
    const shared_ = `${entries}/${entryId}`;
    const operationId = () => crypto.randomUUID();

    // An organization key acts for no person, so it never reviews or archives.
    for (const [limited, archives] of [
      [await personalKey(selected(inside)), 200],
      [await organizationKey(FULL, selected(inside)), 403],
      [agent(selected(inside)), 200],
    ] as const) {
      expect(outcome(await limited("POST", entries, entry("organization")))).toEqual(LIMITED);
      for (const [method, path, body] of [
        [
          "POST",
          entries,
          { ...entry("organization", "Changed."), entryId, expectedVersion: version },
        ],
        // Without the scope, the entry keeps its own.
        [
          "POST",
          entries,
          {
            ...entry("organization", "Changed."),
            scope: undefined,
            entryId,
            expectedVersion: version,
          },
        ],
        ["POST", `${shared_}/archive`, { operationId: operationId(), expectedVersion: version }],
        [
          "POST",
          `${shared_}/restore`,
          { operationId: operationId(), revisionId, expectedVersion: version },
        ],
        ["PUT", `${shared_}/reach`, { allowedWorkspaceIds: [], allowPersonalWorkspaces: false }],
      ] as const) {
        const refused = await limited(method, path, body);
        expect(refused.status, `${method} ${path} ${JSON.stringify(refused.body)}`).toBe(403);
      }
      // It still reads the organization's Knowledge and writes the workspace's.
      const read = await limited("GET", shared_);
      expect([read.status, JSON.stringify(read.body).includes("We ship on Tuesdays.")]).toEqual([
        200,
        true,
      ]);
      const own = await limited("POST", entries, entry("workspace"));
      expect(own.status, JSON.stringify(own.body)).toBe(201);
      const corrected = await limited("POST", entries, {
        ...entry("workspace", "We ship on Wednesdays."),
        entryId: own.body.entryId,
        expectedVersion: own.body.version,
      });
      expect(corrected.status, JSON.stringify(corrected.body)).toBeLessThan(300);
      const archived = await limited("POST", `${entries}/${own.body.entryId}/archive`, {
        operationId: operationId(),
        expectedVersion: corrected.body.version,
      });
      expect(archived.status, JSON.stringify(archived.body)).toBe(archives);
    }

    for (const [unlimited, archives] of [
      [signedIn, 200],
      [await personalKey({ kind: "all" }), 200],
      [await organizationKey(FULL, { kind: "all" }), 403],
      [agent({ kind: "all" }), 200],
      [agent(selected(inside), { inChat: true }), 200],
    ] as const) {
      const made = await unlimited("POST", entries, entry("organization"));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const archived = await unlimited("POST", `${entries}/${made.body.entryId}/archive`, {
        operationId: operationId(),
        expectedVersion: made.body.version,
      });
      expect(archived.status, JSON.stringify(archived.body)).toBe(archives);
    }
  }, 120_000);
});

describe("approving an outside client's sign-in to a workspace", () => {
  const callback = "https://client.example/callback";
  const refusal = "Only a signed-in person can approve or decline this sign-in";
  let clientId: string;
  const page = async (
    headers: Record<string, string>,
    workspaceId = inside,
    stamp?: (request: Request) => void,
  ) => {
    const query = new URLSearchParams({
      response_type: "code",
      scope: MCP_OAUTH_SCOPE,
      client_id: clientId,
      redirect_uri: callback,
      code_challenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
      code_challenge_method: "S256",
      resource: `${origin}/v1/workspaces/${workspaceId}/mcp`,
      state: "state",
    });
    const request = new Request(`${origin}/oauth/authorize?${query}`, { headers });
    stamp?.(request);
    const response = await app.fetch(request);
    const text = await response.text();
    return { status: response.status, text, request: /ogmcp_req_[A-Za-z0-9_-]+/.exec(text)?.[0] };
  };
  const decide = async (
    headers: Record<string, string>,
    request: string,
    decision: "approve" | "deny",
    workspaceId = inside,
  ) => {
    const response = await app.request("/oauth/authorize", {
      method: "POST",
      headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ request, decision, workspace_id: workspaceId }).toString(),
    });
    return { status: response.status, text: await response.text() };
  };
  const browser = () => ({ cookie: owner.cookie, origin, "sec-fetch-site": "same-origin" });
  beforeAll(async () => {
    const registered = await app.request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Client", redirect_uris: [callback] }),
    });
    expect(registered.status).toBe(201);
    clientId = ((await registered.json()) as { client_id: string }).client_id;
  });

  test("a key neither opens nor answers one, and leaves a person's open", async () => {
    // A key made from an access level belongs to the workspaces it creates, so
    // it has one to choose here.
    const made = await signedIn("POST", `${base()}/api-keys`, {
      name: "Automation",
      access: "full",
    });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const key = { authorization: `Bearer ${made.body.token}` };
    const created = await http(key)("POST", "/v1/workspaces", {
      accountId: organizationId,
      name: `Made by a key ${crypto.randomUUID().slice(0, 8)}`,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const opened = await page(key, created.body.id);
    expect([opened.status, opened.text.includes(refusal), opened.request], opened.text).toEqual([
      403,
      true,
      undefined,
    ]);

    // One an earlier release let the key open.
    const own = `ogmcp_req_${crypto.randomUUID()}`;
    await createMcpOAuthAuthorizationRequest(client.db, {
      requestHash: createHash("sha256").update(own).digest("hex"),
      clientId,
      accountId: organizationId,
      workspaceId: created.body.id,
      subjectId: `api_key:${made.body.apiKey.id}`,
      resource: `${origin}/v1/workspaces/${created.body.id}/mcp`,
      redirectUri: callback,
      codeChallenge: createHash("sha256").update("v".repeat(43)).digest("base64url"),
      state: "state",
      permissions: ["workspace:read"],
      toolIdentities: [],
      organizationAccess: null,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const open = await page(browser());
    expect(open.status, open.text).toBe(200);
    for (const [request, workspaceId] of [
      [own, created.body.id],
      [open.request!, inside],
    ] as const) {
      for (const decision of ["deny", "approve"] as const) {
        const answered = await decide(key, request, decision, workspaceId);
        expect([answered.status, answered.text.includes(refusal)], answered.text).toEqual([
          403,
          true,
        ]);
      }
    }
    const approved = await decide(browser(), open.request!, "approve");
    expect([approved.status, approved.text.includes("code=")]).toEqual([200, true]);
  }, 60_000);

  test("a signed-in person approves and declines", async () => {
    // The same person's agent, connected or in their chat, doesn't.
    for (const personInChat of [false, true]) {
      const opened = await page({}, inside, (request) =>
        stampDelegatedHumanAuthorization(
          request,
          {
            organizationId,
            subjectId: owner.subjectId,
            permissions: [...FULL],
            workspaceScope: { kind: "all" },
          },
          { personInChat },
        ),
      );
      expect([opened.status, opened.text.includes(refusal)], opened.text).toEqual([403, true]);
    }
    for (const [decision, answer] of [
      ["approve", "code="],
      ["deny", "error=access_denied"],
    ] as const) {
      const { request } = await page(browser());
      const answered = await decide(browser(), request!, decision);
      expect([answered.status, answered.text.includes(answer)], answered.text).toEqual([200, true]);
    }
  });

  test("a person signed in through an embedding product approves and declines", async () => {
    const made = await signedIn("POST", `${base()}/api-keys`, keyPolicy(FULL, { kind: "all" }));
    const service = { authorization: `Bearer ${made.body.token}` };
    const identity = { source: "example:instance", externalId: crypto.randomUUID() };
    const ensured = await http(service)("POST", `/v1/workspaces/${inside}/external-members`, {
      identity,
      permissions: ["workspace:read", "sessions:read", "sessions:create"],
      operationId: crypto.randomUUID(),
    });
    expect(ensured.status, JSON.stringify(ensured.body)).toBe(200);
    const person = {
      ...service,
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity }),
      ),
    };
    for (const [decision, answer] of [
      ["approve", "code="],
      ["deny", "error=access_denied"],
    ] as const) {
      const opened = await page(person);
      expect(opened.status, opened.text).toBe(200);
      const answered = await decide(person, opened.request!, decision);
      expect([answered.status, answered.text.includes(answer)], answered.text).toEqual([200, true]);
    }
  }, 60_000);
});
