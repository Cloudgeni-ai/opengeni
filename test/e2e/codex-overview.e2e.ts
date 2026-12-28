import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import AxeBuilder from "@axe-core/playwright";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import type { AccessContext } from "@opengeni/contracts";
import {
  claimCodexResetRedemption,
  createDb,
  encryptEnvironmentValue,
  fenceCodexResetRedemptionSend,
  synchronizeCanonicalHumanLoginBindings,
  type DbClient,
} from "@opengeni/db";
import { SUBSCRIPTION_CORE_CODEX } from "../../packages/db/src/subscription-core-codex-adapter";
import {
  completeSubscriptionCoreCodexResetRedemption,
  connectSubscriptionCoreCodexConnection,
  subscriptionCoreOperations,
  setSubscriptionCoreCodexPrimary,
  subscriptionCoreCodexResetAuthority,
  subscriptionCoreCodexResetCreditFence,
  withSessionRlsActorContext,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { freePort } from "@opengeni/testing/compose";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { waitFor } from "@opengeni/testing/process";
import { createApp } from "../../apps/api/src/app";

const repoRoot = new URL("../..", import.meta.url).pathname;
const RUN_ID = crypto.randomUUID();
const OWNER_USER_ID = `codex-quota-browser-owner-${RUN_ID}`;
const OWNER_COOKIE_VALUE = `codex-quota-browser-cookie-${RUN_ID}`;
const ROTATED_OWNER_COOKIE_VALUE = `codex-quota-browser-cookie-rotated-${RUN_ID}`;
const FINAL_OWNER_COOKIE_VALUE = `codex-quota-browser-cookie-final-${RUN_ID}`;
const OWNER_COOKIE = `better-auth.session_token=${OWNER_COOKIE_VALUE}`;
const EVIDENCE_DIR = process.env.OPENGENI_CODEX_QUOTA_EVIDENCE_DIR ?? "/tmp/codex-quota-evidence";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let browser: Browser;
let edge: ReturnType<typeof Bun.serve>;
let publicPort: number;
let defaultAccountId: string;
let workspaceId: string;
let detailedCredentialId: string;
let priorNonConsumingAttemptId: string;
let priorNonConsumingUpstreamKey: string;
let available = true;
const pageDiagnostics = new WeakMap<Page, string[]>();

const provider = {
  consumeBodies: [] as Array<{ redeem_request_id: string; credit_id: string }>,
  consumeAttempts: 0,
  overviewCalls: 0,
  activeOverviewCalls: 0,
  maxActiveOverviewCalls: 0,
  activeByRead: new Map<string, number>(),
  maxActiveByRead: 0,
  /** `read` names one provider read of one account, such as `usage:detailed`. */
  async trackOverview<T>(read: string, operation: () => Promise<T>): Promise<T> {
    provider.overviewCalls += 1;
    provider.activeOverviewCalls += 1;
    provider.maxActiveOverviewCalls = Math.max(
      provider.maxActiveOverviewCalls,
      provider.activeOverviewCalls,
    );
    const active = (provider.activeByRead.get(read) ?? 0) + 1;
    provider.activeByRead.set(read, active);
    provider.maxActiveByRead = Math.max(provider.maxActiveByRead, active);
    try {
      // Keep reads in flight long enough for organization account prefetches
      // and the workspace batch to overlap on a fast runner too. Accounts read
      // side by side with no shared budget; each route joins its own running
      // read of an account instead of starting another.
      await Bun.sleep(200);
      return await operation();
    } finally {
      provider.activeOverviewCalls -= 1;
      provider.activeByRead.set(read, (provider.activeByRead.get(read) ?? 1) - 1);
    }
  },
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = String(input);
    const account = new Headers(init?.headers).get("chatgpt-account-id") ?? "";
    if (url.endsWith("/wham/rate-limit-reset-credits/consume")) {
      const body = JSON.parse(String(init?.body)) as {
        redeem_request_id: string;
        credit_id: string;
      };
      provider.consumeBodies.push(body);
      if (provider.consumeAttempts++ === 0) {
        throw new Error("injected ambiguous provider timeout");
      }
      return json({ code: "already_redeemed", windows_reset: 2 });
    }
    if (url.endsWith("/wham/usage")) {
      return await provider.trackOverview(`usage:${account}`, async () => {
        if (account === "cached" || account === "error") {
          throw new Error(`${account} account is offline`);
        }
        const includeSummary = account !== "unsupported";
        return json({
          plan_type: "pro",
          rate_limit: {
            allowed: true,
            primary_window: {
              used_percent: account === "detailed" ? 81 : 20,
              reset_at: Math.floor(Date.now() / 1000) + 3600,
              limit_window_seconds: 18_000,
            },
            secondary_window: {
              used_percent: 12,
              reset_at: Math.floor(Date.now() / 1000) + 86_400,
              limit_window_seconds: 604_800,
            },
          },
          ...(includeSummary
            ? {
                rate_limit_reset_credits: {
                  available_count:
                    account === "detailed" && provider.consumeAttempts > 0
                      ? 0
                      : account === "capped"
                        ? 2
                        : 1,
                },
              }
            : {}),
        });
      });
    }
    if (url.endsWith("/wham/rate-limit-reset-credits")) {
      return await provider.trackOverview(`details:${account}`, async () => {
        if (account === "cached" || account === "error") {
          throw new Error(`${account} account is offline`);
        }
        if (account === "count-only") return new Response("", { status: 503 });
        if (account === "unsupported") return new Response("", { status: 404 });
        if (account === "capped") {
          return details(2, [credit("capped-credit", "available", "codex_rate_limits")]);
        }
        if (account === "unknown") {
          return details(1, [credit("unknown-credit", "future_status", "future_scope")]);
        }
        if (account === "detailed" && provider.consumeAttempts > 0) return details(0, []);
        return details(1, [
          credit("detailed-credit", "available", "codex_rate_limits", "Full reset"),
          credit("historical-credit", "redeemed", "codex_rate_limits", "Earlier reset"),
        ]);
      });
    }
    throw new Error(`unexpected provider request ${url}`);
  },
};

