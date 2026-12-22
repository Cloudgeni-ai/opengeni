import { expect, test } from "bun:test";
import type { AttemptToolResult } from "@opengeni/contracts";
import { executeCommandReadWithRefresh } from "../src/command-read-refresh";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { PrefixedMcpServer } from "../src/index";
import type { MCPServer } from "@openai/agents";
import { ControlRequest, ErrorCode } from "@opengeni/agent-proto";
import {
  SelfhostedControlError,
  NatsControlRpc,
  agentErrorToControlError,
} from "../src/sandbox/selfhosted/control-rpc";
import { OpStreamUnavailableError } from "../src/sandbox/selfhosted/op-transport";
import { ProviderCommandObservationUnavailableError } from "../src/sandbox/provider-command-session";

const commandId = "6cfa95ae-29cc-48cb-9ab1-2613d15f1dde";
const receipt = (terminal = false, chunks: unknown[] = []): AttemptToolResult => ({
  content: [{ type: "text", text: JSON.stringify({ commandId, terminal, chunks }) }],
});

const snapshot = (result: AttemptToolResult) =>
  JSON.parse((result.content[0] as { text: string }).text);

/** An API that holds a read as the real one does: until the command settles,
 * `ended` says so, the wait is over, or the caller hangs up. Answers without
 * waiting would hide how often it is asked. */
function holdingApi(
  terminal: () => boolean,
  options: { read?: () => AttemptToolResult; ended?: () => boolean } = {},
) {
  const waits: unknown[] = [];
  let cancelled = 0;
  return {
    waits,
    cancelled: () => cancelled,
    call: async (args: Record<string, unknown>, signal?: AbortSignal) => {
      waits.push(args.waitSeconds);
      const deadline = Date.now() + Number(args.waitSeconds) * 1000;
      while (!terminal() && !options.ended?.() && Date.now() < deadline) {
        if (signal?.aborted) {
          cancelled++;
          throw signal.reason;
        }
        await Bun.sleep(5);
      }
      return options.read?.() ?? receipt(terminal());
    },
  };
}

const observationUnavailable = (readRetryAllowed: boolean) =>
  new ProviderCommandObservationUnavailableError(
    { kind: "modal-router-v1" } as never,
    new Error("Modal command read access budget exhausted"),
    readRetryAllowed,
  );

test("temporary live transport failure preserves retained output after API reauthorization", async () => {
  for (const error of [
    new OpStreamUnavailableError("private transport detail"),
    new SelfhostedControlError({
      message: "offline",
      code: ErrorCode.ERROR_CODE_AGENT_OFFLINE,
      reason: "agent_offline",
      retryable: false,
      agentOffline: true,
    }),
    new SelfhostedControlError({
      message: "timeout",
      code: ErrorCode.ERROR_CODE_TIMEOUT,
      reason: "agent_reconnecting",
      retryable: true,
    }),
    new SelfhostedControlError({
      message: "busy",
      code: ErrorCode.ERROR_CODE_DRAINING,
      reason: null,
      retryable: true,
      draining: true,
    }),
    Object.assign(new Error("connection reset"), { code: "ECONNRESET" }),
    observationUnavailable(true),
  ]) {
    const calls: string[] = [];
    const args = { commandId, cursor: "unchanged", maxOutputBytes: 64, waitSeconds: 0 };
    const result = await executeCommandReadWithRefresh({
      toolName: "command_wait",
      args,
      call: async (readArgs) => {
        calls.push("api");
        expect(readArgs).toEqual({ ...args, waitSeconds: 0 });
        const value = receipt(false, [{ stream: "stdout", chunk: "already durable" }]);
        return { ...value, structuredContent: snapshot(value) };
      },
      refresh: async () => {
        calls.push("refresh");
        throw error;
      },
    });
    expect(calls).toEqual(["api", "refresh", "api"]);
    expect(snapshot(result)).toMatchObject({
      terminal: false,
      chunks: [{ stream: "stdout", chunk: "already durable" }],
      freshness: { status: "refresh_unavailable", retryable: true },
      timedOut: false,
    });
    expect(result.structuredContent).toEqual(snapshot(result));
    expect(JSON.stringify(result)).not.toContain(error.message);
  }
});

