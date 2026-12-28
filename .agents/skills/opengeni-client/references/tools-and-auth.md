# Tools and auth

Give the agent the product's data and actions through the product's own API,
not through prompts. Two ways:

| Need                                         | Use                                         | Credential                        |
| -------------------------------------------- | ------------------------------------------- | --------------------------------- |
| Chat tools that act as the signed-in user    | MCP endpoint plus the proxy's `toolServer` | per-user token, minted by the proxy |
| Workspace-wide tools, or background agents   | OpenAPI Integration, or a workspace MCP connection | one workspace Connection          |

## Per-user MCP tools

```ts
createSessionProxyRoute(og, {
  resolve,
  createSession,
  toolServer: {
    // url defaults to OPENGENI_TOOL_SERVER_URL: public HTTPS, a tunnel when local
    approvals: { ask: ["rename_post"] }, // every write tool; `true` for all tools
    eager: ["search_posts"], // everyday tools on the first request; the rest stay searchable
  },
});
```

The endpoint, with any MCP library (the official SDK needs zod 3.25 or later):

```ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ToolRequestError, verifyToolRequest } from "@opengeni/sdk/tool-auth";
import { z } from "zod";

async function mcp(request: Request): Promise<Response> {
  let user: string;
  try {
    ({ user } = await verifyToolRequest(request));
  } catch (error) {
    if (error instanceof ToolRequestError) return error.toResponse(); // 401
    throw error;
  }
  const server = new McpServer({ name: "acme", version: "1.0.0" });
  server.registerTool(
    "search_posts",
    { description: "Search the user's posts", inputSchema: { query: z.string() } },
    async ({ query }) => ({
      content: [{ type: "text", text: JSON.stringify(await db.posts.search(user, query)) }],
    }),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  return await transport.handleRequest(request);
}
```

Mount it at the `OPENGENI_TOOL_SERVER_URL` path for every method (Next.js, in
that path's `route.ts`: `export { mcp as GET, mcp as POST }`, and keep `mcp`
itself unexported, because `next build` rejects any route export other than
HTTP methods and route config; Express: `toNodeMiddleware(mcp)`; Hono:
`toHonoHandler(mcp)`).

How it works: the proxy adds the endpoint to each chat it creates (tool names
appear to the model as `app__<tool>`; change the prefix with `toolServer.id`)
and refreshes the token on every message, approval, and answer. Tools act as
the user who started the chat, also in shared chats. The token is an HS256 JWT
signed with a key derived from `OPENGENI_API_KEY`, with `aud` set to the tool
URL, `sub` the user, and `tenant` and `workspace_id` claims.

`eager` lists the few tools nearly every chat needs (usually reads such as
search and get). The agent has them from its first request; every other tool
stays behind tool search. Keep the list short and stable: each listed schema
is sent on every request, and changing the list changes the cached prefix.

Authorize every call:

- Scope every query to the verified `user` and `tenant`. Treat ids the model
  sends as lookup keys, and check they belong to that user.
- Re-check the user's current permissions before writes; the token proves who
  the user is, not what they may do now.
- Accept this token only on the tool endpoint, and never accept the product's
  login token there.

Shape tools around what users ask. "Show my open orders" needs a list tool,
or a search whose query is optional, with filters such as status. A search
that requires a text query leaves the model guessing at keywords and failing.

Tool endpoint in another language: run `await deriveToolTokenKey()` (from
`@opengeni/sdk/tool-auth`) once, store the hex key as its own secret, and verify
the JWT with any library: HS256, `iss` `"opengeni-session-proxy"`, `aud` the
exact tool URL, plus `exp`. Python:
`jwt.decode(token, bytes.fromhex(key), algorithms=["HS256"], issuer="opengeni-session-proxy", audience=url)`.

Your own tokens instead of `toolServer`: add the server in `createSession`
(`mcpServers: [{ id, url, headers: { Authorization: "Bearer …" } }]`, plus
`{ kind: "mcp", id }` in `tools` when you pass `tools`), and return
`{ mcpCredentialUpdates: [{ id, headers }] }` from `beforeForwardMessage` to
rotate it.

Let admins choose Allow, Ask first, or Block per tool. `approvals.ask` (or
`requireApproval`) is only the recommendation. Saved choices win, and
Opengeni enforces them; an Ask call waits for a person to approve it. Build
the settings screen on your server with the same server id and exact URL you
attach:

```ts
const server = { serverId: "app", url: process.env.OPENGENI_TOOL_SERVER_URL! };
const saved = await og.asUser(admin.id).getSessionMcpToolPermissions(workspaceId, server);
// saved.defaultPermission: "Allow all" and the like; saved.tools: per-tool choices.
await og.asUser(admin.id).updateSessionMcpToolPermissions(workspaceId, {
  ...server,
  target: "tools", // or "default" for every tool without its own choice
  toolNames: ["delete_post"],
  permission: "block", // "allow" | "ask" | "block", or null to reset
  expectedRevision: saved.revision,
});
```

Writes need `capabilities:manage`. Agents cannot change their own
permissions. A change applies from each chat's next run. Choices are keyed to
the exact URL string, so changing it (even a trailing slash or query) starts
from no saved choices; re-save them under the new URL when you move the server.

### Local development

Opengeni must reach the tool endpoint over public HTTPS. Never tunnel the whole
dev app (`cloudflared tunnel --url http://localhost:3000` publishes every page,
including sign-in and admin). If the tool endpoint is its own server, tunnel
only that port. Otherwise forward only the tool path, and tunnel that port:

