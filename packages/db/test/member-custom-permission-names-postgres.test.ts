// Migration 2159: a member's custom permissions may name the rights over one's
// own things and the use of shared logins. Nothing else about the check moves.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Permission } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

let shared: SharedTestDatabase | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("member-custom-permission-names");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1")
    throw new Error("Real PostgreSQL is required");
}, 180_000);
afterAll(async () => {
  await shared?.release();
});

const accepts = async (permissions: unknown) => {
  const [row] = await shared!.admin<{ valid: boolean }[]>`
    select opengeni_private.workspace_member_custom_permissions_valid(
      ${JSON.stringify(permissions)}::text::jsonb) as valid`;
  return row!.valid;
};

test("the rights over one's own things and using shared logins can be chosen", async () => {
  if (!shared) return;
  for (const name of ["secrets:use", "secrets:personal", "connections:personal"])
    expect({ name, valid: await accepts(["workspace:read", name]) }).toEqual({ name, valid: true });
  // Everything else an administrator can't put in a custom set stays out.
  const refused: string[] = [];
  for (const name of Permission.options) if (!(await accepts([name]))) refused.push(name);
  expect(refused.sort()).toEqual(
    [
      "account:admin",
      "account:read",
      "agents:manage",
      "agents:read",
      "billing:manage",
      "billing:read",
      "capabilities:manage",
      "tool_credentials:write",
      "usage_allowances:manage",
      "workspace:create",
    ].sort(),
  );
  for (const permissions of [["not:a-permission"], { 0: "workspace:read" }, "workspace:read", null])
    expect(await accepts(permissions)).toBe(false);
});

test("replacing the check kept how it runs and who owns it", async () => {
  if (!shared) return;
  const [row] = await shared.admin`
    select routine.prosecdef as definer, routine.provolatile as volatility,
      routine.proconfig as config,
      not exists (
        select 1 from aclexplode(coalesce(routine.proacl, acldefault('f', routine.proowner))) held
        where held.grantee = 0
      ) as not_public,
      routine.proowner = sibling.proowner as same_owner
    from pg_proc routine
    join pg_namespace space on space.oid = routine.pronamespace and space.nspname = 'opengeni_private'
    join pg_proc sibling on sibling.pronamespace = space.oid
      and sibling.proname = 'workspace_membership_administers'
    where routine.proname = 'workspace_member_custom_permissions_valid'`;
  expect(row).toMatchObject({
    definer: false,
    volatility: "i",
    config: ["search_path=pg_catalog, pg_temp"],
    not_public: true,
    same_owner: true,
  });
});
