import { afterAll, beforeAll, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  accountPermissionsForOrganizationRole,
  createDb,
  ensureManagedAccessForUser,
  enqueueBillingCreditNotification,
  type DbClient,
} from "@opengeni/db";
import {
  deliverBillingCreditNotification,
  stampDelegatedHumanAuthorization,
  type ApiRouteDeps,
  type ManagedEmailTransport,
} from "@opengeni/core";
import type { Permission } from "@opengeni/contracts";
import { registerBillingRoutes } from "../src/routes/billing";
import { startBillingCreditNotificationDelivery } from "../src/billing-credit-notifications";

let fixture: RestrictedRuntimeTestDatabase | null = null,
  client: DbClient | null = null;
beforeAll(async () => {
  fixture = await acquireRestrictedRuntimeTestDatabase("credit-alert-api", "credit_alert_api");
  if (!fixture) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(fixture.appUrl, { searchPath: fixture.schema, max: 4 });
}, 180_000);
afterAll(async () => {
  await client?.close();
  await fixture?.release();
}, 180_000);

async function organization() {
  const id = crypto.randomUUID();
  await fixture!
    .admin`insert into auth_users(id,name,email,email_verified) values(${id},'Alert admin',${`${id}@example.test`},true)`;
  const access = await ensureManagedAccessForUser(client!.db, {
    userId: id,
    email: `${id}@example.test`,
    name: "Alert admin",
  });
  return { accountId: access.defaultAccountId!, subjectId: `user:${id}` };
}