test("refresh fallback never hides revoked authorization or a failed API read", async () => {
  let reads = 0;
  const denied: AttemptToolResult = { content: [{ type: "text", text: "denied" }], isError: true };
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId },
    call: async () => (++reads === 1 ? receipt(false, ["sensitive retained output"]) : denied),
    refresh: async () => {
      throw new OpStreamUnavailableError("offline");
    },
  });
  expect(result).toBe(denied);
  reads = 0;
  const failure = new Error("API authority unavailable");
  await expect(
    executeCommandReadWithRefresh({
      toolName: "command_read",
      args: { commandId },
      call: async () => {
        if (++reads > 1) throw failure;
        return receipt();
      },
      refresh: async () => {
        throw new OpStreamUnavailableError("offline");
      },
    }),
  ).rejects.toBe(failure);
});

test("terminal API result after refresh failure stays authoritative without stale warning", async () => {
  let reads = 0;
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId },
    call: async () => receipt(++reads > 1, ["tail"]),
    refresh: async () => {
      throw new OpStreamUnavailableError("offline");
    },
  });
  expect(snapshot(result).terminal).toBe(true);
  expect(snapshot(result).freshness).toBeUndefined();
});

test("a provider read that missed its window returns the durable receipt, never a tool error", async () => {
  const calls: string[] = [];
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId, waitSeconds: 0 },
    call: async (readArgs) => {
      calls.push(`api:${readArgs.waitSeconds}`);
      return receipt(false);
    },
    refresh: async () => {
      calls.push("refresh");
      throw observationUnavailable(true);
    },
  });
  expect(calls).toEqual(["api:0", "refresh", "api:0"]);
  expect(result.isError).toBeUndefined();
  expect(snapshot(result)).toMatchObject({
    terminal: false,
    chunks: [],
    freshness: { status: "refresh_unavailable", retryable: true },
  });
  expect(JSON.stringify(result)).not.toContain("observation unavailable");
  expect(JSON.stringify(result)).not.toContain("budget exhausted");
});

test("command_wait keeps its requested wait through a failed refresh", async () => {
  let refreshes = 0;
  let terminal = false;
  const api = holdingApi(() => terminal, {
    read: () => receipt(terminal, terminal ? ["tail"] : []),
  });
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 5 },
    call: api.call,
    refresh: async () => {
      if (++refreshes === 1) throw observationUnavailable(true);
      terminal = true;
      return true;
    },
  });
  expect(refreshes).toBe(2);
  expect(api.waits).toEqual([0, 5]);
  expect(snapshot(result)).toMatchObject({ terminal: true, chunks: ["tail"] });
  expect(snapshot(result).freshness).toBeUndefined();
});

test("command_wait reports refresh_unavailable only when no refresh succeeds before its deadline", async () => {
  let refreshes = 0;
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 2 },
    call: holdingApi(() => false).call,
    refresh: async () => {
      refreshes++;
      throw observationUnavailable(true);
    },
  });
  expect(refreshes).toBeGreaterThan(1);
  expect(snapshot(result)).toMatchObject({
    terminal: false,
    freshness: { status: "refresh_unavailable", retryable: true },
    timedOut: true,
  });
});

test("the last read under a second before the deadline ends the wait without a burst", async () => {
  const { waits, call } = holdingApi(() => false);
  let refreshes = 0;
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId, waitSeconds: 2 },
    call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  // The held read leaves no time: no run of zero-second reads follows.
  expect(waits.filter((wait) => wait === 0)).toHaveLength(1);
  expect(waits.length).toBeLessThanOrEqual(3);
  expect(refreshes).toBeLessThanOrEqual(2);
  expect(snapshot(result)).toMatchObject({ terminal: false, timedOut: true });
});

