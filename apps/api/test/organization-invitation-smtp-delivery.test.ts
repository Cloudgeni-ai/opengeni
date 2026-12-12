import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import {
  createManagedEmailTransport,
  type ManagedEmailObservability,
} from "../src/auth/managed-email";
import { SMTP_IDEMPOTENCY_SCOPE, smtpMessageId } from "../src/auth/managed-email-smtp";
import { registerOrganizationMembershipRoutes } from "../src/routes/organization-memberships";
import {
  generateSmtpFixtureCredentials,
  startSmtpFixture,
  type SmtpFixture,
  type SmtpFixtureOptions,
} from "./helpers/smtp-fixture";

// The invited-user delivery ledger (migration 0351) driven end to end by the
// real SMTP transport against a loopback SMTP server and real PostgreSQL.

const SENDER = "Example Invites <invites@mail.example.test>";
/** How the API answers a retry the ledger refuses until an operator reconciles. */
const REFUSED = 409;
const RELAY_PASSWORD = "fixture-relay-PASSWORD-never-stored";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;
let relay: SmtpFixture | null = null;
let userId = "";
let accountId = "";
/** The relay's script; the fixture reads it on every use. */
const script: SmtpFixtureOptions = {};
const logged: string[] = [];
const observability: ManagedEmailObservability = {
  warn: (text, attributes = {}) => logged.push(JSON.stringify([text, attributes])),
  error: (text, attributes = {}) => logged.push(JSON.stringify([text, attributes])),
};

function resetScript(next: Partial<SmtpFixtureOptions> = {}): void {
  delete script.replies;
  delete script.afterMessage;
  delete script.dropOnData;
  delete script.onConnection;
  Object.assign(script, next);
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-organization-invitation-smtp");
  if (!shared) return;
  const credentials = await generateSmtpFixtureCredentials();
  Object.assign(script, {
    credentials,
    startTls: true,
    pipelining: true,
    auth: { username: "relay-user", password: RELAY_PASSWORD },
  });
  relay = await startSmtpFixture(script);

  client = createDb(shared.appUrl);
  userId = `invitation-smtp-${crypto.randomUUID()}`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Organization owner', ${email}, true)`;
  await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email,
    name: "Organization owner",
    emailVerified: true,
  });
  await shared.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at,
      identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;

  const settings = testSettings({
    productAccessMode: "managed",
    publicBaseUrl: "http://opengeni.test",
    betterAuthSecret: "organization-invitation-smtp-secret-at-least-32-bytes",
    managedEmailDelivery: "smtp",
    emailFrom: SENDER,
    smtpHost: "localhost",
    smtpPort: relay.port,
    smtpTlsMode: "starttls",
    smtpTlsCaCertificateBase64: credentials.cert.toString("base64"),
    smtpUsername: "relay-user",
    smtpPassword: RELAY_PASSWORD,
    smtpConnectTimeoutMs: 5_000,
    smtpSocketTimeoutMs: 5_000,
    smtpSendTimeoutMs: 10_000,
  });
  app = new Hono();
  registerOrganizationMembershipRoutes(app, {
    db: client.db,
    settings,
    managedAuth: {
      api: {
        getSession: async () => ({
          headers: new Headers(),
          response: {
            session: { id: authSessionId },
            user: { id: userId, email, name: "Organization owner", emailVerified: true },
          },
        }),
      },
    } as never,
    managedEmailTransport: createManagedEmailTransport(settings, observability),
  } as ApiRouteDeps);

  const memberships = await app.request("http://x/v1/organization-memberships", {
    headers: { cookie: "session=present" },
  });
  accountId = ((await memberships.json()) as { memberships: Array<{ organizationId: string }> })
    .memberships[0]!.organizationId;
}, 180_000);

