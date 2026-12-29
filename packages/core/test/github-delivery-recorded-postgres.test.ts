import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  bindAuthorizedGitHubInstallationRepositories,
  bootstrapWorkspace,
  createDb,
  createEventSource,
  recordEventDelivery,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  eventRouteSecret,
  githubDeliveryRecordedEverywhere,
  recordGitHubWebhook,
} from "../src/domain/event-triggers/github-source";

// Before the GitHub webhook reconciler gives a delivery up, it asks whether
// Opengeni recorded it already. One delivery can go to several workspaces'
// GitHub sources (every workspace bound to the installation that allows the
// repository), so it counts as recorded only when every source it was meant
// for has it, by `github:<X-GitHub-Delivery>`.

const settings = testSettings({
  environmentsEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
});
const routeSecret = eventRouteSecret(settings)!;

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("github-delivery-recorded");
  if (!shared) throw new Error("these tests require PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

/** A workspace bound to the installation, allowing `repositoryIds`, with its GitHub source. */
async function boundWorkspace(installationId: number, repositoryIds: number[]) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "GitHub routes",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "GitHub routes",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const space = { accountId: grant.accountId, workspaceId: grant.workspaceId };
  const now = new Date();
  await bindAuthorizedGitHubInstallationRepositories(client.db, {
    ...space,
    installationId,
    githubAccountId: 8_110,
    accountLogin: "acme",
    accountType: "Organization",
    linkedBySubjectId: `subject-${suffix}`,
    githubActorId: 8_111,
    githubActorLogin: "owner",
    authorityKind: "organization_owner",
    authorityCheckedAt: now,
    authorityExpiresAt: new Date(now.getTime() + 5 * 60_000),
    authorityNonce: `recorded-${suffix}`,
    repositoryIds,
    eventRouteSecret: routeSecret,
  });
  const { source } = await createEventSource(client.db, {
    ...space,
    createdBySubjectId: `subject-${suffix}`,
    name: "GitHub",
    visibility: "workspace",
    kind: "github",
    ownerSubjectId: null,
    externalKey: "app",
    routeSecret,
  });
  return { ...space, sourceId: source.id, createdAt: new Date(source.createdAt) };
}

type Bound = Awaited<ReturnType<typeof boundWorkspace>>;

/** Record a delivery at one source only, the way the intake does. */
async function recordAt(space: Bound, deliveryId: string) {
  const body = new TextEncoder().encode(`{"delivery":"${deliveryId}"}`);
  await recordEventDelivery(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    sourceId: space.sourceId,
    status: "accepted",
    reason: null,
    dedupeKey: `github:${deliveryId}`,
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: {},
    events: [],
    match: () => false,
  });
}

function installation() {
  return 1_000_000 + Math.floor(Math.random() * 1_000_000_000);
}

test("a delivery meant for several workspaces counts as recorded only when every one has it", async () => {
  const installationId = installation();
  const repositoryId = 5_001;
  const first = await boundWorkspace(installationId, [repositoryId]);
  const second = await boundWorkspace(installationId, [repositoryId, 5_002]);
  // Bound to the installation, but not allowing the repository: not meant for it.
  await boundWorkspace(installationId, [5_003]);
  const later = new Date(Date.now() + 60_000);
  const recorded = (deliveryId: string, firstAt = later) =>
    githubDeliveryRecordedEverywhere({
      db: client.db,
      settings,
      deliveryId,
      installationId,
      repositoryId,
      firstAt,
    });

  // Recorded nowhere.
  const deliveryId = crypto.randomUUID();
  expect(await recorded(deliveryId)).toBe(false);
  // Recorded by one of the two it was meant for.
  await recordAt(first, deliveryId);
  expect(await recorded(deliveryId)).toBe(false);
  // Made after the delivery's first attempt, the second source never got it.
  expect(await recorded(deliveryId, new Date(second.createdAt.getTime() - 1))).toBe(true);
  // By both.
  await recordAt(second, deliveryId);
  expect(await recorded(deliveryId)).toBe(true);
  // Another delivery's record, or a bare id without the `github:` prefix, isn't it.
  const other = crypto.randomUUID();
  await recordAt(first, `${other}-other`);
  await recordEventDelivery(client.db, {
    accountId: second.accountId,
    workspaceId: second.workspaceId,
    sourceId: second.sourceId,
    status: "accepted",
    reason: null,
    dedupeKey: other,
    body: new Uint8Array([1]),
    bodyBytes: 1,
    bodySha256: createHash("sha256")
      .update(new Uint8Array([1]))
      .digest("hex"),
    headers: {},
    events: [],
    match: () => false,
  });
  expect(await recorded(other)).toBe(false);
});

test("a delivery the intake recorded at every source it routes to counts as recorded", async () => {
  const installationId = installation();
  const repositoryId = 6_001;
  await boundWorkspace(installationId, [repositoryId]);
  await boundWorkspace(installationId, [repositoryId]);
  const deliveryId = crypto.randomUUID();
  const payload = {
    action: "opened",
    installation: { id: installationId },
    repository: { id: repositoryId, full_name: "acme/widgets" },
  };
  const body = new TextEncoder().encode(JSON.stringify(payload));
  const receivedAt = new Date();
  const sources = await recordGitHubWebhook({
    db: client.db,
    settings,
    webhook: {
      delivery: { event: "issues", payload, installationId, receivedAt },
      deliveryId,
      headers: new Headers({ "x-github-delivery": deliveryId, "x-github-event": "issues" }),
      body,
    },
  });
  expect(sources).toBe(2);
  const check = {
    db: client.db,
    settings,
    deliveryId,
    installationId,
    repositoryId,
    firstAt: receivedAt,
  };
  expect(await githubDeliveryRecordedEverywhere(check)).toBe(true);
  // Not known, or event triggers off: never taken as recorded.
  expect(await githubDeliveryRecordedEverywhere({ ...check, repositoryId: null })).toBe(false);
  expect(await githubDeliveryRecordedEverywhere({ ...check, installationId: null })).toBe(false);
  expect(
    await githubDeliveryRecordedEverywhere({
      ...check,
      settings: { ...settings, eventTriggersEnabled: false },
    }),
  ).toBe(false);
});

test("a delivery for an installation no workspace routes counts as not recorded", async () => {
  expect(
    await githubDeliveryRecordedEverywhere({
      db: client.db,
      settings,
      deliveryId: crypto.randomUUID(),
      installationId: installation(),
      repositoryId: 7_001,
      firstAt: new Date(),
    }),
  ).toBe(false);
});
