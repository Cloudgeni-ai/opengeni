import { expect, test } from "bun:test";
import { RunContext, type MCPServer } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import { buildOpenGeniAgent, prepareAgentTools } from "../src/index";

// The eager MCP tool list (Opengeni's own server, about 0.2 s in production)
// used to block prepareTools. A host that joins it itself gets the handle as
// soon as the eager servers are connected, overlaps its own pre-request work,
// and still sees exactly the same tools and the same failure.

function gate() {
  let release!: () => void;
  const opened = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { opened, release };
}

async function fixture(options: {
  listing: Promise<void>;
  listError?: Error;
  eagerToolListing?: "before-return" | "host-joins";
}) {
  const calls = { connect: 0, list: 0, close: 0 };
  const server: MCPServer = {
    name: "fixture",
    cacheToolsList: false,
    async connect() {
      calls.connect++;
    },
    async close() {
      calls.close++;
    },
    async listTools() {
      calls.list++;
      await options.listing;
      if (options.listError) throw options.listError;
      return [
        {
          name: "lookup",
          description: "Look up a fixture",
          inputSchema: { type: "object", properties: {} },
        },
      ];
    },
    async callTool() {
      return [{ type: "text", text: "found" }];
    },
    async invalidateToolsCache() {},
  };
  const settings = testSettings({
    sandboxBackend: "none",
    lazyToolSearchEnabled: true,
    codexToolSearchEnabled: true,
    mcpServers: [{ id: "fixture", url: "https://fixture.invalid/mcp", cacheToolsList: false }],
  });
  const preparing = prepareAgentTools(settings, [{ kind: "mcp", id: "fixture", eager: true }], {
    deferNonEagerUntilToolDemand: true,
    deferredPreparationStart: "provider-dispatch",
    ...(options.eagerToolListing ? { eagerToolListing: options.eagerToolListing } : {}),
    localMcpServers: [{ id: "fixture", server }],
  });
  return { calls, preparing, settings };
}

const pending = Symbol("pending");
async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | typeof pending> {
  return await Promise.race([
    promise,
    new Promise<typeof pending>((resolve) => setTimeout(() => resolve(pending), ms)),
  ]);
}

test("host-joined eager listing returns before tools/list finishes and keeps the same tools", async () => {
  const listing = gate();
  const { calls, preparing, settings } = await fixture({
    listing: listing.opened,
    eagerToolListing: "host-joins",
  });
  // The old path cannot return while the list is held open.
  const prepared = await settledWithin(preparing, 1_000);
  if (prepared === pending) {
    listing.release();
    await (await preparing).close();
    throw new Error("prepareTools waited for the eager tool list");
  }
  try {
    expect(calls.connect).toBe(1);
    expect(calls.list).toBe(1);
    expect(prepared.eagerToolsListed).toBeDefined();
    expect(await settledWithin(prepared.eagerToolsListed!, 20)).toBe(pending);

    listing.release();
    await prepared.eagerToolsListed;
    const agent = buildOpenGeniAgent(settings, [], { mcpServers: prepared.mcpServers });
    expect((await agent.getMcpTools(new RunContext())).map((tool) => tool.name)).toEqual([
      "fixture__lookup",
    ]);
    // The join reused the one list request.
    expect(calls.list).toBe(1);
  } finally {
    await prepared.close();
  }
  expect(calls.close).toBe(1);
});

test("the default still lists eager tools before returning", async () => {
  const listing = gate();
  const { calls, preparing } = await fixture({ listing: listing.opened });
  expect(await settledWithin(preparing, 50)).toBe(pending);
  listing.release();
  const prepared = await preparing;
  try {
    expect(prepared.eagerToolsListed).toBeUndefined();
    expect(calls.list).toBe(1);
  } finally {
    await prepared.close();
  }
});

test("a required eager list failure rejects the join and fences demand with the same error", async () => {
  const failure = new Error("fixture tools/list exploded");
  const failed = await fixture({ listing: Promise.resolve(), listError: failure });
  const blockingError = await failed.preparing.then(
    () => null,
    (error: unknown) => error as Error,
  );
  expect(blockingError?.message).toContain("fixture tools/list exploded");

  const { calls, preparing } = await fixture({
    listing: Promise.resolve(),
    listError: failure,
    eagerToolListing: "host-joins",
  });
  const prepared = await preparing;
  const joinError = await prepared.eagerToolsListed!.then(
    () => null,
    (error: unknown) => error as Error,
  );
  expect(joinError?.message).toBe(blockingError!.message);
  // Later tool demand sees the same failure and cannot start preparation.
  prepared.startDeferredPreparation!();
  expect(
    await prepared.ready!.then(
      () => null,
      (error: unknown) => error,
    ),
  ).toBe(joinError);
  await prepared.close();
  expect(calls.close).toBe(1);
});

test("closing while the eager list is in flight releases the server without an unhandled rejection", async () => {
  const listing = gate();
  const { calls, preparing } = await fixture({
    listing: listing.opened,
    eagerToolListing: "host-joins",
  });
  const prepared = await preparing;
  await prepared.close();
  expect(calls.close).toBe(1);
  listing.release();
  await prepared.eagerToolsListed!.catch(() => undefined);
  await expect(prepared.ready!).rejects.toThrow();
});