test("integrity, consent, fencing, unsupported and unknown refresh errors still fail closed", async () => {
  for (const error of [
    new Error("provider temporarily offline"),
    // The provider discarded the invocation's observation state, or a mixed
    // fault graph carries no proof that another read is safe.
    observationUnavailable(false),
    new Error("wrapped", { cause: observationUnavailable(true) }),
    new OpStreamUnavailableError("unsupported", "runner"),
    new SelfhostedControlError({
      message: "bad digest",
      code: ErrorCode.ERROR_CODE_PROTOCOL,
      reason: null,
      retryable: false,
    }),
    new SelfhostedControlError({
      message: "fenced",
      code: ErrorCode.ERROR_CODE_FENCED,
      reason: null,
      retryable: true,
      fenced: true,
    }),
    new SelfhostedControlError({
      message: "consent",
      code: ErrorCode.ERROR_CODE_CONSENT_REQUIRED,
      reason: "consent_required",
      retryable: false,
    }),
  ]) {
    let reads = 0;
    await expect(
      executeCommandReadWithRefresh({
        toolName: "command_read",
        args: { commandId },
        call: async () => {
          reads++;
          return receipt(false, ["retained"]);
        },
        refresh: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(reads).toBe(1);
  }
});

test("real RPC decoder corruption remains a protocol failure, never a stale-output fallback", async () => {
  const rpc = new NatsControlRpc(async () => ({
    request: async () => ({ data: new Uint8Array([255]) }),
  }));
  const response = await rpc.request(
    "test-control",
    ControlRequest.fromPartial({ requestId: "corrupt" }),
    { timeoutMs: 100 },
  );
  expect(response.error?.code).toBe(ErrorCode.ERROR_CODE_PROTOCOL);
  expect(response.error?.retryable).toBe(false);
  const fault = agentErrorToControlError(response.error!);
  expect(fault.agentOffline).toBe(false);
  expect(fault.neverSent).toBe(false);
  let reads = 0;
  await expect(
    executeCommandReadWithRefresh({
      toolName: "command_read",
      args: { commandId },
      call: async () => {
        reads++;
        return receipt(false, ["retained"]);
      },
      refresh: async () => {
        throw fault;
      },
    }),
  ).rejects.toBe(fault);
  expect(reads).toBe(1);
});

test("NATS authorization failures during dial or request never become refresh outages", async () => {
  for (const code of [
    "PERMISSIONS_VIOLATION",
    "AUTHORIZATION_VIOLATION",
    "AUTHENTICATION_EXPIRED",
    "BAD_AUTHENTICATION",
  ]) {
    for (const phase of ["connect", "request"]) {
      const denied = Object.assign(new Error("private subject and credentials"), { code });
      const rpc = new NatsControlRpc(async () => {
        if (phase === "connect") throw denied;
        return {
          request: async () => {
            throw denied;
          },
        };
      });
      let reads = 0;
      const operation = executeCommandReadWithRefresh({
        toolName: "command_read",
        args: { commandId },
        call: async () => {
          reads++;
          return receipt(false, ["retained"]);
        },
        refresh: async () => {
          await rpc.request("test-control", ControlRequest.fromPartial({ requestId: "denied" }), {
            timeoutMs: 100,
          });
          return true;
        },
      });
      await expect(operation).rejects.toMatchObject({
        name: "SelfhostedControlError",
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        retryable: false,
        agentOffline: false,
        message: "Control transport authorization failed.",
        detail: { transport_error_code: code },
      });
      expect(reads).toBe(1);
    }
  }
});

test("model and Codemode share the first-party catalog refresh executor", async () => {
  let refreshes = 0;
  let apiReads = 0;
  const inner: MCPServer = {
    name: "first-party-test",
    cacheToolsList: false,
    connect: async () => {},
    close: async () => {},
    listTools: async () => [],
    callTool: async () => {
      apiReads++;
      return receipt(apiReads % 2 === 0).content;
    },
  };
  const server = new PrefixedMcpServer(
    inner,
    "opengeni",
    ["command_read"],
    false,
    undefined,
    "opengeni",
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    async () => {
      refreshes++;
      return true;
    },
  );
  const environment = createAttemptToolEnvironment({
    scope: {
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    },
    generation: 1,
    definitions: [
      {
        identity: { serverId: "opengeni", toolName: "command_read" },
        modelName: "opengeni__command_read",
        codemodePath: ["opengeni", "command_read"],
        source: "opengeni",
        approval: "none",
        inputSchema: {
          type: "object",
          properties: { commandId: { type: "string" } },
          required: ["commandId"],
          additionalProperties: false,
        },
        execute: async (args) => await server.executeCatalogTool("command_read", args),
      },
    ],
  });
  await environment.callModel({
    modelName: "opengeni__command_read",
    arguments: { commandId },
    subjectId: "model:test",
  });
  await environment.call({
    operationId: crypto.randomUUID(),
    catalogDigest: environment.catalog.digest,
    identity: { serverId: "opengeni", toolName: "command_read" },
    arguments: { commandId },
    caller: { kind: "codemode", subjectId: "agent:test" },
  });
  expect(refreshes).toBe(2);
  expect(apiReads).toBe(4);
});

test("owner refresh persists before the API terminal read; never refreshes before authorization", async () => {
  const calls: string[] = [];
  let terminal = false;
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId },
    call: async () => {
      calls.push("api");
      return receipt(terminal, terminal ? ["tail"] : []);
    },
    refresh: async (id) => {
      expect(id).toBe(commandId);
      calls.push("control");
      terminal = true;
      return true;
    },
  });
  expect(calls).toEqual(["api", "control", "api"]);
  expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({
    terminal: true,
    chunks: ["tail"],
  });
});

