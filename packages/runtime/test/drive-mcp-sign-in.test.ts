import { afterEach, expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import { nangoProviderDomain } from "@opengeni/contracts/nango";
import { testSettings } from "@opengeni/testing/settings";
import {
  prepareAgentTools,
  type ResolveConnectionCredentialInput,
  type ResolveConnectionCredentialResult,
} from "../src/index";
import { DriveMcpServer, OFFICIAL_DRIVE_MCP_URL } from "../src/drive-mcp";
import { documentedDriveTools, startStubDriveServer, STUB_NANGO_URL } from "./drive-mcp-stub";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Result = {
  isError?: boolean;
  content: { text: string }[];
  structuredContent: Record<string, unknown>;
};
type Options = {
  nango?: boolean;
  /** Answers a request that carries a sign-in Google accepts. */
  rest?: (request: Request, url: URL) => Response;
  /** The sign-in Google accepts; a forced refresh hands out "Bearer fresh". */
  accepted?: string;
  /** Google's answer to a sign-in it refuses. */
  refusal?: () => Response;
  /** What a forced refresh gives instead. */
  refreshed?: () => ResolveConnectionCredentialResult | Promise<ResolveConnectionCredentialResult>;
};

const unauthorized = () =>
  Response.json({ error: { code: 401, status: "UNAUTHENTICATED" } }, { status: 401 });
const authNeeded = (): ResolveConnectionCredentialResult => ({
  status: "auth_needed",
  reason: "refresh_failed",
  providerDomain: "drivemcp.googleapis.com",
  connectionId: "drive-connection",
});

/** A turn's tools over real HTTP to a stand-in for Google, starting with a sign-in it refuses. */
async function driveTurn(options: Options = {}) {
  const sent: { method: string; path: string; authorization: string | null }[] = [];
  const stub = startStubDriveServer(documentedDriveTools, (request, url) => {
    const authorization = request.headers.get("authorization");
    sent.push({ method: request.method, path: url.pathname, authorization });
    if (authorization !== (options.accepted ?? "Bearer fresh"))
      return options.refusal?.() ?? unauthorized();
    return options.rest?.(request, url) ?? Response.json({ ok: true });
  });
  cleanups.push(stub.stop);
  const resolves: ResolveConnectionCredentialInput[] = [];
  const reconnects: unknown[] = [];
  let current = "Bearer stale";
  const settings = testSettings({
    sandboxBackend: "none",
    ...(options.nango ? { nangoApiBaseUrl: STUB_NANGO_URL } : {}),
    mcpServers: [
      {
        id: "drive",
        url: OFFICIAL_DRIVE_MCP_URL,
        cacheToolsList: false,
        connectionRef: {
          providerDomain: options.nango
            ? nangoProviderDomain("google-drive")
            : "drivemcp.googleapis.com",
          kind: "oauth2",
          subjectScope: "subject",
          connectionId: "drive-connection",
        },
      },
    ],
  });
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "drive", eager: true }], {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    turnId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    executionGeneration: 1,
    credentialSubjectId: "human",
    connectorActionPolicy: {
      prepare: async () => ({ managed: false, decision: "unmanaged" }),
      begin: async () => ({ managed: false, allowed: true }),
      complete: async () => {},
    },
    onAuthNeeded: (payload) => {
      reconnects.push(payload);
    },
    resolveCredential: async (request) => {
      if (!request.destinationUrl?.includes("/drive/v3/"))
        return { status: "ok", connectionId: "drive-connection", headers: {} };
      resolves.push(request);
      if (request.forceRefresh) {
        if (options.refreshed) return options.refreshed();
        current = "Bearer fresh";
      }
      return {
        status: "ok",
        connectionId: "drive-connection",
        headers: { authorization: current },
        authorizeProviderRequest: async () => true,
        ...(options.nango
          ? {
              proxy: {
                kind: "nango_proxy" as const,
                baseUrl: STUB_NANGO_URL,
                integrationKey: "google-drive",
                providerConfigKey: "google-drive",
                nangoConnectionId: "nc-1",
              },
            }
          : {}),
      };
    },
    mcpFetchImpl: stub.fetch,
  });
  cleanups.push(() => prepared.close());
  const server = prepared.mcpServers[0]!;
  await server.listTools();
  resolves.length = 0;
  return {
    sent,
    reconnects,
    refreshes: () => resolves.map((request) => request.forceRefresh === true),
    call: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) =>
      (await (server as Required<Pick<MCPServer, "callToolResult">>).callToolResult(
        `drive__${name}`,
        args,
        null,
        signal ? { signal } : undefined,
      )) as unknown as Result,
  };
}

