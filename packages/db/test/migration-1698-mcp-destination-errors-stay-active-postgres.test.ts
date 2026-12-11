import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_DESTINATION_CONNECTION_ERRORS } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const MIGRATION = "1698_mcp_destination_errors_stay_active.sql";
// The exact diagnostics MCP setup saved with status error before 1698.
const LEGACY = {
  blocked:
    "This deployment does not allow the connector’s address. Use an allowed address, then reconnect.",
  unresolvable:
    "This deployment could not find the connector’s address. Check that the address is reachable from this deployment, then reconnect.",
};

let owned: OwnerMigratedTestDatabase | null = null;
let source: string | null = null;
let before: string | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("mcp-destination-errors-stay-active");
  if (!owned) {
    if (requireRealDatabase) throw new Error("1698 PostgreSQL fixture is unavailable");
    return;
  }
  source = join(import.meta.dir, "../drizzle");
  before = await mkdtemp(join(tmpdir(), "opengeni-before-1698-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < MIGRATION)
      await copyFile(join(source, name), join(before, name));
  }
  // The NOSUPERUSER NOBYPASSRLS owner, exactly like production.
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: before });
}, 900_000);

afterAll(async () => {
  await owned?.release();
  if (before) await rm(before, { recursive: true, force: true });
}, 180_000);

type Row = {
  status: string;
  lastError: string | null;
  version: number;
  authorityGeneration: number;
};

async function connection(
  accountId: string,
  workspaceId: string,
  status: string,
  lastError: string | null,
): Promise<string> {
  return await owned!.admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${accountId}, true)`;
    await tx`select set_config('opengeni.workspace_id', ${workspaceId}, true)`;
    const [row] = await tx<{ id: string }[]>`
      insert into connections (account_id, workspace_id, provider_domain, kind,
        credential_encrypted, status, last_error)
      values (${accountId}, ${workspaceId}, 'mcp.example.test', 'api_key', 'ciphertext',
        ${status}, ${lastError})
      returning id`;
    return row!.id;
  });
}

async function read(id: string): Promise<Row> {
  const [row] = await owned!.admin<Row[]>`
    select status, last_error as "lastError", version,
      authority_generation::int as "authorityGeneration"
    from connections where id = ${id}`;
  return row!;
}

describe("1698 brings connections stuck on an MCP address failure back to active (real PostgreSQL)", () => {
  test("only the two exact destination errors move, with the current diagnostic", async () => {
    if (!owned || !source) return;
    const [account] = await owned.admin<{ id: string }[]>`
      insert into managed_accounts (name) values ('destination errors') returning id`;
    const accountId = account!.id;
    const [workspace] = await owned.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${accountId}, 'team') returning id`;
    const workspaceId = workspace!.id;
    await owned.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}, ${accountId})`;

    const unresolvable = await connection(accountId, workspaceId, "error", LEGACY.unresolvable);
    const blocked = await connection(accountId, workspaceId, "error", LEGACY.blocked);
    const otherError = await connection(accountId, workspaceId, "error", "something else");
    const needsReauth = await connection(
      accountId,
      workspaceId,
      "needs_reauth",
      LEGACY.unresolvable,
    );
    const revoked = await connection(accountId, workspaceId, "revoked", LEGACY.blocked);
    const ids = [unresolvable, blocked, otherError, needsReauth, revoked];
    const seeded = new Map(await Promise.all(ids.map(async (id) => [id, await read(id)] as const)));

    await migrate(owned.ownerUrl, undefined, { migrationsDirectory: source });

    for (const [id, message] of [
      [unresolvable, MCP_DESTINATION_CONNECTION_ERRORS.unresolvable],
      [blocked, MCP_DESTINATION_CONNECTION_ERRORS.blocked],
    ] as const) {
      const was = seeded.get(id)!;
      expect(await read(id)).toEqual({
        status: "active",
        lastError: message,
        version: was.version + 1,
        authorityGeneration: was.authorityGeneration + 1,
      });
    }
    for (const id of [otherError, needsReauth, revoked]) {
      expect(await read(id)).toEqual(seeded.get(id)!);
    }
    const [posture] = await owned.admin<{ forced: boolean }[]>`
      select relforcerowsecurity as forced from pg_class
      where relname = 'connections' and relkind = 'r'`;
    expect(posture!.forced).toBe(true);
  }, 300_000);
});