afterAll(async () => {
  await relay?.stop().catch(() => undefined);
  if (shared && accountId) {
    await shared.admin`delete from managed_accounts where id = ${accountId}`.catch(() => undefined);
  }
  if (shared && userId) {
    await shared.admin`delete from auth_users where id = ${userId}`.catch(() => undefined);
  }
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

type Delivery = {
  id: string;
  state: string;
  attemptCount: number;
  errorClass: string | null;
  retryState: string;
};

async function invite(targetEmail: string) {
  const response = await app!.request(`http://x/v1/organizations/${accountId}/invitations`, {
    method: "POST",
    headers: { cookie: "session=present", "content-type": "application/json" },
    body: JSON.stringify({
      email: targetEmail,
      name: "Invited teammate",
      initialWorkspaceIds: [],
      role: "member",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      operationId: crypto.randomUUID(),
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string; status: string; delivery: Delivery };
}

async function retry(invitationId: string, operationId = crypto.randomUUID()) {
  return await app!.request(
    `http://x/v1/organizations/${accountId}/invitations/${invitationId}/delivery/retry`,
    {
      method: "POST",
      headers: { cookie: "session=present", "content-type": "application/json" },
      body: JSON.stringify({ operationId }),
    },
  );
}

async function journal(deliveryId: string) {
  const [delivery] = await shared!.admin`
    select to_jsonb(d) as row from organization_user_setup_deliveries d where d.id = ${deliveryId}`;
  const attempts = await shared!.admin`
    select to_jsonb(a) as row from organization_user_setup_delivery_attempts a
    where a.delivery_id = ${deliveryId} order by a.attempt_number`;
  return {
    delivery: delivery!.row as Record<string, unknown>,
    attempts: attempts.map((attempt) => attempt.row as Record<string, unknown>),
  };
}

function bearerIn(raw: string): string {
  // The body is quoted-printable: undo soft line breaks and =3D before reading the link.
  const text = raw.replace(/=\r\n/g, "").replace(/=3D/g, "=");
  const token = /setup-account#token=([A-Za-z0-9_-]{20,})/.exec(text)?.[1];
  if (!token) throw new Error("The delivered message carries no setup link");
  return token;
}

describe("invited-user delivery over SMTP", () => {
  test("an accepted message settles as sent, and the journal holds digests only", async () => {
    if (!app || !shared || !relay) return;
    resetScript();
    const targetEmail = `smtp-sent-${crypto.randomUUID()}@example.test`;
    const before = relay.received.length;

    const invitation = await invite(targetEmail);

    expect(invitation.delivery).toMatchObject({
      state: "sent",
      attemptCount: 1,
      errorClass: null,
      retryState: "unavailable",
    });
    expect(relay.received).toHaveLength(before + 1);
    const message = relay.received.at(-1)!;
    expect(message.secure).toBe(true);
    expect(message.rcptTo).toEqual([targetEmail]);
    const bearer = bearerIn(message.raw);

    const { delivery, attempts } = await journal(invitation.delivery.id);
    expect(delivery.provider_idempotency_scope).toBe(SMTP_IDEMPOTENCY_SCOPE);
    expect(delivery.token_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(delivery.payload_digest).toMatch(/^[0-9a-f]{64}$/);
    // The provider message id is this deployment's own Message-ID.
    expect(delivery.provider_message_id).toBe(
      smtpMessageId(delivery.provider_key as string, "invites@mail.example.test"),
    );
    expect(message.raw).toContain(`Message-ID: ${delivery.provider_message_id as string}`);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ result: "sent" });
    const stored = JSON.stringify({ delivery, attempts });
    expect(stored).not.toContain(bearer);
    expect(stored).not.toContain("Accept invitation");
    expect(stored).not.toContain(RELAY_PASSWORD);
  }, 120_000);

  test("the provider_started marker and both digests are durable before the relay is contacted", async () => {
    if (!app || !shared || !relay) return;
    const targetEmail = `smtp-marker-${crypto.randomUUID()}@example.test`;
    let atConnection: Record<string, unknown> | undefined;
    resetScript({
      onConnection: async () => {
        const [row] = await shared!.admin`
          select d.state, d.token_digest, d.payload_digest, d.provider_idempotency_scope,
            d.provider_started_at is not null as delivery_started,
            a.provider_started_at is not null as attempt_started, a.result
          from organization_user_setup_deliveries d
          join organization_user_setup_delivery_attempts a on a.delivery_id = d.id
          where d.recipient_email = ${targetEmail}`;
        atConnection = row;
      },
    });

    await invite(targetEmail);

    expect(atConnection).toMatchObject({
      state: "pending",
      provider_idempotency_scope: SMTP_IDEMPOTENCY_SCOPE,
      delivery_started: true,
      attempt_started: true,
      result: null,
    });
    expect(atConnection!.token_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(atConnection!.payload_digest).toMatch(/^[0-9a-f]{64}$/);
  }, 120_000);

  test("a connection lost after the message is outcome_unknown and is never sent again", async () => {
    if (!app || !shared || !relay) return;
    resetScript({ afterMessage: "drop" });
    const targetEmail = `smtp-unknown-${crypto.randomUUID()}@example.test`;
    const receivedBefore = relay.received.length;

    const invitation = await invite(targetEmail);

    // No idempotency window exists, so reconciliation is required at once.
    expect(invitation.delivery).toMatchObject({
      state: "outcome_unknown",
      attemptCount: 1,
      errorClass: "smtp_connection_lost_after_data",
      retryState: "reconciliation_required",
    });
    expect(relay.received).toHaveLength(receivedBefore + 1);
    const bearer = bearerIn(relay.received.at(-1)!.raw);

    // The relay is healthy again, and the server still refuses to resend.
    resetScript();
    const connectionsBefore = relay.connectionCount();
    const refused = await retry(invitation.id);
    expect(refused.status).toBe(REFUSED);
    expect(relay.connectionCount()).toBe(connectionsBefore);
    expect(relay.received).toHaveLength(receivedBefore + 1);

    const { delivery, attempts } = await journal(invitation.delivery.id);
    expect(delivery).toMatchObject({ state: "outcome_unknown", attempt_count: 1 });
    expect(delivery.unresolved_provider_outcome_at).not.toBeNull();
    expect(delivery.provider_retry_safe_until).toBe(delivery.provider_retry_window_started_at);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      result: "outcome_unknown",
      error_class: "smtp_connection_lost_after_data",
    });
    // The log names the Message-ID to look for, and nothing private.
    const line = logged.find((entry) => entry.includes("smtp_connection_lost_after_data"));
    expect(line).toContain(
      smtpMessageId(delivery.provider_key as string, "invites@mail.example.test"),
    );
    for (const secret of [bearer, targetEmail, RELAY_PASSWORD]) {
      expect(logged.join("\n")).not.toContain(secret);
    }
    for (const secret of [bearer, RELAY_PASSWORD, "Accept invitation"]) {
      expect(JSON.stringify({ delivery, attempts })).not.toContain(secret);
    }

    // Revocation remains the way out, and it clears the unresolved outcome.
    await shared.admin`
      update organization_membership_invitations
      set status = 'revoked', revision = revision + 1, updated_at = clock_timestamp()
      where account_id = ${accountId} and id = ${invitation.id}`;
    const afterRevocation = await retry(invitation.id);
    expect(afterRevocation.status).toBe(200);
    expect(await afterRevocation.json()).toMatchObject({
      state: "revoked",
      retryState: "unavailable",
    });
    expect(relay.connectionCount()).toBe(connectionsBefore);
  }, 120_000);

  test("a refusal is failed and retryable, and the retry sends the same bearer under the same Message-ID", async () => {
    if (!app || !shared || !relay) return;
    // The relay takes the whole message and then declines it.
    resetScript({ replies: { endOfData: "451 4.3.0 temporary local problem" } });
    const targetEmail = `smtp-retry-${crypto.randomUUID()}@example.test`;
    const receivedBefore = relay.received.length;

    const invitation = await invite(targetEmail);

    expect(invitation.delivery).toMatchObject({
      state: "failed",
      attemptCount: 1,
      errorClass: "smtp_message_deferred",
      retryState: "available",
    });
    const first = relay.received.at(-1)!;

    resetScript();
    const retried = await retry(invitation.id);
    expect(retried.status).toBe(200);
    expect(await retried.json()).toMatchObject({
      id: invitation.delivery.id,
      state: "sent",
      attemptCount: 2,
      errorClass: null,
    });
    expect(relay.received).toHaveLength(receivedBefore + 2);
    const second = relay.received.at(-1)!;
    expect(bearerIn(second.raw)).toBe(bearerIn(first.raw));
    const messageId = (raw: string) => /^Message-ID: (<[^>]+>)/m.exec(raw)?.[1];
    expect(messageId(first.raw)).toBeTruthy();
    expect(messageId(second.raw)).toBe(messageId(first.raw));

    const { delivery, attempts } = await journal(invitation.delivery.id);
    expect(delivery.unresolved_provider_outcome_at).toBeNull();
    expect(attempts.map((attempt) => attempt.result)).toEqual(["failed", "sent"]);
  }, 120_000);

  test("a permanent recipient rejection is failed and stays retryable", async () => {
    if (!app || !shared || !relay) return;
    resetScript({ replies: { rcptTo: "550 5.1.1 mailbox unavailable" } });
    const targetEmail = `smtp-rejected-${crypto.randomUUID()}@example.test`;
    const receivedBefore = relay.received.length;

    const invitation = await invite(targetEmail);

    expect(invitation.delivery).toMatchObject({
      state: "failed",
      errorClass: "smtp_recipient_rejected",
      retryState: "available",
    });
    expect(relay.received).toHaveLength(receivedBefore);
  }, 120_000);

  test("revocation wins over an SMTP session that then succeeds", async () => {
    if (!app || !shared || !relay) return;
    const targetEmail = `smtp-revoked-${crypto.randomUUID()}@example.test`;
    resetScript({
      onConnection: async () => {
        await shared!.admin`
          update organization_membership_invitations
          set status = 'revoked', revision = revision + 1, updated_at = clock_timestamp()
          where account_id = ${accountId} and target_email = ${targetEmail}`;
      },
    });
    const acceptedBefore = relay.accepted.length;

    const invitation = await invite(targetEmail);

    // The relay accepted the message, and the settlement still records revoked.
    expect(relay.accepted).toHaveLength(acceptedBefore + 1);
    expect(invitation).toMatchObject({
      status: "revoked",
      delivery: { state: "revoked", retryState: "unavailable" },
    });
    const { delivery, attempts } = await journal(invitation.delivery.id);
    expect(delivery).toMatchObject({ state: "revoked", claim_holder_id: null });
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({ result: "revoked" });
  }, 120_000);
});
