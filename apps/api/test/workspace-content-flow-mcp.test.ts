import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY,
  OPENGENI_CALLING_WORKSPACE_HEADER,
  organizationAccessPresetPermissions,
  signCallingWorkspaceProof,
} from "@opengeni/contracts";
import { appActionChangesState, findAppAction } from "@opengeni/contracts/app-actions";
import {
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  updateOrganizationInferenceResidency,
  WorkspaceContentFlowRefusedError,
  WorkspaceInferenceResidencyUnknownError,
  type Database,
  type DbClient,
  type WorkspaceContentFlowEnd,
} from "@opengeni/db";
import {
  acquireSharedTestDatabase,
  grantDeferredRuntimeAccess,
  type SharedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createSignedState } from "@opengeni/github";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";

import { createApp } from "../src/app";
import { regionRestrictedHttpError } from "../src/http/api-error";
import {
  appActionContentFlow,
  withAppActionContentFlow,
  type SessionAdminReach,
} from "../src/mcp/session-admin-access-tools";
import {
  OTHER_WORKSPACE_SESSION_TOOLS,
  reachSessionInOtherWorkspace,
  type OtherWorkspaceSessionTool,
} from "../src/mcp/session-other-workspace";
import {
  assertCallingWorkspaceExchangeAllowed,
  assertCallingWorkspaceMayReceive,
  assertOAuthConsentContentFlowAllowed,
  callingWorkspaceContentFlowGuard,
  contentFlowCheckFailure,
  requireCallingWorkspaceContentExchange,
  oauthRequestingWorkspace,
  REGION_RESTRICTED_TOOL_MESSAGE,
  withOtherWorkspaceContentFlow,
} from "../src/mcp/workspace-content-flow";

/* A session reaching another workspace of its organization never carries
   EU-only content into a workspace that isn't EU-only, in either direction,
   and never runs anything when that can't be checked; another organization's
   workspace is left to its route, which never says whether it exists. The
   setting is the organization's today, so a refusal between two workspaces of
   one organization can't be set up yet: the checks themselves are covered in
   packages/db/test/workspace-content-flow.test.ts. Opengeni's own MCP
   endpoints refuse an agent of a workspace that isn't EU-only reaching EU-only
   content. */

setDefaultTimeout(120_000);
let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("workspace-content-flow-mcp");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // As the runtime will once a later migration grants the change function; tests turn EU-only on.
  await grantDeferredRuntimeAccess(shared.admin);
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function workspace(euOnly: boolean): Promise<WorkspaceContentFlowEnd> {
  const userId = `eu-flow-mcp-${crypto.randomUUID()}`;
  const provisioned = await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "EU-only owner",
  });
  const membership = provisioned.organizationMemberships[0]!;
  if (euOnly) {
    await updateOrganizationInferenceResidency(client.db, {
      organizationId: membership.organizationId,
      actorSubjectId: `user:${userId}`,
      actorKind: "browser_person",
      euOnly: true,
      expectedVersion: 0,
      operationId: crypto.randomUUID(),
    });
  }
  return { accountId: membership.organizationId, workspaceId: membership.personalWorkspaceId };
}

function textOf(result: CallToolResult): string {
  return (result.content[0] as { text: string }).text;
}

/** A database whose every read fails, as when the setting can't be read. */
function unreadableDb(error: Error = new Error("database unavailable")): Database {
  return new Proxy({} as Database, {
    get: (_target, property) =>
      property === "then"
        ? undefined
        : () => {
            throw error;
          },
  });
}

/** Full access whose dispatch records whether anything ran in the other workspace. */
function fullAccess(here: WorkspaceContentFlowEnd) {
  const dispatched: string[] = [];
  const reach: SessionAdminReach = {
    authority: async () => {
      throw new Error("not used");
    },
    actAs: () => {
      throw new Error("not used");
    },
    sessionHasFullAccess: async () => true,
    fullAccessPerson: async () => ({
      caller: {
        kind: "person",
        accountId: here.accountId,
        subjectId: "user:eu-flow-person",
        access: {
          preset: "full",
          permissions: organizationAccessPresetPermissions("full"),
          workspaceScope: { kind: "all" },
        },
      },
      origin: "http://opengeni.test",
      dispatch: async (request: Request) => {
        dispatched.push(new URL(request.url).pathname);
        return new Response(JSON.stringify({ error: { message: "not found" } }), { status: 404 });
      },
    }),
  };
  return { reach, dispatched };
}

