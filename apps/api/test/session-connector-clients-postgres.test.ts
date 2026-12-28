import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { resolveSessionFirstPartyMcpTools } from "@opengeni/config";
import type { CapabilityCatalogItem, Permission, Session } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { createDb, createOrganizationApiKey } from "@opengeni/db";
import {
  type RestrictedRuntimeTestDatabase,
  acquireRestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { connectorSelectionUpdate } from "../../../packages/react/src/app/lib/composer-connectors";
import { attachSessionCapability } from "../../../packages/react/src/session-capability-policy";
import { createApp } from "../src/app";

// The real connection card and composer code against the real HTTP app: a
// connector added in a chat never changes the chat's built-in tools.
let shared: RestrictedRuntimeTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("session-connector-clients");
  if (!acquired) throw new Error("Connector client tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const PERMISSIONS: Permission[] = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
];

/** Saved before the secret and message tools got the names they have today. */
const WORKSPACE_SETTINGS = {
  sessionToolDefaults: {
    mcpServerIds: ["notes"],
    firstPartyMcpTools: [
      "session_get",
      "session_send_message",
      "variable_set_list",
      "variable_set_set_variable",
    ],
  },
};
const BUILT_INS = ["secret_save", "secret_search", "session_get", "session_queue_message"];

async function fixture() {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Connector clients') returning id`;
  const accountId = account!.id;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Connector clients')
    returning id`;
  const workspaceId = workspace!.id;
  await shared.admin`
    update workspaces
    set settings = settings || ${JSON.stringify(WORKSPACE_SETTINGS)}::text::jsonb
    where id = ${workspaceId}`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const token = `ogk_${crypto.randomUUID()}`;
  await createOrganizationApiKey(client.db, {
    accountId,
    name: "Connector clients host",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: PERMISSIONS,
  });
  const noop = async () => undefined;
  const settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    delegationSecret: "session-connector-clients-secret",
    sandboxBackend: "none",
    mcpServers: ["opengeni", "notes", "mail"].map((id) => ({
      id,
      url: `https://${id}.example/mcp`,
      cacheToolsList: false,
    })),
  });
  const app = createApp({
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
    },
    objectStorage: null,
    githubStateSecret: "session-connector-clients",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}),
  } as unknown as ApiRouteDeps);
  const request = async (method: string, path: string, body?: unknown): Promise<Session> => {
    const response = await app.request(`/v1/workspaces/${workspaceId}/sessions${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    expect(response.ok, await response.clone().text()).toBe(true);
    return (await response.json()) as Session;
  };
  const created = await request("POST", "", {
    initialMessage: "Synthetic chat; never execute a model",
  });
  // Chats created before the fix lack the renamed tools in their stored list.
  await shared.admin`
    update sessions set first_party_mcp_tools = '["session_get"]'::jsonb
    where id = ${created.id}`;
  return {
    workspaceId,
    sessionId: created.id,
    read: () => request("GET", `/${created.id}`),
    save: (body: unknown) => request("PUT", `/${created.id}/tool-policy`, body),
    builtIns: (session: Session) =>
      [...resolveSessionFirstPartyMcpTools(settings, session, WORKSPACE_SETTINGS)].sort(),
  };
}

function expectKept(session: Session) {
  expect(session.toolPolicy).toMatchObject({
    mode: "explicit",
    firstPartyMode: "workspace_default",
  });
  expect(session.tools.map((tool) => tool.id).sort()).toEqual(["mail", "notes", "opengeni"]);
}

test("a connector added from the agent's card leaves the chat's built-in tools alone", async () => {
  const f = await fixture();
  expect(f.builtIns(await f.read())).toEqual(BUILT_INS);
  const api = {
    getSession: f.read,
    updateSessionToolPolicy: (_workspace: string, _session: string, body: unknown) => f.save(body),
  };
  await attachSessionCapability(
    ((key: string) => key) as never,
    api as never,
    f.workspaceId,
    f.sessionId,
    { kind: "mcp", tools: [{ kind: "mcp", id: "mail" }] } as CapabilityCatalogItem,
  );
  const after = await f.read();
  expectKept(after);
  expect(f.builtIns(after)).toEqual(BUILT_INS);
}, 120_000);

test("a connector switched on and off in the composer leaves the chat's built-in tools alone", async () => {
  const f = await fixture();
  const defaults = ["notes"];
  const on = await f.save(
    connectorSelectionUpdate(
      (await f.read()) as never,
      new Set(["notes"]),
      new Set(["notes", "mail"]),
      defaults,
    ),
  );
  expectKept(on);
  expect(f.builtIns(on)).toEqual(BUILT_INS);
  const off = await f.save(
    connectorSelectionUpdate(on as never, new Set(["notes", "mail"]), new Set(["notes"]), defaults),
  );
  expect(off.tools.map((tool) => tool.id).sort()).toEqual(["notes", "opengeni"]);
  expect(f.builtIns(off)).toEqual(BUILT_INS);
}, 120_000);
