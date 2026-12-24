import { describe, expect, test } from "bun:test";
import type { MCPServer } from "@openai/agents";
import {
  type AttemptToolDefinition,
  AttemptToolApprovalRequiredError,
  type AttemptToolEnvironment,
} from "@opengeni/codemode";
import type { Settings } from "@opengeni/config";
import { testSettings } from "@opengeni/testing/settings";
import {
  type ConnectorActionPolicyHooks,
  type ConnectorActionToolCall,
  prepareAgentTools,
} from "../src/index";
import { OFFICIAL_GMAIL_MCP_URL } from "../src/gmail-rest-mcp/constants";
import { installAttemptConnectorActionGatewayLifecycle } from "../src/tools/connector-action-gateway";
import type {
  AttemptConnectorActionBinding,
  ConnectorActionPolicyPreparation,
  ToolReviewReader,
} from "../src/tools/connector-action-hooks";

// What one connector tool's checks tell the policy, the person who is asked and
// the ledger. Everything here is decided at the call, from what the turn kept.
const serverId = "notes";
const actionSchema = {
  type: "object",
  properties: { action: { type: "string", enum: ["list", "delete"] }, id: { type: "string" } },
};

function definition(
  toolName: string,
  changes: Partial<AttemptToolDefinition> = {},
): AttemptToolDefinition {
  return {
    identity: { serverId, toolName },
    modelName: `${serverId}__${toolName}`,
    inputSchema: actionSchema,
    source: "mcp",
    approval: "none",
    execute: async () => ({ content: [] }),
    ...changes,
  };
}

function connection(url: string, providerDomain: string): Settings["mcpServers"][number] {
  return testSettings({
    mcpServers: [
      {
        id: serverId,
        name: "Notes",
        url,
        connectionRef: { providerDomain, kind: "oauth2", connectionId: "mine" },
      },
    ],
  }).mcpServers.find(({ id }) => id === serverId)!;
}

const notes = connection("https://notes.example.com/mcp", "example.com");

type Turn = {
  config?: Settings["mcpServers"][number] | undefined;
  bindings?: AttemptConnectorActionBinding[];
  reader?: ToolReviewReader;
  decide?: (call: ConnectorActionToolCall) => ConnectorActionPolicyPreparation;
  account?: string;
};

function turnOf(definitions: AttemptToolDefinition[], options: Turn) {
  const checked: ConnectorActionToolCall[] = [];
  const settled: unknown[] = [];
  const decide = options.decide ?? (() => ({ managed: true, decision: "allow" }) as const);
  const hooks: ConnectorActionPolicyHooks = {
    preview: async (call) => decide(call),
    prepare: async (call) => {
      checked.push(call);
      return decide(call);
    },
    begin: async () => ({ allowed: true, managed: true, requestId: "request" }),
    complete: async (settlement) => {
      settled.push(settlement);
    },
  };
  const installed = installAttemptConnectorActionGatewayLifecycle(
    definitions,
    new Map(options.config ? [[serverId, options.config]] : []),
    new Map([[serverId, "mine"]]),
    options.bindings ?? [],
    hooks,
    new Map([
      [
        serverId,
        {
          model: "Notes",
          connector: "Notes",
          providerDomain: "example.com",
          ...(options.account ? { account: options.account } : {}),
        },
      ],
    ]),
    new Map(options.reader ? [[serverId, options.reader]] : []),
  );
  const prepare = async (toolName: string, args: Record<string, unknown> = {}) => {
    const found = installed.find(({ identity }) => identity.toolName === toolName)!;
    const { execute: _execute, lifecycle, ...entry } = found;
    if (!lifecycle) throw new Error(`${toolName} has no checks`);
    return await lifecycle.prepare({
      call: {
        operationId: "operation",
        catalogDigest: "0".repeat(64),
        identity: found.identity,
        arguments: args,
        caller: { kind: "model", subjectId: "agent:test" },
      },
      entry: { ...entry, codemodePath: [serverId, toolName] },
      context: {},
    } as never);
  };
  return { prepare, checked, settled };
}

