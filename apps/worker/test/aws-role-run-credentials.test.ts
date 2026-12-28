import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { Session, SessionTurn } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  deleteWorkspaceAwsRole,
  upsertWorkspaceAwsRole,
  type DbClient,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
import {
  createSandboxClientForBackend,
  materializeRunCredentials,
  withRunCredentialsSession,
} from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  awsRoleFailureMessage,
  awsRoleSessionName,
  workspaceAwsRoleResolver,
} from "../src/activities/aws-role-run-credentials";
import {
  bindRunCredentialResolver,
  mergeRunCredentialMaterial,
} from "../src/activities/run-credentials";
import {
  runCredentialRenewalExpiry,
  startRunCredentialRenewalLoop,
} from "../src/activities/run-credential-renewal";

setDefaultTimeout(60_000);

const ROLE_ARN = "arn:aws:iam::111122223333:role/opengeni-agent";
const OTHER_ROLE_ARN = "arn:aws:iam::111122223333:role/opengeni-readonly";
const EXTERNAL_ID = "opengeni-0123456789abcdef0123456789abcdef";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let scope: { accountId: string; workspaceId: string };
let session: Session;
let sts: ReturnType<typeof Bun.serve>;
let issued = 0;
let deny = false;
let hostCalls = 0;
let hostFails = false;
// Overrides the key lifetime the mocked STS returns.
let stsLifetimeSeconds: number | null = null;
const stsRequests: { authorization: string; body: URLSearchParams }[] = [];
const savedEnvironment: Record<string, string | undefined> = {};
const enabled = testSettings({ awsRoleCredentialsEnabled: true });

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("aws-role-run-credentials");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "AWS role",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "AWS role",
    subjectId: "user:owner",
  });
  const grant = access.workspaceGrants[0]!;
  scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  session = (await createSession(client.db, {
    ...scope,
    initialMessage: "hello",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "local",
  })) as unknown as Session;
  // A mocked regional STS endpoint that enforces the trust policy's external ID.
  sts = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const body = new URLSearchParams(await request.text());
      stsRequests.push({ authorization: request.headers.get("authorization") ?? "", body });
      if (deny || body.get("ExternalId") !== EXTERNAL_ID || body.get("RoleArn") !== ROLE_ARN) {
        return new Response(
          `<ErrorResponse><Error><Type>Sender</Type><Code>AccessDenied</Code><Message>User: arn:aws:sts::999988887777:assumed-role/opengeni-worker/i-0abc is not authorized to perform: sts:AssumeRole on resource: ${ROLE_ARN}</Message></Error></ErrorResponse>`,
          { status: 403 },
        );
      }
      issued += 1;
      const expiration = new Date(
        Date.now() + (stsLifetimeSeconds ?? Number(body.get("DurationSeconds"))) * 1000,
      ).toISOString();
      return new Response(
        `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>ASIAROLE${issued}</AccessKeyId><SecretAccessKey>secret-${issued}</SecretAccessKey><SessionToken>token-${issued}</SessionToken><Expiration>${expiration}</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
    },
  });
  // The worker's own identity comes from the SDK default chain (here: environment).
  for (const name of [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_ENDPOINT_URL_STS",
  ]) {
    savedEnvironment[name] = process.env[name];
  }
  process.env.AWS_ACCESS_KEY_ID = "AKIDWORKER";
  process.env.AWS_SECRET_ACCESS_KEY = "worker-secret";
  delete process.env.AWS_SESSION_TOKEN;
  process.env.AWS_ENDPOINT_URL_STS = `http://127.0.0.1:${sts.port}/`;
}, 180_000);

