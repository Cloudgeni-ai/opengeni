import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acceptOrganizationInvitation,
  createDb,
  createManagedOrganization,
  createOrganizationInvitation,
  createWorkspace,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* A self-hosted (managed) install that opted in with
   OPENGENI_SLACK_APP_MANIFEST_SETUP_ENABLED offers the admins who could
   install the Slack bot "Create Slack app" while no Slack app is configured:
   Slack's create-from-manifest link with this deployment's manifest. Members,
   installs that didn't opt in, installs with a Slack app and installs without
   an https address get nothing. End to end through the real app, Better Auth
   and PostgreSQL. */

const origin = "https://opengeni.selfhost.test";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("slack-app-setup-self-host");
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
type AppSetup = {
  open: boolean;
  createUrl: string | null;
  manifest: string | null;
  missingSettings: string[];
};

function appWith(overrides: Parameters<typeof testSettings>[0] = {}) {
  return createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "slack-app-setup-self-host-secret-32bytes",
      publicBaseUrl: origin,
      slackAppManifestSetupEnabled: true,
      ...overrides,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}

describe("creating a self-hosted install's Slack app (real PostgreSQL)", () => {
  test("organization admins get Slack's manifest link while none is configured; others don't", async () => {
    const app = appWith();
    const signUp = async (name: string): Promise<Person> => {
      const email = `slack-setup-${crypto.randomUUID()}@example.test`;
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
    // Both may install the workspace's Slack bot; only the owner administers the organization.
    for (const person of [owner, member]) {
      await shared.admin`
        insert into workspace_memberships (
          account_id, workspace_id, subject_id, subject_label, role, permissions
        ) values (
          ${accountId}, ${workspaceId}, ${person.subjectId}, ${person.email}, 'member',
          ${shared.admin.json(["workspace:read", "connections:read", "capabilities:manage"])}
        ) on conflict do nothing`;
    }

    const read = async (target: ReturnType<typeof appWith>, person: Person) => {
      const response = await target.request(
        `/v1/workspaces/${workspaceId}/connections/slack-bot/app-setup`,
        { headers: { cookie: person.cookie, origin, "sec-fetch-site": "same-origin" } },
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      return (await response.json()) as AppSetup;
    };
    const closed: AppSetup = { open: false, createUrl: null, manifest: null, missingSettings: [] };

    const setup = await read(app, owner);
    expect(setup.open).toBe(true);
    const createUrl = new URL(setup.createUrl!);
    expect(`${createUrl.origin}${createUrl.pathname}`).toBe("https://api.slack.com/apps");
    expect(createUrl.searchParams.get("new_app")).toBe("1");
    // Browsers and Slack take a link this long.
    expect(setup.createUrl!.length).toBeLessThan(16_000);
    const manifest = JSON.parse(createUrl.searchParams.get("manifest_json")!) as {
      oauth_config: { redirect_urls: string[]; scopes: { bot: string[] } };
      settings: { event_subscriptions: { request_url: string } };
    };
    // The same manifest is offered to copy.
    expect(JSON.parse(setup.manifest!)).toEqual(manifest);
    // Slack is sent this deployment's public address.
    expect(manifest.oauth_config.redirect_urls).toContain(
      `${origin}/v1/integrations/slack/callback`,
    );
    expect(manifest.settings.event_subscriptions.request_url).toBe(
      `${origin}/v1/integrations/slack/events`,
    );
    expect(manifest.oauth_config.scopes.bot).toContain("chat:write");
    expect(setup.missingSettings).toEqual([
      "OPENGENI_SLACK_CLIENT_ID",
      "OPENGENI_SLACK_CLIENT_SECRET",
      "OPENGENI_SLACK_SIGNING_SECRET",
      "OPENGENI_INTEGRATIONS_ENABLED",
    ]);
    // With integrations on, only the Slack app's own values are left.
    expect(
      (
        await read(
          appWith({ integrationsEnabled: true, integrationsStateSecret: "state-secret" }),
          owner,
        )
      ).missingSettings,
    ).toEqual([
      "OPENGENI_SLACK_CLIENT_ID",
      "OPENGENI_SLACK_CLIENT_SECRET",
      "OPENGENI_SLACK_SIGNING_SECRET",
    ]);

    // A member who isn't an organization admin isn't shown it.
    expect(await read(app, member)).toEqual(closed);

    // Nor is anyone on an install that didn't opt in (the hosted default) or
    // has a Slack app. (Without an https address the manifest builder refuses,
    // which the route answers as closed too; contracts tests cover the refusal.)
    for (const other of [
      appWith({ slackAppManifestSetupEnabled: false }),
      appWith({ slackSigningSecret: "configured" }),
    ]) {
      expect(await read(other, owner)).toEqual(closed);
    }
  });
});