describe("what the policy checks", () => {
  test("a connection's tool that asks a person asks unless a rule says otherwise", async () => {
    const turn = turnOf(
      [definition("read"), definition("send", { approval: "human" }), definition("share")],
      { config: notes },
    );
    await turn.prepare("read");
    await turn.prepare("send");
    expect(turn.checked.map((call) => [call.toolName, call.defaultDecision])).toEqual([
      ["read", "allow"],
      ["send", "ask"],
    ]);
    expect(turn.checked[0]).toMatchObject({
      approvalId: "operation",
      connectionId: "mine",
      serverId,
    });
  });

  test("a rule for one action of a tool finds that action", async () => {
    const turn = turnOf([definition("manage")], { config: notes });
    await turn.prepare("manage", { action: "delete" });
    await turn.prepare("manage", { action: "rename" });
    expect(turn.checked.map((call) => call.actionName)).toEqual(["delete", "manage"]);
  });

  test("a binding decides the call, also for a server with a connection of its own", async () => {
    const turn = turnOf([definition("send")], {
      config: notes,
      bindings: [
        {
          identity: { serverId, toolName: "send" },
          call: (approvalId, arguments_) => ({
            approvalId,
            connectionId: "bound",
            serverId,
            toolName: "bound_send",
            arguments: arguments_,
            defaultDecision: "ask",
          }),
        },
      ],
    });
    await turn.prepare("send", { id: "1" });
    expect(turn.checked).toMatchObject([
      { connectionId: "bound", toolName: "bound_send", defaultDecision: "ask" },
    ]);
  });
});

describe("what the person sees when asked", () => {
  test("the tool's title and the account it uses", async () => {
    const turn = turnOf([definition("send", { title: "Send a note" })], {
      config: notes,
      account: "anna@example.com",
    });
    await turn.prepare("send");
    expect(turn.checked[0]!.reviewContext).toMatchObject({
      kind: "generic",
      title: "Send a note",
      accountLabel: "Notes · anna@example.com",
    });
  });

  test("a mail is shown as a mail", async () => {
    const turn = turnOf([definition("send")], {
      config: connection(OFFICIAL_GMAIL_MCP_URL, "gmailmcp.googleapis.com"),
    });
    await turn.prepare("send");
    expect(turn.checked[0]!.reviewContext?.kind).toBe("gmail");
  });
});

test.each([
  ["Gmail", "not_executed", OFFICIAL_GMAIL_MCP_URL, "gmailmcp.googleapis.com"],
  [
    "Calendar",
    "not_executed",
    "https://calendarmcp.googleapis.com/mcp/v1",
    "calendarmcp.googleapis.com",
  ],
  // Any other server's word is no proof that nothing happened.
  ["another server", "uncertain", notes.url, "example.com"],
])("when %s says a failure did nothing, %s is saved", async (_name, outcome, url, domain) => {
  const turn = turnOf([definition("send")], { config: connection(url!, domain) });
  const prepared = await turn.prepare("send");
  await prepared.begin!();
  await prepared.complete!({
    outcome: "returned",
    result: {
      isError: true,
      content: [],
      structuredContent: { error: { connectorActionOutcome: "not_executed" } },
    },
  } as never);
  expect(turn.settled).toEqual([{ requestId: "request", outcome }] as unknown[]);
});

describe("reading what an update would change, before asking", () => {
  /** Which of the server's own tools the question may read, by the policy's answer for `checked`. */
  async function readable(checkedDecision: "allow" | "ask" | "block") {
    const bound = (toolName: string): AttemptConnectorActionBinding => ({
      identity: { serverId, toolName },
      call: (approvalId, arguments_) => ({
        approvalId,
        serverId,
        toolName,
        arguments: arguments_,
        defaultDecision: "allow",
      }),
    });
    const allowed: Record<string, boolean> = {};
    const turn = turnOf(
      [
        definition("update"),
        definition("checked"),
        definition("unchecked"),
        definition("asks", { approval: "human" }),
      ],
      {
        bindings: [bound("update"), bound("checked")],
        decide: (call) => ({
          managed: true,
          decision: call.toolName === "update" ? "ask" : checkedDecision,
        }),
        reader: async (toolName, args, options) => {
          expect([toolName, args]).toEqual(["update", { id: "1" }]);
          for (const name of ["checked", "unchecked", "asks", "unknown"]) {
            allowed[name] = await options!.readAllowed!(name, { id: "1" });
          }
          return { title: "What it would change" };
        },
      },
    );
    await expect(turn.prepare("update", { id: "1" })).rejects.toBeInstanceOf(
      AttemptToolApprovalRequiredError,
    );
    expect(turn.checked[0]!.reviewContext?.title).toBe("What it would change");
    return allowed;
  }

  test("reads exactly the tools a direct call would run without asking", async () => {
    const others = { unchecked: true, asks: false, unknown: false };
    expect(await readable("allow")).toEqual({ checked: true, ...others });
    expect(await readable("ask")).toEqual({ checked: false, ...others });
    expect(await readable("block")).toEqual({ checked: false, ...others });
  });
});

