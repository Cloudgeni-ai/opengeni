import { expect, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { OpenGeniChatCompletionsModel } from "../../packages/runtime/src/model-provider-routing";
import { ReplayableJsonOpenAI } from "../../packages/runtime/src/replayable-json-body";
import { promptCacheKeyForTurn } from "../../apps/worker/src/activities/agent-turn/prompt-cache-key";
import { bridge } from "./bridge.ts";
import { Session, interfaceTools, type Factory } from "./protocol.ts";

const key = randomBytes(32).toString("hex");
const identity = (baseUrl: string, sessionId = "session") =>
  promptCacheKeyForTurn({
    settings: {
      environment: "local",
      productAccessMode: "local",
      openaiPromptCacheKeyScope: "workspace",
    },
    resolvedModel: {
      provider: { id: "local-engines", api: "chat", kind: "api-key", builtin: false, baseUrl },
    },
    upstreamModelId: "fixture",
    workspaceId: "workspace",
    sessionId,
  });
const args = { name: "sample", arguments: { key: "abc" } };
for (const approved of [true, false])
  test(`runtime routes the external call through approval: ${approved}`, async () => {
    let executions = 0,
      instances = 0;
    const results: string[] = [];
    const factory: Factory = () => {
      instances++;
      return {
        send: async (prompt, invoke) => {
          if (prompt === "Continue") return { text: "Follow-up" };
          const found = await invoke("discover", { query: "sample" });
          expect(found).toContain("synthetic receipt");
          results.push(await invoke("invoke", args));
          return { text: "Finished", usage: { input: 135, read: 111, write: 10, output: 7 } };
        },
        close() {},
      };
    };
    const host = bridge(key, new Map([["fixture", factory]]));
    try {
      const baseURL = await host.listen(0);
      const client = new ReplayableJsonOpenAI({ apiKey: key, baseURL, maxRetries: 0 });
      const agent = new Agent({
        name: "Test",
        instructions: "Use available tools.",
        model: new OpenGeniChatCompletionsModel(client, "fixture"),
        modelSettings: { providerData: { prompt_cache_key: identity(baseURL) } },
        tools: [
          tool({
            name: "sample",
            description: "Read a synthetic receipt",
            parameters: z.object({ key: z.string() }),
            needsApproval: true,
            execute: async () => {
              executions++;
              return "RECEIPT-42";
            },
          }),
        ],
      });
      const runner = new Runner({ tracingDisabled: true });
      const first = await runner.run(agent, "Read", { stream: true });
      for await (const _event of first) {
        /* consume */
      }
      await first.completed;
      expect(first.interruptions).toHaveLength(1);
      expect(executions).toBe(0);
      const interruption = first.interruptions[0]!;
      if (approved) first.state.approve(interruption);
      else first.state.reject(interruption);
      const second = await runner.run(agent, first.state);
      expect(second.finalOutput).toBe("Finished");
      expect(executions).toBe(approved ? 1 : 0);
      expect(results).toHaveLength(1);
      expect(results[0]?.includes("RECEIPT-42")).toBe(approved);
      const history = JSON.parse(JSON.stringify(second.history));
      const follow = await runner.run(agent, [...history, { role: "user", content: "Continue" }]);
      expect(follow.finalOutput).toBe("Follow-up");
      expect(instances).toBe(1);
      expect(executions).toBe(approved ? 1 : 0);
    } finally {
      host.close();
    }
  });

test("identity, replay, tool binding, model switch and cold reconstruction", async () => {
  const received: string[] = [];
  const factory: Factory = () => ({
    send: async (text, invoke) => {
      received.push(text);
      if (text === "Read") return { text: await invoke("invoke", args) };
      return { text: "Continued" };
    },
    close() {},
  });
  const host = bridge(
    key,
    new Map([
      ["fixture", factory],
      ["second", factory],
    ]),
  );
  try {
    const url = await host.listen(0);
    const id = identity(url);
    const input = [{ role: "user", content: "Read" }];
    const request = (
      messages: unknown[],
      model = "fixture",
      scope: string | undefined = id,
      password = key,
    ) =>
      fetch(url + "/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${password}` },
        body: JSON.stringify({
          model,
          messages,
          prompt_cache_key: scope,
          tools: [{ type: "function", function: { name: "sample" } }],
        }),
      });
    expect((await request(input, "fixture", id, "wrong")).status).toBe(401);
    expect((await request(input, "fixture", "bad")).status).toBe(400);
    const response = await request(input);
    const call = (await response.json()).choices[0].message;
    expect((await request(input)).status).toBe(422);
    const result = { role: "tool", tool_call_id: call.tool_calls[0].id, content: "saved result" };
    expect((await request([...input, call, { ...result, tool_call_id: "forged" }])).status).toBe(
      422,
    );
    expect((await request([...input, call, result], "second")).status).toBe(200);
    expect(received[1]).toContain("saved result");
    expect((await request(input)).status).toBe(422);
    expect((await request(input, "fixture", identity(url, "other"))).status).toBe(200);
    expect(received).toHaveLength(3);
  } finally {
    host.close();
  }
});