test("command_wait refreshes throughout the bounded API wait, which is one request", async () => {
  let refreshes = 0;
  const api = holdingApi(() => refreshes === 4);
  await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 45 },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  expect(refreshes).toBe(4);
  // Every request to the API is authenticated and set up in full: one to read
  // the command, one to hold the wait, however long it takes.
  expect(api.waits).toEqual([0, 45]);
});

test("a refresh that fails closed during the held read ends both", async () => {
  const api = holdingApi(() => false);
  const failure = observationUnavailable(false);
  let refreshes = 0;
  await expect(
    executeCommandReadWithRefresh({
      toolName: "command_wait",
      args: { commandId, waitSeconds: 20 },
      call: api.call,
      refresh: async () => {
        if (++refreshes === 2) throw failure;
        return true;
      },
    }),
  ).rejects.toBe(failure);
  await Bun.sleep(20);
  expect(api.cancelled()).toBe(1);
  expect(api.waits).toEqual([0, 20]);
});

test("no refresh follows the end of the read", async () => {
  let refreshes = 0;
  const api = holdingApi(() => refreshes === 2);
  await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 20 },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  await Bun.sleep(1_200);
  expect(refreshes).toBe(2);
});

test("a machine that answers every refresh is never reported as unavailable", async () => {
  // Refreshes that line up with the end of the wait in many ways, and commands
  // whose refreshes together take longer than one may go unanswered.
  const cases = [
    ...[250, 300, 350, 400, 450, 500, 700, 900].map((refreshMs) => ({ commands: 1, refreshMs })),
    ...[600, 800].map((refreshMs) => ({ commands: 8, refreshMs })),
  ];
  const reported = await Promise.all(
    cases.map(async ({ commands, refreshMs }) => {
      const commandIds = Array.from({ length: commands }, () => crypto.randomUUID());
      const api = holdingApi(() => false, {
        read: () => ({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                commands: commandIds.map((id) => ({ commandId: id, terminal: false, chunks: [] })),
              }),
            },
          ],
        }),
      });
      const result = await executeCommandReadWithRefresh({
        toolName: "command_wait",
        args: { commandIds, waitSeconds: 10 },
        call: api.call,
        refresh: async () => {
          await Bun.sleep(refreshMs);
          return true;
        },
      });
      expect(snapshot(result).timedOut).toBe(true);
      const stale = snapshot(result).commands.filter(
        (command: { freshness?: unknown }) => command.freshness,
      );
      return { commands, refreshMs, stale: stale.length };
    }),
  );
  expect(reported).toEqual(cases.map((entry) => ({ ...entry, stale: 0 })));
}, 20_000);

test("a machine that goes silent during the wait is reported, with the commands behind it", async () => {
  const commandIds = [crypto.randomUUID(), crypto.randomUUID()];
  const run = async (silentFrom: number) => {
    const started = Date.now();
    const api = holdingApi(() => false, {
      read: () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              commands: commandIds.map((id) => ({ commandId: id, terminal: false, chunks: [] })),
            }),
          },
        ],
      }),
    });
    const result = await executeCommandReadWithRefresh({
      toolName: "command_wait",
      args: { commandIds, waitSeconds: 3 },
      call: api.call,
      minRefreshBudgetMs: 1_000,
      refresh: async () => {
        if (Date.now() - started >= silentFrom) await new Promise(() => undefined);
        return true;
      },
    });
    return snapshot(result).commands.map((command: { freshness?: unknown }) =>
      Boolean(command.freshness),
    );
  };
  // Silent for longer than a refresh may go unanswered, and just before the end.
  expect(await Promise.all([run(500), run(2_400)])).toEqual([
    [true, true],
    [false, false],
  ]);
}, 10_000);

test("a held read the API ends early, as when it shuts down, is held again for the rest", async () => {
  let refreshes = 0;
  let drained = false;
  const api = holdingApi(() => refreshes === 4, {
    ended: () => refreshes === 2 && !drained && (drained = true),
  });
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 20 },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  expect(api.waits).toEqual([0, 20, 19]);
  expect(snapshot(result)).toMatchObject({ terminal: true, timedOut: false });
});