const doc = (_request: Request, url: URL) =>
  url.searchParams.get("alt") === "media"
    ? new Response("hello", { headers: { "content-type": "text/plain" } })
    : Response.json({ id: "f1", name: "a.txt", mimeType: "text/plain" });

test("a read Google refuses with 401 renews the sign-in once and is sent once more", async () => {
  const drive = await driveTurn();
  const result = await drive.call("get_changes_start_token", {});
  expect(result.isError).toBeFalsy();
  expect(result.structuredContent).toEqual({ ok: true });
  expect(drive.sent.map((request) => request.authorization)).toEqual([
    "Bearer stale",
    "Bearer fresh",
  ]);
  expect(drive.refreshes()).toEqual([false, true]);
  expect(drive.reconnects).toEqual([]);
});

test("a second 401 is Google's answer: no loop", async () => {
  const drive = await driveTurn({ accepted: "none" });
  const result = await drive.call("get_changes_start_token", {});
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(drive.sent).toHaveLength(2);
  expect(drive.refreshes()).toEqual([false, true]);
});

test("a refused write is never sent again, and the next one uses the renewed sign-in", async () => {
  const drive = await driveTurn();
  const refused = await drive.call("trash_file", { fileId: "f1" });
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(refused.content[1]!.text).toContain("sign-in has been renewed");
  expect(drive.sent).toHaveLength(1);
  expect(drive.refreshes()).toEqual([false, true]);
  expect((await drive.call("trash_file", { fileId: "f1" })).isError).toBeFalsy();
  expect(drive.sent.map((request) => [request.method, request.authorization])).toEqual([
    ["PATCH", "Bearer stale"],
    ["PATCH", "Bearer fresh"],
  ]);
});