function credit(id: string, status: string, resetType: string, title?: string) {
  return {
    id,
    reset_type: resetType,
    status,
    granted_at: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
    title: title ?? null,
    description: "One earned provider reset",
  };
}

function details(availableCount: number, credits: unknown[]): Response {
  return json({ available_count: availableCount, credits });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function completePriorNoCreditAttempt(
  creditId: string,
  browserSessionHash: string,
): Promise<{ attemptId: string; upstreamIdempotencyKey: string }> {
  return await withSessionRlsActorContext(
    { subjectId: `user:${OWNER_USER_ID}`, initiatingHumanSubjectId: `user:${OWNER_USER_ID}` },
    async () => {
      const attemptId = crypto.randomUUID();
      const claimHolderId = crypto.randomUUID();
      const priorAttempt = await claimCodexResetRedemption(
        client.db,
        {
          id: attemptId,
          accountId: defaultAccountId,
          workspaceId,
          credentialId: detailedCredentialId,
          subjectId: `user:${OWNER_USER_ID}`,
          browserSessionHash,
          creditId,
          confirmationExpiresAt: new Date(Date.now() + 5 * 60_000),
          claimHolderId,
        },
        subscriptionCoreCodexResetAuthority,
        subscriptionCoreCodexResetCreditFence,
      );
      if (priorAttempt.kind !== "claimed") throw new Error("expected prior non-consuming claim");
      const priorFence = await fenceCodexResetRedemptionSend(
        client.db,
        {
          accountId: defaultAccountId,
          workspaceId,
          attemptId,
          claimHolderId,
          credentialId: detailedCredentialId,
          subjectId: `user:${OWNER_USER_ID}`,
          browserSessionHash,
        },
        subscriptionCoreCodexResetAuthority,
      );
      if (priorFence.kind !== "ready") throw new Error("expected prior non-consuming send fence");
      const priorCompletion = await completeSubscriptionCoreCodexResetRedemption(client.db, {
        accountId: defaultAccountId,
        workspaceId,
        attemptId,
        claimHolderId,
        outcome: "noCredit",
      });
      if (priorCompletion.attempt?.outcome !== "noCredit") {
        throw new Error("expected prior non-consuming completion");
      }
      return { attemptId, upstreamIdempotencyKey: priorAttempt.attempt.upstreamIdempotencyKey };
    },
  );
}

async function expectNoWcagAxeViolations(page: Page, include: string): Promise<void> {
  const report = await new AxeBuilder({ page })
    .include(include)
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    report.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      nodes: violation.nodes.map((node) => node.target),
    })),
  ).toEqual([]);
}