test("real billing HTTP settings require current organization billing authority and round-trip micros", async () => {
  if (!client) return;
  const org = await organization();
  const app = new Hono();
  registerBillingRoutes(app, {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed" }),
    managedAuth: null,
  } as ApiRouteDeps);
  const call = async (method: string, path: string, permissions: Permission[], body?: unknown) => {
    const request = new Request(`http://api.test${path}`, {
      method,
      ...(body
        ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    stampDelegatedHumanAuthorization(request, {
      organizationId: org.accountId,
      subjectId: org.subjectId,
      permissions,
      workspaceScope: { kind: "all" },
    });
    return app.fetch(request);
  };
  const path = `/v1/billing/alerts?accountId=${org.accountId}`;
  const initial = await call("GET", path, ["billing:read"]);
  expect(initial.status).toBe(200);
  expect(await initial.json()).toEqual({
    accountId: org.accountId,
    lowBalanceThresholdMicros: 10_000_000,
    unusualSpendAlertsEnabled: true,
  });
  const settings = { accountId: org.accountId, lowBalanceThresholdMicros: 25_000_000 };
  expect((await call("PUT", "/v1/billing/alerts", ["billing:read"], settings)).status).toBe(403);
  expect(
    (
      await call("PUT", "/v1/billing/alerts", ["billing:read"], {
        accountId: org.accountId,
        unusualSpendAlertsEnabled: false,
      })
    ).status,
  ).toBe(403);
  // The switch alone: the threshold keeps its value.
  const off = await call("PUT", "/v1/billing/alerts", ["billing:manage"], {
    accountId: org.accountId,
    unusualSpendAlertsEnabled: false,
  });
  expect(off.status).toBe(200);
  expect(await off.json()).toEqual({
    accountId: org.accountId,
    lowBalanceThresholdMicros: 10_000_000,
    unusualSpendAlertsEnabled: false,
  });
  // A client from before the switch sends only the threshold; the switch stays off.
  const changed = await call("PUT", "/v1/billing/alerts", ["billing:manage"], settings);
  expect(changed.status).toBe(200);
  expect(await changed.json()).toEqual({ ...settings, unusualSpendAlertsEnabled: false });
  expect(await (await call("GET", path, ["billing:read"])).json()).toEqual({
    ...settings,
    unusualSpendAlertsEnabled: false,
  });
  for (const bad of [{ unusualSpendAlertsEnabled: "false" }, { unknownSetting: true }])
    expect(
      (await call("PUT", "/v1/billing/alerts", ["billing:manage"], { ...settings, ...bad })).status,
    ).toBe(400);
  expect(
    (
      await call("PUT", "/v1/billing/alerts", ["billing:manage"], {
        ...settings,
        lowBalanceThresholdMicros: -1,
      })
    ).status,
  ).toBe(400);
  expect(
    (await call("GET", `/v1/billing/alerts?accountId=${crypto.randomUUID()}`, ["billing:read"]))
      .status,
  ).toBe(403);
  // A setting-free update writes nothing and reports the stored settings.
  const unchanged = await call("PUT", "/v1/billing/alerts", ["billing:manage"], {
    accountId: org.accountId,
  });
  expect(unchanged.status).toBe(200);
  expect(await unchanged.json()).toEqual({ ...settings, unusualSpendAlertsEnabled: false });
  // Managing billing in one organization grants nothing in another.
  const other = await organization();
  expect(
    (
      await call("PUT", "/v1/billing/alerts", ["billing:manage"], {
        accountId: other.accountId,
        unusualSpendAlertsEnabled: false,
      })
    ).status,
  ).toBe(403);
  const [otherRow] = await fixture!
    .admin`select count(*)::int as n from billing_credit_alert_settings where account_id=${other.accountId} and not unusual_spend_alerts_enabled`;
  expect(otherRow!.n).toBe(0);
  // Admins read billing alert settings and change the unusual-spend switch, as
  // they change the organization's other settings (an agent acting as them
  // needs account:admin in its access setting), but not the threshold.
  await fixture!
    .admin`update organization_memberships set role='admin' where account_id=${org.accountId} and subject_id=${org.subjectId}`;
  const adminPermissions = accountPermissionsForOrganizationRole("admin");
  expect(adminPermissions).not.toContain("billing:manage");
  const asAdministrator: Permission[] = [...adminPermissions, "account:admin"];
  expect((await call("GET", path, adminPermissions)).status).toBe(200);
  const switched = await call("PUT", "/v1/billing/alerts", asAdministrator, {
    accountId: org.accountId,
    unusualSpendAlertsEnabled: true,
  });
  expect(switched.status).toBe(200);
  expect(await switched.json()).toEqual({ ...settings, unusualSpendAlertsEnabled: true });
  for (const body of [
    { accountId: org.accountId, lowBalanceThresholdMicros: 5_000_000 },
    {
      accountId: org.accountId,
      lowBalanceThresholdMicros: 5_000_000,
      unusualSpendAlertsEnabled: false,
    },
  ])
    expect((await call("PUT", "/v1/billing/alerts", asAdministrator, body)).status).toBe(403);
  // Without account:admin in the agent's access setting, the admin's role doesn't count.
  const withoutAdmin = await call("PUT", "/v1/billing/alerts", adminPermissions, {
    accountId: org.accountId,
    unusualSpendAlertsEnabled: false,
  });
  expect(withoutAdmin.status).toBe(403);
  // The refusal names the permission that agent is missing, not billing.
  expect(await withoutAdmin.text()).toContain("manage this organization");
  // An admin of one organization changes nothing in another.
  expect(
    (
      await call("PUT", "/v1/billing/alerts", asAdministrator, {
        accountId: other.accountId,
        unusualSpendAlertsEnabled: false,
      })
    ).status,
  ).toBe(403);
  expect(await (await call("GET", path, adminPermissions)).json()).toEqual({
    ...settings,
    unusualSpendAlertsEnabled: true,
  });
  // A plain member changes neither.
  await fixture!
    .admin`update organization_memberships set role='member' where account_id=${org.accountId} and subject_id=${org.subjectId}`;
  expect(
    (
      await call("PUT", "/v1/billing/alerts", asAdministrator, {
        accountId: org.accountId,
        unusualSpendAlertsEnabled: false,
      })
    ).status,
  ).toBe(403);
  expect((await call("GET", path, ["billing:read"])).status).toBe(403);
});

test("credit spend per day counts every debit the spending notice counts, for billing readers only", async () => {
  if (!client) return;
  const org = await organization();
  const app = new Hono();
  registerBillingRoutes(app, {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed" }),
    managedAuth: null,
  } as ApiRouteDeps);
  const get = async (path: string, permissions: Permission[]) => {
    const request = new Request(`http://api.test${path}`);
    stampDelegatedHumanAuthorization(request, {
      organizationId: org.accountId,
      subjectId: org.subjectId,
      permissions,
      workspaceScope: { kind: "all" },
    });
    return app.fetch(request);
  };
  const row = async (micros: number, type: string, at: string) => {
    await fixture!
      .admin`insert into credit_ledger_entries(account_id,amount_micros,type,source_type,source_id,idempotency_key,created_at)
      values(${org.accountId},${micros},${type},'credit-spend-test',${crypto.randomUUID()},${crypto.randomUUID()},${at}::timestamptz)`;
  };
  await row(100_000_000, "credit_topup", "2026-12-05T09:00:00Z");
  await row(-2_000_000, "model_usage_debit", "2026-12-05T10:00:00Z");
  await row(-9_000_000, "model_usage_debit", "2026-12-07T12:30:00Z");
  // Images and video are credit spend too, as the notice counts them.
  await row(-4_000_000, "video_generation_debit", "2026-12-07T12:40:00Z");
  await row(-500_000, "image_generation_debit", "2026-12-07T09:00:00Z");
  // Accounting movements are not spend.
  await row(-3_000_000, "credit_dispute_hold", "2026-12-07T12:45:00Z");
  await row(-1_000_000, "plan_credit_expiry", "2026-12-07T12:50:00Z");
  // Outside the window.
  await row(-7_000_000, "model_usage_debit", "2026-12-08T00:00:00Z");

  const path = `/v1/billing/credit-spend?accountId=${org.accountId}&from=2026-11-24&to=2026-12-07&hourEndingAt=2026-12-07T13:07:30Z`;
  // Workspace administration alone never reads organization spend.
  expect((await get(path, ["workspace:admin", "workspace:read"])).status).toBe(403);
  const response = await get(path, ["billing:read"]);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({
    accountId: org.accountId,
    from: "2026-11-24",
    to: "2026-12-07",
    // Debits without a chat are spend from "other" sources.
    days: [
      {
        day: "2026-12-05",
        spendMicros: 2_000_000,
        nonModelMicros: 0,
        sources: [{ source: "other", spendMicros: 2_000_000, workerMicros: 0 }],
      },
      {
        day: "2026-12-07",
        spendMicros: 13_500_000,
        nonModelMicros: 4_500_000,
        sources: [{ source: "other", spendMicros: 13_500_000, workerMicros: 0 }],
      },
    ],
    hour: {
      start: "2026-12-07T12:07:30.000Z",
      end: "2026-12-07T13:07:30.000Z",
      spendMicros: 13_000_000,
      nonModelMicros: 4_000_000,
      sources: [{ source: "other", spendMicros: 13_000_000, workerMicros: 0 }],
    },
  });
  // Bounded: at most 31 days, real days only, nothing unknown.
  for (const bad of [
    "from=2026-10-01&to=2026-12-07",
    "from=2026-12-07&to=2026-12-01",
    "from=2026-02-30&to=2026-03-01",
    "from=2026-12-01&to=2026-12-07&groupBy=person",
    // PostgreSQL has no year zero: a 400, not a failed cast.
    "from=0000-01-01&to=0000-01-01",
    "from=0001-01-01&to=0001-01-01&hourEndingAt=0001-01-01T00:30:00Z",
  ])
    expect(
      (await get(`/v1/billing/credit-spend?accountId=${org.accountId}&${bad}`, ["billing:read"]))
        .status,
    ).toBe(400);
  expect(
    (
      await get(
        `/v1/billing/credit-spend?accountId=${crypto.randomUUID()}&from=2026-12-01&to=2026-12-07`,
        ["billing:read"],
      )
    ).status,
  ).toBe(403);
  await fixture!
    .admin`update organization_memberships set role='member' where account_id=${org.accountId} and subject_id=${org.subjectId}`;
  expect((await get(path, ["billing:read"])).status).toBe(403);
});

test("billing notices are dismissed over HTTP with billing authority and leave the inbox listing", async () => {
  if (!client) return;
  const org = await organization();
  const app = new Hono();
  registerBillingRoutes(app, {
    db: client.db,
    settings: testSettings({ productAccessMode: "managed" }),
    managedAuth: null,
  } as ApiRouteDeps);
  const call = async (method: string, path: string, permissions: Permission[]) => {
    const request = new Request(`http://api.test${path}`, { method });
    stampDelegatedHumanAuthorization(request, {
      organizationId: org.accountId,
      subjectId: org.subjectId,
      permissions,
      workspaceScope: { kind: "all" },
    });
    return app.fetch(request);
  };
  const raise = () =>
    enqueueBillingCreditNotification(client!.db, {
      accountId: org.accountId,
      operationKey: crypto.randomUUID(),
      kind: "unusual_spend",
      details: { availableBalanceMicros: 5_000_000, lastHourSpendMicros: 10_740_000 },
    });
  await raise();
  const latest = await raise();
  const list = `/v1/billing/notifications?accountId=${org.accountId}`;
  const listed = async () =>
    ((await (await call("GET", list, ["billing:read"])).json()) as { notifications: unknown[] })
      .notifications;
  expect(await listed()).toHaveLength(2);
  const dismiss = (id: string, permissions: Permission[]) =>
    call("POST", `/v1/billing/notifications/${id}/dismiss?accountId=${org.accountId}`, permissions);
  expect((await dismiss(latest, [])).status).toBe(403);
  expect((await dismiss("not-a-uuid", ["billing:read"])).status).toBe(400);
  const dismissed = await dismiss(latest, ["billing:read"]);
  expect(dismissed.status).toBe(200);
  expect(await dismissed.json()).toEqual({ ok: true });
  expect(await listed()).toEqual([]);
  // Settle this test's emails so a later delivery pump never picks them up.
  await fixture!
    .admin`update billing_credit_notification_deliveries set status='suppressed' where account_id=${org.accountId} and status='pending'`;
});

test("provider accepted-but-reply-lost retries the same key once, then records success", async () => {
  if (!client) return;
  const org = await organization();
  await enqueueBillingCreditNotification(client.db, {
    accountId: org.accountId,
    operationKey: "test:unknown",
    kind: "topup_failed",
    details: { availableBalanceMicros: 0, amountMicros: 20_000_000 },
  });
  const accepted = new Set<string>();
  const attempts: string[] = [];
  let loseReply = true;
  const transport: ManagedEmailTransport = {
    sender: "sender@example.test",
    idempotency: { scope: "fake-durable-v1", retentionSeconds: 86400 },
    send: async (message) => {
      attempts.push(message.idempotencyKey!);
      accepted.add(message.idempotencyKey!);
      if (loseReply) {
        loseReply = false;
        throw new Error("reply lost after provider acceptance");
      }
      return { status: "sent", providerMessageId: "provider-accepted" };
    },
  };
  const input = { db: client.db, accountId: org.accountId, transport, appUrl: "https://app.test" };
  expect(await deliverBillingCreditNotification(input)).toBe(true);
  const [unknown] = await fixture!
    .admin`select status from billing_credit_notification_deliveries where account_id=${org.accountId}`;
  expect(unknown!.status).toBe("outcome_unknown");
  await fixture!
    .admin`update billing_credit_notification_deliveries set next_attempt_at=now()-interval '1 minute' where account_id=${org.accountId}`;
  expect(await deliverBillingCreditNotification(input)).toBe(true);
  expect(accepted.size).toBe(1);
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).toBe(attempts[1]);
  expect(await deliverBillingCreditNotification(input)).toBe(false);
});

test("the server-owned pump discovers and settles a durable notice before shutdown", async () => {
  if (!client) return;
  const org = await organization();
  const notificationId = await enqueueBillingCreditNotification(client.db, {
    accountId: org.accountId,
    operationKey: "test:pump",
    kind: "topup_success",
    details: { availableBalanceMicros: 20_000_000, amountMicros: 20_000_000 },
  });
  let sent!: () => void;
  const delivered = new Promise<void>((resolve) => {
    sent = resolve;
  });
  let calls = 0;
  const stop = startBillingCreditNotificationDelivery(
    client.db,
    {
      sender: "sender@example.test",
      idempotency: { scope: "pump-durable-v1", retentionSeconds: 86400 },
      send: async () => {
        calls++;
        sent();
        return { status: "sent", providerMessageId: "pump-provider-accepted" };
      },
    },
    "https://app.test",
  );
  try {
    await delivered;
  } finally {
    await stop();
  }
  expect(calls).toBe(1);
  const [row] = await fixture!.admin`
    select status,provider_message_id from billing_credit_notification_deliveries
    where notification_id=${notificationId}::uuid`;
  expect(row).toEqual({ status: "sent", provider_message_id: "pump-provider-accepted" });
});

test("a delivered email names the organization, host and a long workspace cut on whole characters", async () => {
  if (!client) return;
  const org = await organization();
  const family = "👩‍👩‍👧";
  const workspaceId = crypto.randomUUID();
  await fixture!.admin`update managed_accounts set name='Pronta' where id=${org.accountId}`;
  await fixture!.admin`insert into workspaces (id, account_id, name)
    values (${workspaceId}, ${org.accountId}, ${`Team ${family.repeat(100)}`})`;
  await fixture!
    .admin`insert into credit_ledger_entries(account_id,workspace_id,amount_micros,type,source_type,source_id,idempotency_key)
    values(${org.accountId},${workspaceId},-12000000,'model_usage_debit','credit-alert-test',${crypto.randomUUID()},${crypto.randomUUID()})`;
  await enqueueBillingCreditNotification(client.db, {
    accountId: org.accountId,
    operationKey: "test:email-context",
    kind: "unusual_spend",
    details: { availableBalanceMicros: 20_000_000, lastHourSpendMicros: 12_000_000 },
  });
  const sent: { subject: string; text: string; html: string }[] = [];
  const delivered = await deliverBillingCreditNotification({
    db: client.db,
    accountId: org.accountId,
    appUrl: "https://staging.app.test",
    environment: "azure-managed",
    transport: {
      sender: "sender@example.test",
      idempotency: { scope: "context-durable-v1", retentionSeconds: 86400 },
      send: async (message) => {
        sent.push(message);
        return { status: "sent", providerMessageId: "context-accepted" };
      },
    },
  });
  expect(delivered).toBe(true);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.subject).toBe("[staging.app.test] Unusual credit spending in Pronta");
  // 79 whole characters ("Team " is five), then the ellipsis.
  expect(sent[0]!.text).toContain(
    `Top spending in that hour:\n- Team ${family.repeat(74)}…: $12.00`,
  );
  expect(sent[0]!.html).toContain(`&amp;workspace=${workspaceId}"`);
});