test("a refused write through Nango does not claim the sign-in was renewed", async () => {
  const drive = await driveTurn({ nango: true, accepted: "none" });
  const refused = await drive.call("trash_file", { fileId: "f1" });
  expect(refused.isError).toBe(true);
  expect(refused.content).toHaveLength(1);
  expect(refused.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(drive.sent).toHaveLength(1);
});

test("a refused write says 401 even when the answer has no readable JSON", async () => {
  for (const body of ["", "<html>Unauthorized</html>"]) {
    const drive = await driveTurn({ refusal: () => new Response(body, { status: 401 }) });
    const refused = await drive.call("trash_file", { fileId: "f1" });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({ error: { code: 401 } });
    expect(refused.content[1]!.text).toContain("sign-in has been renewed");
    expect(drive.sent).toHaveLength(1);
  }
});

test("a write keeps Google's answer when access ends during the refresh", async () => {
  const drive = await driveTurn({
    refreshed: () => ({
      status: "ok",
      connectionId: "drive-connection",
      headers: { authorization: "Bearer fresh" },
      authorizeProviderRequest: async () => false,
    }),
  });
  const refused = await drive.call("trash_file", { fileId: "f1" });
  expect(refused.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(refused.content).toHaveLength(1);
  expect(drive.sent).toHaveLength(1);
});

test("a refused write keeps Google's answer when the request ends during the refresh", async () => {
  const controller = new AbortController();
  const drive = await driveTurn({
    refreshed: async () => {
      controller.abort();
      await Bun.sleep(20);
      return {
        status: "ok",
        connectionId: "drive-connection",
        headers: { authorization: "Bearer fresh" },
      };
    },
  });
  const refused = await drive.call("trash_file", { fileId: "f1" }, controller.signal);
  expect(refused.isError).toBe(true);
  expect(refused.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(drive.sent).toHaveLength(1);
});

test("a sign-in that cannot be renewed asks the person to reconnect, for reads and writes", async () => {
  for (const [name, args] of [
    ["get_changes_start_token", {}],
    ["trash_file", { fileId: "f1" }],
  ] as const) {
    const drive = await driveTurn({ refreshed: authNeeded });
    const result = await drive.call(name, args);
    expect(result.isError).toBe(true);
    expect(result.content.at(-1)!.text).toContain("Reconnect Google Drive");
    // A write also keeps Google's answer.
    if (name === "trash_file")
      expect(result.structuredContent).toMatchObject({ error: { code: 401 } });
    expect(drive.sent).toHaveLength(1);
    expect(drive.reconnects).toHaveLength(1);
  }
});

test("a refresh that lands on another account sends nothing with it", async () => {
  const drive = await driveTurn({
    refreshed: () => ({
      status: "ok",
      connectionId: "other-connection",
      headers: { authorization: "Bearer fresh" },
    }),
  });
  expect((await drive.call("get_changes_start_token", {})).isError).toBe(true);
  expect(drive.sent).toHaveLength(1);

  // The bridge refuses it itself too, where no caller tracks the connection.
  const sent: (string | null)[] = [];
  const bridge = new DriveMcpServer(
    {
      url: OFFICIAL_DRIVE_MCP_URL,
      connectionRef: {
        providerDomain: nangoProviderDomain("google-drive"),
        kind: "oauth2",
        subjectScope: "subject",
      },
    },
    {
      workspaceId: "ws_1",
      subjectId: "user:a",
      serverId: "drive",
      resolveCredential: async ({ forceRefresh }) => ({
        status: "ok",
        connectionId: forceRefresh ? "other-connection" : "drive-connection",
        headers: { authorization: forceRefresh ? "Bearer fresh" : "Bearer stale" },
      }),
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        sent.push(new Headers(init?.headers).get("authorization"));
        return unauthorized();
      }) as typeof fetch,
      createRemoteServer: () => {
        throw new Error("not used");
      },
    },
  );
  await expect(bridge.callToolResult("get_changes_start_token", {})).rejects.toThrow(
    "account changed",
  );
  expect(sent).toEqual(["Bearer stale"]);
});

test("a call cancelled during the refresh is not sent again", async () => {
  const controller = new AbortController();
  const drive = await driveTurn({
    refreshed: () => {
      controller.abort();
      return {
        status: "ok",
        connectionId: "drive-connection",
        headers: { authorization: "Bearer fresh" },
      };
    },
  });
  await expect(drive.call("get_changes_start_token", {}, controller.signal)).rejects.toThrow();
  expect(drive.sent).toHaveLength(1);
});

test("reads served through Nango recover too, including the content request", async () => {
  const metadata = await driveTurn({ nango: true, rest: doc });
  expect((await metadata.call("get_file_metadata", { fileId: "f1" })).structuredContent).toEqual({
    id: "f1",
    name: "a.txt",
    mimeType: "text/plain",
  });
  expect(metadata.refreshes()).toEqual([false, true]);

  let refusedContent = false;
  const content = await driveTurn({
    nango: true,
    accepted: "Bearer stale",
    refreshed: () => ({
      status: "ok",
      connectionId: "drive-connection",
      headers: { authorization: "Bearer stale" },
      proxy: {
        kind: "nango_proxy",
        baseUrl: STUB_NANGO_URL,
        integrationKey: "google-drive",
        providerConfigKey: "google-drive",
        nangoConnectionId: "nc-1",
      },
    }),
    rest: (request, url) => {
      if (url.searchParams.get("alt") !== "media" || refusedContent) return doc(request, url);
      refusedContent = true;
      return unauthorized();
    },
  });
  const read = await content.call("read_file_content", { fileId: "f1" });
  expect(read.structuredContent).toMatchObject({ content: "hello", truncated: false });
  expect(content.refreshes()).toEqual([false, false, true]);
});

/** Drive's permission pages: `pages` of them, 100 entries each, or endless. */
const permissionPages =
  (pages: number, token: (page: number) => string = String, name = "Person") =>
  (_request: Request, url: URL) => {
    const page = Number(url.searchParams.get("pageToken") ?? 0);
    const body: Record<string, unknown> = {
      permissions: Array.from({ length: 100 }, (_, index) => ({
        id: String(page * 100 + index),
        displayName: name,
      })),
    };
    // Drive returns only the fields asked for.
    if (page + 1 < pages && url.searchParams.get("fields")!.includes("nextPageToken"))
      body.nextPageToken = token(page + 1);
    return Response.json(body);
  };
const listAccess = async (rest: NonNullable<Options["rest"]>) => {
  const drive = await driveTurn({ nango: true, rest });
  const result = await drive.call("get_file_permissions", { fileId: "f1" });
  expect(result.isError).toBeFalsy();
  return {
    drive,
    result,
    // Absent when the result is cut to what one result may show.
    permissions: (result.structuredContent?.permissions ?? []) as { id: string }[],
  };
};

test("an access list is complete across pages, and one refresh covers the whole call", async () => {
  const one = await listAccess(permissionPages(1));
  expect(Object.keys(one.result.structuredContent)).toEqual(["permissions"]);
  const { drive, result, permissions } = await listAccess(permissionPages(3));
  expect(Object.keys(result.structuredContent)).toEqual(["permissions"]);
  expect(permissions.map((entry) => entry.id)).toEqual(
    Array.from({ length: 300 }, (_, index) => String(index)),
  );
  expect(drive.refreshes()).toEqual([false, true, false, false]);
});

test("an access list past the page limit says first that it is incomplete", async () => {
  // Exactly at the limit is still whole.
  expect((await listAccess(permissionPages(20))).result.structuredContent.incomplete).toBe(
    undefined,
  );
  const { drive, result, permissions } = await listAccess(permissionPages(21));
  expect(permissions).toHaveLength(2000);
  expect(drive.sent).toHaveLength(21);
  expect(result.content[0]!.text).toStartWith(
    '{"incomplete":true,"note":"This list is incomplete. It shows the first 2000 entries',
  );
});

test("an access list too big for one result is cut at a page and says so", async () => {
  const { drive, result } = await listAccess(permissionPages(20, String, "ø".repeat(300)));
  // The marker is still in the part of the result that is shown.
  expect(result.content[0]!.text).toContain(
    '{"incomplete":true,"note":"This list is incomplete. It shows the first 800 entries',
  );
  expect(drive.sent.length).toBeLessThan(20);
});

test("a page token Google repeats ends the list as incomplete", async () => {
  const { drive, result, permissions } = await listAccess(permissionPages(9, () => "1"));
  expect(result.structuredContent.incomplete).toBe(true);
  expect(permissions).toHaveLength(200);
  expect(drive.sent).toHaveLength(3);
});

test("a page token that is not text ends the list as incomplete", async () => {
  for (const token of [5, true, {}]) {
    const { result, permissions } = await listAccess(
      permissionPages(3, () => token as unknown as string),
    );
    expect(result.structuredContent.incomplete).toBe(true);
    expect(permissions).toHaveLength(100);
  }
});

test("a sign-in refused again on a later page is Google's answer, after one refresh", async () => {
  const pages = permissionPages(3);
  const drive = await driveTurn({
    nango: true,
    rest: (request, url) =>
      url.searchParams.has("pageToken") ? unauthorized() : pages(request, url),
  });
  const result = await drive.call("get_file_permissions", { fileId: "f1" });
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({ error: { code: 401 } });
  expect(drive.sent).toHaveLength(3);
  expect(drive.refreshes()).toEqual([false, true, false]);
});
