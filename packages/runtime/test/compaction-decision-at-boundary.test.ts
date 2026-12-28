import { expect, test } from "bun:test";
import { Agent, tool } from "@openai/agents";
import { ScriptedModel, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import { findCompactionNeededError, preparedCompactionRequest, runAgentStream } from "../src/index";
import {
  decideCompactionAtModelBoundary,
  rememberPreparedModelRequest,
  withPreparedCompactionRequest,
} from "../src/prepared-compaction-request";

type Overrides = NonNullable<Parameters<typeof runAgentStream>[3]>;

function worker(steps: number) {
  const model = new ScriptedModel([
    ...Array.from({ length: steps }, (_, i) => ({
      output: [functionCall("work", {}, `call-${i}`)],
    })),
    { outputText: "done" },
  ]);
  const agent = new Agent({
    name: "fixture",
    instructions: "Do the work.",
    model,
    tools: [
      tool({
        name: "work",
        description: "Do one piece of work",
        strict: false,
        parameters: { type: "object", properties: {}, additionalProperties: false },
        execute: async () => "did it",
      }),
    ],
  });
  return { agent, model };
}

/** Runs to the end and returns what stopped the run, if anything did. */
async function outcome(agent: Agent, overrides: Overrides): Promise<unknown> {
  try {
    const stream = await runAgentStream(
      agent,
      "go",
      testSettings({ sandboxBackend: "none" }),
      overrides,
    );
    for await (const _event of stream) void _event;
    await stream.completed;
    return undefined;
  } catch (error) {
    return error;
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test("the host's checks start while the compaction answer is still on its way", async () => {
  const { agent, model } = worker(2);
  const order: string[] = [];
  const answers: Array<(requested: boolean) => void> = [];
  const failure = await outcome(agent, {
    contextCompactionRequested: () => {
      order.push("asked");
      return new Promise<boolean>((resolve) => answers.push(resolve));
    },
    beforeModelRequest: async (point) => {
      if (point !== "model_entry") return;
      order.push("checks");
      await tick();
      // Nothing may be sent before the answer is known.
      expect(model.calls).toBe(answers.length - 1);
      answers.at(-1)!(false);
    },
  });
  expect(failure).toBeUndefined();
  expect(order).toEqual(["asked", "checks", "asked", "checks", "asked", "checks"]);
  expect(model.calls).toBe(3);
});

test("a late answer that asks for compaction withholds the prepared request", async () => {
  const { agent, model } = worker(3);
  let asked = 0;
  const failure = await outcome(agent, {
    contextCompactionRequested: async () => {
      const now = ++asked;
      await tick();
      return now === 2;
    },
  });
  expect(findCompactionNeededError(failure)?.trigger).toBe("operator");
  expect(model.calls).toBe(1);
  expect(preparedCompactionRequest(agent).systemInstructions).toBe("Do the work.");
});

test("a request that arrives during the checks is honoured before the next call", async () => {
  const { agent, model } = worker(3);
  // The host keeps the request until a compaction clears it.
  let requested = false;
  let checks = 0;
  const failure = await outcome(agent, {
    contextCompactionRequested: async () => {
      const answer = requested;
      await tick();
      return answer;
    },
    beforeModelRequest: async (point) => {
      if (point === "model_entry" && ++checks === 2) requested = true;
    },
  });
  expect(findCompactionNeededError(failure)?.trigger).toBe("operator");
  // Asked for during the second request's checks: that call goes out, no third.
  expect(model.calls).toBe(2);
});

test("a person's request wins over an automatic trigger, and a no leaves that trigger in place", async () => {
  for (const requested of [true, false]) {
    const { agent, model } = worker(1);
    const failure = await outcome(agent, {
      contextCompactionRequested: async () => {
        await tick();
        return requested;
      },
      contextHistoryFootprint: {
        storedFootprint: () => ({ dimension: "images", actual: 9, threshold: 3 }),
      },
    });
    const compaction = findCompactionNeededError(failure);
    expect(compaction?.signalSource).toBe(requested ? "operator" : "history_footprint");
    expect(compaction?.trigger === "operator").toBe(requested);
    expect(model.calls).toBe(0);
  }
});

test("an answer that can't be read stops the request with its own error", async () => {
  const { agent, model } = worker(0);
  const failure = await outcome(agent, {
    contextCompactionRequested: async () => {
      await tick();
      throw new Error("the database went away");
    },
  });
  expect(String(failure)).toContain("the database went away");
  expect(findCompactionNeededError(failure)).toBeFalsy();
  expect(model.calls).toBe(0);
});

test("an answer that can't be read also stops a repeat of the same request", async () => {
  const request = {
    systemInstructions: "Do the work.",
    input: [],
    modelSettings: {},
    tools: [],
    handoffs: [],
    outputType: "text" as const,
    tracing: false,
  };
  await withPreparedCompactionRequest({}, async () => {
    const failed = async () => {
      throw new Error("the database went away");
    };
    expect(decideCompactionAtModelBoundary(failed)).toBe(true);
    for (const _attempt of [1, 2]) {
      await expect(rememberPreparedModelRequest(request)).rejects.toThrow("the database went away");
    }
  });
});

test("a check that stops the request comes first, and the unread answer is no stray failure", async () => {
  const answers = [
    async () => true,
    async () => {
      throw new Error("read failed");
    },
  ];
  for (const contextCompactionRequested of answers) {
    const { agent, model } = worker(0);
    const stray: unknown[] = [];
    const onStray = (error: unknown) => stray.push(error);
    process.on("unhandledRejection", onStray);
    try {
      const failure = await outcome(agent, {
        contextCompactionRequested,
        beforeModelRequest: async () => {
          await tick();
          throw new Error("a new instruction arrived");
        },
      });
      expect(String(failure)).toContain("a new instruction arrived");
      await tick();
      expect(stray).toEqual([]);
      expect(model.calls).toBe(0);
    } finally {
      process.off("unhandledRejection", onStray);
    }
  }
});
