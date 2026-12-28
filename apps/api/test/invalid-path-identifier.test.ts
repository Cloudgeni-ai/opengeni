import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createWorkspace,
  getScheduledTask,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createApp } from "../src/app";
import {
  invalidPathIdentifierHttpError,
  invalidQueryIdentifierHttpError,
} from "../src/http/path-identifier";

/**
 * A client built against a newer API (for example the SDK's
 * `listScheduledTaskAccessAttention`, `GET .../scheduled-tasks/attention`)
 * talking to a server without that literal route falls through to
 * `.../scheduled-tasks/:taskId`. The non-UUID id reached PostgreSQL and the
 * caller got a 500; it is a 404.
 */

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-invalid-path-identifier");
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("invalid path identifier tests require PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function realUuidCastFailure(id: string): Promise<unknown> {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('path identifier') returning id`;
  const workspace = await createWorkspace(client!.db, { accountId: account!.id, name: "W" });
  const error = await getScheduledTask(client!.db, workspace.id, id).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).not.toBeNull();
  return { error, workspaceId: workspace.id };
}

describe("a non-UUID resource id in the path", () => {
  test("the real PostgreSQL cast failure for a path segment is a 404", async () => {
    if (!client) return;
    const { error, workspaceId } = (await realUuidCastFailure("attention")) as {
      error: unknown;
      workspaceId: string;
    };
    const mapped = invalidPathIdentifierHttpError(
      error,
      `/v1/workspaces/${workspaceId}/scheduled-tasks/attention`,
    );
    expect(mapped?.status).toBe(404);
    expect(mapped).toMatchObject({
      code: "not_found",
      retryable: false,
      details: { code: "invalid_path_identifier" },
    });
    // Nested under another literal (for example `/runs`) it is still the path id.
    expect(
      invalidPathIdentifierHttpError(
        error,
        `/v1/workspaces/${workspaceId}/scheduled-tasks/attention/runs`,
      )?.status,
    ).toBe(404);
  }, 60_000);

  test("a malformed UUID that is not a path segment stays a server error", async () => {
    if (!client) return;
    const { error, workspaceId } = (await realUuidCastFailure("configured:key")) as {
      error: unknown;
      workspaceId: string;
    };
    expect(
      invalidPathIdentifierHttpError(error, `/v1/workspaces/${workspaceId}/scheduled-tasks`),
    ).toBeNull();
  }, 60_000);

  test("other errors are untouched", () => {
    const other = Object.assign(new Error('invalid input syntax for type integer: "x"'), {
      code: "22P02",
    });
    expect(invalidPathIdentifierHttpError(other, "/v1/workspaces/x")).toBeNull();
    expect(invalidPathIdentifierHttpError(new Error("boom"), "/v1/x")).toBeNull();
  });

  test("the same cast failure for a query value is a 400 that names the parameter", async () => {
    if (!client) return;
    const { error } = (await realUuidCastFailure("not-an-id")) as { error: unknown };
    const mapped = invalidQueryIdentifierHttpError(
      error,
      new URLSearchParams({ limit: "5", connectionId: "not-an-id" }),
    );
    expect(mapped).toMatchObject({
      status: 400,
      code: "validation_failed",
      retryable: false,
      details: { code: "invalid_query_identifier" },
    });
    expect(mapped?.message).toContain("connectionId");
    expect(invalidQueryIdentifierHttpError(error, new URLSearchParams({ q: "other" }))).toBeNull();
  }, 60_000);

  test("a path with malformed percent-encoding is a 404, a server's own URIError is not", () => {
    const error = new URIError("URI error");
    expect(invalidPathIdentifierHttpError(error, "/v1/x/%E0%A4%A")?.status).toBe(404);
    // Well-formed for the router, malformed for a route that decodes again.
    expect(invalidPathIdentifierHttpError(error, "/v1/x/%25")?.status).toBe(404);
    expect(invalidPathIdentifierHttpError(error, "/v1/x/100%25%20done")?.status).toBe(404);
    expect(invalidPathIdentifierHttpError(error, "/v1/x/%E2%82%AC")).toBeNull();
    expect(invalidPathIdentifierHttpError(error, "/v1/x/a%252Fb")).toBeNull();
  });

  test("routes that decode a parameter again answer 404 for a percent sign", async () => {
    if (!client) return;
    const settings = testSettings({
      productAccessMode: "managed",
      delegationSecret: "invalid-path-identifier",
      sandboxBackend: "none",
    });
    const owner = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test:path-identifier",
      accountExternalId: owner,
      accountName: "Path identifier",
      workspaceExternalSource: "test:path-identifier",
      workspaceExternalId: owner,
      workspaceName: "Path identifier",
      subjectId: `user:${owner}`,
    });
    const grant = access.workspaceGrants[0]!;
    const app = createApp({
      settings,
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: {} as never,
      managedAuth: null,
    });
    const token = await signDelegatedAccessToken(settings.delegationSecret!, {
      ...grant,
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    for (const [method, path] of [
      ["GET", "integrations/%25/instances/main/uninstall-preview"],
      ["GET", "integrations/api%3Ax/instances/%25/uninstall-preview"],
      ["DELETE", "integrations/api%3Ax/instances/%25"],
      ["DELETE", "integrations/api%3Ax/instances/%2525"],
      ["DELETE", "members/%25"],
      ["GET", "plugins/%25/uninstall-preview"],
    ] as const) {
      const response = await app.request(`/v1/workspaces/${grant.workspaceId}/${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(method === "DELETE"
          ? { body: '{"expectedInstallationVersion":1,"expectedInstanceVersion":1}' }
          : {}),
      });
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 404`);
      expect(await response.json()).toMatchObject({ error: { retryable: false } });
    }
  }, 60_000);
});