async function holdFirstAccountList(context: BrowserContext): Promise<() => void> {
  let pending = true;
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  await context.route("**/v1/workspaces/*/codex/accounts", async (route) => {
    if (pending && route.request().method() === "GET") {
      pending = false;
      // Keep the settings shell ahead of the account rows. This reproduces the
      // slow-runner ordering where a snapshot-style visibility check skipped
      // expansion before the toggle existed.
      await released;
    }
    await route.continue();
  });
  return release;
}

function trackPageDiagnostics(page: Page): void {
  const diagnostics: string[] = [];
  pageDiagnostics.set(page, diagnostics);
  page.on("console", (message) => diagnostics.push(`console.${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => diagnostics.push(`pageerror: ${error.stack ?? error.message}`));
  page.on("requestfailed", (request) =>
    diagnostics.push(
      `requestfailed: ${request.method()} ${request.url()} (${request.failure()?.errorText ?? "unknown"})`,
    ),
  );
  page.on("response", (response) => {
    if (response.status() >= 400) {
      diagnostics.push(
        `response: ${response.status()} ${response.request().method()} ${response.url()}`,
      );
    }
  });
}

function failureDiagnostics(page: Page): string {
  const diagnostics = pageDiagnostics.get(page) ?? [];
  const failures = diagnostics.filter(
    (diagnostic) =>
      diagnostic.startsWith("pageerror:") ||
      diagnostic.startsWith("requestfailed:") ||
      diagnostic.startsWith("response:") ||
      diagnostic.startsWith("console.error:"),
  );
  return (failures.length > 0 ? failures : diagnostics).slice(-10).join(" | ");
}

/** The shared workspace's page in Organization settings > Models names it in back links. */
const WORKSPACE_NAME = "Codex quota workspace";

/** A workspace's Models page: the Model providers section renders before the async account rows. */
async function waitForAccountsSection(page: Page): Promise<void> {
  try {
    await page
      .getByRole("heading", { name: "Model providers", exact: true })
      .waitFor({ timeout: 20_000 });
  } catch (error) {
    const [title, body] = await Promise.all([
      page.title().catch(() => "<unavailable>"),
      page
        .locator("body")
        .innerText()
        .catch(() => "<unavailable>"),
    ]);
    throw new Error(
      `Models Accounts section did not become visible. URL: ${page.url()}; diagnostics: ${failureDiagnostics(page)}; title: ${title}; body: ${body.slice(0, 2_000)}`,
      { cause: error },
    );
  }
}

function accountRow(page: Page, name: string) {
  return page.getByRole("button", { name, exact: true });
}

/** Opens a Codex account's own page from the Models list and returns its body. */
async function openCodexAccount(page: Page, name: string, activation: "click" | "tap" = "click") {
  const row = accountRow(page, name);
  // A turned-off account folds behind "Show N turned off" once a provider
  // lists several accounts.
  const showOff = page.getByRole("button", { name: /^Show \d+\sCodex accounts? turned off$/ });
  await row.or(showOff).first().waitFor();
  if (!(await row.isVisible())) {
    if (activation === "tap") await showOff.tap();
    else await showOff.click();
    await row.waitFor();
  }
  if (activation === "tap") await row.tap();
  else await row.click();
  await page
    .locator('[data-slot="detail-page-title"]')
    .filter({ hasText: name })
    .waitFor({ timeout: 20_000 });
  return page.locator('[data-slot="detail-page-body"]');
}

/** Back from an account page to the workspace's Models page. */
async function backToModels(page: Page, activation: "click" | "tap" = "click") {
  const back = page.getByRole("button", { name: WORKSPACE_NAME, exact: true });
  if (activation === "tap") await back.tap();
  else await back.click();
  await waitForAccountsSection(page);
}

async function openModels(page: Page): Promise<void> {
  await page.goto(
    // Every model setting lives on Organization settings > Models; this is the workspace's page there.
    `http://127.0.0.1:${publicPort}/workspaces/${workspaceId}/organization?section=models&workspace=${workspaceId}`,
    {
      waitUntil: "domcontentloaded",
    },
  );
  await waitForAccountsSection(page);
}

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_CODEX_QUOTA_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_CODEX_QUOTA_POSTGRES_APP_URL;
  if (!adminUrl || !appUrl) return await acquireSharedTestDatabase("codex-overview-e2e");
  await migrate(adminUrl);
  return {
    // Native verification provisions the non-superuser role before migration,
    // so migration GRANT blocks are authoritative. This e2e never needs a
    // superuser query handle after migration.
    admin: null as never,
    adminUrl,
    appUrl,
    release: async () => undefined,
  };
}

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) {
    throw new Error("Codex quota browser E2E requires real PostgreSQL; no skip is permitted");
  }
  // Current HTTP/browser coverage retains the enabled core cutover gate.
  client = createDb(shared.appUrl, { max: 16 });
  browser = await chromium.launch(
    process.env.OPENGENI_BROWSER_BIN
      ? { executablePath: process.env.OPENGENI_BROWSER_BIN }
      : undefined,
  );
  publicPort = await freePort();
  const publicOrigin = `http://127.0.0.1:${publicPort}`;
  const settings = testSettings({
    productAccessMode: "managed",
    publicBaseUrl: publicOrigin,
    betterAuthSecret: "codex-quota-browser-better-auth-secret-32-bytes",
    environmentsEncryptionKey: Buffer.alloc(32, 91).toString("base64"),
    codexSubscriptionEnabled: true,
  });
  const ownerSession = (suffix: string) => ({
    session: {
      id: `codex-quota-browser-session-${suffix}-${RUN_ID}`,
      userId: OWNER_USER_ID,
      expiresAt: new Date(Date.now() + 60_000),
    },
    user: {
      id: OWNER_USER_ID,
      name: "Codex quota Owner",
      email: `codex-quota-owner-${RUN_ID}@example.com`,
      emailVerified: true,
    },
  });
  await client.db.execute(sql`
    insert into auth_users (id, name, email, email_verified)
    values (
      ${OWNER_USER_ID},
      'Codex quota Owner',
      ${`codex-quota-owner-${RUN_ID}@example.com`},
      true
    )
  `);
  await client.db.execute(sql`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${OWNER_USER_ID}, 'credential', ${OWNER_USER_ID})
  `);
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, OWNER_USER_ID);
  for (const [suffix, token] of [
    ["initial", OWNER_COOKIE_VALUE],
    ["rotated", ROTATED_OWNER_COOKIE_VALUE],
    ["final", FINAL_OWNER_COOKIE_VALUE],
  ] as const) {
    await client.db.execute(sql`
      insert into auth_sessions (
        id, user_id, token, expires_at,
        identity_id, identity_revision, auth_revision
      ) values (
        ${`codex-quota-browser-session-${suffix}-${RUN_ID}`},
        ${OWNER_USER_ID},
        ${token},
        now() + interval '1 hour',
        ${identity.identityId},
        ${identity.identityRevision},
        ${identity.authRevision}
      )
    `);
  }
  const sessionForHeaders = (headers: Headers) => {
    const cookie = headers.get("cookie") ?? "";
    if (cookie.includes(FINAL_OWNER_COOKIE_VALUE)) return ownerSession("final");
    if (cookie.includes(ROTATED_OWNER_COOKIE_VALUE)) return ownerSession("rotated");
    if (cookie.includes(OWNER_COOKIE_VALUE)) return ownerSession("initial");
    return null;
  };
  const api = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
    managedAuth: {
      handler: async (request: Request) =>
        new URL(request.url).pathname.endsWith("/get-session")
          ? json(sessionForHeaders(request.headers))
          : new Response("not found", { status: 404 }),
      api: {
        getSession: async ({ headers }: { headers: Headers }) => ({
          headers: new Headers(),
          response: sessionForHeaders(headers),
        }),
      },
    } as any,
    codexFetch: provider.fetch.bind(provider) as typeof fetch,
  });

  const onboarding = await api.request("/v1/auth/organization-onboarding", {
    method: "POST",
    headers: { cookie: OWNER_COOKIE, "content-type": "application/json" },
    body: JSON.stringify({
      organizationName: "Codex quota organization",
      operationId: crypto.randomUUID(),
    }),
  });
  expect(onboarding.status).toBe(200);
  const access = await api.request("/v1/access/me", {
    headers: { cookie: OWNER_COOKIE },
  });
  expect(access.status).toBe(200);
  const context = (await access.json()) as AccessContext;
  const accountId = context.defaultAccountId!;
  defaultAccountId = accountId;
  // Self-service setup creates only the owner-only Personal workspace. This
  // administrative scenario therefore creates the shared workspace it needs.
  const workspace = await api.request("/v1/workspaces", {
    method: "POST",
    headers: { cookie: OWNER_COOKIE, "content-type": "application/json" },
    body: JSON.stringify({
      accountId,
      name: WORKSPACE_NAME,
    }),
  });
  expect(workspace.status).toBe(201);
  workspaceId = ((await workspace.json()) as { id: string }).id;

  const extensionBuild = Bun.spawn(["bun", "run", "build"], {
    cwd: `${repoRoot}/apps/browser-extension`,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const extensionBuildExit = await extensionBuild.exited;
  if (extensionBuildExit !== 0) {
    throw new Error(
      `Browser extension build failed: ${await new Response(extensionBuild.stderr).text()}`,
    );
  }

  const build = Bun.spawn(["bun", "run", "vite", "build"], {
    cwd: `${repoRoot}/apps/web`,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "/tmp",
      VITE_API_BASE_URL: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const buildExit = await build.exited;
  if (buildExit !== 0) {
    throw new Error(`Codex quota web build failed: ${await new Response(build.stderr).text()}`);
  }
  const webDist = `${repoRoot}/apps/web/dist`;
  edge = Bun.serve({
    hostname: "127.0.0.1",
    port: publicPort,
    idleTimeout: 60,
    fetch: async (request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/v1/") || url.pathname === "/healthz") {
        return await api.fetch(request);
      }
      const safePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const requested = safePath.includes("..") ? null : Bun.file(`${webDist}/${safePath}`);
      const asset =
        requested && (await requested.exists()) ? requested : Bun.file(`${webDist}/index.html`);
      return new Response(asset, { headers: { "content-type": asset.type } });
    },
  });

  const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
  for (const [externalId, label] of [
    ["detailed", "Detailed account"],
    ["count-only", "Count-only account"],
    ["capped", "Capped account"],
    ["unknown", "Unknown account"],
    ["unsupported", "Unsupported account"],
    ["error", "Error account"],
    ["cached", "Cached account"],
    ["unowned", "Unowned account"],
  ] as const) {
    const connected = await connectSubscriptionCoreCodexConnection(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      providerAccountId: externalId,
      providerSubjectId: `fixture:${externalId}`,
      accountEmail: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      subjectId: `user:${OWNER_USER_ID}`,
      label,
    });
    if (connected.kind !== "connected")
      throw new Error(`core fixture refused: ${connected.reason}`);
    if (externalId === "unowned")
      await shared.admin`update subscription_connections
      set connected_by_subject_id = null where id = ${connected.id}`;
    if (externalId === "detailed") detailedCredentialId = connected.id;
    if (externalId === "cached") {
      const old = new Date(Date.now() - 20 * 60_000);
      await subscriptionCoreOperations(
        SUBSCRIPTION_CORE_CODEX,
      ).recordSubscriptionCoreUsageObservation(
        client.db,
        { kind: "workspace", accountId, workspaceId, subjectId: `user:${OWNER_USER_ID}` },
        connected.id,
        {
          windows: [
            { id: "primary", usedPercent: 44, resetsAt: Date.now() + 60_000, status: "ok" },
            { id: "secondary", usedPercent: 22, resetsAt: Date.now() + 120_000, status: "ok" },
          ],
          modelCooldowns: {},
          exhaustedUntil: null,
          exhaustedKind: null,
          revision: 0,
          observedAt: old.getTime(),
          observedRefreshGeneration: 1,
          source: "usage_endpoint",
        },
      );
      await shared.admin`update subscription_connections
        set provider_state = provider_state || ${shared.admin.json({ resetCreditAvailableCount: 2, resetCreditsCheckedAt: old.toISOString() })}::jsonb
        where id = ${connected.id}`;
    }
  }
  await setSubscriptionCoreCodexPrimary(client.db, {
    accountId,
    workspaceId,
    subjectId: `user:${OWNER_USER_ID}`,
    connectionId: detailedCredentialId,
  });
  const priorAttempt = await completePriorNoCreditAttempt(
    "detailed-credit",
    "prior-browser-session",
  );
  priorNonConsumingAttemptId = priorAttempt.attemptId;
  priorNonConsumingUpstreamKey = priorAttempt.upstreamIdempotencyKey;
  // Provider detail intentionally retains redeemed rows. Their earlier
  // non-consuming outcome is history only and must not invent availability.
  await completePriorNoCreditAttempt("historical-credit", "prior-historical-session");
  await mkdir(EVIDENCE_DIR, { recursive: true });
}, 180_000);