test("a held read whose connection drops is read again; any other failure is final", async () => {
  const dropped = Object.assign(new Error("socket closed"), { code: "ECONNRESET" });
  for (const connectionLost of [true, false]) {
    let refreshes = 0;
    const api = holdingApi(() => refreshes >= 2);
    const waits: unknown[] = [];
    const operation = executeCommandReadWithRefresh({
      toolName: "command_wait",
      args: { commandId, waitSeconds: 20 },
      connectionLost: (error) => connectionLost && error === dropped,
      call: async (args, signal) => {
        waits.push(args.waitSeconds);
        if (waits.length === 2) throw dropped;
        return await api.call(args, signal);
      },
      refresh: async () => {
        refreshes++;
        return true;
      },
    });
    if (!connectionLost) {
      await expect(operation).rejects.toBe(dropped);
      expect(waits).toEqual([0, 20]);
      continue;
    }
    expect(snapshot(await operation)).toMatchObject({ terminal: true, timedOut: false });
    // The read that replaces it is authorized again before any output.
    expect(waits).toEqual([0, 20, 0, 19]);
  }
});

test("API rejection and malformed receipts cannot trigger provider reads", async () => {
  for (const result of [
    { content: [], isError: true },
    { content: [] },
  ] satisfies AttemptToolResult[]) {
    let refreshes = 0;
    expect(
      await executeCommandReadWithRefresh({
        toolName: "command_read",
        args: { commandId },
        call: async () => result,
        refresh: async () => {
          refreshes++;
          return true;
        },
      }),
    ).toBe(result);
    expect(refreshes).toBe(0);
  }
});

test("non-owning runtime preserves API-only waiting", async () => {
  const api = holdingApi(() => false);
  let refreshes = 0;
  await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 3 },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return false;
    },
  });
  expect(api.waits).toEqual([0, 3]);
  expect(refreshes).toBe(1);
});

test("command_read waits by default; new output alone does not end an owned wait", async () => {
  let refreshes = 0;
  const api = holdingApi(() => refreshes >= 3, {
    read: () => receipt(refreshes >= 3, [{ stream: "stdout", chunk: `output ${refreshes}` }]),
  });
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  expect(refreshes).toBe(3);
  expect(api.waits).toEqual([0, 30]);
  expect(snapshot(result)).toMatchObject({ terminal: true, timedOut: false });
});

test("an API yield ends an owned wait at once", async () => {
  let refreshes = 0;
  const api = holdingApi(() => false, {
    ended: () => refreshes === 2,
    read: () => {
      const value = snapshot(receipt(false));
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(refreshes === 2 ? { ...value, yielded: true } : value),
          },
        ],
      };
    },
  });
  const started = Date.now();
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 20 },
    call: api.call,
    refresh: async () => {
      refreshes++;
      return true;
    },
  });
  expect(Date.now() - started).toBeLessThan(2_000);
  expect(api.waits).toEqual([0, 20]);
  expect(snapshot(result)).toMatchObject({ yielded: true, timedOut: false });
});

test("command_wait with several commands refreshes each running one until all settle", async () => {
  const other = "0c1f4f0e-5d7a-4c2b-9a51-3f0f6b1e2d4c";
  const terminal = new Set<string>();
  const refreshed: string[] = [];
  const many = () => ({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          commands: [commandId, other].map((id) => ({
            commandId: id,
            terminal: terminal.has(id),
            chunks: [],
          })),
          waitFor: "all",
          waitedMs: 0,
          timedOut: false,
        }),
      },
    ],
  });
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandIds: [commandId, other], waitSeconds: 10 },
    call: async () => many(),
    refresh: async (id) => {
      refreshed.push(id);
      // The first command finishes on its first refresh, the other on its second.
      if (id === commandId || refreshed.filter((value) => value === other).length >= 2)
        terminal.add(id);
      return true;
    },
  });
  expect(refreshed).toEqual([commandId, other, other]);
  const value = snapshot(result);
  expect(value.commands.map((command: { terminal: boolean }) => command.terminal)).toEqual([
    true,
    true,
  ]);
  expect(value.timedOut).toBe(false);
});

test('waitFor "any" returns once one of several owned commands settles', async () => {
  const other = "0c1f4f0e-5d7a-4c2b-9a51-3f0f6b1e2d4c";
  const terminal = new Set<string>();
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandIds: [commandId, other], waitFor: "any", waitSeconds: 10 },
    call: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            commands: [commandId, other].map((id) => ({
              commandId: id,
              terminal: terminal.has(id),
              chunks: [],
            })),
          }),
        },
      ],
    }),
    refresh: async (id) => {
      if (id === other) terminal.add(id);
      return true;
    },
  });
  expect(
    snapshot(result).commands.map((command: { terminal: boolean }) => command.terminal),
  ).toEqual([false, true]);
});