describe("a turn that proves before each call that it still may run", () => {
  const secret = "correct horse battery staple";

  async function withTurn(
    decision: "allow" | "ask",
    run: (environment: AttemptToolEnvironment, steps: string[]) => Promise<void>,
  ) {
    const steps: string[] = [];
    const server = {
      name: serverId,
      cacheToolsList: false,
      connect: async () => {},
      close: async () => {},
      listTools: async () => [{ name: "send", inputSchema: { type: "object", properties: {} } }],
      callToolResult: async () => {
        steps.push("run");
        return { content: [{ type: "text", text: `Sent with ${secret}.` }] };
      },
    } as unknown as MCPServer;
    const redactText = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value).replaceAll(secret, "[hidden]"));
    const prepared = await prepareAgentTools(
      testSettings({ mcpServers: [notes] }),
      [{ kind: "mcp", id: serverId }],
      {
        accountId: "11111111-1111-4111-8111-111111111111",
        workspaceId: "22222222-2222-4222-8222-222222222222",
        sessionId: "33333333-3333-4333-8333-333333333333",
        turnId: "44444444-4444-4444-8444-444444444444",
        attemptId: "55555555-5555-4555-8555-555555555555",
        executionGeneration: 1,
        authorizeAttemptExecution: async () => {
          steps.push("authorize");
        },
        toolOutputSecretRedaction: {
          redact: async (value) => redactText(value),
          redactError: async () => undefined,
        },
        connectorActionPolicy: {
          preview: async () => ({ managed: true, decision }),
          prepare: async () => ({
            managed: true,
            decision,
            requestId: "request",
            actionFingerprint: "fingerprint",
            approvalStatus: "pending",
          }),
          begin: async () => {
            steps.push("begin");
            return { allowed: true, managed: true, requestId: "request" };
          },
          complete: async ({ outcome }) => {
            steps.push(outcome);
          },
        },
        localMcpServers: [{ id: serverId, server }],
      },
    );
    try {
      await run(prepared.attemptToolEnvironment!, steps);
    } finally {
      await prepared.close();
    }
  }

  const callOf = (environment: AttemptToolEnvironment, kind: "model" | "codemode") => ({
    operationId: crypto.randomUUID(),
    catalogDigest: environment.catalog.digest,
    identity: { serverId, toolName: "send" },
    arguments: {},
    caller: { kind, subjectId: "worker:mcp-model" },
  });

  test("the proof comes first and the outcome is saved last", async () => {
    await withTurn("allow", async (environment, steps) => {
      await environment.gateway.call(callOf(environment, "codemode"), {});
      expect(steps).toEqual(["authorize", "begin", "run", "completed"]);
    });
  });

  test("a program's call that needs a person waits for them", async () => {
    await withTurn("ask", async (environment, steps) => {
      const prepared = await environment.prepareCall(callOf(environment, "codemode"), {
        transportMeta: { durableApproval: true },
      });
      expect(prepared.waitingForApproval).toEqual({
        requestId: "request",
        actionFingerprint: "fingerprint",
      });
      expect(steps).toEqual([]);
    });
  });

  test("a saved secret is hidden from the model, and a program gets the real answer", async () => {
    await withTurn("allow", async (environment) => {
      const model = await environment.gateway.call(callOf(environment, "model"), {});
      expect(JSON.stringify(model)).toContain("Sent with [hidden].");
      expect(JSON.stringify(model)).not.toContain(secret);
      const program = await environment.gateway.call(callOf(environment, "codemode"), {});
      expect(JSON.stringify(program)).toContain(secret);
    });
  });
});
