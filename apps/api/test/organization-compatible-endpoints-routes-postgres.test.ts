import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  createDb,
  createOrganizationInvitation,
  ensureManagedAccessForUserWithOrganizationMemberships,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { OPENGENI_API_CONTRACT_HEADER, OPENGENI_API_CONTRACT_REVISION } from "@opengeni/contracts";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import {
  databaseCatalogSettings,
  withDatabaseModelCatalog,
} from "./fixtures/database-model-catalog";

// An organization's own OpenAI-compatible endpoints over real PostgreSQL as
// the application role, through the full application (managed browser
// sign-in, the organization administrator check, the origin check and the
// error envelope). Each endpoint is checked with one test request before it
// is saved; that request goes through the injected fetch here.

const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const ORIGIN = "http://opengeni.test";
const settings = testSettings({
  productAccessMode: "managed",
  publicBaseUrl: ORIGIN,
  sandboxBackend: "none",
  betterAuthSecret: "compatible-endpoint-route-secret-at-least-32-bytes",
  environmentsEncryptionKey: randomBytes(32).toString("base64"),
});

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;

/** Test requests the API sent to endpoints: URL and bearer key. */
const checks: { url: string; authorization: string | null; model: string }[] = [];
let endpointAnswers = 200;
/** What each endpoint's GET /models routes list, by URL; anything else is 404. */
const listings = new Map<string, unknown>();
const listingReads: string[] = [];
/** Sign-ins the API made at Google for a Vertex AI endpoint: the form it posted. */
const googleSignIns: URLSearchParams[] = [];

const signedIn = new Map<string, { authSessionId: string; userId: string; email: string }>();

function fullApp(appSettings = settings): Hono {
  const noop = async () => undefined;
  return createApp({
    db: client!.db,
    bus: new MemoryEventBus(),
    settings: appSettings,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    githubStateSecret: "compatible-endpoint-state-secret",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    directModelFetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") {
        listingReads.push(String(input));
        const listing = listings.get(String(input));
        return listing === undefined
          ? new Response("not found", { status: 404 })
          : Response.json(listing);
      }
      if (String(input) === "https://oauth2.googleapis.com/token") {
        googleSignIns.push(new URLSearchParams(String(init?.body)));
        return Response.json({
          access_token: "google-access-token",
          expires_in: 3600,
          token_type: "Bearer",
        });
      }
      const headers = new Headers(init?.headers);
      const body = JSON.parse(String(init?.body)) as { model: string };
      checks.push({
        url: String(input),
        authorization: headers.get("authorization"),
        model: body.model,
      });
      return new Response(
        JSON.stringify(
          endpointAnswers === 200
            ? { choices: [{ message: { role: "assistant", content: "OK" } }] }
            : { error: { message: "invalid key" } },
        ),
        { status: endpointAnswers, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch,
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          const record = signedIn.get(headers.get("cookie") ?? "");
          if (!record) return { headers: new Headers(), response: null };
          return {
            headers: new Headers(),
            response: {
              session: { id: record.authSessionId },
              user: { id: record.userId, email: record.email, name: "Managed human" },
            },
          };
        },
      },
    } as never,
  } as unknown as ApiRouteDeps) as unknown as Hono;
}

type Human = { subjectId: string; email: string; cookie: string; accountId: string };