test("a refresh the machine never answers cannot stretch command_wait past its wait", async () => {
  const waits: unknown[] = [];
  let unhandled = 0;
  const onUnhandled = () => unhandled++;
  process.on("unhandledRejection", onUnhandled);
  let fail: (error: unknown) => void = () => undefined;
  const started = Date.now();
  try {
    const result = await executeCommandReadWithRefresh({
      toolName: "command_wait",
      args: { commandId, waitSeconds: 1 },
      minRefreshBudgetMs: 300,
      call: async (readArgs) => {
        waits.push(readArgs.waitSeconds);
        return receipt(false, ["retained"]);
      },
      // The machine's host is restarting: the refresh hangs, then fails long
      // after the caller's wait.
      refresh: async () =>
        await new Promise<boolean>((_resolve, reject) => {
          fail = reject;
        }),
    });
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(900);
    expect(waited).toBeLessThan(2_500);
    // One read before the refresh, and one without waiting once the wait is spent.
    expect(waits).toEqual([0, 0]);
    expect(snapshot(result)).toMatchObject({
      terminal: false,
      chunks: ["retained"],
      freshness: { status: "refresh_unavailable", retryable: true },
      timedOut: true,
    });
    // The abandoned refresh settling later is never an unhandled rejection.
    fail(new Error("agent offline"));
    await Bun.sleep(10);
    expect(unhandled).toBe(0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a zero-second read still gives an answering refresh its few seconds", async () => {
  const calls: string[] = [];
  const result = await executeCommandReadWithRefresh({
    toolName: "command_read",
    args: { commandId, waitSeconds: 0 },
    call: async (readArgs) => {
      calls.push(`api:${readArgs.waitSeconds}`);
      return receipt(calls.length > 1, calls.length > 1 ? ["fresh"] : []);
    },
    refresh: async () => {
      calls.push("refresh");
      await Bun.sleep(300);
      return true;
    },
  });
  expect(calls).toEqual(["api:0", "refresh", "api:0"]);
  expect(snapshot(result)).toMatchObject({ terminal: true, chunks: ["fresh"] });
  expect(snapshot(result).freshness).toBeUndefined();
});

test("several slow refreshes share one bound instead of each getting their own", async () => {
  const ids = Array.from(
    { length: 8 },
    (_, index) => `6cfa95ae-29cc-48cb-9ab1-2613d15f1d${index.toString().padStart(2, "0")}`,
  );
  const refreshed: string[] = [];
  const started = Date.now();
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandIds: ids, waitSeconds: 0 },
    minRefreshBudgetMs: 500,
    call: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            commands: ids.map((id) => ({ commandId: id, terminal: false, chunks: [] })),
          }),
        },
      ],
    }),
    refresh: async (id) => {
      refreshed.push(id);
      await Bun.sleep(200);
      return true;
    },
  });
  // Eight refreshes of 200 ms each would take 1.6 s; the shared bound ends them by 0.5 s.
  expect(Date.now() - started).toBeLessThan(1_200);
  expect(refreshed.length).toBeLessThan(ids.length);
  // The commands the bound cut off are marked not fresh too, not only the one it caught.
  const commands = snapshot(result).commands as { commandId: string; freshness?: unknown }[];
  const stale = commands.filter((command) => command.freshness !== undefined);
  expect(stale.map((command) => command.commandId)).toEqual(ids.slice(refreshed.length - 1));
});

test("cancelling a read stops waiting for a refresh the machine never answers", async () => {
  const controller = new AbortController();
  const reads: unknown[] = [];
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const result = await executeCommandReadWithRefresh({
    toolName: "command_wait",
    args: { commandId, waitSeconds: 20 },
    signal: controller.signal,
    call: async (readArgs) => {
      reads.push(readArgs.waitSeconds);
      return receipt(false, ["retained"]);
    },
    refresh: async () => await new Promise<boolean>(() => undefined),
  });
  expect(Date.now() - started).toBeLessThan(1_000);
  // No further read once cancelled.
  expect(reads).toEqual([0]);
  expect(snapshot(result)).toMatchObject({ terminal: false, chunks: ["retained"] });
});
