import { OFFICIAL_DRIVE_MCP_URL } from "../src/drive-mcp";

export const STUB_NANGO_URL = "https://api.nango.test";
type Hints = [readOnly: boolean, destructive: boolean, idempotent: boolean, openWorld: boolean];
const READ: Hints = [true, false, true, false];
const ADD: Hints = [false, false, false, true];
const CHANGE: Hints = [false, true, false, true];

/**
 * The tools Google documents for its Drive MCP server, read 2026-12-23 from
 * https://developers.google.com/workspace/drive/api/reference/mcp: name,
 * documented hints and the main documented arguments.
 */
const DOCUMENTED: [name: string, hints: Hints, properties: string[], required: string[]][] = [
  ["add_comment_reply", ADD, ["fileId", "commentId", "replyContent"], ["fileId", "commentId"]],
  ["copy_file", ADD, ["fileId", "title", "parentId"], ["fileId"]],
  ["create_file", ADD, ["title", "parentId", "textContent", "contentMimeType"], ["title"]],
  ["download_file_content", READ, ["fileId", "exportMimeType"], ["fileId"]],
  ["get_file_metadata", READ, ["fileId"], ["fileId"]],
  ["get_file_permissions", READ, ["fileId"], ["fileId"]],
  ["get_shared_drive_metadata", READ, ["sharedDriveId"], ["sharedDriveId"]],
  ["list_file_revisions", READ, ["fileId", "pageToken"], ["fileId"]],
  ["list_recent_files", READ, ["orderBy", "pageToken"], []],
  ["list_shared_drives", READ, ["pageToken"], []],
  ["read_file_content", READ, ["fileId"], ["fileId"]],
  ["request_access", ADD, ["fileId", "role"], ["fileId", "role"]],
  ["resolve_comment_thread", ADD, ["fileId", "commentId", "operation"], ["fileId", "commentId"]],
  ["search_files", READ, ["query", "pageToken"], []],
  ["share_file", ADD, ["fileId", "role", "emailAddress"], ["fileId", "role"]],
  ["trash_file", [false, true, false, false], ["fileId"], ["fileId"]],
  ["update_file", CHANGE, ["fileId", "title", "parentId", "description", "etag"], ["fileId"]],
  ["upload_file_revision", CHANGE, ["fileId", "contentMimeType"], ["fileId", "contentMimeType"]],
];

export type StubDriveTool = {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required: string[] };
  outputSchema?: Record<string, unknown>;
  annotations: Record<string, boolean>;
};

export function documentedDriveTools(): StubDriveTool[] {
  return DOCUMENTED.map(([name, hints, properties, required]) => ({
    name,
    description: `Google's ${name}`,
    inputSchema: {
      type: "object",
      properties: Object.fromEntries(properties.map((key) => [key, { type: "string" }])),
      required,
    },
    outputSchema: { type: "object", properties: {} },
    annotations: {
      readOnlyHint: hints[0],
      destructiveHint: hints[1],
      idempotentHint: hints[2],
      openWorldHint: hints[3],
    },
  }));
}

/** A real local HTTP MCP server standing in for Google's, and a fetch that reaches only it. */
export function startStubDriveServer(
  tools: () => StubDriveTool[] = documentedDriveTools,
  /** Answers a Drive REST request; without it every request succeeds. */
  rest: (request: Request, url: URL) => Response = () => Response.json({ id: "file-1" }),
) {
  const mcpCalls: string[] = [];
  const restCalls: { method: string; path: string; body: unknown }[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/drive/v3/")) {
        const body = request.body ? await request.json() : undefined;
        restCalls.push({ method: request.method, path: url.pathname, body });
        return rest(request, url);
      }
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      if (message.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: unknown) => Response.json({ jsonrpc: "2.0", id: message.id, result });
      switch (message.method) {
        case "initialize":
          return reply({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "stub-drive", version: "1" },
          });
        case "tools/list":
          return reply({ tools: tools() });
        case "tools/call":
          mcpCalls.push(String(message.params?.name));
          return reply({ content: [{ type: "text", text: "google" }], structuredContent: {} });
        default:
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            error: { code: -32601, message: "Method not found" },
          });
      }
    },
  });
  return {
    mcpCalls,
    restCalls,
    /** Sends Google-bound requests to the stub; any other destination is refused. */
    fetch: async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      // The Nango proxy forwards the same Drive path to Google.
      const nango = url.origin === STUB_NANGO_URL && url.pathname.startsWith("/proxy/drive/v3/");
      if (nango) url.pathname = url.pathname.slice("/proxy".length);
      const google =
        nango ||
        request.url === OFFICIAL_DRIVE_MCP_URL ||
        url.origin === "https://www.googleapis.com";
      if (!google) throw new Error(`Unexpected destination ${url.origin}`);
      return await fetch(new URL(`${url.pathname}${url.search}`, server.url), {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        ...(request.body ? { body: await request.arrayBuffer() } : {}),
      });
    },
    stop: () => server.stop(true),
  };
}
