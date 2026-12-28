/**
 * Rotating OPENGENI_BETTER_AUTH_SECRET with OPENGENI_BETTER_AUTH_SECRET_PREVIOUS
 * and OPENGENI_BETTER_AUTH_SECRET_VERSIONED (docs/deployment.md, "Rotating
 * signing secrets"): a browser signed in before the switch stays signed in,
 * through Better Auth and Opengeni's own routes, new cookies are signed with
 * the current secret only, and they survive the end of the rotation.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createDb, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

const ORIGIN = "http://opengeni.test";
const OLD = "managed-auth-rotation-old-secret-000000000032";
const NEW = "managed-auth-rotation-new-secret-000000000032";
const PASSWORD = "rotation keeps everyone signed in 7341";

let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("managed-auth-secret-rotation");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function managedApp(
  betterAuthSecret: string,
  options: {
    previous?: string;
    versioned?: boolean;
  } = {},
) {
  return createApp({
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      managedAuthSessionSetMode: "legacy",
      managedAuthRequireEmailVerification: false,
      betterAuthSecret,
      betterAuthSecretPrevious: options.previous,
      betterAuthSecretVersioned: options.versioned ?? options.previous !== undefined,
      publicBaseUrl: ORIGIN,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}

type App = ReturnType<typeof managedApp>;

/** The cookies a response sets, as a request Cookie header. */
function cookiesFrom(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";", 1)[0]!)
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

async function sessionEmail(app: App, cookie: string): Promise<string | null> {
  const response = await app.request("/v1/auth/get-session", {
    headers: { origin: ORIGIN, cookie },
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { user?: { email?: string } } | null;
  return body?.user?.email ?? null;
}

describe("rotating the Better Auth secret", () => {
  test("a browser signed in before the switch stays signed in while the old value is previous", async () => {
    const email = `rotation-${crypto.randomUUID()}@example.test`;
    const before = managedApp(OLD);
    const signUp = await before.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ name: "Rotation Check", email, password: PASSWORD }),
    });
    await settleDeferredManagedAuthEmails();
    expect(signUp.status).toBe(200);
    const oldCookie = cookiesFrom(signUp);
    expect(oldCookie).toContain("session_token=");
    expect(await sessionEmail(before, oldCookie)).toBe(email);

    // A bare secret change signs everyone out: the rotation needs PREVIOUS.
    expect(await sessionEmail(managedApp(NEW), oldCookie)).toBeNull();

    const rotating = managedApp(NEW, { previous: OLD });
    expect(await sessionEmail(rotating, oldCookie)).toBe(email);
    // Opengeni's own routes read the same session.
    const workspaces = await rotating.request("/v1/workspaces", {
      headers: { origin: ORIGIN, cookie: oldCookie },
    });
    expect(workspaces.status).toBe(200);

    // A sign-in during the rotation is signed with the new secret only, so it
    // survives dropping the old value.
    const signIn = await rotating.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(signIn.status).toBe(200);
    const newCookie = cookiesFrom(signIn);
    // The end of the rotation: the old value is gone, Better Auth stays versioned.
    const after = managedApp(NEW, { versioned: true });
    expect(await sessionEmail(after, newCookie)).toBe(email);
    expect(await sessionEmail(after, oldCookie)).toBeNull();
    expect(await sessionEmail(managedApp(OLD), newCookie)).toBeNull();
  }, 60_000);
});
