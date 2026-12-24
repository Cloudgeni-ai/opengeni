// What `secrets:personal` lets a person do over HTTP: everything with their
// own private vaults and logins, nothing with a shared vault or anyone else's.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { type Permission, signDelegatedAccessToken } from "@opengeni/contracts";
import { createDb, type DbClient, ensureManagedAccessForUser } from "@opengeni/db";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";

setDefaultTimeout(120_000);

const delegationSecret = randomBytes(32).toString("hex");
let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("own-secrets-routes");
  if (!acquired) throw new Error("Own secret route tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  app = createApp({
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret,
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
    }),
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
  } as never);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

const OWN: Permission[] = ["workspace:read", "secrets:list", "secrets:use", "secrets:personal"];
const ALL: Permission[] = ["workspace:read", "secrets:list", "secrets:use", "secrets:write"];

async function workspace() {
  const userId = `own-secrets-${crypto.randomUUID()}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Colleague",
  });
  const workspaceId = access.defaultWorkspaceId!;
  const { accountId } = access.workspaceGrants.find((held) => held.workspaceId === workspaceId)!;
  const memberId = `user:own-secrets-${crypto.randomUUID()}`;
  await shared.admin`insert into workspaces (account_id, name) values (${accountId}, 'Home')`;
  await shared.admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    select ${accountId}, ${memberId}, 'member', 'active', id from workspaces
    where account_id = ${accountId} and name = 'Home'`;
  await shared.admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${memberId}, 'custom', ${shared.admin.json(OWN)})`;
  const as =
    (subjectId: string, permissions: Permission[]) =>
    async (method: string, path: string, body?: unknown) => {
      const token = await signDelegatedAccessToken(delegationSecret, {
        accountId,
        workspaceId,
        subjectId,
        permissions,
        principalKind: "human_session",
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
      const response = await app.request(`/v1/workspaces/${workspaceId}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, text, json: () => JSON.parse(text) as never };
    };
  const reader = as(
    memberId,
    OWN.filter((held) => held !== "secrets:personal"),
  );
  return { member: as(memberId, OWN), reader, colleague: as(`user:${userId}`, ALL), accountId };
}

const login = (name: string) => ({
  name,
  type: "login",
  fields: [{ name: "password", kind: "concealed", value: "first" }],
});
type Vault = { id: string; generation: number; canWrite: boolean; canManage: boolean };
type Item = {
  id: string;
  vaultId: string;
  generation: number;
  fields: { id: string; currentVersion: number }[];
};

function ok<T>(response: { status: number; text: string; json: () => T }, status: number): T {
  if (response.status !== status) throw new Error(`${response.status}: ${response.text}`);
  return response.json();
}

test("a person makes, changes, moves, restores and deletes their own private logins", async () => {
  const { member } = await workspace();
  const mine = ok<Vault>(await member("POST", "/vaults", { name: "Mine", ownerKind: "user" }), 201);
  expect(mine).toMatchObject({ canWrite: true, canManage: true });
  const other = ok<Vault>(
    await member("POST", "/vaults", { name: "Second", ownerKind: "user" }),
    201,
  );
  ok(
    await member("PATCH", `/vaults/${mine.id}`, {
      name: "Mine too",
      expectedGeneration: mine.generation,
    }),
    200,
  );

  const item = ok<Item>(await member("POST", `/vaults/${mine.id}/items`, login("Mail")), 201);
  const path = `/vaults/${mine.id}/items/${item.id}`;
  ok(
    await member("PATCH", path, {
      name: "My mail",
      fields: [{ name: "password", kind: "concealed", value: "second" }],
      expectedGeneration: item.generation,
    }),
    200,
  );
  ok(
    await member("POST", `${path}/fields/${item.fields[0]!.id}/restore`, {
      version: item.fields[0]!.currentVersion,
    }),
    200,
  );
  expect((await member("DELETE", path)).status).toBeLessThan(300);
  ok(await member("POST", `${path}/restore`), 200);
  const moved = ok<Item>(
    await member("POST", `${path}/move`, { targetVaultId: other.id, mode: "move" }),
    200,
  );
  expect(moved.vaultId).toBe(other.id);
  expect((await member("DELETE", `/vaults/${mine.id}`, { confirmName: "Mine too" })).status).toBe(
    204,
  );
});