```ts
// tool-tunnel.ts: `bun tool-tunnel.ts`, then `cloudflared tunnel --url http://localhost:3999`
const TOOL_PATH = "/api/opengeni/tools"; // the path of OPENGENI_TOOL_SERVER_URL
const APP = "http://localhost:3000"; // the local app

Bun.serve({
  port: 3999,
  fetch(request) {
    const { pathname, search } = new URL(request.url);
    if (pathname !== TOOL_PATH && !pathname.startsWith(`${TOOL_PATH}/`)) {
      return new Response("Not found", { status: 404 });
    }
    const headers = new Headers(request.headers);
    headers.delete("host");
    headers.delete("accept-encoding");
    return fetch(`${APP}${pathname}${search}`, {
      method: request.method,
      headers,
      body: request.body,
      redirect: "manual",
    });
  },
});
```

Set `OPENGENI_TOOL_SERVER_URL=https://<name>.trycloudflare.com/api/opengeni/tools`
(the tunnel URL plus `TOOL_PATH`). Any reverse proxy that forwards only that
path works.

## OpenAPI Integrations

For an existing HTTP API, publish an OpenAPI 3.x document with only the
operations the agent may use, then install it once per workspace:

1. Store the API credential as a workspace Connection, saying where it goes:
   `credential: { headers: { Authorization: "Token …" } }`.
2. `og.client.previewApiIntegration(workspaceId, { source, connectionId })`
   compiles the operations into tools and classifies reads and writes.
3. `og.client.installApiIntegration(workspaceId, …)` with the same `source`,
   the preview's revision and digest (`expectedRevisionId`,
   `expectedContentSha256`), and the tool ids you allow (`allowedTools`, from
   `preview.tools[].id`). Writes ask for approval unless listed in
   `autoApprovedTools`; list them only for unattended runs.
4. Select the returned server id in sessions or schedules:
   `tools: [{ kind: "mcp", id: serverId }]`.

Every session in that workspace uses the same credential, so scope it to what
any member of the workspace may do. The API must be reachable from Opengeni
over public HTTPS.

## Direct current-human tools and Sites

Separate agent `toolServer` attachment above from current-human direct calls.
An authorized host's `client.tools.forWorkspace(id)` invokes known identities or
canonical symbolic paths without first loading the workspace catalog. Use
`$resolve({ identity })` plus `expectedDefinitionDigest` when code needs to pin
the complete public definition; use `$approveTarget` only after the host's human
approval UI. Never put these capabilities in iframe code. These endpoints do not
grant organization keys arbitrary human authority, and are not automatically
added to the session proxy's supported routes.

Modern `@opengeni/sdk/site` clients negotiate targeted calls. Upgraded hosts also
adapt old bundled Site clients through a bounded saved-version tool manifest;
local previews still use the frozen Codemode attempt. Use explicit
`toolGatewayMode: "catalog"` for older hosts/APIs, not speculative fallback.
Uncertain execution must be reconciled, never automatically replayed. See the SDK
README's Workspace tools section for approval and migration details.

## Credential handling

Never put tokens in prompts, Skills, `modelContext`, tool URLs, browser code,
or logs. Opengeni stores Connection and MCP header secrets encrypted and keeps
them out of the model's context.

### Your product as a vault provider

Use native vaults when the agent needs to discover and use stored credentials.
An embedding product can expose multiple remote vaults through a signed
`external` connection; an in-process host can keep using
`connectionCredentials.vaultProvider`. Keep the simple chat/tool integration
above unchanged unless the product actually needs this optional capability.

Configure remote connections on the server with `vaultsApi(client, workspaceId)`
from `@opengeni/sdk`: `installVaultProvider`, `getVaultProviderCatalog`,
`listProviderVaults`, and `linkProviderVault`. Never put provider tokens or the
signing secret in browser code, model context, or URL parameters. Verify each
request's raw-body signature and map its native account/workspace/subject to
the host's actual tenant/user before authorizing it. A shared connection must
not return a different user's inventory into the same metadata mirror; use
separate user-owned connections for user-specific stores.

Connection setup uses the existing `connections:write` and `secrets:write`
permissions and native owner checks, including authorized agent attempts for
shared connections. Personal setup requires the verified owner, and
organization setup requires its admin. List/read/write operations always use
the registered connection endpoint, not a per-call URL chosen by a tool caller.

`getVaultProviderCatalog` includes deployment availability even before anyone
connects; disable unavailable setup choices instead of collecting credentials
that this deployment cannot use. `listVaultProviderConnections` remains a
metadata-only convenience when only existing connections are needed.

For a remote host, use `createExternalVaultReceiver` from the server-only
`@opengeni/sdk/external-vault-receiver` subpath and a durable atomic replay and
mutation store. The in-memory store is only for local tests. Its
`resolveConnection` binds the native connection to one fixed host inventory;
`authorize` checks the mapped person on every operation. If the host must
register the native connection ID first, install returns saved/pending setup;
register that ID, then verify. Never accept all unknown connections into one
default tenant to avoid this registration step.

Provider capabilities are granular: do not assume every read-write vault can
update TOTP, upload files, restore history or archive items. Distinguish cached
metadata from live value reads. Incomplete discovery or an unavailable source
is not proof that the user has no matching secret. For a saved-but-pending
setup (`discoveryPending: true`), use `verifyVaultProviderConnection` with the
connection ID rather than resubmitting a consumed bootstrap token.

The native secret ask card saves to hosted vaults, or for Only me to the
connected vault the person chose for new secrets. If the host must own
collection, collect in the host UI and expose the saved item via its
provider. Keep short-lived per-attempt credentials on the existing renewable
credential callback: a stored item does not replace expiry/renewal, Git/MCP
transport bindings or cleanup. See the product's external-vault and credential
provider documentation before implementing either path.