async function reachOther(
  here: WorkspaceContentFlowEnd,
  there: WorkspaceContentFlowEnd,
  toolName: OtherWorkspaceSessionTool,
  db = client.db,
) {
  const { reach: sessionReach, dispatched } = fullAccess(here);
  const result = await reachSessionInOtherWorkspace({
    reach: sessionReach,
    db,
    here,
    workspaceId: there.workspaceId,
    toolName,
    arguments: { sessionId: crypto.randomUUID() },
  });
  return { result, ran: dispatched.length > 0 };
}

/** Another workspace of the same organization. */
async function sameOrganization(of: WorkspaceContentFlowEnd): Promise<WorkspaceContentFlowEnd> {
  const workspaceId = crypto.randomUUID();
  await shared.admin`
    insert into workspaces (id, account_id, name) values (${workspaceId}, ${of.accountId}, 'Research')`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${of.accountId})`;
  return { accountId: of.accountId, workspaceId };
}

/** The real database until `fail()`, then unreadable: a setting that can't be read mid-call. */
function failingLater(db: Database) {
  let failed = false;
  const proxy = new Proxy(db, {
    get: (target, property, receiver) => {
      if (failed && property !== "then") throw new Error("database unavailable");
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, fail: () => (failed = true) };
}

const NOT_REACHABLE = "Session not found or access denied";
const ok: CallToolResult = { content: [{ type: "text", text: "the answer" }] };

describe("session tools in another workspace", () => {
  test("EU-only to EU-only in one organization runs every tool", async () => {
    const here = await workspace(true);
    const there = await sameOrganization(here);
    for (const tool of OTHER_WORKSPACE_SESSION_TOOLS) {
      const { ran } = await reachOther(here, there, tool);
      expect(ran).toBe(true);
    }
  });

  test("another organization's workspace is answered by its route, never by its setting", async () => {
    for (const [hereEuOnly, thereEuOnly] of [
      [true, false],
      [false, true],
      [true, true],
    ] as const) {
      const here = await workspace(hereEuOnly);
      const there = await workspace(thereEuOnly);
      for (const tool of OTHER_WORKSPACE_SESSION_TOOLS) {
        const { result, ran } = await reachOther(here, there, tool);
        // The route runs as the person in this organization and denies it,
        // exactly as for a workspace that doesn't exist.
        expect(ran).toBe(true);
        expect(textOf(result)).toContain(
          tool === "sessions_list" ? "There is no workspace with that id" : NOT_REACHABLE,
        );
        expect(textOf(result)).not.toContain("EU-only");
      }
    }
  });

  test("nothing runs when the setting can't be read", async () => {
    const here = await workspace(false);
    const there = await sameOrganization(here);
    for (const tool of ["session_get", "session_queue_message"] as const) {
      const { result, ran } = await reachOther(here, there, tool, unreadableDb());
      expect(ran).toBe(false);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Nothing was run");
    }
  });

  test("an answer that comes back after the setting can't be read is withheld", async () => {
    const here = await workspace(true);
    const there = await sameOrganization(here);
    const later = failingLater(client.db);
    const result = await withOtherWorkspaceContentFlow(
      later.db,
      { here, thereWorkspaceId: there.workspaceId, flow: "from_there" },
      async () => {
        later.fail();
        return ok;
      },
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("The answer isn't shown");
    // Unchanged, the answer comes back.
    expect(
      await withOtherWorkspaceContentFlow(
        client.db,
        { here, thereWorkspaceId: there.workspaceId, flow: "from_there" },
        async () => ok,
      ),
    ).toBe(ok);
  });

  test("a refusal reads plainly, before and after the call", () => {
    const refused = new WorkspaceContentFlowRefusedError(crypto.randomUUID(), crypto.randomUUID());
    expect(textOf(contentFlowCheckFailure(refused))).toBe(REGION_RESTRICTED_TOOL_MESSAGE);
    expect(textOf(contentFlowCheckFailure(refused, "after"))).toContain(
      "Not supported in EU-only workspaces",
    );
    expect(textOf(contentFlowCheckFailure(refused, "after"))).toContain("The answer isn't shown");
    expect(textOf(contentFlowCheckFailure(new Error("x")))).toContain("Retry");
    // Only a refusal before the call counts as a refused call.
    expect(contentFlowCheckFailure(refused)._meta).toEqual({
      [FIRST_PARTY_TOOL_ARGUMENT_REJECTED_META_KEY]: true,
    });
    expect(contentFlowCheckFailure(refused, "after")._meta).toBeUndefined();
    expect(contentFlowCheckFailure(new Error("x"))._meta).toBeUndefined();
  });
});

describe("admin_action_call in another workspace", () => {
  const read = "GET /v1/workspaces/:workspaceId/vaults";
  const readWithText = "POST /v1/workspaces/:workspaceId/knowledge/entries/search";
  const change = "POST /v1/workspaces/:workspaceId/tools/invoke";
  const call = (id: string, there: WorkspaceContentFlowEnd) => ({
    id,
    pathParameters: { workspaceId: there.workspaceId },
  });
  async function run(db: Database, here: WorkspaceContentFlowEnd, input: ReturnType<typeof call>) {
    let ran = false;
    const result = await withAppActionContentFlow(db, here, input, async () => {
      ran = true;
      return ok;
    });
    return { result, ran };
  }

  test("only a read that sends nothing but ids and paging values just brings content here", () => {
    const flow = (id: string, input: { query?: Record<string, unknown>; body?: unknown }) =>
      appActionContentFlow(findAppAction(id)!, input);
    expect(appActionChangesState(findAppAction(read)!)).toBe(false);
    expect(appActionChangesState(findAppAction(readWithText)!)).toBe(false);
    expect(flow(read, {})).toBe("from_there");
    expect(flow(read, { query: { limit: 5, cursor: "c", sessionId: "s" }, body: {} })).toBe(
      "from_there",
    );
    expect(flow(read, { query: { limit: 5, ids: ["a1", "b2"], before: true } })).toBe("from_there");
    expect(flow(read, { query: { q: "our launch plan" } })).toBe("both_ways");
    // An id or paging key whose value is free text carries it there.
    expect(flow(read, { query: { sessionId: "our EU launch plan" } })).toBe("both_ways");
    expect(flow(read, { query: { cursor: { text: "plan" } } })).toBe("both_ways");
    expect(flow(read, { query: { limit: "x".repeat(201) } })).toBe("both_ways");
    expect(flow(readWithText, { body: { query: "our launch plan" } })).toBe("both_ways");
    expect(flow(change, {})).toBe("both_ways");
  });

  test("EU-only to EU-only in one organization runs reads and changes", async () => {
    const here = await workspace(true);
    const there = await sameOrganization(here);
    for (const id of [read, readWithText, change]) {
      const { ran } = await run(client.db, here, call(id, there));
      expect(ran).toBe(true);
    }
  });

  test("another organization's workspace is left to its route", async () => {
    for (const [hereEuOnly, thereEuOnly] of [
      [true, false],
      [false, true],
    ] as const) {
      const here = await workspace(hereEuOnly);
      const there = await workspace(thereEuOnly);
      for (const id of [read, change]) {
        const { result, ran } = await run(client.db, here, call(id, there));
        expect(ran).toBe(true);
        expect(result).toBe(ok);
      }
    }
  });

  test("its own workspace and actions without a workspace aren't moves", async () => {
    const here = await workspace(false);
    // Nothing is read, so even an unreadable setting doesn't matter.
    expect((await run(unreadableDb(), here, call(change, here))).ran).toBe(true);
    expect(
      (
        await run(unreadableDb(), here, {
          id: "GET /v1/organizations/:organizationId/workspaces",
          pathParameters: { organizationId: here.accountId, workspaceId: crypto.randomUUID() },
        })
      ).ran,
    ).toBe(true);
  });

  test("nothing runs when the setting can't be read", async () => {
    const here = await workspace(false);
    const there = await sameOrganization(here);
    const { result, ran } = await run(unreadableDb(), here, call(read, there));
    expect(ran).toBe(false);
    expect(textOf(result)).toContain("Nothing was run");
  });
});

describe("Opengeni's own MCP endpoints called from another workspace", () => {
  const secret = "workspace-content-flow-mcp-secret";
  const stateSecret = "workspace-content-flow-mcp-state-secret";
  const settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: secret,
    integrationsStateSecret: stateSecret,
    publicBaseUrl: "https://opengeni.test",
  });

  /**
   * Every MCP endpoint behind the one guard. Each records what it reached right
   * after authorizing, as the real endpoints do, then runs (noted in `ran`) and
   * answers with the reached workspace's content.
   */
  function endpoints(db: Database, organization?: string) {
    const ran: string[] = [];
    const app = new Hono();
    app.use("/v1/*", callingWorkspaceContentFlowGuard({ db, settings }));
    const answer = async (c: Context, reached: { workspaceId: string } | { accountId: string }) => {
      await requireCallingWorkspaceContentExchange(db, c.req.raw, reached);
      ran.push(c.req.path);
      return c.json({ answer: "EU-only content" });
    };
    app.all("/v1/mcp", async (c) =>
      organization ? await answer(c, { accountId: organization }) : c.json({ answer: "x" }),
    );
    app.all("/v1/workspaces/:workspaceId/mcp", (c) =>
      answer(c, { workspaceId: c.req.param("workspaceId") }),
    );
    app.all("/v1/workspaces/:workspaceId/mcp/denied", (c) => c.json({ error: "not found" }, 404));
    // An endpoint that forgot to record what it reached.
    app.all("/v1/workspaces/:workspaceId/mcp/forgetful", (c) => {
      ran.push(c.req.path);
      return c.json({ answer: "EU-only content" });
    });
    app.all("/v1/workspaces/:workspaceId/mcp/*", (c) =>
      answer(c, { workspaceId: c.req.param("workspaceId") }),
    );
    app.all("/v1/workspaces/:workspaceId/sessions", (c) => c.json({ answer: "not MCP" }));
    app.onError((error, c) => {
      const restricted = regionRestrictedHttpError(error);
      if (restricted) return c.json({ code: restricted.code }, 422);
      if (error instanceof HTTPException) return c.json({ message: error.message }, error.status);
      return c.json({ message: "internal" }, 500);
    });
    const request = async (
      path: string,
      calling?: WorkspaceContentFlowEnd | string,
      method = "tools/call",
    ) =>
      await app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(calling === undefined
            ? {}
            : {
                [OPENGENI_CALLING_WORKSPACE_HEADER]:
                  typeof calling === "string"
                    ? calling
                    : await signCallingWorkspaceProof(secret, calling),
              }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
    return { request, ran };
  }
  const paths = (reached: WorkspaceContentFlowEnd) => [
    `/v1/workspaces/${reached.workspaceId}/mcp`,
    `/v1/workspaces/${reached.workspaceId}/mcp/files`,
    `/v1/workspaces/${reached.workspaceId}/mcp/docs`,
    // An endpoint added later is covered without changing the guard.
    `/v1/workspaces/${reached.workspaceId}/mcp/anything-new`,
    "/v1/mcp",
  ];

  test("a call is refused before it runs unless content may move both ways", async () => {
    const eu = await workspace(true);
    const euElsewhere = await workspace(true);
    const other = await workspace(false);
    const otherElsewhere = await workspace(false);
    for (const [reached, calling] of [
      [eu, other],
      // EU-only content written into a workspace that isn't EU-only.
      [other, eu],
    ] as const) {
      const { request, ran } = endpoints(client.db, reached.accountId);
      for (const path of paths(reached)) {
        const refused = await request(path, calling);
        expect(refused.status, path).toBe(422);
        expect(await refused.json()).toEqual({ code: "region_restricted" });
      }
      // Refused after authorization and before anything ran.
      expect(ran).toEqual([]);
    }
    for (const [reached, calling] of [
      [eu, euElsewhere],
      [eu, eu],
      [other, otherElsewhere],
    ] as const) {
      const { request, ran } = endpoints(client.db, reached.accountId);
      for (const path of paths(reached)) expect((await request(path, calling)).status).toBe(200);
      expect(ran.length).toBe(5);
    }
  });

  test("the handshake only brings content back, so it answers by the one-way rule", async () => {
    const eu = await workspace(true);
    const other = await workspace(false);
    // Listing a workspace that isn't EU-only from an EU-only one is fine.
    const fromOther = endpoints(client.db, other.accountId);
    for (const path of paths(other))
      expect((await fromOther.request(path, eu, "tools/list")).status, path).toBe(200);
    // Listing EU-only content from a workspace that isn't: the answer is withheld.
    const fromEu = endpoints(client.db, eu.accountId);
    for (const path of paths(eu)) {
      const refused = await fromEu.request(path, other, "tools/list");
      expect(refused.status, path).toBe(422);
      expect(JSON.stringify(await refused.json())).not.toContain("EU-only content");
    }
    for (const method of ["initialize", "ping", "notifications/initialized"])
      expect((await fromOther.request(paths(other)[0]!, eu, method)).status, method).toBe(200);
  });

  test("a request naming no workspace, or with a proof this deployment didn't sign, is an outside client", async () => {
    const eu = await workspace(true);
    const { request, ran } = endpoints(client.db, eu.accountId);
    for (const path of paths(eu)) expect((await request(path)).status, path).toBe(200);
    ran.length = 0;
    // Another deployment signs under its own secret; a forged proof is no
    // different. The proof only lets the endpoint refuse, so it counts as none.
    const otherDeployment = await signCallingWorkspaceProof("another-deployment-secret", {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
    });
    for (const proof of ["ogcw_forged-signature", "not-a-proof", otherDeployment]) {
      for (const path of paths(eu)) expect((await request(path, proof)).status, path).toBe(200);
    }
    expect(ran.length).toBe(15);
    // Not an MCP endpoint: the header means nothing there.
    expect((await request(`/v1/workspaces/${eu.workspaceId}/sessions`, "x")).status).toBe(200);
  });

  test("another deployment's workspace sharing the secret is an outside client", async () => {
    // Staging calling production's MCP: the proof opens, but names a workspace
    // production doesn't have. It answered every request with 503 before.
    const eu = await workspace(true);
    const elsewhere = { accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() };
    const { request, ran } = endpoints(client.db, eu.accountId);
    for (const path of paths(eu)) {
      for (const method of ["initialize", "tools/list", "tools/call"]) {
        const response = await request(path, elsewhere, method);
        expect(response.status, `${path} ${method}`).toBe(200);
        expect(await response.json()).toEqual({ answer: "EU-only content" });
      }
    }
    expect(ran.length).toBe(15);
    // A workspace gone from an organization that is still here is this
    // deployment's own (deleted while its agent ran): fails closed as before.
    const deleted = { accountId: eu.accountId, workspaceId: crypto.randomUUID() };
    const own = endpoints(client.db, eu.accountId);
    for (const path of paths(eu)) {
      const called = await own.request(path, deleted, "tools/call");
      expect(called.status, path).toBe(503);
      expect(await called.json()).toEqual({
        message:
          "Nothing was run: it couldn't be confirmed that content may move between these workspaces. Retry.",
      });
      const listed = await own.request(path, deleted, "tools/list");
      expect(listed.status, path).toBe(503);
      expect(JSON.stringify(await listed.json())).not.toContain("EU-only content");
    }
    // Only the handshakes ran; their answers were withheld.
    expect(own.ran.length).toBe(5);
    // Whether it is this deployment's workspace can't be read: fails closed.
    const unreadable = endpoints(unreadableDb(), eu.accountId);
    for (const method of ["tools/list", "tools/call"]) {
      const response = await unreadable.request("/v1/mcp", elsewhere, method);
      expect(response.status, method).toBe(503);
      expect(JSON.stringify(await response.json())).not.toContain("EU-only content");
    }
    // Only the handshake ran; its answer was withheld.
    expect(unreadable.ran).toEqual(["/v1/mcp"]);
  });

  test("an expired proof this deployment signed is its own agent's: refused, nothing runs", async () => {
    const eu = await workspace(true);
    const { request, ran } = endpoints(client.db, eu.accountId);
    const expired = await signCallingWorkspaceProof(
      secret,
      { ...eu, expiresInSeconds: 1 },
      Math.floor(Date.now() / 1000) - 600,
    );
    for (const path of paths(eu)) expect((await request(path, expired)).status, path).toBe(403);
    // Sealed under this secret with a claim this version doesn't accept (a
    // newer signer during a rollout): its own, so refused too.
    const key = await crypto.subtle.importKey(
      "raw",
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(`opengeni calling-workspace proof v1\u0000${secret}`),
      ),
      "AES-GCM",
      false,
      ["encrypt"],
    );
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode("ogcw_") },
        key,
        new TextEncoder().encode(
          JSON.stringify({ ...eu, exp: Math.floor(Date.now() / 1000) + 300, issuer: "x" }),
        ),
      ),
    );
    const newer = `ogcw_${Buffer.from([...iv, ...sealed]).toString("base64url")}`;
    for (const path of paths(eu)) expect((await request(path, newer)).status, path).toBe(403);
    expect(ran).toEqual([]);
  });

  test("with no secret to check a proof with, a request naming a workspace is refused", async () => {
    const eu = await workspace(true);
    const proof = await signCallingWorkspaceProof(secret, eu);
    const unsigned = testSettings({ productAccessMode: "managed", delegationSecret: undefined });
    const app = new Hono();
    app.use("/v1/*", callingWorkspaceContentFlowGuard({ db: client.db, settings: unsigned }));
    app.all("/v1/mcp", (c) => c.json({ answer: "EU-only content" }));
    const call = (headers: Record<string, string>) =>
      app.request("/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }),
      });
    expect((await call({ [OPENGENI_CALLING_WORKSPACE_HEADER]: proof })).status).toBe(403);
    expect((await call({})).status).toBe(200);
  });

  test("an endpoint's own refusal is passed on, never replaced by the setting", async () => {
    const eu = await workspace(true);
    const other = await workspace(false);
    // Even when the setting can't be read: nothing was answered.
    const { request } = endpoints(unreadableDb(), eu.accountId);
    expect((await request(`/v1/workspaces/${eu.workspaceId}/mcp/denied`, other)).status).toBe(404);
  });

  test("fails closed when the setting can't be read or the endpoint didn't check", async () => {
    const eu = await workspace(true);
    const other = await workspace(false);
    for (const path of paths(other)) {
      const { request, ran } = endpoints(unreadableDb(), other.accountId);
      const response = await request(path, eu);
      expect(response.status, path).toBe(503);
      expect(ran).toEqual([]);
      const listed = await request(path, eu, "tools/list");
      expect(listed.status, path).toBe(503);
      expect(JSON.stringify(await listed.json())).not.toContain("EU-only content");
    }
    // A lost database connection answers as it does everywhere else.
    const lost = Object.assign(new Error("terminating connection"), { code: "57P01" });
    const lostAnswer = await endpoints(unreadableDb(lost), other.accountId).request(
      paths(other)[0]!,
      eu,
      "tools/list",
    );
    expect(lostAnswer.status).toBe(503);
    expect(await lostAnswer.json()).toEqual({
      message: "The workspace is temporarily unavailable. Retry shortly.",
    });
    // /v1/mcp that didn't say which organization it served.
    expect((await endpoints(client.db).request("/v1/mcp", eu, "tools/list")).status).toBe(503);
    // An endpoint that never recorded what it reached: its answer is withheld.
    const forgetful = await endpoints(client.db).request(
      `/v1/workspaces/${other.workspaceId}/mcp/forgetful`,
      eu,
    );
    expect(forgetful.status).toBe(503);
    expect(JSON.stringify(await forgetful.json())).not.toContain("EU-only content");
    // An endpoint the guard never saw, given a request naming a calling
    // workspace: refused before it runs. Without the header it is an outside
    // caller, unchanged.
    const unguarded = (headers: Record<string, string>) =>
      new Request("https://opengeni.test/v1/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
      });
    const unchecked = await requireCallingWorkspaceContentExchange(
      client.db,
      unguarded({ [OPENGENI_CALLING_WORKSPACE_HEADER]: "ogcw_anything" }),
      { accountId: other.accountId },
    ).then(
      () => null,
      (error: unknown) => error,
    );
    expect(unchecked).toBeInstanceOf(HTTPException);
    expect((unchecked as HTTPException).status).toBe(503);
    await requireCallingWorkspaceContentExchange(client.db, unguarded({}), {
      accountId: other.accountId,
    });
    // A workspace that doesn't exist.
    const missing = crypto.randomUUID();
    expect((await endpoints(client.db).request(`/v1/workspaces/${missing}/mcp`, eu)).status).toBe(
      503,
    );
  });

  test("the checks themselves: a workspace, and every workspace of an organization", async () => {
    const eu = await workspace(true);
    const other = await workspace(false);
    for (const reached of [{ workspaceId: eu.workspaceId }, { accountId: eu.accountId }]) {
      await expect(
        assertCallingWorkspaceMayReceive(client.db, reached, other),
      ).rejects.toBeInstanceOf(WorkspaceContentFlowRefusedError);
      await assertCallingWorkspaceMayReceive(client.db, reached, eu);
      await expect(
        assertCallingWorkspaceExchangeAllowed(client.db, reached, other),
      ).rejects.toBeInstanceOf(WorkspaceContentFlowRefusedError);
    }
    // Content may come back to an EU-only workspace, but not go both ways.
    for (const reached of [{ workspaceId: other.workspaceId }, { accountId: other.accountId }]) {
      await assertCallingWorkspaceMayReceive(client.db, reached, eu);
      await expect(
        assertCallingWorkspaceExchangeAllowed(client.db, reached, eu),
      ).rejects.toBeInstanceOf(WorkspaceContentFlowRefusedError);
    }
  });

  describe("MCP OAuth consent", () => {
    const callback = "https://opengeni.test/v1/integrations/oauth/callback";
    const stateFor = (end: WorkspaceContentFlowEnd) =>
      createSignedState(stateSecret, {
        kind: "mcp_oauth_reference",
        id: crypto.randomUUID(),
        accountId: end.accountId,
        workspaceId: end.workspaceId,
      });
    const consent = (
      db: Database,
      reached: { workspaceId: string } | { accountId: string },
      request: { redirectUri: string; state: string | null },
    ) =>
      assertOAuthConsentContentFlowAllowed(
        { db, settings },
        { request, requestUrl: "https://opengeni.test/oauth/authorize", reached },
      );

    test("Opengeni's own client is named by its signed state", () => {
      const other = { accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() };
      expect(
        oauthRequestingWorkspace(
          settings,
          { redirectUri: callback, state: stateFor(other) },
          "https://opengeni.test/oauth/authorize",
        ),
      ).toEqual(other);
      // An outside client is not an Opengeni workspace.
      expect(
        oauthRequestingWorkspace(
          settings,
          { redirectUri: "http://127.0.0.1:33418/callback", state: "client-state" },
          "https://opengeni.test/oauth/authorize",
        ),
      ).toBeNull();
      // Opengeni's own callback, however spelled, without a state naming a workspace.
      for (const redirectUri of [
        callback,
        "https://OPENGENI.test./v1/integrations/oauth/callback/",
        "https://opengeni%2Etest/v1/integrations/oauth/callback",
      ]) {
        for (const state of [null, "client-state", createSignedState(stateSecret, {})]) {
          expect(() =>
            oauthRequestingWorkspace(
              settings,
              { redirectUri, state },
              "https://opengeni.test/oauth/authorize",
            ),
          ).toThrow();
        }
      }
    });

    test("a grant to EU-only content is refused to a workspace that isn't EU-only", async () => {
      const eu = await workspace(true);
      const euElsewhere = await workspace(true);
      const other = await workspace(false);
      for (const reached of [{ workspaceId: eu.workspaceId }, { accountId: eu.accountId }]) {
        await expect(
          consent(client.db, reached, { redirectUri: callback, state: stateFor(other) }),
        ).rejects.toBeInstanceOf(WorkspaceContentFlowRefusedError);
        await consent(client.db, reached, { redirectUri: callback, state: stateFor(euElsewhere) });
        // Outside clients the organization connects stay allowed.
        await consent(client.db, reached, {
          redirectUri: "http://127.0.0.1:33418/callback",
          state: null,
        });
      }
      // An EU-only workspace may not be granted a non-EU one either: its calls would carry
      // EU-only content there.
      for (const reached of [{ workspaceId: other.workspaceId }, { accountId: other.accountId }]) {
        await expect(
          consent(client.db, reached, { redirectUri: callback, state: stateFor(eu) }),
        ).rejects.toBeInstanceOf(WorkspaceContentFlowRefusedError);
      }
      const otherElsewhere = await workspace(false);
      await consent(
        client.db,
        { workspaceId: other.workspaceId },
        { redirectUri: callback, state: stateFor(otherElsewhere) },
      );
      // Another deployment's workspace is an outside client.
      for (const reached of [{ workspaceId: eu.workspaceId }, { accountId: eu.accountId }]) {
        await consent(client.db, reached, {
          redirectUri: callback,
          state: stateFor({ accountId: crypto.randomUUID(), workspaceId: crypto.randomUUID() }),
        });
        // A workspace gone from an organization still here is this deployment's: refused.
        await expect(
          consent(client.db, reached, {
            redirectUri: callback,
            state: stateFor({ accountId: other.accountId, workspaceId: crypto.randomUUID() }),
          }),
        ).rejects.toBeInstanceOf(WorkspaceInferenceResidencyUnknownError);
      }
      // A setting that can't be read refuses.
      await expect(
        consent(
          unreadableDb(),
          { workspaceId: other.workspaceId },
          {
            redirectUri: callback,
            state: stateFor(eu),
          },
        ),
      ).rejects.toThrow("database unavailable");
    });
  });
});

describe("an import into a workspace named by its external identity", () => {
  const importCall = (source: string, externalId: string) => ({
    id: "POST /v1/workspaces/external/:source/:externalId/session-imports",
    pathParameters: { source, externalId },
    body: { title: "Our EU launch plan" },
  });

  test("resolves the workspace and checks the pair both ways, failing closed", async () => {
    const here = await workspace(true);
    const there = await sameOrganization(here);
    const externalId = `crm-${crypto.randomUUID()}`;
    await shared.admin`
      update workspaces set external_source = 'crm', external_id = ${externalId}
      where id = ${there.workspaceId}`;
    const run = async (db: Database, input: ReturnType<typeof importCall>) => {
      let ran = false;
      const result = await withAppActionContentFlow(db, here, input, async () => {
        ran = true;
        return ok;
      });
      return { result, ran };
    };
    // EU-only to EU-only in one organization.
    expect((await run(client.db, importCall("crm", externalId))).ran).toBe(true);
    // No such workspace: its route answers.
    expect((await run(client.db, importCall("crm", "unknown"))).ran).toBe(true);
    // The workspace can't be resolved: nothing runs.
    const unresolved = await run(unreadableDb(), importCall("crm", externalId));
    expect(unresolved.ran).toBe(false);
    expect(textOf(unresolved.result)).toContain("Nothing was run");
    // The setting can't be read once the import returns: its answer is withheld.
    const later = failingLater(client.db);
    const withheld = await withAppActionContentFlow(
      later.db,
      here,
      importCall("crm", externalId),
      async () => {
        later.fail();
        return ok;
      },
    );
    expect(textOf(withheld)).toContain("The answer isn't shown");
  });
});

test("the API answers a refused move with 422 region_restricted", async () => {
  const error = regionRestrictedHttpError(
    new WorkspaceContentFlowRefusedError(crypto.randomUUID(), crypto.randomUUID()),
  );
  expect(error?.status).toBe(422);
  expect(error?.code).toBe("region_restricted");
  expect(error?.retryable).toBe(false);
  expect(error?.message).toContain("Not supported in EU-only workspaces");
  expect(regionRestrictedHttpError(new Error("other"))).toBeNull();

  // Through the app's one error mapping, as every route raising it is answered.
  const app = createApp({
    settings: testSettings({ databaseUrl: shared.adminUrl }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
  app.get("/region-restricted-probe", () => {
    throw new WorkspaceContentFlowRefusedError(crypto.randomUUID(), crypto.randomUUID());
  });
  const response = await app.request("/region-restricted-probe");
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({
    error: { status: 422, code: "region_restricted", retryable: false },
  });
});
