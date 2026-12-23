import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acceptOrganizationInvitation,
  createDb,
  createManagedOrganization,
  createOrganizationInvitation,
  createWorkspace,
  type DbClient,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* A self-hosted (managed) install that opted in with
   OPENGENI_GITHUB_APP_MANIFEST_SETUP_ENABLED lets its organization admins
   create the deployment's GitHub App from the app while none is configured.
   Members, installs that didn't opt in and installs with an App can't. End to
   end through the real app, Better Auth and PostgreSQL. */

const origin = "https://opengeni.selfhost.test";
const stateSecret = "github-app-manifest-self-host-state-secret";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("github-app-manifest-self-host");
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

function appWith(overrides: Parameters<typeof testSettings>[0] = {}) {
  return createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "github-app-manifest-self-host-secret-32b",
      githubAppManifestStateSecret: stateSecret,
      publicBaseUrl: origin,
      githubAppManifestSetupEnabled: true,
      ...overrides,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}

describe("creating a self-hosted install's GitHub App (real PostgreSQL)", () => {
  test("organization admins can while none is configured; members and other installs can't", async () => {
    const app = appWith();
    const signUp = async (name: string): Promise<Person> => {
      const email = `gh-manifest-${crypto.randomUUID()}@example.test`;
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
    const member = await signUp("Ola Nordmann");
    await createManagedOrganization(client.db, {
      subjectId: owner.subjectId,
      subjectLabel: owner.email,
      name: "Self-hosted Org",
      operationId: crypto.randomUUID(),
    });
    const access = (await (
      await app.request("/v1/access/me", { headers: { cookie: owner.cookie } })
    ).json()) as { accountGrants: Array<{ accountId: string; role?: string }> };
    const accountId = access.accountGrants.find((grant) => grant.role === "owner")!.accountId;
    const workspaceId = (await createWorkspace(client.db, { accountId, name: "Team" })).id;
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId: accountId,
      actorSubjectId: owner.subjectId,
      operationId: crypto.randomUUID(),
      targetSubjectId: member.subjectId,
      targetEmail: member.email,
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId: accountId,
      actorSubjectId: member.subjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
    // Both may manage the workspace's GitHub; only the owner administers the organization.
    for (const person of [owner, member]) {
      await shared.admin`
        insert into workspace_memberships (
          account_id, workspace_id, subject_id, subject_label, role, permissions
        ) values (
          ${accountId}, ${workspaceId}, ${person.subjectId}, ${person.email}, 'member',
          ${shared.admin.json(["workspace:read", "github:use", "github:manage"])}
        ) on conflict do nothing`;
    }

    const request = (target: ReturnType<typeof appWith>, person: Person, method = "GET") =>
      target.request(
        `/v1/workspaces/${workspaceId}/github/${method === "GET" ? "app" : "app-manifest"}`,
        {
          method,
          headers: {
            cookie: person.cookie,
            origin,
            "sec-fetch-site": "same-origin",
            "content-type": "application/json",
          },
          ...(method === "GET" ? {} : { body: "{}" }),
        },
      );
    const setupMode = async (target: ReturnType<typeof appWith>, person: Person) =>
      ((await (await request(target, person)).json()) as { setupMode: string }).setupMode;

    // The owner sees the setup that creates the App; the member doesn't.
    expect(await setupMode(app, owner)).toBe("operator");
    expect(await setupMode(app, member)).toBe("platform");

    const created = await request(app, owner, "POST");
    expect(created.status).toBe(200);
    const stateCookie = created.headers
      .getSetCookie()
      .find((value) => value.startsWith("opengeni_github_state="))
      ?.split(";", 1)[0];
    expect(stateCookie).toBeDefined();
    const body = (await created.json()) as {
      state: string;
      manifest: { redirect_url: string; setup_url: string; callback_urls: string[] };
    };
    // GitHub is sent the public address, never the request's internal one.
    expect(body.manifest.redirect_url).toBe(`${origin}/v1/github/app-manifest/callback`);
    expect(body.manifest.setup_url).toBe(`${origin}/v1/github/setup`);
    expect(readSignedState(body.state, stateSecret)?.intent).toBe("app_manifest");

    const refused = await request(app, member, "POST");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("account:admin");

    // Only the manifest flow's own state finishes it.
    const otherState = createSignedState(stateSecret, {
      accountId,
      workspaceId,
      intent: "installation_authority",
    });
    expect(
      (
        await app.request(
          `/v1/github/app-manifest/callback?code=c&state=${encodeURIComponent(otherState)}`,
        )
      ).status,
    ).toBe(400);
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      expect(String(input)).toBe("https://api.github.com/app-manifests/c/conversions");
      return Response.json({
        id: 7,
        client_id: "Iv1.client",
        client_secret: "client-secret",
        slug: "opengeni-self-hosted",
        webhook_secret: "hook",
        pem: "-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----\n",
      });
    }) as typeof fetch;
    try {
      // Another browser (no state cookie) can't finish someone's flow.
      expect(
        (
          await app.request(
            `/v1/github/app-manifest/callback?code=c&state=${encodeURIComponent(body.state)}`,
          )
        ).status,
      ).toBe(400);
      const page = await app.request(
        `/v1/github/app-manifest/callback?code=c&state=${encodeURIComponent(body.state)}`,
        { headers: { cookie: stateCookie! } },
      );
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("kubectl -n opengeni patch secret opengeni-runtime");
      expect(html).toContain("rollout restart deployment");
      expect(html).toContain("opengeni-self-hosted");
    } finally {
      globalThis.fetch = realFetch;
    }

    // An install that didn't opt in, or already has an App, never offers it.
    for (const other of [
      appWith({ githubAppManifestSetupEnabled: false }),
      appWith({ githubAppId: "7", githubAppPrivateKey: "key" }),
    ]) {
      expect(await setupMode(other, owner)).toBe("platform");
      expect((await request(other, owner, "POST")).status).toBe(404);
    }
  });
});
