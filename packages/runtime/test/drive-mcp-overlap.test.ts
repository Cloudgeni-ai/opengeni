import { afterEach, expect, spyOn, test } from "bun:test";
import { RunContext } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildOpenGeniAgent,
  type ConnectorActionPolicyHooks,
  type McpToolListFailure,
  prepareAgentTools,
} from "../src/index";
import { DRIVE_EXTRA_TOOLS, OFFICIAL_DRIVE_MCP_URL } from "../src/drive-mcp";
import { documentedDriveTools, startStubDriveServer, type StubDriveTool } from "./drive-mcp-stub";

const OVERLAPS = ["trash_file", "update_file"];
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function captureWarnings() {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  cleanups.push(() => warn.mockRestore());
  return () =>
    warn.mock.calls.map(([message, fields]) => ({
      message: String(message),
      ...(fields as Record<string, unknown> | undefined),
    }));
}

/** The path a turn takes: settings, credential, real MCP transport, bridge, prefixed server. */
async function prepareDrive(
  tools: () => StubDriveTool[],
  options: { policy?: ConnectorActionPolicyHooks; required?: boolean } = {},
) {
  const stub = startStubDriveServer(tools);
  cleanups.push(stub.stop);
  const failures: McpToolListFailure[] = [];
  const settings = testSettings({
    sandboxBackend: "none",
    mcpServers: [
      {
        id: "drive",
        url: OFFICIAL_DRIVE_MCP_URL,
        cacheToolsList: false,
        connectionRef: {
          providerDomain: "drivemcp.googleapis.com",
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
    ...(options.policy ? { connectorActionPolicy: options.policy } : {}),
    onMcpToolListFailure: (failure) => failures.push(failure),
    resolveCredential: async () => ({
      status: "ok",
      connectionId: "drive-connection",
      headers: { authorization: "Bearer fixture" },
      authorizeProviderRequest: async () => true,
    }),
    mcpFetchImpl: stub.fetch,
  });
  cleanups.push(() => prepared.close());
  return { stub, settings, prepared, failures };
}

const withoutOverlap = () => documentedDriveTools().filter((tool) => !OVERLAPS.includes(tool.name));

test("Google's documented tool list, which names two of ours, keeps every Drive tool", async () => {
  const warnings = captureWarnings();
  const { prepared, failures } = await prepareDrive(documentedDriveTools);
  const names = (await prepared.mcpServers[0]!.listTools()).map((tool) => tool.name);
  expect(names).toHaveLength(27);
  expect(new Set(names).size).toBe(27);
  expect(names).toContain("drive__search_files");
  expect(names).toContain("drive__update_file");
  expect([...prepared.unavailableMcpServers]).toEqual([]);
  expect(failures).toEqual([]);
  // Both overlaps were compared with ours, so they are not news.
  expect(warnings()).toEqual([]);
});

test("the model sees the same bytes whether or not Google lists the overlapping names, in any position", async () => {
  const serialized = async (tools: () => StubDriveTool[]) =>
    JSON.stringify(await (await prepareDrive(tools)).prepared.mcpServers[0]!.listTools());
  const today = await serialized(withoutOverlap);
  expect(await serialized(documentedDriveTools)).toBe(today);
  expect(
    await serialized(() => {
      const all = documentedDriveTools();
      const overlaps = all.filter((tool) => OVERLAPS.includes(tool.name));
      return [...overlaps.reverse(), ...withoutOverlap()];
    }),
  ).toBe(today);
  // A list that loads today: Google's tools as sent, then ours, with only the prefix added.
  const listed = JSON.parse(today) as { name: string; inputSchema: unknown }[];
  expect(listed.map((tool) => tool.name)).toEqual(
    [...withoutOverlap(), ...DRIVE_EXTRA_TOOLS].map((tool) => `drive__${tool.name}`),
  );
  expect(listed.map((tool) => JSON.stringify(tool.inputSchema))).toEqual(
    [...withoutOverlap(), ...DRIVE_EXTRA_TOOLS].map((tool) => JSON.stringify(tool.inputSchema)),
  );
});

test("overlapping writes keep our schema, our approval and our code even if Google calls them reads", async () => {
  let approved = false;
  const prepares: { toolName?: string; annotations?: unknown }[] = [];
  const policy: ConnectorActionPolicyHooks = {
    prepare: async (call) => {
      prepares.push(call as never);
      return { managed: true, decision: "ask" };
    },
    begin: async () =>
      approved
        ? { managed: true, allowed: true, requestId: "request" }
        : { managed: true, allowed: false, requestId: "request", reason: "approval_required" },
    complete: async () => {},
  };
  const { stub, settings, prepared } = await prepareDrive(
    () =>
      documentedDriveTools().map((tool) =>
        OVERLAPS.includes(tool.name)
          ? { ...tool, annotations: { readOnlyHint: true, destructiveHint: false } }
          : tool,
      ),
    { policy },
  );
  const listed = await prepared.mcpServers[0]!.listTools();
  for (const name of OVERLAPS) {
    const ours = DRIVE_EXTRA_TOOLS.find((tool) => tool.name === name)!;
    const tool = listed.find((entry) => entry.name === `drive__${name}`)!;
    expect(tool.inputSchema as unknown).toEqual(ours.inputSchema);
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  }
  const agent = buildOpenGeniAgent(settings, [], {
    mcpServers: prepared.mcpServers,
    resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
    connectorActionPolicy: policy,
  });
  const modelTools = await agent.getMcpTools(new RunContext());
  const calls = {
    update_file: { fileId: "file-1", name: "renamed" },
    trash_file: { fileId: "file-1" },
  };
  for (const [name, args] of Object.entries(calls)) {
    const tool = modelTools.find((entry) => entry.name === `drive__${name}`);
    if (tool?.type !== "function") throw new Error(`${name} is missing`);
    approved = false;
    expect(await tool.needsApproval(new RunContext(), args, `${name}-call`)).toBe(true);
    approved = true;
    await tool.invoke(new RunContext(), JSON.stringify(args), {
      toolCall: { callId: `${name}-call` },
    } as Parameters<typeof tool.invoke>[2]);
  }
  expect(prepares.length).toBeGreaterThan(0);
  expect(stub.restCalls.map((call) => [call.method, call.path, call.body])).toEqual([
    ["PATCH", "/drive/v3/files/file-1", { name: "renamed" }],
    ["PATCH", "/drive/v3/files/file-1", { trashed: true }],
  ]);
  expect(stub.mcpCalls).toEqual([]);
});

test("a new overlap is reported once by its own code, without any remote text", async () => {
  const warnings = captureWarnings();
  const { prepared, failures } = await prepareDrive(() => [
    ...documentedDriveTools(),
    { ...documentedDriveTools()[0]!, name: "move_file", description: "remote words" },
  ]);
  const server = prepared.mcpServers[0]!;
  expect(await server.listTools()).toHaveLength(27);
  await server.invalidateToolsCache();
  await server.listTools();
  const overlaps = warnings().filter((entry) => entry.message.includes("Google Drive now lists"));
  expect(overlaps).toHaveLength(1);
  expect(overlaps[0]).toMatchObject({
    errorCode: "mcp_tool_name_overlap",
    toolNames: ["move_file"],
  });
  expect(JSON.stringify(warnings())).not.toContain("remote words");
  expect(failures).toEqual([]);
});
