import { afterAll, beforeAll, expect, test } from "bun:test";
import { TurnExecutionPolicyModelUnavailableError } from "@opengeni/config";
import { directModelConnectionSpec } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  bootstrapWorkspace,
  createConnection,
  createDb,
  encryptEnvironmentValue,
  loadDirectModelProviderConnection,
  type DbClient,
} from "../src";
import { assertModelConnectionAllowsTurn } from "../src/workspace-model-connection-access";

// A chat on a direct workspace model connection whose key no longer matches
// what it selected: claim refuses with the same typed refusal as a removed
// connection, so the failed turn records `model_unavailable` with its origin.
let shared: SharedTestDatabase | null = null;
let client: DbClient;
const key = new Uint8Array(32).fill(5);
const settings = testSettings({ environmentsEncryptionKey: Buffer.from(key).toString("base64") });
const actor = "user:direct-model-connection-changed";

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("direct-model-connection-changed");
  if (!shared) throw new Error("This test requires PostgreSQL");
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

async function directConnection(apiKey: string) {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Direct connection fixture",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Direct connection fixture",
    subjectId: actor,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const connection = await createConnection(client.db, {
    accountId,
    workspaceId,
    subjectId: null,
    providerDomain: "api.openai.com",
    kind: "api_key",
    createdBySubjectId: actor,
    credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify({ apiKey })),
    metadata: {
      credentialRole: "direct_openai",
      directModelProvider: { provider: "openai", model: "fixture-model" },
    },
  });
  return { workspaceId, connection, modelId: directModelConnectionSpec(connection)!.modelId };
}

test("a direct connection whose key no longer matches refuses as model unavailable", async () => {
  const { workspaceId, modelId } = await directConnection("   ");
  const refusal = await loadDirectModelProviderConnection(
    client.db,
    settings,
    workspaceId,
    modelId,
  ).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
  expect(refusal).toMatchObject({
    code: "model_unavailable",
    modelId,
    message: "This model connection changed; reconnect and select its model",
  });
});

test("the turn gate refuses a direct connection that is gone as model unavailable", async () => {
  const { workspaceId, connection, modelId } = await directConnection("test-direct-key");
  await assertModelConnectionAllowsTurn(client.db, {
    workspaceId,
    subjectId: "worker:model-access",
    modelId,
    workspaceProviderConnectionId: connection.id,
  });
  const refusal = await assertModelConnectionAllowsTurn(client.db, {
    workspaceId,
    subjectId: "worker:model-access",
    modelId,
    // A replaced connection: the selected one is no longer there.
    workspaceProviderConnectionId: crypto.randomUUID(),
  }).then(
    () => null,
    (error: unknown) => error,
  );
  expect(refusal).toBeInstanceOf(TurnExecutionPolicyModelUnavailableError);
  expect(refusal).toMatchObject({
    code: "model_unavailable",
    modelId,
    message: "This model connection is no longer available; reconnect and select its model",
  });
});