afterAll(async () => {
  for (const [name, value] of Object.entries(savedEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  sts?.stop(true);
  await client?.close();
  await shared?.release();
}, 60_000);

function turn(): SessionTurn {
  return {
    id: crypto.randomUUID(),
    executionGeneration: 1,
    initiator: { kind: "subject", subjectId: "user:owner" },
    initiatorContext: {},
    sandboxOs: "linux",
  } as unknown as SessionTurn;
}

async function bind(
  options: {
    settings?: ReturnType<typeof testSettings>;
    host?: Record<string, string>;
    hostExpiresInMs?: number;
    hostHangs?: () => boolean;
    providerRenewalWaitMs?: number;
    backend?: "local" | "none" | "selfhosted";
  } = {},
) {
  return await bindRunCredentialResolver({
    personWhoLeft: async () => null,
    effectiveTools: [],
    db: client.db,
    settings: options.settings ?? enabled,
    initiatingHumanSubjectId: "user:owner",
    connectionCredentials: options.host
      ? {
          runCredentials: async (request) => {
            hostCalls += 1;
            if (hostFails) throw new Error("credential provider unavailable");
            if (options.hostHangs?.()) await new Promise<never>(() => undefined);
            return {
              status: "ok",
              accountId: request.accountId,
              workspaceId: request.workspaceId,
              sessionId: request.sessionId,
              environment: options.host!,
              expiresAt: new Date(
                Date.now() + (options.hostExpiresInMs ?? 7_200_000),
              ).toISOString(),
            };
          },
        }
      : null,
    ...scope,
    session,
    turn: { ...turn(), initiatingHumanSubjectId: "user:owner" },
    attemptId: crypto.randomUUID(),
    effectiveSandboxBackend: options.backend ?? "local",
    ...(options.providerRenewalWaitMs
      ? { providerRenewalWaitMs: options.providerRenewalWaitMs }
      : {}),
  });
}

async function configure(overrides: Partial<Parameters<typeof upsertWorkspaceAwsRole>[1]> = {}) {
  return await upsertWorkspaceAwsRole(client.db, {
    ...scope,
    roleArn: ROLE_ARN,
    externalId: EXTERNAL_ID,
    region: "eu-north-1",
    durationSeconds: 900,
    enabled: true,
    createdBySubjectId: "user:owner",
    ...overrides,
  });
}

describe("workspace AWS role run credentials", () => {
  test("no role, or a deployment that did not opt in, adds nothing", async () => {
    await deleteWorkspaceAwsRole(client.db, scope);
    expect(await bind()).toBeNull();
    await configure();
    expect(await bind({ settings: testSettings() })).toBeNull();
    expect(await bind({ backend: "none" })).toBeNull();
    expect(await bind({ backend: "selfhosted" })).toBeNull();
  });

  test("assumes the role with the worker identity and delivers renewable keys", async () => {
    await configure();
    const resolver = await bind();
    const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(material!.environment).toEqual({
      AWS_ACCESS_KEY_ID: `ASIAROLE${issued}`,
      AWS_SECRET_ACCESS_KEY: `secret-${issued}`,
      AWS_SESSION_TOKEN: `token-${issued}`,
      AWS_REGION: "eu-north-1",
      AWS_DEFAULT_REGION: "eu-north-1",
    });
    expect(material!.authNeeded).toEqual([]);
    const expiresInMs = material!.expiresAt!.getTime() - Date.now();
    expect(expiresInMs).toBeGreaterThan(850_000);
    expect(expiresInMs).toBeLessThanOrEqual(900_000);
    // 15-minute keys renew five minutes before they expire.
    expect(material!.expiresAt!.getTime() - material!.renewAt!.getTime()).toBeGreaterThanOrEqual(
      5 * 60_000,
    );
    expect(material!.expiresAt!.getTime() - material!.renewAt!.getTime()).toBeLessThan(
      5 * 60_000 + 1_000,
    );
    const request = stsRequests.at(-1)!;
    expect(request.authorization).toContain("Credential=AKIDWORKER/");
    expect(request.authorization).toContain("/eu-north-1/sts/aws4_request");
    expect(request.body.get("ExternalId")).toBe(EXTERNAL_ID);
    expect(request.body.get("DurationSeconds")).toBe("900");
    expect(request.body.get("RoleSessionName")).toBe(
      awsRoleSessionName(scope.workspaceId, session.id),
    );
    expect(request.body.get("RoleSessionName")!.length).toBeLessThanOrEqual(64);
    // Bedrock attribution roles trust `og-*` session names; these never match.
    expect(request.body.get("RoleSessionName")!.startsWith("og-")).toBe(false);
  });

  test("adds to the host's credentials instead of replacing them", async () => {
    await configure();
    const resolver = await bind({ host: { CLOUD_TOKEN: "host", AWS_ACCESS_KEY_ID: "host-key" } });
    const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(material!.environment.CLOUD_TOKEN).toBe("host");
    expect(material!.environment.AWS_ACCESS_KEY_ID).toBe(`ASIAROLE${issued}`);
    // The 15-minute AWS keys, not the 2-hour host material, drive renewal.
    expect(material!.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(900_000);
  });

  test("a refused role is a visible, actionable notice", async () => {
    await configure();
    deny = true;
    try {
      const resolver = await bind({ host: { CLOUD_TOKEN: "host" } });
      const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      expect(material!.environment).toEqual({ CLOUD_TOKEN: "host" });
      expect(material!.authNeeded).toHaveLength(1);
      const notice = material!.authNeeded[0]!;
      expect(notice).toMatchObject({
        reason: "refresh_failed",
        providerDomain: "aws.amazon.com",
        resource: ROLE_ARN,
      });
      expect(notice.message).toContain("(AccessDenied)");
      expect(notice.message).toContain("arn:aws:sts::<account>:assumed-role/opengeni-worker");
      // The deployment's account id stays out of notices; the role's own may show.
      expect(notice.message).not.toContain("999988887777");
      expect(notice.message).toContain(ROLE_ARN);
      // STS's own sentence ends before the hint starts.
      expect(notice.message).toContain(`${ROLE_ARN}. Check that the role's trust policy`);
      expect(notice.message).toContain(`sts:ExternalId = "${EXTERNAL_ID}"`);
      // Renewal with no keys to keep still delivers the host's credentials.
      const renewal = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
      expect(renewal!.environment).toEqual({ CLOUD_TOKEN: "host" });
      expect(renewal!.authNeeded[0]!.message).toContain("(AccessDenied)");
    } finally {
      deny = false;
    }
  });

  test("a refused renewal keeps valid keys, retries STS on a backoff and recovers", async () => {
    await configure();
    let clock = Date.now();
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      now: () => clock,
    });
    const request = (purpose: "provision" | "renewal") =>
      ({
        ...scope,
        sessionId: session.id,
        purpose,
        forceRefresh: purpose === "renewal",
      }) as unknown as Parameters<NonNullable<typeof resolver>>[0];
    const first = await resolver!(request("provision"));
    if (first.status !== "ok") throw new Error("expected keys");
    const keys = first.environment.AWS_SESSION_TOKEN;
    // Renewal comes five minutes before the keys expire; STS refuses it.
    clock = Date.parse(first.renewAt!);
    deny = true;
    try {
      const delays: number[] = [];
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const before = stsRequests.length;
        const renewal = await resolver!(request("renewal"), { scheduled: true });
        expect(stsRequests).toHaveLength(before + 1);
        if (renewal.status !== "ok") throw new Error("expected the kept keys");
        expect(renewal.environment.AWS_SESSION_TOKEN).toBe(keys);
        expect(renewal.expiresAt).toBe(first.expiresAt);
        const renewAt = Date.parse(renewal.renewAt!);
        delays.push(renewAt - clock);
        // Well before it is due, a renewal re-reads the role but does not call STS.
        if (renewAt - clock >= 10_000) {
          clock += 1_000;
          expect((await resolver!(request("renewal"), { scheduled: true })).status).toBe("ok");
          expect(stsRequests).toHaveLength(before + 1);
        }
        clock = renewAt;
      }
      // 5 s, 10 s, 20 s.
      expect(delays).toEqual([5_000, 10_000, 20_000]);
    } finally {
      deny = false;
    }
    const recovered = await resolver!(request("renewal"), { scheduled: true });
    if (recovered.status !== "ok") throw new Error("expected new keys");
    expect(recovered.environment.AWS_SESSION_TOKEN).toBe(`token-${issued}`);
    expect(recovered.environment.AWS_SESSION_TOKEN).not.toBe(keys);
  });

  test("timer renewals during an STS outage keep the provider's material until it is due", async () => {
    await configure();
    const resolver = await bind({ host: { CLOUD_TOKEN: "host" } });
    await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    const callsAfterProvision = hostCalls;
    deny = true;
    try {
      // The active turn's renewal loop always passes forceRefresh: true.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const renewal = await resolver!.resolve({
          purpose: "renewal",
          forceRefresh: true,
          scheduled: true,
        });
        expect(renewal!.environment.CLOUD_TOKEN).toBe("host");
      }
      expect(hostCalls).toBe(callsAfterProvision);
      // The agent's Refresh credentials tool asks both sources at once.
      const stsBefore = stsRequests.length;
      deny = false;
      const refreshed = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
      expect(hostCalls).toBe(callsAfterProvision + 1);
      expect(stsRequests).toHaveLength(stsBefore + 1);
      expect(refreshed!.environment.AWS_SESSION_TOKEN).toBe(`token-${issued}`);
    } finally {
      deny = false;
    }
  });

  test("the renewal loop tells timer renewals from explicit refreshes", async () => {
    const seen: boolean[] = [];
    const timers: (() => void)[] = [];
    let release: () => void = () => undefined;
    const loop = startRunCredentialRenewalLoop({
      initialExpiresAt: null,
      resolve: async ({ scheduled }) => {
        seen.push(scheduled);
        if (seen.length === 1) await new Promise<void>((resolve) => (release = resolve));
        return null;
      },
      write: async () => undefined,
      schedule: (callback) => timers.push(callback),
      clearSchedule: () => undefined,
    });
    timers[0]!();
    // An explicit refresh during a timer renewal runs again after it.
    const explicit = loop.refreshNow();
    release();
    await explicit;
    expect(seen).toEqual([true, false]);
    await loop.stop();
  });

  test("a failing provider never holds back withdrawing the AWS keys", async () => {
    await configure();
    // Host material due at once, so every renewal asks the provider.
    const resolver = await bind({ host: { CLOUD_TOKEN: "host" }, hostExpiresInMs: 5 * 60_000 });
    const first = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    hostFails = true;
    try {
      const callsBefore = hostCalls;
      const renewed = await resolver!.resolve({
        purpose: "renewal",
        forceRefresh: true,
        scheduled: true,
      });
      expect(hostCalls).toBe(callsBefore + 1);
      // The provider's last good material stays next to the AWS keys, and the
      // provider is tried again on its own short backoff.
      expect(renewed!.environment).toMatchObject({
        CLOUD_TOKEN: "host",
        AWS_SESSION_TOKEN: first!.environment.AWS_SESSION_TOKEN,
      });
      expect(renewed!.renewAt!.getTime() - Date.now()).toBeLessThanOrEqual(5_000);
      await configure({ enabled: false });
      const withdrawn = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
      expect(withdrawn!.environment).toEqual({ CLOUD_TOKEN: "host" });
    } finally {
      hostFails = false;
      await configure();
    }
  });

  test("a hanging provider never holds back withdrawing the AWS keys", async () => {
    await configure();
    let hang = false;
    const resolver = await bind({
      host: { CLOUD_TOKEN: "host" },
      hostExpiresInMs: 5 * 60_000,
      hostHangs: () => hang,
      providerRenewalWaitMs: 50,
    });
    await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    hang = true;
    await configure({ enabled: false });
    const callsBefore = hostCalls;
    const withdrawn = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
    // Written without waiting for the provider, which is asked once.
    expect(withdrawn!.environment).toEqual({ CLOUD_TOKEN: "host" });
    expect(withdrawn!.renewAt!.getTime() - Date.now()).toBeLessThanOrEqual(5_000);
    await resolver!.resolve({ purpose: "renewal", forceRefresh: true, scheduled: true });
    expect(hostCalls).toBe(callsBefore + 1);
    await configure();
  });

  test("a pending provider whose material expires is a notice, not a silent withdrawal", async () => {
    await configure();
    let hang = false;
    const resolver = await bind({
      host: { CLOUD_TOKEN: "host" },
      hostExpiresInMs: 1_500,
      hostHangs: () => hang,
      providerRenewalWaitMs: 50,
    });
    await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    hang = true;
    // Still valid: kept, no notice.
    const pending = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
    expect(pending!.environment.CLOUD_TOKEN).toBe("host");
    expect(pending!.authNeeded).toEqual([]);
    await Bun.sleep(1_600);
    const expired = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
    expect(expired!.environment.CLOUD_TOKEN).toBeUndefined();
    expect(expired!.environment.AWS_SESSION_TOKEN).toBeDefined();
    expect(expired!.authNeeded).toHaveLength(1);
    expect(expired!.authNeeded[0]!.message).toContain("credential provider (no answer in time)");
  });

  test("expired provider material is withdrawn with the AWS keys, on the provider's backoff", async () => {
    await configure();
    const resolver = await bind({ host: { CLOUD_TOKEN: "host" }, hostExpiresInMs: 1_500 });
    await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    hostFails = true;
    try {
      await Bun.sleep(1_600);
      await configure({ enabled: false });
      const withdrawn = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
      // An empty generation, not a thrown renewal that keeps the old keys,
      // and a notice, so the renewal is not reported as complete.
      expect(withdrawn!.environment).toEqual({});
      expect(withdrawn!.authNeeded).toHaveLength(1);
      expect(withdrawn!.authNeeded[0]!.message).toContain("from its credential provider (Error)");
      const nextMs = withdrawn!.renewAt!.getTime() - Date.now();
      expect(nextMs).toBeLessThanOrEqual(10_000);
      expect(runCredentialRenewalExpiry(withdrawn)!.getTime() - withdrawn!.renewAt!.getTime()).toBe(
        5 * 60_000,
      );
      hostFails = false;
      const recovered = await resolver!.resolve({ purpose: "renewal", forceRefresh: true });
      expect(recovered!.environment).toEqual({ CLOUD_TOKEN: "host" });
      expect(recovered!.authNeeded).toEqual([]);
    } finally {
      hostFails = false;
      await configure();
    }
  });

  test("kept keys are withdrawn with a notice before they expire during an STS outage", async () => {
    await configure();
    let clock = Date.now();
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      now: () => clock,
    });
    const request = (purpose: "provision" | "renewal") =>
      ({
        ...scope,
        sessionId: session.id,
        purpose,
        forceRefresh: purpose === "renewal",
      }) as unknown as Parameters<NonNullable<typeof resolver>>[0];
    const first = await resolver!(request("provision"));
    if (first.status !== "ok") throw new Error("expected keys");
    const keysExpireAt = Date.parse(first.expiresAt!);
    deny = true;
    try {
      // 62 s of key lifetime left and a 5 s backoff: the retry comes a minute
      // before the keys expire, not after the backoff.
      clock = keysExpireAt - 62_000;
      const kept = await resolver!(request("renewal"), { scheduled: true });
      if (kept.status !== "ok") throw new Error("expected the kept keys");
      expect(Date.parse(kept.renewAt!)).toBe(keysExpireAt - 60_000);
      // The real timer, with its 5 s floor, wakes well before the expiry.
      const timers: { delayMs: number }[] = [];
      const loop = startRunCredentialRenewalLoop({
        initialExpiresAt: runCredentialRenewalExpiry({
          environment: kept.environment,
          files: [],
          fileEnvironment: {},
          expiresAt: new Date(kept.expiresAt!),
          authNeeded: [],
          renewAt: new Date(kept.renewAt!),
        }),
        resolve: async () => null,
        write: async () => undefined,
        now: () => clock,
        schedule: (_callback, delayMs) => timers.push({ delayMs }),
        clearSchedule: () => undefined,
      });
      expect(clock + timers[0]!.delayMs).toBeLessThanOrEqual(keysExpireAt - 55_000);
      await loop.stop();
      clock = keysExpireAt - 60_000;
      const withdrawn = await resolver!(request("renewal"), { scheduled: true });
      expect(withdrawn.status).toBe("auth_needed");
      if (withdrawn.status !== "auth_needed") return;
      expect(withdrawn.authNeeded[0]!.message).toContain("(AccessDenied)");
    } finally {
      deny = false;
    }
  });

  test("a hanging role read never keeps keys past their withdrawal", async () => {
    await configure();
    let clock = Date.now();
    let hang = false;
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      now: () => clock,
      attemptTimeoutMs: 50,
      getRole: async (db, target) => {
        if (hang) return await new Promise<never>(() => undefined);
        const { getWorkspaceAwsRole } = await import("@opengeni/db");
        return await getWorkspaceAwsRole(db, target);
      },
    });
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "renewal",
      forceRefresh: true,
    } as unknown as Parameters<NonNullable<typeof resolver>>[0];
    const first = await resolver!({ ...request, purpose: "provision" });
    if (first.status !== "ok") throw new Error("expected keys");
    const keysExpireAt = Date.parse(first.expiresAt!);
    hang = true;
    clock = keysExpireAt - 61_000;
    const kept = await resolver!(request, { scheduled: true });
    if (kept.status !== "ok") throw new Error("expected the kept keys");
    expect(Date.parse(kept.renewAt!)).toBe(keysExpireAt - 60_000);
    const timers: (() => void)[] = [];
    const written: { token: string | undefined; notice: string | undefined }[] = [];
    let wrote: () => void = () => undefined;
    const writtenOnce = new Promise<void>((resolve) => (wrote = resolve));
    const loop = startRunCredentialRenewalLoop({
      initialExpiresAt: runCredentialRenewalExpiry({
        environment: kept.environment,
        files: [],
        fileEnvironment: {},
        expiresAt: new Date(kept.expiresAt!),
        authNeeded: [],
        renewAt: new Date(kept.renewAt!),
      }),
      resolve: async ({ scheduled }) => {
        const resolution = await resolver!(request, { scheduled });
        return {
          environment: resolution.status === "ok" ? resolution.environment : {},
          files: [],
          fileEnvironment: {},
          expiresAt: null,
          authNeeded: resolution.status === "auth_needed" ? resolution.authNeeded : [],
        };
      },
      write: async (material) => {
        written.push({
          token: material?.environment.AWS_SESSION_TOKEN,
          notice: material?.authNeeded[0]?.message,
        });
        wrote();
      },
      now: () => clock,
      schedule: (callback) => timers.push(callback),
      clearSchedule: () => undefined,
    });
    clock = keysExpireAt - 60_000;
    timers[0]!();
    await writtenOnce;
    expect(written[0]!.token).toBeUndefined();
    expect(written[0]!.notice).toContain("could not read the workspace's AWS role settings");
    await loop.stop();
  });

  test("a slow role read is shared, never started again while it is pending", async () => {
    await configure();
    const { getWorkspaceAwsRole } = await import("@opengeni/db");
    let reads = 0;
    const timeouts: (number | undefined)[] = [];
    let slow = false;
    let release: () => void = () => undefined;
    let pending: Promise<unknown> = Promise.resolve();
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      attemptTimeoutMs: 50,
      getRole: async (db, target, options) => {
        reads += 1;
        timeouts.push(options?.timeoutMs);
        if (!slow) return await getWorkspaceAwsRole(db, target);
        pending = new Promise<void>((resolve) => (release = resolve)).then(() =>
          getWorkspaceAwsRole(db, target),
        );
        return (await pending) as Awaited<ReturnType<typeof getWorkspaceAwsRole>>;
      },
    });
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "renewal",
      forceRefresh: true,
    } as unknown as Parameters<NonNullable<typeof resolver>>[0];
    expect((await resolver!({ ...request, purpose: "provision" })).status).toBe("ok");
    expect(reads).toBe(2);
    expect(timeouts).toEqual([50, 50]);
    slow = true;
    // Every renewal times out on the same read and keeps the usable keys.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await resolver!(request)).status).toBe("ok");
    }
    expect(reads).toBe(3);
    slow = false;
    release();
    await pending;
    await Bun.sleep(10);
    expect((await resolver!(request)).status).toBe("ok");
    expect(reads).toBe(4);
  });

  test("a role read waiting on the tenancy lock ends at its bound", async () => {
    await configure();
    const { getWorkspaceAwsRole } = await import("@opengeni/db");
    let unlock: () => void = () => undefined;
    let locked: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => (locked = resolve));
    const holder = client.db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`session-tenancy:${scope.workspaceId}`}::text, 0))`,
      );
      locked();
      await new Promise<void>((resolve) => (unlock = resolve));
    });
    await holding;
    const started = Date.now();
    const failure = await getWorkspaceAwsRole(client.db, scope, { timeoutMs: 200 }).then(
      () => null,
      (error: unknown) => error,
    );
    unlock();
    await holder;
    expect(failure).not.toBeNull();
    expect(Date.now() - started).toBeLessThan(5_000);
    const row = await getWorkspaceAwsRole(client.db, scope, { timeoutMs: 2_000 });
    expect(row?.roleArn).toBe(ROLE_ARN);
  });

  test("a changed role never gets the previous role's keys", async () => {
    await configure();
    const resolver = await bind({ host: { CLOUD_TOKEN: "host" } });
    const first = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(first!.environment.AWS_SESSION_TOKEN).toBeDefined();
    // The new role's trust policy is not ready: STS refuses it.
    await configure({ roleArn: OTHER_ROLE_ARN });
    const renewal = await resolver!.resolve({ purpose: "renewal", forceRefresh: false });
    expect(renewal!.environment).toEqual({ CLOUD_TOKEN: "host" });
    expect(renewal!.authNeeded[0]).toMatchObject({ resource: OTHER_ROLE_ARN });
    expect(renewal!.authNeeded[0]!.message).toContain("(AccessDenied)");
    // So does a new external ID for the same role.
    await configure();
    const again = await resolver!.resolve({ purpose: "renewal", forceRefresh: false });
    expect(again!.environment.AWS_SESSION_TOKEN).toBe(`token-${issued}`);
    // Deleting and saving the role again between renewals issues a new one.
    await deleteWorkspaceAwsRole(client.db, scope);
    await configure({ externalId: "opengeni-ffffffffffffffffffffffffffffffff" });
    const rotated = await resolver!.resolve({ purpose: "renewal", forceRefresh: false });
    expect(rotated!.environment).toEqual({ CLOUD_TOKEN: "host" });
    await deleteWorkspaceAwsRole(client.db, scope);
    await configure();
  });

  test("a hanging worker identity never keeps keys past their withdrawal", async () => {
    await configure();
    let clock = Date.now();
    let hang = false;
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      now: () => clock,
      attemptTimeoutMs: 50,
      credentials: async () => {
        if (hang) return await new Promise<never>(() => undefined);
        return { accessKeyId: "AKIDWORKER", secretAccessKey: "worker-secret" };
      },
    });
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "renewal",
      forceRefresh: true,
    } as unknown as Parameters<NonNullable<typeof resolver>>[0];
    const first = await resolver!({ ...request, purpose: "provision" });
    if (first.status !== "ok") throw new Error("expected keys");
    const keysExpireAt = Date.parse(first.expiresAt!);
    hang = true;
    clock = keysExpireAt - 61_000;
    const kept = await resolver!(request, { scheduled: true });
    if (kept.status !== "ok") throw new Error("expected the kept keys");
    // The real loop and writer: the timer fires at the withdrawal time, and
    // the writer gets the withdrawal while the identity lookup still hangs.
    const timers: (() => void)[] = [];
    const written: { token: string | undefined; notice: string | undefined }[] = [];
    let wrote: () => void = () => undefined;
    const writtenOnce = new Promise<void>((resolve) => (wrote = resolve));
    const loop = startRunCredentialRenewalLoop({
      initialExpiresAt: runCredentialRenewalExpiry({
        environment: kept.environment,
        files: [],
        fileEnvironment: {},
        expiresAt: new Date(kept.expiresAt!),
        authNeeded: [],
        renewAt: new Date(kept.renewAt!),
      }),
      resolve: async ({ scheduled }) => {
        const resolution = await resolver!(request, { scheduled });
        return {
          environment: resolution.status === "ok" ? resolution.environment : {},
          files: [],
          fileEnvironment: {},
          expiresAt: null,
          authNeeded: resolution.status === "auth_needed" ? resolution.authNeeded : [],
        };
      },
      write: async (material) => {
        written.push({
          token: material?.environment.AWS_SESSION_TOKEN,
          notice: material?.authNeeded[0]?.message,
        });
        wrote();
      },
      now: () => clock,
      schedule: (callback) => timers.push(callback),
      clearSchedule: () => undefined,
    });
    clock = keysExpireAt - 60_000;
    timers[0]!();
    await writtenOnce;
    expect(written[0]!.token).toBeUndefined();
    expect(written[0]!.notice).toContain("did not answer in time");
    await loop.stop();
  });

  test("without keys, STS is tried again within a minute, not at the next half hour", async () => {
    await configure();
    deny = true;
    try {
      const resolver = await bind();
      const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      expect(material!.environment).toEqual({});
      const timers: { callback: () => void; delayMs: number }[] = [];
      const loop = startRunCredentialRenewalLoop({
        initialExpiresAt: runCredentialRenewalExpiry(material),
        resolve: ({ scheduled }) =>
          resolver!.resolve({ purpose: "renewal", forceRefresh: true, scheduled }),
        write: async () => undefined,
        schedule: (callback, delayMs) => timers.push({ callback, delayMs }),
        clearSchedule: () => undefined,
      });
      expect(timers[0]!.delayMs).toBeGreaterThan(20_000);
      expect(timers[0]!.delayMs).toBeLessThanOrEqual(30_000);
      await loop.stop();
    } finally {
      deny = false;
    }
  });

  test("an unreadable role at turn start is a notice that is retried", async () => {
    await configure();
    let reads = 0;
    const resolver = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      getRole: async (db, target) => {
        reads += 1;
        if (reads <= 2) throw new Error("connection reset");
        const { getWorkspaceAwsRole } = await import("@opengeni/db");
        return await getWorkspaceAwsRole(db, target);
      },
    });
    expect(resolver).not.toBeNull();
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "provision",
      forceRefresh: false,
    } as unknown as Parameters<NonNullable<typeof resolver>>[0];
    const failed = await resolver!(request);
    expect(failed.status).toBe("auth_needed");
    if (failed.status !== "auth_needed") return;
    expect(failed.authNeeded[0]!.message).toContain("could not read the workspace's AWS role");
    expect(failed.authNeeded[0]!.resource).toBeUndefined();
    expect(Date.parse(failed.renewAt!) - Date.now()).toBeGreaterThan(20_000);
    expect(Date.parse(failed.renewAt!) - Date.now()).toBeLessThanOrEqual(30_000);
    const recovered = await resolver!(request);
    expect(recovered.status).toBe("ok");
  });

  test("disabling or removing the role withdraws the keys at the next renewal", async () => {
    await configure();
    const resolver = await bind({ host: { CLOUD_TOKEN: "host" } });
    const first = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
    expect(first!.environment.AWS_SESSION_TOKEN).toBeDefined();
    await configure({ enabled: false });
    const renewed = await resolver!.resolve({ purpose: "renewal", forceRefresh: false });
    expect(renewed!.environment).toEqual({ CLOUD_TOKEN: "host" });
    await deleteWorkspaceAwsRole(client.db, scope);
    const removed = await resolver!.resolve({ purpose: "renewal", forceRefresh: false });
    expect(removed!.environment).toEqual({ CLOUD_TOKEN: "host" });
  });

  test("a role without a region uses the worker's region, or says to set one", async () => {
    await configure();
    // A database error reading the role is a notice, never a failed turn.
    let reads = 0;
    const flaky = await workspaceAwsRoleResolver(client.db, enabled, scope, {
      getRole: async (db, target) => {
        reads += 1;
        if (reads > 1) throw new Error("connection reset");
        const { getWorkspaceAwsRole } = await import("@opengeni/db");
        return await getWorkspaceAwsRole(db, target);
      },
    });
    const request = {
      ...scope,
      sessionId: session.id,
      purpose: "provision",
      forceRefresh: false,
    } as unknown as Parameters<NonNullable<typeof flaky>>[0];
    const failed = await flaky!(request);
    expect(failed.status).toBe("auth_needed");
    const saved = {
      AWS_REGION: process.env.AWS_REGION,
      AWS_DEFAULT_REGION: process.env.AWS_DEFAULT_REGION,
    };
    try {
      delete process.env.AWS_REGION;
      delete process.env.AWS_DEFAULT_REGION;
      await configure({ region: null });
      const resolver = await bind();
      const missing = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      expect(missing!.environment).toEqual({});
      expect(missing!.authNeeded[0]!.message).toContain("no AWS region is set");
      // A worker region that is not a region name never becomes a hostname.
      process.env.AWS_REGION = "x@attacker.example/";
      const requestsBefore = stsRequests.length;
      const invalid = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      expect(invalid!.authNeeded[0]!.message).toContain("is not an AWS region name");
      expect(stsRequests).toHaveLength(requestsBefore);
      process.env.AWS_REGION = "eu-west-1";
      const material = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      expect(material!.environment.AWS_SESSION_TOKEN).toBe(`token-${issued}`);
      // The sandbox keeps its own region choice when the role names none.
      expect(material!.environment.AWS_REGION).toBeUndefined();
      expect(stsRequests.at(-1)!.authorization).toContain("/eu-west-1/sts/aws4_request");
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("the renewal loop replaces the keys a command sees before they expire", async () => {
    if (process.platform !== "linux") return;
    await configure();
    // Keys that are due for renewal 1.5 s after they are issued.
    stsLifetimeSeconds = 61.5;
    const resolver = await bind();
    const box = await (
      createSandboxClientForBackend(
        "local",
        testSettings({ sandboxBackend: "local" }),
      ) as unknown as {
        create: (manifest?: unknown) => Promise<{
          exec: (args: { cmd: string }) => Promise<{ stdout: string }>;
          close: () => Promise<void>;
        }>;
      }
    ).create({});
    try {
      const attemptId = crypto.randomUUID();
      const write = (material: Awaited<ReturnType<NonNullable<typeof resolver>["resolve"]>>) =>
        materializeRunCredentials(box as never, material!, {
          sessionId: session.id,
          attemptId,
          executionGeneration: 1,
        });
      const initial = await resolver!.resolve({ purpose: "provision", forceRefresh: false });
      await write(initial);
      const command = withRunCredentialsSession(box, session.id);
      const read = async () =>
        (await command.exec({ cmd: `printf '%s %s' "$AWS_ACCESS_KEY_ID" "$AWS_REGION"` })).stdout;
      expect(await read()).toBe(`${initial!.environment.AWS_ACCESS_KEY_ID} eu-north-1`);

      const timers: { callback: () => void; delayMs: number }[] = [];
      const loop = startRunCredentialRenewalLoop({
        initialExpiresAt: runCredentialRenewalExpiry(initial),
        resolve: ({ scheduled }) =>
          resolver!.resolve({ purpose: "renewal", forceRefresh: true, scheduled }),
        write,
        schedule: (callback, delayMs) => timers.push({ callback, delayMs }),
        clearSchedule: () => undefined,
      });
      expect(timers[0]!.delayMs).toBeLessThanOrEqual(5_000);
      await Bun.sleep(1_600);
      await loop.refreshNow();
      expect(await read()).toBe(`ASIAROLE${issued} eu-north-1`);
      expect(`ASIAROLE${issued}`).not.toBe(initial!.environment.AWS_ACCESS_KEY_ID);
      await loop.stop();
    } finally {
      stsLifetimeSeconds = null;
      await box.close().catch(() => undefined);
    }
  });
});

describe("AWS role failure messages", () => {
  const row = { roleArn: ROLE_ARN, externalId: EXTERNAL_ID };
  test("say what to fix for a missing worker identity", async () => {
    const { AwsStsError } = await import("@opengeni/runtime");
    const message = awsRoleFailureMessage(
      row,
      "eu-north-1",
      new AwsStsError(
        "x",
        "identity",
        {},
        { cause: Object.assign(new Error("n"), { name: "CredentialsProviderError" }) },
      ),
    );
    expect(message).toContain("no AWS identity to sign with (CredentialsProviderError)");
    expect(message).toContain("EC2 instance profile");
  });
});

describe("mergeRunCredentialMaterial", () => {
  test("the overlay wins a shared name, including one the base set as a file", () => {
    const merged = mergeRunCredentialMaterial(
      {
        environment: { A: "base", KEEP: "1" },
        files: [{ path: "x", content: "y", mode: "0600" }],
        fileEnvironment: { B: "x" },
        expiresAt: new Date(2_000),
        authNeeded: [{ reason: "expired" }],
      },
      {
        environment: { A: "overlay", B: "overlay" },
        files: [],
        fileEnvironment: {},
        expiresAt: new Date(1_000),
        authNeeded: [],
      },
    );
    expect(merged).toEqual({
      environment: { A: "overlay", KEEP: "1", B: "overlay" },
      files: [{ path: "x", content: "y", mode: "0600" }],
      fileEnvironment: {},
      expiresAt: new Date(1_000),
      authNeeded: [{ reason: "expired" }],
    });
  });

  test("cloud identities replace the base's static sign-in and same-path files", () => {
    const empty = { files: [], fileEnvironment: {}, expiresAt: null, authNeeded: [] };
    const base = {
      ...empty,
      environment: {
        AZURE_CLIENT_SECRET: "old",
        ARM_CLIENT_SECRET: "old",
        CLOUDSDK_AUTH_ACCESS_TOKEN: "old",
        // Terraform reads these before the token file and credentials file.
        ARM_OIDC_TOKEN: "old",
        ARM_CLIENT_CERTIFICATE: "old",
        GOOGLE_CLOUD_KEYFILE_JSON: "old",
        // azurerm rejects a client-ID file that disagrees with the identity's client ID.
        ARM_CLIENT_ID_FILE_PATH: "/old/client-id",
        AWS_ACCESS_KEY_ID: "old",
        GITHUB_TOKEN: "kept",
      },
      files: [
        { path: "gcp/credentials.json", content: "old", mode: "0600" as const },
        { path: "kubernetes/config", content: "kept", mode: "0600" as const },
        { path: "azure/client-secret", content: "old", mode: "0600" as const },
      ],
      fileEnvironment: {
        ARM_CLIENT_SECRET_FILE_PATH: "azure/client-secret",
        KUBECONFIG: "kubernetes/config",
      },
    };
    const overlays = [
      { ...empty, environment: { AWS_ACCESS_KEY_ID: "role", AWS_SESSION_TOKEN: "role" } },
      {
        ...empty,
        environment: { AZURE_CLIENT_ID: "app" },
        files: [{ path: "azure/federated-token.jwt", content: "jwt", mode: "0400" as const }],
        fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt" },
      },
      {
        ...empty,
        environment: {},
        files: [{ path: "gcp/credentials.json", content: "new", mode: "0400" as const }],
        fileEnvironment: { GOOGLE_APPLICATION_CREDENTIALS: "gcp/credentials.json" },
      },
    ];
    const merged = overlays.reduce<ReturnType<typeof mergeRunCredentialMaterial>>(
      (material, overlay) => mergeRunCredentialMaterial(material, overlay),
      base,
    )!;
    expect(merged.environment).toEqual({
      GITHUB_TOKEN: "kept",
      AWS_ACCESS_KEY_ID: "role",
      AWS_SESSION_TOKEN: "role",
      AZURE_CLIENT_ID: "app",
    });
    expect(Object.keys(merged.fileEnvironment).sort()).toEqual([
      "AZURE_FEDERATED_TOKEN_FILE",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "KUBECONFIG",
    ]);
    expect(merged.files.map((file) => `${file.path}=${file.content}`)).toEqual([
      "kubernetes/config=kept",
      "azure/client-secret=old",
      "azure/federated-token.jwt=jwt",
      "gcp/credentials.json=new",
    ]);
  });
});
