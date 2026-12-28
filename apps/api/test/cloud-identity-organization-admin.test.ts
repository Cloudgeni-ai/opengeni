import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  acceptOrganizationInvitation,
  createConnection,
  createDb,
  createManagedOrganization,
  createOrganizationInvitation,
  createWorkspace,
  encryptEnvironmentValue,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* End to end through the real app and PostgreSQL, signed in with browser
   cookies: the identity an organization's cloud store reads with, and the
   organization's issuer, are changed by its owners and admins only. A member
   who administers the workspace can't, and nor can someone outside it. The
   signing key rotates only after its next key has been published a day. */

setDefaultTimeout(60_000);

const origin = "http://opengeni.test";
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("cloud-identity-organization-admin");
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

async function signedInOrganization(overrides: Partial<ReturnType<typeof testSettings>> = {}) {
  const settings = testSettings({
    databaseUrl: shared.adminUrl,
    productAccessMode: "managed",
    betterAuthSecret: "cloud-identity-organization-admin-secret-32",
    publicBaseUrl: origin,
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
    ...overrides,
  });
  const app = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });

  const signUp = async (name: string): Promise<Person> => {
    const email = `cloud-identity-${crypto.randomUUID()}@example.test`;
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
  const send = async (person: Person, method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: {
        cookie: person.cookie,
        origin,
        "sec-fetch-site": "same-origin",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, text: await response.text() };
  };

  const owner = await signUp("Maja Berg");
  const member = await signUp("Ola Nordmann");
  const outsider = await signUp("Kari Other");
  await createManagedOrganization(client.db, {
    subjectId: owner.subjectId,
    subjectLabel: owner.email,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const access = (await (
    await app.request("/v1/access/me", { headers: { cookie: owner.cookie } })
  ).json()) as { accountGrants: Array<{ accountId: string; role?: string }> };
  const accountId = access.accountGrants.find((grant) => grant.role === "owner")!.accountId;
  const workspace = await createWorkspace(client.db, { accountId, name: "Acme team" });
  const workspaceId = workspace.id;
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
  for (const person of [owner, member]) {
    await shared.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${accountId}, ${workspaceId}, ${person.subjectId}, ${person.email}, 'member',
        ${shared.admin.json(["workspace:read", "workspace:admin", "connections:write"])}
      ) on conflict do nothing`;
  }

  return { app, settings, send, owner, member, outsider, accountId, workspaceId };
}

const azureBody = {
  tenantId: "11111111-2222-3333-4444-555555555555",
  clientId: "22222222-3333-4444-5555-666666666666",
};

describe("cloud identities and the issuer, signed in (real PostgreSQL)", () => {
  test("owners change them; a member who administers the workspace and outsiders can't", async () => {
    const { settings, send, owner, member, outsider, accountId, workspaceId } =
      await signedInOrganization();
    const identity = `/v1/workspaces/${workspaceId}/cloud-identities/azure`;
    const body = azureBody;
    // The owner's first save creates the organization's issuer.
    const first = await send(owner, "PUT", identity, body);
    expect(first.status, first.text).toBe(200);

    // A workspace store leaves the identity to workspace admins.
    const store = await createConnection(client.db, {
      accountId,
      workspaceId,
      subjectId: null,
      providerDomain: "vault:azurekeyvault",
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        Buffer.from(settings.environmentsEncryptionKey!, "base64"),
        JSON.stringify({ provider: "azurekeyvault", vaults: ["contoso-kv"] }),
      ),
      grantedScopes: [],
      expiresAt: null,
      metadata: {
        credentialRole: "external_vault_provider",
        vaultProvider: {
          provider: "azurekeyvault",
          version: 1,
          verificationStatus: "ready",
          ownership: "workspace",
        },
      },
      createdBySubjectId: owner.subjectId,
    });
    const asMember = await send(member, "PUT", identity, body);
    expect(asMember.status, asMember.text).toBe(200);

    // An organization store pins it to the organization's owners and admins.
    await shared.admin`update connections
      set metadata = jsonb_set(metadata, '{vaultProvider,ownership}', '"organization"')
      where id = ${store.id}::uuid`;
    const refusedPut = await send(member, "PUT", identity, body);
    expect(refusedPut.status).toBe(403);
    expect(refusedPut.text).toContain("organization owner or admin changes it");
    expect((await send(member, "DELETE", identity)).status).toBe(403);
    const awsRole = `/v1/workspaces/${workspaceId}/aws-role`;
    await shared.admin`update connections set provider_domain = 'vault:awssecretsmanager',
      metadata = jsonb_set(metadata, '{vaultProvider,provider}', '"awssecretsmanager"')
      where id = ${store.id}::uuid`;
    expect((await send(member, "DELETE", awsRole)).status).toBe(403);
    await shared.admin`update connections set provider_domain = 'vault:azurekeyvault',
      metadata = jsonb_set(metadata, '{vaultProvider,provider}', '"azurekeyvault"')
      where id = ${store.id}::uuid`;
    expect((await send(owner, "PUT", identity, body)).status).toBe(200);

    // The issuer: publishing and rotating take an organization owner or admin.
    const issuer = `/v1/organizations/${accountId}/identity`;
    expect((await send(outsider, "POST", `${issuer}/publish`)).status).toBe(403);
    expect((await send(member, "POST", `${issuer}/publish`)).status).toBe(403);
    expect((await send(member, "POST", `${issuer}/rotate`)).status).toBe(403);
    const published = await send(owner, "POST", `${issuer}/publish`);
    expect(published.status, published.text).toBe(200);

    // The next key was published just now: rotating waits a day, so a
    // repeated rotate never signs with a key clouds have not fetched.
    const tooSoon = await send(owner, "POST", `${issuer}/rotate`);
    expect(tooSoon.status).toBe(409);
    expect(tooSoon.text).toContain("Rotate after");
    const [before] = await shared.admin<{ key_id: string; next_key_id: string }[]>`
      select key_id, next_key_id from organization_identity_issuers
      where account_id = ${accountId}::uuid`;
    await shared.admin`update organization_identity_issuers
      set next_published_at = now() - interval '25 hours'
      where account_id = ${accountId}::uuid`;
    const rotated = await send(owner, "POST", `${issuer}/rotate`);
    expect(rotated.status, rotated.text).toBe(200);
    const result = JSON.parse(rotated.text) as {
      promoted: boolean;
      signingKeyId: string;
      previousKeyId: string;
      nextKeyId: string;
    };
    expect(result.promoted).toBe(true);
    expect(result.signingKeyId).toBe(before!.next_key_id);
    expect(result.previousKeyId).toBe(before!.key_id);
    // The new next key starts its own day.
    expect((await send(owner, "POST", `${issuer}/rotate`)).status).toBe(409);
  });

  test("a private install rotates only after the next key reached its bucket a day ago", async () => {
    // A stand-in for the public bucket: it keeps what Opengeni writes, or refuses.
    const written = new Map<string, string>();
    let refuse = false;
    let refuseDiscovery = false;
    let unreadable = false;
    // The public URL can lag the bucket (a cache, a CDN): it serves an older copy.
    let serveStale = false;
    const bucket = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (request.method === "GET") {
          if (unreadable) return new Response("", { status: 503 });
          if (serveStale && path.endsWith("/jwks.json"))
            return new Response(JSON.stringify({ keys: [] }), {
              headers: { "content-type": "application/json" },
            });
          const body = written.get(path);
          return body === undefined
            ? new Response("", { status: 404 })
            : new Response(body, { headers: { "content-type": "application/json" } });
        }
        if (refuse)
          return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
        if (refuseDiscovery && path.includes("/.well-known/"))
          return new Response("<Error><Code>InternalError</Code></Error>", { status: 500 });
        if (request.method === "PUT") written.set(path, await request.text());
        return new Response("", { status: 200, headers: { etag: '"x"' } });
      },
    });
    try {
      // Clouds read the bucket at its public URL; here, the stand-in itself.
      const { send, owner, accountId, workspaceId } = await signedInOrganization({
        identityIssuerUrl: `http://127.0.0.1:${bucket.port}/issuer`,
        identityIssuerBucket: "issuer",
        objectStorageBackend: "s3-compatible",
        objectStorageEndpoint: `http://127.0.0.1:${bucket.port}`,
        objectStorageAccessKeyId: "test",
        objectStorageSecretAccessKey: "test",
        objectStorageRegion: "us-east-1",
        objectStorageForcePathStyle: true,
      });
      const keys = async () =>
        (
          await shared.admin<
            { key_id: string; next_key_id: string; next_published_at: Date | null }[]
          >`select key_id, next_key_id, next_published_at from organization_identity_issuers
            where account_id = ${accountId}::uuid`
        )[0]!;
      const jwks = `/issuer/v1/organizations/${accountId}/identity/jwks.json`;

      // The first save creates the key and writes it with its next key.
      const saved = await send(
        owner,
        "PUT",
        `/v1/workspaces/${workspaceId}/cloud-identities/azure`,
        azureBody,
      );
      expect(saved.status, saved.text).toBe(200);
      const created = await keys();
      expect(created.next_published_at).not.toBeNull();
      expect(written.get(jwks)).toContain(created.next_key_id);

      // A bucket that refuses the write stops the rotation: the next key
      // must be where clouds read it before it signs.
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      refuse = true;
      const refused = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(refused.status).toBe(409);
      expect(refused.text).toContain("next key must be published first");
      expect((await keys()).key_id).toBe(created.key_id);

      // A next key never written waits a day from its first write.
      refuse = false;
      await shared.admin`update organization_identity_issuers
        set next_published_at = null where account_id = ${accountId}::uuid`;
      const tooSoon = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(tooSoon.status).toBe(409);
      expect(tooSoon.text).toContain("Rotate after");
      expect((await keys()).next_published_at).not.toBeNull();

      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      const rotated = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(rotated.status, rotated.text).toBe(200);
      const after = await keys();
      expect(after.key_id).toBe(created.next_key_id);
      expect(after.next_published_at).not.toBeNull();
      expect(written.get(jwks)).toContain(after.next_key_id);
      expect(written.get(jwks)).toContain(created.key_id);

      // A copy that lost the next key (an older write landing last) is
      // written again, and the next key waits a day from then.
      written.set(jwks, JSON.stringify({ keys: [] }));
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      const stale = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(stale.status).toBe(409);
      expect(stale.text).toContain(`did not list the next key ${after.next_key_id}`);
      expect(stale.text).toContain("Rotate after");
      expect(written.get(jwks)).toContain(after.next_key_id);
      expect((await keys()).key_id).toBe(after.key_id);

      // A public URL that can't be read proves nothing, even after a
      // successful write and a full day: the active key stays.
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      unreadable = true;
      const unknown = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(unknown.status).toBe(409);
      expect(unknown.text).toContain(`could not read`);
      expect((await keys()).next_published_at).toBeNull();
      expect((await keys()).key_id).toBe(after.key_id);
      // That write may have repaired a lost key: once the URL answers again,
      // the next key still waits a day from the write.
      unreadable = false;
      const retried = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(retried.status).toBe(409);
      expect(retried.text).toContain("Rotate after");
      expect((await keys()).key_id).toBe(after.key_id);

      // A complete write the public URL doesn't serve yet starts nothing: the
      // day starts when the key first shows there, however old the write.
      await shared.admin`update organization_identity_issuers
        set next_published_at = null where account_id = ${accountId}::uuid`;
      serveStale = true;
      const lagPublish = await send(
        owner,
        "POST",
        `/v1/organizations/${accountId}/identity/publish`,
      );
      expect(lagPublish.status, lagPublish.text).toBe(200);
      expect(JSON.parse(lagPublish.text).message).toContain("does not list the next key yet");
      const lagging = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(lagging.status).toBe(409);
      expect(lagging.text).toContain(`does not list the next key ${after.next_key_id} yet`);
      expect(written.get(jwks)).toContain(after.next_key_id);
      expect((await keys()).next_published_at).toBeNull();
      serveStale = false;
      const visible = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(visible.status).toBe(409);
      expect(visible.text).toContain("Rotate after");
      expect((await keys()).key_id).toBe(after.key_id);

      // A partial write that restores the lost key but fails on the
      // discovery documents leaves it unpublished: no retry promotes it.
      written.set(jwks, JSON.stringify({ keys: [] }));
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      refuseDiscovery = true;
      const partial = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(partial.status).toBe(409);
      expect(partial.text).toContain("next key must be published first");
      expect(written.get(jwks)).toContain(after.next_key_id);
      expect((await keys()).next_published_at).toBeNull();
      const partialRetry = await send(
        owner,
        "POST",
        `/v1/organizations/${accountId}/identity/rotate`,
      );
      expect(partialRetry.status).toBe(409);
      expect((await keys()).key_id).toBe(after.key_id);
      refuseDiscovery = false;
      const recovered = await send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      expect(recovered.status).toBe(409);
      expect(recovered.text).toContain("Rotate after");
      expect((await keys()).key_id).toBe(after.key_id);

      // Publishing again repairs a lost key the same way: its day restarts.
      written.set(jwks, JSON.stringify({ keys: [] }));
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      const republished = await send(
        owner,
        "POST",
        `/v1/organizations/${accountId}/identity/publish`,
      );
      expect(republished.status, republished.text).toBe(200);
      expect(written.get(jwks)).toContain(after.next_key_id);
      const afterPublish = await send(
        owner,
        "POST",
        `/v1/organizations/${accountId}/identity/rotate`,
      );
      expect(afterPublish.status).toBe(409);
      expect(afterPublish.text).toContain("Rotate after");
      expect((await keys()).key_id).toBe(after.key_id);
    } finally {
      bucket.stop(true);
    }
  });

  test("an install whose operator copies the issuer rotates once clouds can read the next key", async () => {
    const copied = new Map<string, string>();
    const issuer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        const body = copied.get(new URL(request.url).pathname);
        return body === undefined ? new Response("", { status: 404 }) : new Response(body);
      },
    });
    try {
      const { app, send, owner, accountId, workspaceId } = await signedInOrganization({
        identityIssuerUrl: `http://127.0.0.1:${issuer.port}/issuer`,
      });
      const saved = await send(
        owner,
        "PUT",
        `/v1/workspaces/${workspaceId}/cloud-identities/azure`,
        azureBody,
      );
      expect(saved.status, saved.text).toBe(200);
      // Nothing is copied yet, so the next key counts as unpublished.
      const [created] = await shared.admin<
        { key_id: string; next_key_id: string; next_published_at: Date | null }[]
      >`select key_id, next_key_id, next_published_at from organization_identity_issuers
        where account_id = ${accountId}::uuid`;
      expect(created!.next_published_at).toBeNull();
      const rotate = () => send(owner, "POST", `/v1/organizations/${accountId}/identity/rotate`);
      const notCopied = await rotate();
      expect(notCopied.status).toBe(409);
      expect(notCopied.text).toContain(`does not list the next key ${created!.next_key_id}`);

      // The operator copies the deployment's own documents; the day starts.
      const path = `/v1/organizations/${accountId}/identity/jwks.json`;
      copied.set(`/issuer${path}`, await (await app.request(path)).text());
      const tooSoon = await rotate();
      expect(tooSoon.status).toBe(409);
      expect(tooSoon.text).toContain("Rotate after");

      // A copy that loses the key starts its day again once it lists it.
      const documents = copied.get(`/issuer${path}`)!;
      copied.delete(`/issuer${path}`);
      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      const lost = await rotate();
      expect(lost.status).toBe(409);
      expect(lost.text).toContain(`does not list the next key ${created!.next_key_id}`);
      copied.set(`/issuer${path}`, documents);
      const recopied = await rotate();
      expect(recopied.status).toBe(409);
      expect(recopied.text).toContain("Rotate after");

      await shared.admin`update organization_identity_issuers
        set next_published_at = now() - interval '25 hours' where account_id = ${accountId}::uuid`;
      const rotated = await rotate();
      expect(rotated.status, rotated.text).toBe(200);
      expect(JSON.parse(rotated.text)).toMatchObject({
        promoted: true,
        signingKeyId: created!.next_key_id,
      });
    } finally {
      issuer.stop(true);
    }
  });
});