async function signIn(label: string, bootstrap: boolean): Promise<Human> {
  const userId = `compatible-endpoint-${label}-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  await shared!.admin`insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${label}, ${email}, true)`;
  await shared!.admin`insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  let accountId = "";
  if (bootstrap) {
    const access = await ensureManagedAccessForUserWithOrganizationMemberships(client!.db, {
      userId,
      email,
      name: label,
      emailVerified: true,
    });
    accountId = access.accessContext.workspaceGrants[0]!.accountId;
  }
  const identity = await synchronizeCanonicalHumanLoginBindings(client!.db, userId);
  await shared!.admin`insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  const cookie = `session=${authSessionId}`;
  signedIn.set(cookie, { authSessionId, userId, email });
  return { subjectId: `user:${userId}`, email, cookie, accountId };
}

/** A plain member of `owner`'s organization, through the real invitation lifecycle. */
async function memberOf(owner: Human): Promise<Human> {
  const signed = await signIn("member", false);
  const invitation = await createOrganizationInvitation(client!.db, {
    organizationId: owner.accountId,
    actorSubjectId: owner.subjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId: signed.subjectId,
    targetEmail: signed.email,
    role: "member",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client!.db, {
    organizationId: owner.accountId,
    actorSubjectId: signed.subjectId,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  return { ...signed, accountId: owner.accountId };
}

async function call(
  who: Human,
  method: "GET" | "PUT" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  origin: string = ORIGIN,
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await app!.request(`${ORIGIN}${path}`, {
    method,
    headers: {
      cookie: who.cookie,
      "content-type": "application/json",
      origin,
      "sec-fetch-site": origin === ORIGIN ? "same-origin" : "cross-site",
      // A current browser tab, as outside `test` (see asDeployment).
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: (await response.json()) as Record<string, any> };
}

const endpointsPath = (organizationId: string) =>
  `/v1/organizations/${organizationId}/model-providers/openai_compatible/endpoints`;

/** Whether the endpoint list says this endpoint sends a key. */
async function listedHasKey(who: Human, endpointId: string): Promise<boolean | undefined> {
  const listed = await call(who, "GET", endpointsPath(who.accountId));
  return (listed.json.endpoints as { id: string; hasKey: boolean }[]).find(
    (endpoint) => endpoint.id === endpointId,
  )?.hasKey;
}

/**
 * Run as a hosted (cloud) or self-hosted deployment: `test` itself lets every
 * private target through, so the network policy is only visible outside it.
 */
async function asDeployment<T>(
  allowPrivateNetworkTargets: boolean | "model endpoints only",
  use: () => Promise<T>,
): Promise<T> {
  const saved = {
    environment: settings.environment,
    integrationsAllowPrivateNetworkTargets: settings.integrationsAllowPrivateNetworkTargets,
    modelEndpointsAllowPrivateNetworkTargets: settings.modelEndpointsAllowPrivateNetworkTargets,
  };
  Object.assign(settings, {
    environment: "production",
    integrationsAllowPrivateNetworkTargets: allowPrivateNetworkTargets === true,
    modelEndpointsAllowPrivateNetworkTargets: allowPrivateNetworkTargets !== false,
  });
  try {
    return await use();
  } finally {
    Object.assign(settings, saved);
  }
}

let owner: Human;
let member: Human;

beforeAll(async () => {
  if (!realDb) return;
  shared = await acquireSharedTestDatabase("api-compatible-endpoints");
  if (!shared) throw new Error("Real PostgreSQL is required");
  client = createDb(shared.appUrl, { max: 4 });
  app = fullApp();
  owner = await signIn("owner", true);
  member = await memberOf(owner);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe.skipIf(!realDb)("organization OpenAI-compatible endpoint routes", () => {
  test("an owner connects two endpoints; each is checked first and listed with its model", async () => {
    checks.length = 0;
    const first = await call(owner, "POST", endpointsPath(owner.accountId), {
      operationId: crypto.randomUUID(),
      baseUrl: "https://inference.example.com/v1",
      apiKey: "sk-first",
      model: "acme/fast-1",
      label: "Acme",
    });
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({
      status: "active",
      baseUrl: "https://inference.example.com/v1",
      api: "chat",
      label: "Acme",
      hasKey: true,
      models: [{ upstreamModelId: "acme/fast-1" }],
    });
    expect(JSON.stringify(first.json)).not.toContain("sk-first");
    const second = await call(owner, "POST", endpointsPath(owner.accountId), {
      operationId: crypto.randomUUID(),
      baseUrl: "https://models.example.org/v1",
      apiKey: "sk-second",
      model: "coder:7b",
    });
    expect(second.status).toBe(201);
    expect(checks).toEqual([
      {
        url: "https://inference.example.com/v1/chat/completions",
        authorization: "Bearer sk-first",
        model: "acme/fast-1",
      },
      {
        url: "https://models.example.org/v1/chat/completions",
        authorization: "Bearer sk-second",
        model: "coder:7b",
      },
    ]);

    const added = await call(
      owner,
      "POST",
      `${endpointsPath(owner.accountId)}/${first.json.id}/models`,
      { operationId: crypto.randomUUID(), upstreamModelId: "acme/large-2" },
    );
    expect(added.status).toBe(201);
    expect(checks.at(-1)).toMatchObject({
      authorization: "Bearer sk-first",
      model: "acme/large-2",
    });

    const listed = await call(owner, "GET", endpointsPath(owner.accountId));
    expect(listed.status).toBe(200);
    const byId = new Map(
      (listed.json.endpoints as { id: string; models: { upstreamModelId: string }[] }[]).map(
        (endpoint) => [endpoint.id, endpoint.models.map((model) => model.upstreamModelId).sort()],
      ),
    );
    expect(byId.get(first.json.id)).toEqual(["acme/fast-1", "acme/large-2"]);
    expect(byId.get(second.json.id)).toEqual(["coder:7b"]);
  });

  test("an endpoint that refuses the test request is not saved", async () => {
    const before = await call(owner, "GET", endpointsPath(owner.accountId));
    endpointAnswers = 401;
    try {
      const refused = await call(owner, "POST", endpointsPath(owner.accountId), {
        operationId: crypto.randomUUID(),
        baseUrl: "https://refuses.example.com/v1",
        apiKey: "sk-wrong",
        model: "any",
      });
      expect(refused.status).toBe(422);
    } finally {
      endpointAnswers = 200;
    }
    const after = await call(owner, "GET", endpointsPath(owner.accountId));
    expect(after.json.endpoints).toHaveLength(before.json.endpoints.length);
  });

  test("a hosted deployment accepts only public HTTPS base URLs, and sends nothing to others", async () => {
    const sent = checks.length;
    await asDeployment(false, async () => {
      for (const [baseUrl, message] of [
        [
          "http://localhost:11434/v1",
          "localhost and private addresses mean our network, not yours",
        ],
        ["https://127.0.0.1/v1", "localhost and private addresses mean our network, not yours"],
        ["http://192.168.1.20:1234/v1", "Use a public HTTPS URL, for example through a tunnel"],
        ["https://models.local/v1", "Opengeni’s servers call this URL"],
        ["http://inference.example.com/v1", "public HTTPS base URL"],
        ["https://user:pass@inference.example.com/v1", "base URL"],
      ] as const) {
        const response = await call(owner, "POST", endpointsPath(owner.accountId), {
          operationId: crypto.randomUUID(),
          baseUrl,
          model: "any",
        });
        expect(response.status).toBe(422);
        expect(JSON.stringify(response.json)).toContain(message);
      }
    });
    expect(checks).toHaveLength(sent);
  });

  test("members can't read or connect endpoints; cross-site writes are refused", async () => {
    expect((await call(member, "GET", endpointsPath(owner.accountId))).status).toBe(403);
    const memberCreate = await call(member, "POST", endpointsPath(owner.accountId), {
      operationId: crypto.randomUUID(),
      baseUrl: "https://inference.example.com/v1",
      apiKey: "sk-member",
      model: "any",
    });
    expect(memberCreate.status).toBe(403);
    const crossSite = await call(
      owner,
      "POST",
      endpointsPath(owner.accountId),
      {
        operationId: crypto.randomUUID(),
        baseUrl: "https://inference.example.com/v1",
        apiKey: "sk-x",
        model: "any",
      },
      "https://attacker.example",
    );
    expect(crossSite.status).toBe(403);
    const stranger = await signIn("stranger", true);
    expect((await call(stranger, "GET", endpointsPath(owner.accountId))).status).toBe(403);
  });

  test("disconnecting one endpoint leaves the other", async () => {
    const listed = await call(owner, "GET", endpointsPath(owner.accountId));
    const [gone, kept] = listed.json.endpoints as { id: string; version: number }[];
    const revoked = await call(owner, "DELETE", `${endpointsPath(owner.accountId)}/${gone!.id}`, {
      operationId: crypto.randomUUID(),
      expectedVersion: gone!.version,
    });
    expect(revoked.status).toBe(200);
    expect(revoked.json.status).toBe("revoked");
    const after = await call(owner, "GET", endpointsPath(owner.accountId));
    expect((after.json.endpoints as { id: string }[]).map((endpoint) => endpoint.id)).toEqual([
      kept!.id,
    ]);
  });

  test("reasoning levels are read from the endpoint's /models, or set by an administrator", async () => {
    const base = "https://reasoning.example.com/v1";
    listings.clear();
    listingReads.length = 0;
    listings.set(`${base}/models/acme/thinker`, {
      id: "acme/thinker",
      supported_reasoning_efforts: ["none", "low", "high", "max", "ultra"],
      reasoning_effort: "high",
    });
    const created = await call(owner, "POST", endpointsPath(owner.accountId), {
      operationId: crypto.randomUUID(),
      baseUrl: base,
      apiKey: "sk-reasoning",
      model: "acme/thinker",
    });
    expect(created.status).toBe(201);
    const endpointPath = `${endpointsPath(owner.accountId)}/${created.json.id}`;
    const [thinker] = created.json.models as Record<string, any>[];
    expect(thinker!.reasoning).toEqual({
      efforts: ["none", "low", "high", "max"],
      defaultEffort: "high",
    });
    expect(listingReads).toEqual([`${base}/models/acme/thinker`]);

    // A model the endpoint lists nothing for has none; given levels are saved as they are.
    const plain = await call(owner, "POST", `${endpointPath}/models`, {
      operationId: crypto.randomUUID(),
      upstreamModelId: "acme/plain",
    });
    expect(plain.status).toBe(201);
    expect(plain.json.reasoning).toBeNull();
    const chosen = await call(owner, "POST", `${endpointPath}/models`, {
      operationId: crypto.randomUUID(),
      upstreamModelId: "acme/chosen",
      reasoning: { efforts: ["high", "low"], defaultEffort: "low" },
    });
    expect(chosen.json.reasoning).toEqual({ efforts: ["low", "high"], defaultEffort: "low" });

    const reasoningPath = (id: string) => `${endpointPath}/models/${id}/reasoning`;
    const set = await call(owner, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: plain.json.version,
      reasoning: { efforts: ["medium"], defaultEffort: "medium" },
    });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({
      version: plain.json.version + 1,
      reasoning: { efforts: ["medium"], defaultEffort: "medium" },
    });
    // Without levels, it reads them again; 422 when the endpoint still lists none.
    const nothing = await call(owner, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: set.json.version,
    });
    expect(nothing.status).toBe(422);
    listings.set(`${base}/models`, {
      data: [{ id: "acme/plain", reasoning_efforts: ["low", "high"] }],
    });
    const detected = await call(owner, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: set.json.version,
    });
    expect(detected.status).toBe(200);
    expect(detected.json.reasoning).toEqual({ efforts: ["low", "high"], defaultEffort: "high" });
    const stale = await call(owner, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: set.json.version,
      reasoning: null,
    });
    expect(stale.status).toBe(409);
    const invalid = await call(owner, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: detected.json.version,
      reasoning: { efforts: ["low"], defaultEffort: "max" },
    });
    expect(invalid.status).toBe(422);
    const memberSet = await call(member, "PUT", reasoningPath(plain.json.id), {
      expectedVersion: detected.json.version,
      reasoning: null,
    });
    expect(memberSet.status).toBe(403);

    const listed = await call(owner, "GET", endpointsPath(owner.accountId));
    const endpoint = (listed.json.endpoints as Record<string, any>[]).find(
      (candidate) => candidate.id === created.json.id,
    )!;
    expect(
      Object.fromEntries(
        (endpoint.models as Record<string, any>[]).map((model) => [
          model.upstreamModelId,
          model.reasoning?.efforts ?? null,
        ]),
      ),
    ).toEqual({
      "acme/thinker": ["none", "low", "high", "max"],
      "acme/plain": ["low", "high"],
      "acme/chosen": ["low", "high"],
    });
  });
  test("an endpoint model has no price until an administrator gives it one", async () => {
    const created = await call(owner, "POST", endpointsPath(owner.accountId), {
      operationId: crypto.randomUUID(),
      baseUrl: "https://priced.example.com/v1",
      apiKey: "sk-priced",
      model: "acme/proxy-astra",
    });
    expect(created.status).toBe(201);
    const [model] = created.json.models as Record<string, any>[];
    // Unknown, never free: its usage is unpriced until it has a price.
    expect(model).toMatchObject({ listPrice: null, listPriceKnown: false });
    const listed = await call(owner, "GET", endpointsPath(owner.accountId));
    expect(listed.json.priceBasisModelIds).toContain("gpt-6-astra");

    const pricePath = `${endpointsPath(owner.accountId)}/${created.json.id}/models/${model!.id}/list-price`;
    const unknownBase = await call(owner, "PUT", pricePath, {
      expectedVersion: model!.version,
      listPrice: { basis: "model", modelId: "not-a-catalogue-model" },
    });
    expect(unknownBase.status).toBe(422);
    const memberSet = await call(member, "PUT", pricePath, {
      expectedVersion: model!.version,
      listPrice: { basis: "model", modelId: "gpt-6-astra" },
    });
    expect(memberSet.status).toBe(403);
    const priced = await call(owner, "PUT", pricePath, {
      expectedVersion: model!.version,
      listPrice: { basis: "model", modelId: "gpt-6-astra" },
    });
    expect(priced.status).toBe(200);
    expect(priced.json).toMatchObject({
      version: model!.version + 1,
      listPrice: { basis: "model", modelId: "gpt-6-astra" },
      listPriceKnown: true,
    });
    const pricing = {
      inputMicrosPerMillionTokens: 1_000_000,
      outputMicrosPerMillionTokens: 4_000_000,
    };
    const custom = await call(owner, "PUT", pricePath, {
      expectedVersion: priced.json.version,
      listPrice: { basis: "custom", pricing },
    });
    expect(custom.json).toMatchObject({
      listPrice: { basis: "custom", pricing },
      listPriceKnown: true,
    });
    const stale = await call(owner, "PUT", pricePath, {
      expectedVersion: priced.json.version,
      listPrice: null,
    });
    expect(stale.status).toBe(409);
  });

  test("a local deployment profile connects a model at localhost with no other setting", async () => {
    const admin = await signIn("local-profile-owner", true);
    checks.length = 0;
    // The single-machine profile allows private addresses for model endpoints only.
    const created = await asDeployment("model endpoints only", () =>
      call(admin, "POST", endpointsPath(admin.accountId), {
        operationId: crypto.randomUUID(),
        baseUrl: "http://localhost:11434/v1",
        model: "qwen2.5:1.5b",
      }),
    );
    expect(created.status).toBe(201);
    expect(checks).toEqual([
      {
        url: "http://localhost:11434/v1/chat/completions",
        authorization: null,
        model: "qwen2.5:1.5b",
      },
    ]);
  });

  test("a self-hosted deployment connects a local http endpoint without a key; a key can be added later", async () => {
    const admin = await signIn("keyless-owner", true);
    checks.length = 0;
    const created = await asDeployment(true, () =>
      call(admin, "POST", endpointsPath(admin.accountId), {
        operationId: crypto.randomUUID(),
        baseUrl: "http://localhost:11434/v1",
        model: "llama3.2:3b",
        label: "Ollama",
      }),
    );
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({
      baseUrl: "http://localhost:11434/v1",
      label: "Ollama",
      hasKey: false,
      models: [{ upstreamModelId: "llama3.2:3b" }],
    });
    // No key: the check carries no Authorization header, and nothing stands in for one.
    expect(checks).toEqual([
      {
        url: "http://localhost:11434/v1/chat/completions",
        authorization: null,
        model: "llama3.2:3b",
      },
    ]);
    const endpointPath = `${endpointsPath(admin.accountId)}/${created.json.id}`;
    // Further models are checked keyless too.
    const added = await asDeployment(true, () =>
      call(admin, "POST", `${endpointPath}/models`, {
        operationId: crypto.randomUUID(),
        upstreamModelId: "qwen3:8b",
      }),
    );
    expect(added.status).toBe(201);
    expect(checks.at(-1)).toMatchObject({ authorization: null, model: "qwen3:8b" });
    // Adding a key later checks it, then uses it.
    const keyed = await asDeployment(true, () =>
      call(admin, "PUT", `${endpointPath}/key`, {
        operationId: crypto.randomUUID(),
        expectedVersion: created.json.version,
        apiKey: "sk-added-later",
      }),
    );
    expect(keyed.status).toBe(200);
    expect(keyed.json.hasKey).toBe(true);
    expect(checks.at(-1)).toMatchObject({ authorization: "Bearer sk-added-later" });
    expect(await listedHasKey(admin, created.json.id)).toBe(true);
    const another = await asDeployment(true, () =>
      call(admin, "POST", `${endpointPath}/models`, {
        operationId: crypto.randomUUID(),
        upstreamModelId: "phi4",
      }),
    );
    expect(another.status).toBe(201);
    expect(checks.at(-1)).toMatchObject({ authorization: "Bearer sk-added-later", model: "phi4" });
    // An empty key makes it keyless again; the reserved no-key marker is not a key.
    const marker = await asDeployment(true, () =>
      call(admin, "PUT", `${endpointPath}/key`, {
        operationId: crypto.randomUUID(),
        expectedVersion: keyed.json.version,
        apiKey: " opengeni:no-api-key ",
      }),
    );
    expect(marker.status).toBe(422);
    const unkeyed = await asDeployment(true, () =>
      call(admin, "PUT", `${endpointPath}/key`, {
        operationId: crypto.randomUUID(),
        expectedVersion: keyed.json.version,
        apiKey: "",
      }),
    );
    expect(unkeyed.status).toBe(200);
    expect(unkeyed.json.hasKey).toBe(false);
    expect(checks.at(-1)).toMatchObject({ authorization: null });
    expect(await listedHasKey(admin, created.json.id)).toBe(false);
    await asDeployment(true, () =>
      call(admin, "POST", `${endpointPath}/models`, {
        operationId: crypto.randomUUID(),
        upstreamModelId: "gemma3",
      }),
    );
    expect(checks.at(-1)).toMatchObject({ authorization: null, model: "gemma3" });
  });

  test("Vertex AI signs in as a Google service account, and its key file goes nowhere else", async () => {
    const admin = await signIn("vertex-owner", true);
    // A key file made for this run; nothing here is a real credential.
    const keyFile = JSON.stringify({
      type: "service_account",
      project_id: "acme-models",
      private_key_id: "fixture-key-id",
      private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
        type: "pkcs8",
        format: "pem",
      }),
      client_email: "opengeni@acme-models.iam.gserviceaccount.com",
    });
    const vertex =
      "https://aiplatform.googleapis.com/v1/projects/acme-models/locations/global/endpoints/openapi";
    checks.length = 0;
    googleSignIns.length = 0;
    const created = await asDeployment(false, () =>
      call(admin, "POST", endpointsPath(admin.accountId), {
        operationId: crypto.randomUUID(),
        baseUrl: vertex,
        apiKey: keyFile,
        model: "google/gemini-3.8-flash",
        label: "Vertex AI",
      }),
    );
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ baseUrl: vertex, label: "Vertex AI", hasKey: true });
    expect(JSON.stringify(created.json)).not.toContain("PRIVATE KEY");
    // Google gets a signed assertion; Vertex AI gets the access token, never the key file.
    expect(googleSignIns).toHaveLength(1);
    expect(googleSignIns[0]!.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    expect(googleSignIns[0]!.get("assertion")?.split(".")).toHaveLength(3);
    expect(checks).toEqual([
      {
        url: `${vertex}/chat/completions`,
        authorization: "Bearer google-access-token",
        model: "google/gemini-3.8-flash",
      },
    ]);
    // Vertex AI publishes no reasoning levels in a listing, so none is read with the key.
    // A Gemini model starts with the levels every Gemini model takes.
    expect(listingReads.filter((url) => url.includes("aiplatform"))).toEqual([]);
    expect((created.json.models as Record<string, any>[])[0]!.reasoning).toEqual({
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
    });

    const endpointPath = `${endpointsPath(admin.accountId)}/${created.json.id}`;
    const sent = checks.length;
    // It has no keyless form, and an API key is not how it signs in.
    for (const apiKey of ["", "AIza-an-api-key"]) {
      const refused = await asDeployment(false, () =>
        call(admin, "PUT", `${endpointPath}/key`, {
          operationId: crypto.randomUUID(),
          expectedVersion: created.json.version,
          apiKey,
        }),
      );
      expect(refused.status).toBe(422);
      expect(JSON.stringify(refused.json)).toContain("Google service account");
    }
    // A key file is accepted only for a Vertex AI address: any other server
    // would receive it as a bearer.
    for (const baseUrl of [
      "https://inference.example.com/v1",
      "https://aiplatform.googleapis.com/v1",
      "https://us-central1-aiplatform.googleapis.com/v1/projects/acme-models/locations/europe-west4/endpoints/openapi",
    ]) {
      const refused = await asDeployment(false, () =>
        call(admin, "POST", endpointsPath(admin.accountId), {
          operationId: crypto.randomUUID(),
          baseUrl,
          apiKey: keyFile,
          model: "google/gemini-3.8-flash",
        }),
      );
      expect(refused.status).toBe(422);
    }
    expect(checks).toHaveLength(sent);
    expect(googleSignIns).toHaveLength(1);
  });

  test("a hosted endpoint can be connected without a key too", async () => {
    const admin = await signIn("keyless-hosted-owner", true);
    checks.length = 0;
    const created = await asDeployment(false, () =>
      call(admin, "POST", endpointsPath(admin.accountId), {
        operationId: crypto.randomUUID(),
        baseUrl: "https://open-models.example.com/v1",
        apiKey: "   ",
        model: "open-model",
      }),
    );
    expect(created.status).toBe(201);
    expect(created.json.hasKey).toBe(false);
    expect(checks).toEqual([
      {
        url: "https://open-models.example.com/v1/chat/completions",
        authorization: null,
        model: "open-model",
      },
    ]);
  });

  test("with a database catalog, every endpoint route prices models from the catalog, not the environment's registry", async () => {
    // Hosted production: the environment's model registry only supplies the
    // catalog's host transports and does not read as a catalog of its own.
    const admin = await signIn("database-catalog-owner", true);
    const saved = app;
    app = fullApp({ ...settings, ...databaseCatalogSettings });
    try {
      await withDatabaseModelCatalog(shared!.admin, async () => {
        const created = await call(admin, "POST", endpointsPath(admin.accountId), {
          operationId: crypto.randomUUID(),
          baseUrl: "https://catalog-priced.example.com/v1",
          apiKey: "sk-catalog",
          model: "acme/first",
        });
        expect(created.status).toBe(201);
        expect(created.json.models).toMatchObject([
          { upstreamModelId: "acme/first", listPrice: null, listPriceKnown: false },
        ]);
        const endpointPath = `${endpointsPath(admin.accountId)}/${created.json.id}`;

        const listed = await call(admin, "GET", endpointsPath(admin.accountId));
        expect(listed.status).toBe(200);
        expect(listed.json.endpoints).toHaveLength(1);
        const basis = listed.json.priceBasisModelIds as string[];
        expect(basis).toContain("gpt-6-luna");

        const added = await call(admin, "POST", `${endpointPath}/models`, {
          operationId: crypto.randomUUID(),
          upstreamModelId: "acme/second",
        });
        expect(added.status).toBe(201);
        expect(added.json).toMatchObject({ upstreamModelId: "acme/second", listPriceKnown: false });

        const priced = await call(
          admin,
          "PUT",
          `${endpointPath}/models/${added.json.id}/list-price`,
          {
            expectedVersion: added.json.version,
            listPrice: { basis: "model", modelId: "gpt-6-luna" },
          },
        );
        expect(priced.status).toBe(200);
        expect(priced.json).toMatchObject({
          listPrice: { basis: "model", modelId: "gpt-6-luna" },
          listPriceKnown: true,
        });

        const reasoning = await call(
          admin,
          "PUT",
          `${endpointPath}/models/${added.json.id}/reasoning`,
          {
            expectedVersion: priced.json.version,
            reasoning: { efforts: ["low"], defaultEffort: "low" },
          },
        );
        expect(reasoning.status).toBe(200);
        expect(reasoning.json.listPriceKnown).toBe(true);

        const rekeyed = await call(admin, "PUT", `${endpointPath}/key`, {
          operationId: crypto.randomUUID(),
          expectedVersion: created.json.version,
          apiKey: "sk-catalog-2",
        });
        expect(rekeyed.status).toBe(200);
        expect(rekeyed.json.models).toHaveLength(2);

        const removed = await call(admin, "DELETE", `${endpointPath}/models/${added.json.id}`, {
          operationId: crypto.randomUUID(),
          expectedVersion: reasoning.json.version,
        });
        expect(removed.status).toBe(200);

        const relisted = await call(admin, "GET", endpointsPath(admin.accountId));
        expect(relisted.status).toBe(200);
        expect(
          (relisted.json.endpoints[0].models as { upstreamModelId: string }[]).map(
            (model) => model.upstreamModelId,
          ),
        ).toEqual(["acme/first"]);
      });
    } finally {
      app = saved;
    }
  });
});