test("a shared vault, a colleague's vault and sharing one's own login are all refused", async () => {
  const { member, colleague, accountId } = await workspace();
  const team = ok<Vault>(
    await colleague("POST", "/vaults", { name: "Team", ownerKind: "workspace" }),
    201,
  );
  const theirs = ok<Vault>(
    await colleague("POST", "/vaults", { name: "Theirs", ownerKind: "user" }),
    201,
  );
  const shipped = ok<Item>(
    await colleague("POST", `/vaults/${team.id}/items`, login("Deploy key")),
    201,
  );
  const hidden = ok<Item>(
    await colleague("POST", `/vaults/${theirs.id}/items`, login("Private")),
    201,
  );
  const mine = ok<Vault>(await member("POST", "/vaults", { name: "Mine", ownerKind: "user" }), 201);
  const own = ok<Item>(await member("POST", `/vaults/${mine.id}/items`, login("Mail")), 201);
  const snapshot = async () => {
    const rows = await shared.admin`
      select item.id, item.vault_id, item.name, item.archived_at, item.updated_at, vault.name as vault
      from vaults vault left join vault_items item on item.vault_id = vault.id
      where vault.account_id = ${accountId} order by vault.id, item.id`;
    return JSON.stringify(rows);
  };
  const before = await snapshot();

  // The shared vault is there to use, not to change.
  const listed = ok<{ vaults: Vault[] }>(await member("GET", "/vaults"), 200).vaults;
  expect(listed.find((vault) => vault.id === team.id)).toMatchObject({
    canWrite: false,
    canManage: false,
  });
  const field = shipped.fields[0]!;
  const itemPath = `/vaults/${team.id}/items/${shipped.id}`;
  const taken = { name: "Taken", expectedGeneration: 1 };
  const attempts: [string, string, unknown?][] = [
    ["POST", "/vaults", { name: "Ours", ownerKind: "workspace" }],
    ["PATCH", `/vaults/${team.id}`, taken],
    ["DELETE", `/vaults/${team.id}`, { confirmName: "Team" }],
    ["POST", `/vaults/${team.id}/items`, login("New")],
    ["PATCH", itemPath, taken],
    ["DELETE", itemPath],
    ["DELETE", `${itemPath}?permanent=true`],
    ["POST", `${itemPath}/restore`],
    ["POST", `${itemPath}/fields/${field.id}/restore`, { version: field.currentVersion }],
    ["POST", `${itemPath}/move`, { targetVaultId: mine.id, mode: "move" }],
    ["POST", `${itemPath}/move`, { targetVaultId: mine.id, mode: "copy" }],
    ["POST", `/vaults/${mine.id}/items/${own.id}/move`, { targetVaultId: team.id, mode: "move" }],
    ["POST", `/vaults/${mine.id}/items/${own.id}/move`, { targetVaultId: team.id, mode: "copy" }],
  ];
  for (const [method, path, body] of attempts) {
    const response = await member(method, path, body);
    expect({ method, path, status: response.status }).toEqual({ method, path, status: 403 });
    expect(response.text).toContain("change secrets");
  }
  for (const [method, path, body] of [
    ["PATCH", `/vaults/${theirs.id}`, taken],
    ["PATCH", `/vaults/${theirs.id}/items/${hidden.id}`, taken],
    // Naming one's own vault in the path reaches no other vault's item.
    ["PATCH", `/vaults/${mine.id}/items/${shipped.id}`, taken],
    ["DELETE", `/vaults/${mine.id}/items/${hidden.id}`, undefined],
    ["POST", `/vaults/${mine.id}/items/${own.id}/move`, { targetVaultId: theirs.id, mode: "move" }],
  ] as const)
    expect((await member(method, path, body)).status).toBe(404);
  expect(await snapshot()).toBe(before);
});

test("without the permission not even one's own vault can be made", async () => {
  const { reader } = await workspace();
  const response = await reader("POST", "/vaults", { name: "Mine", ownerKind: "user" });
  expect(response.status).toBe(403);
  expect(response.text).toContain("change secrets");
});
