import { describe, expect, test } from "bun:test";
import { RunContext, type MCPServer } from "@openai/agents";
import { testSettings } from "@opengeni/testing/settings";
import {
  type ConnectorActionPolicyHooks,
  ConnectorActionExecutionError,
  buildOpenGeniAgent,
  prepareAgentTools,
} from "../src/index";

// The database can fail right after a connector action was sent, so that its
// outcome cannot be saved. The agent must then never read that it should try
// again: with Allow nothing would stop the second send. A question the server
// asks is covered by apps/worker/test/mcp-elicitation-postgres.test.ts.
const mail = { id: "mail", name: "Mail", url: "https://mail.example.com/mcp" };
// A failed call to a person's connection becomes an error result; a failed call
// to the deployment's own server fails the tool.
const settingsFor = {
  "a connection": testSettings({
    mcpServers: [
      {
        ...mail,
        connectionRef: { providerDomain: "example.com", kind: "oauth2", connectionId: "mine" },
      },
    ],
  }),
  "the deployment's server": testSettings({ mcpServers: [mail] }),
};

type Sent = () => Promise<unknown>;

async function send(answer: Sent, saves: boolean, through: keyof typeof settingsFor) {
  const settings = settingsFor[through];
  let sends = 0;
  const settled: unknown[] = [];
  const hooks: ConnectorActionPolicyHooks = {
    prepare: async () => ({ managed: true, decision: "allow" }),
    begin: async () => ({ allowed: true, managed: true, requestId: "request" }),
    complete: async (settlement) => {
      settled.push(settlement);
      if (!saves) throw new Error("write CONNECTION_CLOSED db.internal:5432");
    },
  };
  const server = {
    name: "mail",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => [
      {
        name: "send",
        description: "Sends a mail.",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object", properties: { id: { type: "number" } } },
      },
    ],
    callToolResult: async () => {
      sends++;
      return await answer();
    },
  } as unknown as MCPServer;
  const prepared = await prepareAgentTools(settings, [{ kind: "mcp", id: "mail" }], {
    accountId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    sessionId: "33333333-3333-4333-8333-333333333333",
    turnId: "44444444-4444-4444-8444-444444444444",
    attemptId: "55555555-5555-4555-8555-555555555555",
    executionGeneration: 1,
    connectorActionPolicy: hooks,
    localMcpServers: [{ id: "mail", server }],
  });
  try {
    const agent = buildOpenGeniAgent(settings, [], {
      mcpServers: prepared.mcpServers,
      resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
      connectorActionPolicy: hooks,
    });
    const tool = (await agent.getMcpTools(new RunContext())).find(({ name }) =>
      name.endsWith("send"),
    );
    if (tool?.type !== "function") throw new Error("send is missing");
    const call = { toolCall: { callId: "call" } } as never;
    expect(await tool.needsApproval(new RunContext(), {}, "call")).toBe(false);
    const output = await tool.invoke(new RunContext(), "{}", call);
    return { read: JSON.stringify(output), sends, settled };
  } finally {
    await prepared.close();
  }
}

const UNCERTAIN = "The tool outcome is uncertain. Do not retry automatically";

/** What the agent reads must not depend on whether the outcome was saved. */
async function sameWhetherSavedOrNot(
  answer: Sent,
  outcome: string,
  through: keyof typeof settingsFor = "a connection",
) {
  const saved = await send(answer, true, through);
  const unsaved = await send(answer, false, through);
  expect(unsaved).toEqual(saved);
  expect(unsaved.sends).toBe(1);
  expect(unsaved.settled).toEqual([{ requestId: "request", outcome }]);
  return unsaved.read;
}

async function uncertainWhenNotSaved(answer: Sent) {
  const { read, sends, settled } = await send(answer, false, "the deployment's server");
  expect(sends).toBe(1);
  expect(settled).toEqual([{ requestId: "request", outcome: "uncertain" }]);
  expect(read).toContain(`${UNCERTAIN}; check the provider before a new attempt.`);
  expect(read).not.toContain("try again");
  expect(read).not.toContain("db.internal");
  return read;
}

describe("a connector action whose outcome cannot be saved", () => {
  test("the agent reads the provider's result", async () => {
    expect(
      await sameWhetherSavedOrNot(
        async () => ({
          content: [{ type: "text", text: "Sent as 17." }],
          structuredContent: { id: 17 },
        }),
        "completed",
      ),
    ).toContain("Sent as 17.");
  });

  test("the agent reads the provider's error result", async () => {
    expect(
      await sameWhetherSavedOrNot(
        async () => ({ isError: true, content: [{ type: "text", text: "Mailbox full." }] }),
        "uncertain",
      ),
    ).toContain("Mailbox full.");
  });

  test("the agent reads that a connection failed and is not to be retried", async () => {
    const read = await sameWhetherSavedOrNot(async () => {
      throw new Error("socket hang up");
    }, "uncertain");
    expect(read).toContain("socket hang up");
    expect(read).toContain("Do not retry it");
  });

  test("a call that never reached the provider still reads as not executed", async () => {
    const read = await sameWhetherSavedOrNot(
      async () => {
        throw new ConnectorActionExecutionError(
          "The mail was not sent: no account.",
          "not_executed",
        );
      },
      "not_executed",
      "the deployment's server",
    );
    expect(read).toContain("The mail was not sent: no account.");
    expect(read).not.toContain(UNCERTAIN);
  });

  test("a call that failed after it was sent reads as uncertain", async () => {
    expect(
      await uncertainWhenNotSaved(async () => {
        throw new Error("socket hang up");
      }),
    ).toContain("socket hang up");
  });

  test("an answer the tool's schema refuses reads as uncertain", async () => {
    await uncertainWhenNotSaved(async () => ({
      content: [{ type: "text", text: "Sent as 17." }],
      structuredContent: { id: "17" },
    }));
  });
});