test("large catalog remains lazy and host disclosures follow their receipt", async () => {
  expect(interfaceTools.map((t) => t.name)).toEqual(["discover", "invoke"]);
  const tools = Array.from({ length: 150 }, (_, i) => ({
    type: "function" as const,
    function: { name: `example_${i}`, description: `synthetic receipt ${i}` },
  }));
  const session = new Session(
    () => ({
      async send(input, invoke) {
        expect(JSON.stringify([input, interfaceTools])).not.toContain("synthetic receipt");
        expect(JSON.parse(await invoke("discover", { query: "" }))).toHaveLength(150);
        expect(JSON.parse(await invoke("discover", { query: "example_3" }))).toEqual([
          tools[3]!.function,
        ]);
        expect(await invoke("invoke", args)).toContain("Unavailable");
        const outputs = await Promise.all(
          [3, 5].map((i) => invoke("invoke", { name: `example_${i}`, arguments: {} })),
        );
        return { text: outputs.join(";") };
      },
      close() {},
    }),
    "",
  );
  const signal = new AbortController().signal;
  const history = [{ role: "user" as const, content: "Read", tool_calls: [] }];
  const first = await session.step(history, tools, signal);
  const receipt = (message: typeof first.message, content: string) => ({
    role: "tool" as const,
    content,
    tool_calls: [],
    tool_call_id: message.tool_calls[0]!.id,
  });
  const afterFirst = [
    ...history,
    first.message,
    receipt(first.message, "one"),
    { role: "system" as const, content: "additional schema", tool_calls: [] },
  ];
  const second = await session.step(afterFirst, tools, signal);
  expect(second.message.tool_calls[0]?.function.name).toBe("example_5");
  const final = await session.step(
    [...afterFirst, second.message, receipt(second.message, "two")],
    tools,
    signal,
  );
  expect(final.message.content).toContain("additional schema");
  expect(final.message.content.endsWith(";two")).toBe(true);
  session.close();
});

test("process loss during approval continues from the stored result without reissuing the call", async () => {
  const failed = Promise.withResolvers<void>();
  const received: string[] = [];
  const factory: Factory = () => ({
    async send(prompt, invoke) {
      received.push(prompt);
      if (received.length === 1) {
        void invoke("invoke", args).catch(() => {});
        await failed.promise;
        throw new Error("terminated");
      }
      return { text: "Recovered" };
    },
    close() {},
  });
  const host = bridge(key, new Map([["fixture", factory]]));
  try {
    const url = await host.listen(0);
    const ask = (messages: unknown[]) =>
      fetch(url + "/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: "fixture",
          prompt_cache_key: identity(url),
          messages,
          tools: [{ type: "function", function: { name: "sample" } }],
        }),
      }).then((r) => r.json());
    const history = [{ role: "user", content: "Read" }];
    const call = (await ask(history)).choices[0].message;
    failed.resolve();
    const result = await ask([
      ...history,
      call,
      { role: "tool", tool_call_id: call.tool_calls[0].id, content: "saved result" },
    ]);
    expect(result.choices[0].message.content).toBe("Recovered");
    expect(received[1]).toContain("saved result");
  } finally {
    host.close();
  }
});
