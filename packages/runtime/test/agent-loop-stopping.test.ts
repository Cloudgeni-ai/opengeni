import { describe, expect, test } from "bun:test";
import {
  Agent,
  ToolCallError,
  ToolGuardrailFunctionOutputFactory,
  applyPatchTool,
  defineToolInputGuardrail,
  setTracingDisabled,
  withTrace,
  type AgentOutputItem,
} from "@openai/agents";
import { Manifest, SandboxAgent } from "@openai/agents-core/sandbox";
import { assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import type { StreamedRunResult } from "../src/agent-loop/result";
import { TOOL_CALL_COMPLETED_PEERS } from "../src/agent-loop/tool-call-marks";
import {
  Runner,
  agentThatCalls,
  modelThatStreams,
  readRun,
  streamed,
  testTool,
} from "./support/agent-loop";

function abortError(message = "aborted"): Error {
  return Object.assign(new Error(message), { name: "AbortError" });
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => signal.addEventListener("abort", () => resolve()));
}

/** The results in the history, by call. */
function resultsOf(result: StreamedRunResult) {
  return result.history.flatMap((item) =>
    item.type === "function_call_result" ? [[item.callId, item.output]] : [],
  );
}

describe("stopping a run", () => {
  test("a stop while a tool's arguments are checked keeps the tool from starting", async () => {
    const stop = new AbortController();
    const ran: string[] = [];
    const check = defineToolInputGuardrail({
      name: "stops",
      run: async () => {
        stop.abort();
        return ToolGuardrailFunctionOutputFactory.allow();
      },
    });
    const { agent, model } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => ran.push("step"), { inputGuardrails: [check] })],
    );
    const runner = new Runner();
    runner.on("agent_tool_start", (_context, _agent, { name }) => ran.push(`${name} announced`));

    const result = await runner.run(agent, "go", { stream: true, signal: stop.signal });
    const { error } = await readRun(result);

    expect(error).toBeUndefined();
    expect(ran).toEqual([]);
    expect(resultsOf(result)).toEqual([]);
    expect(model.calls).toBe(1);
  });

  test("a patch doesn't start after a stop", async () => {
    const stop = new AbortController();
    const edits: string[] = [];
    const edit = async (operation: { path: string }) => void edits.push(operation.path);
    const { agent } = agentThatCalls(
      [
        functionCall("stops", {}, "c1"),
        {
          type: "apply_patch_call",
          callId: "p1",
          status: "completed",
          operation: { type: "delete_file", path: "notes.md" },
        } as AgentOutputItem,
      ],
      [
        testTool("stops", () => stop.abort()),
        applyPatchTool({ editor: { createFile: edit, updateFile: edit, deleteFile: edit } }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    await readRun(result);

    expect(edits).toEqual([]);
    expect(result.history.at(-1)).toMatchObject({
      type: "apply_patch_call_output",
      status: "failed",
      output: "aborted",
    });
  });

  test("a stop while a tool's approval is decided asks nobody", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [
        testTool("step", () => "ran", {
          needsApproval: async () => {
            stop.abort();
            return true;
          },
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    await readRun(result);

    expect(result.interruptions).toEqual([]);
    expect(resultsOf(result)).toEqual([]);
  });

  test("a stop while the next model call is prepared keeps it from being sent", async () => {
    const stop = new AbortController();
    let prepared = 0;
    const { agent, model } = agentThatCalls(
      [functionCall("step", {}, "c1")],
      [testTool("step", () => "ok")],
    );
    agent.instructions = () => {
      if (++prepared === 2) stop.abort();
      return "";
    };

    await readRun(await new Runner().run(agent, "go", { stream: true, signal: stop.signal }));

    expect(prepared).toBe(2);
    expect(model.calls).toBe(1);
  });

  test("a stop during a tool prepares no further model call", async () => {
    const stop = new AbortController();
    let prepared = 0;
    const { agent } = agentThatCalls(
      [functionCall("stops", {}, "c1")],
      [testTool("stops", () => stop.abort())],
    );
    agent.instructions = () => {
      prepared++;
      return "";
    };

    await readRun(await new Runner().run(agent, "go", { stream: true, signal: stop.signal }));

    expect(prepared).toBe(1);
  });

  test("a stop as the response ends still counts what the response used", async () => {
    const stop = new AbortController();
    const model = modelThatStreams(async function* () {
      stop.abort();
      yield* streamed([assistantMessage("done")]);
    });
    const agent = new Agent({ name: "loop", model });

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    const { error } = await readRun(result);

    expect(error).toBeUndefined();
    expect(result.state.usage.totalTokens).toBe(2);
  });

  test("a model that ends with an abort error after a stop doesn't fail the run", async () => {
    const stop = new AbortController();
    const model = modelThatStreams(async function* () {
      yield { type: "output_text_delta", delta: "half" };
      stop.abort();
      throw abortError();
    });

    const result = await new Runner().run(new Agent({ name: "loop", model }), "go", {
      stream: true,
      signal: stop.signal,
    });
    const { events, error } = await readRun(result);

    expect(error).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(result.cancelled).toBe(true);
  });

  test("a tool that ends with an abort error after a stop doesn't fail the run", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("waits", {}, "c1"), functionCall("fails", {}, "c2")],
      [
        testTool("waits", async (signal) => {
          setTimeout(() => stop.abort(), 5);
          await whenAborted(signal);
          throw signal.reason;
        }),
        testTool("fails", async (signal) => {
          await whenAborted(signal);
          throw abortError("an abort error of its own");
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    const { error } = await readRun(result);

    expect(error).toBeUndefined();
    expect(result.cancelled).toBe(true);
  });

  // The call may have taken effect. A history that says "aborted" would tell the model it didn't.
  test("a call that a stop cut off leaves its response out of the history", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("quick", {}, "c1"), functionCall("slow", {}, "c2")],
      [
        testTool("quick", () => {
          setTimeout(() => stop.abort(), 5);
          return "done";
        }),
        testTool("slow", async (signal) => {
          await whenAborted(signal);
          throw signal.reason;
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    const { names } = await readRun(result);

    // The host gets the finished result as an event of its own.
    expect(names.filter((name) => name === "tool_output")).toHaveLength(1);
    expect(result.history.map((item) => item.type)).toEqual(["message"]);
  });

  test("calls that ended all the same keep their results in the history", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("quick", {}, "c1"), functionCall("slow", {}, "c2")],
      [
        testTool("quick", () => void setTimeout(() => stop.abort(), 5)),
        testTool("slow", async (signal) => {
          await whenAborted(signal);
          return "sent";
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    await readRun(result);

    expect(resultsOf(result).map(([callId]) => callId)).toEqual(["c1", "c2"]);
  });

  test("a reader that leaves stops the run", async () => {
    let seen: AbortSignal | undefined;
    const { agent, model } = agentThatCalls(
      [functionCall("waits", {}, "c1")],
      [
        testTool("waits", async (signal) => {
          seen = signal;
          await Promise.race([whenAborted(signal), Bun.sleep(1_000)]);
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true });
    for await (const event of result) {
      if (event.type === "run_item_stream_event") break;
    }
    await result.completed;

    expect(seen?.aborted ?? true).toBe(true);
    expect(result.cancelled).toBe(true);
    expect(model.calls).toBe(1);
  });

  test("the stop is the reason a run fails with when an approval check breaks off", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("step", {}, "c1"), functionCall("step", {}, "c2")],
      [
        testTool("step", () => "ran", {
          needsApproval: async () => {
            stop.abort(new Error("stopped by the host"));
            throw abortError("broken off");
          },
        }),
      ],
    );

    const result = await new Runner().run(agent, "go", { stream: true, signal: stop.signal });
    const { error } = await readRun(result);

    expect(error).toBeInstanceOf(ToolCallError);
    expect(((error as ToolCallError).error as Error).message).toBe("stopped by the host");
  });
});

describe("a failing call beside others", () => {
  test("stops the calls that still run", async () => {
    let neighbourStopped = false;
    const { agent } = agentThatCalls(
      [functionCall("waits", {}, "c1"), functionCall("breaks", {}, "c2")],
      [
        testTool("waits", async (signal) => {
          await Promise.race([whenAborted(signal), Bun.sleep(1_000)]);
          neighbourStopped = signal.aborted;
        }),
        testTool("breaks", () => {
          throw new Error("no way back");
        }),
      ],
    );

    const { error } = await readRun(await new Runner().run(agent, "go", { stream: true }));

    expect((error as Error).message).toContain("no way back");
    expect(neighbourStopped).toBe(true);
  });

  test("hands over no finished results once the run is stopped", async () => {
    const stop = new AbortController();
    const { agent } = agentThatCalls(
      [functionCall("works", {}, "c1"), functionCall("breaks", {}, "c2")],
      [
        testTool("works", () => {
          setTimeout(() => stop.abort(), 5);
          return "kept";
        }),
        testTool("breaks", async (signal) => {
          await whenAborted(signal);
          throw new Error("no way back");
        }),
      ],
    );

    const { error } = await readRun(
      await new Runner().run(agent, "go", { stream: true, signal: stop.signal }),
    );

    expect(error).toBeInstanceOf(ToolCallError);
    expect(TOOL_CALL_COMPLETED_PEERS in (error as object)).toBe(false);
  });
});

describe("a failing run", () => {
  test("streams everything it received before it failed", async () => {
    const model = modelThatStreams(async function* () {
      for (const delta of ["paid ", "for ", "already"]) {
        yield { type: "output_text_delta", delta };
      }
      throw new Error("provider down");
    });

    const result = await new Runner().run(new Agent({ name: "loop", model }), "go", {
      stream: true,
    });
    // The reader comes late: the run has failed before it reads anything.
    await result.completed.catch(() => undefined);
    const { events, error } = await readRun(result);

    const text = events.map((event) =>
      event.type === "raw_model_stream_event" && event.data.type === "output_text_delta"
        ? event.data.delta
        : "?",
    );
    expect(text.join("")).toBe("paid for already");
    expect((error as Error).message).toBe("provider down");
  });

  // Inside a host's trace nothing but the caller waits for the run.
  test("doesn't need anybody to listen for the error", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    setTracingDisabled(false);
    try {
      const model = modelThatStreams(() => {
        throw new Error("provider down");
      });
      const agent = new Agent({ name: "loop", model });
      const result = await withTrace("host", () => new Runner().run(agent, "go", { stream: true }));
      await Bun.sleep(20);
      expect((result.error as Error).message).toBe("provider down");
    } finally {
      setTracingDisabled(true);
      process.off("unhandledRejection", note);
    }
    expect(unhandled).toEqual([]);
  });
});

describe("a run's sandbox", () => {
  /** Plays a run whose sandbox the run itself creates, and tells what happened to it. */
  async function sandboxCalls(
    execute: (stop: AbortController) => unknown,
    more: Record<string, unknown> = {},
  ): Promise<string[]> {
    const calls: string[] = [];
    const note = (name: string) => async () => void calls.push(name);
    const session = {
      state: { manifest: new Manifest({}) },
      start: async () => {},
      running: async () => true,
      preStop: note("preStop"),
      stop: note("stop"),
      shutdown: note("shutdown"),
      delete: note("delete"),
    };
    const client = {
      backendId: "unix_local",
      supportsDefaultOptions: true,
      create: async () => session,
      serializeSessionState: async () => ({}),
      canPersistOwnedSessionState: async () => true,
      canReusePreservedOwnedSession: async () => true,
    };
    const stop = new AbortController();
    const { model } = agentThatCalls([functionCall("step", {}, "c1")], []);
    const agent = new SandboxAgent({
      name: "loop",
      model,
      tools: [testTool("step", () => execute(stop), more)],
      capabilities: [],
    });
    await readRun(
      await new Runner().run(agent, "go", {
        stream: true,
        signal: stop.signal,
        sandbox: { client } as never,
      }),
    );
    return calls;
  }

  test("is closed when the run has its answer", async () => {
    expect(await sandboxCalls(() => "ok")).toEqual(["preStop", "stop", "shutdown", "delete"]);
  });

  test("stays open when the run pauses for an approval", async () => {
    expect(await sandboxCalls(() => "ok", { needsApproval: true })).not.toContain("shutdown");
  });

  test("stays open when the run is stopped", async () => {
    expect(await sandboxCalls((stop) => stop.abort())).not.toContain("shutdown");
  });
});