afterAll(async () => {
  edge?.stop(true);
  await browser?.close().catch(() => undefined);
  await client?.close().catch(() => undefined);
  await shared?.release();
});

describe("Codex quota real browser/API/Postgres reset overview", () => {
  test("renders truthful states, keyboard-safe redemption retry, allocator independence, themes and 375px", async () => {
    if (!available) return;
    provider.consumeBodies = [];
    provider.consumeAttempts = 0;
    provider.overviewCalls = 0;
    provider.activeOverviewCalls = 0;
    provider.maxActiveOverviewCalls = 0;
    provider.activeByRead.clear();
    provider.maxActiveByRead = 0;
    const ownerContext = async (
      cookie: string,
      options: Parameters<Browser["newContext"]>[0] = { viewport: { width: 1280, height: 900 } },
    ) => {
      const context = await browser.newContext(options);
      const release = await holdFirstAccountList(context);
      await context.addCookies([
        {
          name: "better-auth.session_token",
          value: cookie,
          url: `http://127.0.0.1:${publicPort}`,
          sameSite: "Lax",
        },
      ]);
      const page = await context.newPage();
      trackPageDiagnostics(page);
      await openModels(page);
      // The settings shell renders ahead of the held account list.
      expect(await accountRow(page, "Detailed account").count()).toBe(0);
      release();
      return { context, page };
    };
    const mobileOptions = {
      viewport: { width: 375, height: 740 },
      hasTouch: true,
      isMobile: true,
    };

    const { context, page } = await ownerContext(OWNER_COOKIE_VALUE);
    // Each account's reset state is on its own page, in its Usage limit resets section.
    const detailed = await openCodexAccount(page, "Detailed account");
    const resets = detailed.getByRole("list", { name: "Usage limit resets" });
    await resets.waitFor({ timeout: 20_000 });
    await detailed
      .getByText(/Each gives this account a fresh usage limit\. Only you can redeem them/)
      .waitFor();
    await resets
      .getByText("Earlier attempt: ChatGPT found no reset to use. It's available again.", {
        exact: true,
      })
      .waitFor();
    // The redeemed historical row keeps its earlier outcome as history only.
    await resets
      .getByText("Redeemed · Earlier attempt: ChatGPT found no reset to use.", { exact: true })
      .waitFor();
    expect(await resets.getByText(/available again\./).count()).toBe(1);
    expect(await page.getByRole("button", { name: /^Redeem / }).count()).toBe(1);
    const aria = await detailed.ariaSnapshot();
    expect(aria).toContain('switch "Enable Detailed account"');
    expect(aria).toContain('button "Redeem Full reset"');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expectNoWcagAxeViolations(page, '[data-slot="detail-page-body"]');
    await page.screenshot({ path: `${EVIDENCE_DIR}/codex-quota-desktop-dark.png`, fullPage: true });
    await page.evaluate(() => document.documentElement.setAttribute("data-og-theme", "light"));
    await page.screenshot({
      path: `${EVIDENCE_DIR}/codex-quota-desktop-light.png`,
      fullPage: true,
    });
    await page.evaluate(() => document.documentElement.removeAttribute("data-og-theme"));

    const viewOnly: Array<[string, string]> = [
      ["Count-only account", "ChatGPT reports 1 reset but no details, so they are view only."],
      ["Capped account", "ChatGPT returned fewer details than its count, so these are view only."],
      [
        "Unknown account",
        "ChatGPT returned reset data Opengeni doesn't recognize, so these are view only.",
      ],
      ["Error account", "Couldn't check usage limit resets. Refresh usage to try again."],
    ];
    for (const [name, note] of viewOnly) {
      await backToModels(page);
      const body = await openCodexAccount(page, name);
      await body.getByText(note, { exact: true }).waitFor({ timeout: 20_000 });
      expect(await body.getByRole("button", { name: /^Redeem / }).count()).toBe(0);
    }
    // A plan that doesn't report resets has no reset section at all.
    await backToModels(page);
    const unsupported = await openCodexAccount(page, "Unsupported account");
    await unsupported.getByRole("heading", { name: "Usage", exact: true }).waitFor();
    expect(await unsupported.getByRole("heading", { name: /^Usage limit resets/ }).count()).toBe(0);
    // A provider outage falls back to Opengeni's saved reading, marked stale.
    await backToModels(page);
    const cached = await openCodexAccount(page, "Cached account");
    await cached
      .getByText(/may be out of date/)
      .first()
      .waitFor({ timeout: 20_000 });
    await backToModels(page);
    const unowned = await openCodexAccount(page, "Unowned account");
    // Shared core administration does not borrow a historical connector's
    // identity. A missing connected-by label never asks an admin to claim it.
    expect(await unowned.getByText(/No one is recorded as the owner/).count()).toBe(0);
    await unowned
      .getByRole("button", { name: /^Redeem / })
      .first()
      .waitFor();
    expect(await unowned.getByRole("button", { name: "Reconnect same account" }).count()).toBe(0);
    // Accounts are read side by side, with no shared budget that makes one
    // wait for another. The organization page and the workspace overview each
    // join their own running read of an account, so one read of an account
    // is in flight at most once per route (they read with different
    // authority, so their results are not shared).
    expect(provider.maxActiveByRead).toBeLessThanOrEqual(2);

    const { context: mobileContext, page: mobile } = await ownerContext(
      OWNER_COOKIE_VALUE,
      mobileOptions,
    );
    const mobileUnowned = await openCodexAccount(mobile, "Unowned account", "tap");
    expect(await mobileUnowned.getByText(/No one is recorded as the owner/).count()).toBe(0);
    const sharedRedeem = mobileUnowned.getByRole("button", { name: /^Redeem / }).first();
    await sharedRedeem.waitFor();
    expect((await sharedRedeem.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await backToModels(mobile, "tap");
    const mobileDetailed = await openCodexAccount(mobile, "Detailed account", "tap");
    const mobileRedeem = mobileDetailed.getByRole("button", { name: "Redeem Full reset" });
    await mobileRedeem.waitFor({ timeout: 20_000 });
    expect((await mobileRedeem.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    expect(
      (await mobileDetailed.getByRole("switch", { name: "Enable Detailed account" }).boundingBox())
        ?.height ?? 0,
    ).toBeGreaterThan(0);
    expect(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    await expectNoWcagAxeViolations(mobile, '[data-slot="detail-page-body"]');
    await mobile.evaluate(() => document.documentElement.setAttribute("data-og-theme", "light"));
    await mobile.screenshot({
      path: `${EVIDENCE_DIR}/codex-quota-mobile-light.png`,
      fullPage: true,
    });
    await mobile.evaluate(() => document.documentElement.removeAttribute("data-og-theme"));
    await mobile.screenshot({
      path: `${EVIDENCE_DIR}/codex-quota-mobile-dark.png`,
      fullPage: true,
    });
    await mobileRedeem.tap();
    const mobileDialog = mobile.getByRole("alertdialog").or(mobile.getByRole("dialog"));
    await mobileDialog.waitFor();
    await expectNoWcagAxeViolations(mobile, '[data-slot="dialog-content"]');
    const mobileCancel = mobileDialog.getByRole("button", { name: "Cancel" });
    expect((await mobileCancel.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    await mobileCancel.tap();
    await mobileDialog.waitFor({ state: "hidden" });
    expect(provider.consumeBodies).toHaveLength(0);
    await mobileContext.close();

    const callsAfterExplicitLoads = provider.overviewCalls;
    await Bun.sleep(250);
    expect(provider.overviewCalls).toBe(callsAfterExplicitLoads);

    await backToModels(page);
    const detailedAgain = await openCodexAccount(page, "Detailed account");
    const allocator = detailedAgain.getByRole("switch", {
      name: "Enable Detailed account",
    });
    await allocator.click();
    await waitFor(async () => (await allocator.getAttribute("aria-checked")) === "false", {
      timeoutMs: 10_000,
    });
    expect(provider.consumeBodies).toHaveLength(0);

    // Simulate a lost completed noCredit HTTP response from the earlier browser:
    // the server has durable non-consuming history, while sessionStorage still
    // carries its obsolete logical UUID. A new click must discard it and create
    // a fresh provider idempotency key.
    await page.evaluate(({ key, value }) => sessionStorage.setItem(key, value), {
      key: `opengeni.codexResetAttempt:${workspaceId}:${defaultAccountId}:${encodeURIComponent("detailed-credit")}`,
      value: priorNonConsumingAttemptId,
    });

    await page.getByRole("button", { name: "Redeem Full reset" }).click();
    const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
    await dialog.waitFor();
    expect(await page.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Cancel");
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    expect(provider.consumeBodies).toHaveLength(0);

    // Cancel before the first POST clears the browser-local logical attempt;
    // reopening starts a fresh confirmation rather than claiming uncertainty.
    await page.getByRole("button", { name: "Redeem Full reset" }).click();
    await dialog.getByRole("button", { name: "Redeem reset" }).click();
    await page
      .getByText(/The outcome is uncertain/i)
      .first()
      .waitFor({ timeout: 10_000 });
    expect(provider.consumeBodies).toHaveLength(1);
    expect(provider.consumeBodies[0]?.redeem_request_id).not.toBe(priorNonConsumingUpstreamKey);
    const callsBeforeFreshCacheReload = provider.overviewCalls;
    await context.close();

    // A genuinely separate Better Auth session represents a new device/browser:
    // it has no sessionStorage checkpoint and a different hashed session id.
    // Owner-scoped server recovery must still reveal and adopt the exact attempt.
    const { context: recoveryContext, page: recoveryPage } = await ownerContext(
      ROTATED_OWNER_COOKIE_VALUE,
    );
    expect(
      await recoveryPage.evaluate(() =>
        Object.keys(sessionStorage).some((key) => key.startsWith("opengeni.codexResetAttempt:")),
      ),
    ).toBe(false);
    // Usage/count caches are still fresh, but detailed rows are never cached as
    // authority. Opening the account must issue one live overview and restore
    // the durable same-attempt resume affordance rather than rendering no inventory.
    const recoveryDetailed = await openCodexAccount(recoveryPage, "Detailed account");
    await waitFor(async () => provider.overviewCalls > callsBeforeFreshCacheReload, {
      timeoutMs: 10_000,
    });
    // The provider has removed the credit after the ambiguous first call. The
    // browser exposes only the durable same-attempt resume path. With no stale
    // local provider title, the fallback label remains deliberately generic.
    await recoveryDetailed
      .getByRole("button", { name: "Resume uncertain redemption of usage limit reset" })
      .click({ timeout: 20_000 });
    const recoveryDialog = recoveryPage
      .getByRole("alertdialog")
      .or(recoveryPage.getByRole("dialog"));
    await recoveryDialog.getByRole("button", { name: "Redeem reset" }).click();
    await recoveryPage
      .getByRole("region", { name: /^Notifications / })
      .getByText("The earlier redemption succeeded; usage was refreshed.", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(provider.consumeBodies).toHaveLength(2);
    expect(new Set(provider.consumeBodies.map((body) => body.redeem_request_id)).size).toBe(1);
    // Redemption never touched the allocator choice made earlier.
    expect(
      await recoveryDetailed
        .getByRole("switch", { name: "Enable Detailed account" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      await recoveryPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    ).toBe(true);
    await expectNoWcagAxeViolations(recoveryPage, '[data-slot="detail-page-body"]');
    await recoveryContext.close();

    // A third session also starts without local state. Durable completion must
    // render directly from PostgreSQL even though the provider no longer lists
    // the credit; no further consume or uncertain-resume affordance is allowed.
    const { context: completedContext, page: completedPage } = await ownerContext(
      FINAL_OWNER_COOKIE_VALUE,
      mobileOptions,
    );
    const completedDetailed = await openCodexAccount(completedPage, "Detailed account", "tap");
    await completedDetailed
      .getByText("The earlier redemption succeeded; usage was refreshed.")
      .waitFor({ timeout: 20_000 });
    expect(
      await completedPage.getByRole("button", { name: /Resume uncertain redemption/ }).count(),
    ).toBe(0);
    expect(provider.consumeBodies).toHaveLength(2);
    expect(
      await completedPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    ).toBe(true);
    await expectNoWcagAxeViolations(completedPage, '[data-slot="detail-page-body"]');
    await completedContext.close();
  }, 180_000);
});
