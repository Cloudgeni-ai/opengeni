import { afterAll, beforeAll, expect, test } from "bun:test";
import type { AccessGrant } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb } from "@opengeni/db";
import { HTTPException } from "hono/http-exception";
import { createRigForApi, updateRigForApi } from "../src/rigs";

// The name check runs before the write, so requests sent together all pass it.
// The ones the unique index stops get the same 409 as a name already taken.

let shared: SharedTestDatabase | null;
let client: ReturnType<typeof createDb> | undefined;
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("core-rig-name-race");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("PostgreSQL required");
  }
  if (shared) client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace(): Promise<AccessGrant> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "opengeni:additional-organization",
    accountExternalId: `rig-race-${suffix}`,
    accountName: "Rig race",
    workspaceExternalSource: "test",
    workspaceExternalId: `rig-race-${suffix}`,
    workspaceName: "Rig race",
    subjectId: `user:rig-race-${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

function create(grant: AccessGrant, name: string) {
  return createRigForApi({ db: client!.db }, grant, {
    scope: "workspace",
    name,
    checks: [],
    credentialHooks: [],
  });
}

async function outcomes(attempts: Promise<unknown>[]): Promise<unknown[]> {
  return (await Promise.allSettled(attempts))
    .map((result) =>
      result.status === "fulfilled"
        ? "ok"
        : result.reason instanceof HTTPException
          ? result.reason.status
          : result.reason,
    )
    .sort();
}

test("creating the same name at once makes one and answers 409 to the rest", async () => {
  if (!client) return;
  const grant = await workspace();
  // Several names, so the first round's connection setup can't hide the race.
  for (const name of ["one", "two", "three", "four", "five"]) {
    expect(await outcomes(Array.from({ length: 4 }, () => create(grant, name)))).toEqual([
      409,
      409,
      409,
      "ok",
    ]);
  }
}, 60_000);

test("renaming two to the same name at once keeps one and answers 409 to the other", async () => {
  if (!client) return;
  const grant = await workspace();
  const rigs = [await create(grant, "a"), await create(grant, "b")];
  expect(
    await outcomes(
      rigs.map((rig) => updateRigForApi({ db: client!.db }, grant, rig, { name: "shared" })),
    ),
  ).toEqual([409, "ok"]);
}, 60_000);
