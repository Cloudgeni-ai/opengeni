import { expect, test } from "bun:test";
import { Agent, Runner, tool } from "@openai/agents";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { OpenGeniChatCompletionsModel } from "../../packages/runtime/src/model-provider-routing";
import { ReplayableJsonOpenAI } from "../../packages/runtime/src/replayable-json-body";
import { promptCacheKeyForTurn } from "../../apps/worker/src/activities/agent-turn/prompt-cache-key";
import { bridge, prune } from "./bridge.ts";
import {
  Interrupted,
  Session,
  interfaceTools,
  type Factory,
  type Payload,
  type Invoke,
  type Observe,
} from "./protocol.ts";
import { claudeMessage, profileIdentity } from "./claude.ts";
import {
  getSettings,
  resolveModelProvider,
  withCursorSubscriptionCatalogProvider,
} from "@opengeni/config";
import { modelSupportsImageInputForTurn } from "../../apps/worker/src/activities/agent-turn/tool-policy";
import { priceModelUsage } from "../../packages/core/src/billing/model-usage-settlement";
import {
  cursorAccountRefusal,
  cursorSubscriptionRequestStorage,
  normalizeModelCallUsage,
  resolveTurnModel,
  type CursorSubscriptionRequestContext,
} from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { comparisonPrice } from "./prices.ts";
import { cursorMessage, cursorRefusal } from "./cursor.ts";
import {
  streamWithPreemption,
  isPreemptedModelResponse,
  preemptedResponseCutOffText,
} from "../../packages/runtime/src/model-preemption";
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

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
test("the actual launcher registers tested image inputs through the worker's catalog gate", async () => {
  const entries = ["composer-2.5", "unknown"].map((model, i) => ({
    engine: "cursor",
    model,
    id: `fixture${i}`,
    apiKeyEnv: "CURSOR_FIRST",
    instructions: "project",
    contextWindowTokens: 128000,
  }));
  const proc = Bun.spawn(
    ["node", "--experimental-strip-types", resolve(import.meta.dir, "start.ts")],
    {
      stdout: "pipe",
      env: {
        PATH: process.env.PATH,
        LOCAL_CHAT_PORT: "0",
        LOCAL_CHAT_MODELS: JSON.stringify(entries),
        LOCAL_CHAT_KEY: key,
        CURSOR_FIRST: "placeholder",
      },
    },
  );
  try {
    const reader = proc.stdout.getReader();
    let text = "";
    while (!text.includes("\n")) {
      const r = await reader.read();
      if (r.done) throw Error("launcher failed");
      text += new TextDecoder().decode(r.value);
    }
    expect(text).not.toContain("placeholder");
    const settings = getSettings({
      OPENGENI_ENV: "local",
      OPENGENI_PRODUCT_ACCESS_MODE: "local",
      OPENGENI_MODEL_PROVIDERS_JSON: text,
      LOCAL_CHAT_KEY: key,
    });
    for (const [i, { id }] of entries.entries()) {
      const model = resolveModelProvider(settings, `local-engines/${id}`)!.model;
      expect(modelSupportsImageInputForTurn({ configured: model })).toBe(i === 0);
      expect(model.capabilities.inputFileMediaTypes).toEqual([]);
      expect(model.capabilities.hostedTools.webSearch.runnable).toBe(false);
    }
  } finally {
    proc.kill();
    await proc.exited;
  }
});
test("accounts and model variants cannot silently share a price or identity", () => {
  const p = {
    loggedIn: true,
    authMethod: "claude.ai",
    apiProvider: "firstParty",
    subscriptionType: "pro",
    email: "alpha@example.test",
    orgId: "a",
  };
  expect(profileIdentity(p)).not.toBe(profileIdentity({ ...p, email: "beta@example.test" }));
  expect(() => profileIdentity({ ...p, authMethod: "api-key" })).toThrow();
  expect(() => profileIdentity({ ...p, loggedIn: false })).toThrow();
  expect(comparisonPrice("cursor", "other")).toEqual({});
});
function compare(engine: string, model: string) {
  const id = "local-engines/trial";
  const settings = getSettings({
    OPENGENI_ENV: "local",
    OPENGENI_PRODUCT_ACCESS_MODE: "local",
    OPENGENI_MODEL_PROVIDERS_JSON: JSON.stringify([
      {
        id: "local-engines",
        api: "chat",
        baseUrl: "http://127.0.0.1:4021/v1",
        apiKey: "fixture",
        models: [{ id, upstreamModelId: "trial", ...comparisonPrice(engine, model) }],
      },
    ]),
  });
  return priceModelUsage(settings, {
    accountId: "test",
    workspaceId: "test",
    model: id,
    chargesOpenGeniCredits: false,
    countsTowardTokenCap: false,
    sourceId: "test",
    normalizedUsage: normalizeModelCallUsage({
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100,
      inputTokensDetails: {
        cached_tokens: 600,
        cache_write_tokens: engine === "claude" ? 300 : 0,
        ...(engine === "claude" ? { cache_write_tokens_1h: 300, cache_write_tokens_5m: 0 } : {}),
      },
    }),
  });
}
test("standard list comparison survives usage normalization and settlement without debiting", () => {
  expect(compare("claude", "claude-sonnet-5-5")).toMatchObject({
    estimatedProviderCostMicros: 2460,
    pricedCostMicros: 0,
    listByClassApprox: true,
    listByClassMicros: { uncachedInput: 200, cacheRead: 60, cacheWrite: 1200, output: 1000 },
  });
  expect(compare("cursor", "composer-2.5")).toMatchObject({
    estimatedProviderCostMicros: 570,
    pricedCostMicros: 0,
    listByClassMicros: { uncachedInput: 200, cacheRead: 120, cacheWrite: 0, output: 250 },
  });
});
test("progress before approval and terminal totals settle exactly once across the host tool", async () => {
  const host = bridge(
    key,
    new Map<string, Factory>([
      [
        "fixture",
        () => ({
          async send(_, invoke, __, observe) {
            observe!({ text: "Checking." });
            observe!({
              usage: { input: 120, output: 9, read: 100, write: 18, oneHour: 18, fiveMinute: 0 },
            });
            await invoke("invoke", args);
            observe!({ text: "Fi" });
            observe!({ text: "nished" });
            return {
              text: "Checking.\nFinished",
              usage: { input: 265, output: 12, read: 220, write: 40, oneHour: 40, fiveMinute: 0 },
            };
          },
          close() {},
        }),
      ],
    ]),
  );
  try {
    const baseURL = await host.listen(0);
    const client = new ReplayableJsonOpenAI({ apiKey: key, baseURL, maxRetries: 0 });
    const agent = new Agent({
      name: "test",
      model: new OpenGeniChatCompletionsModel(client, "fixture"),
      modelSettings: { providerData: { prompt_cache_key: identity(baseURL) } },
      tools: [
        tool({
          name: "sample",
          description: "test",
          parameters: z.object({ key: z.string() }),
          needsApproval: true,
          execute: async () => "receipt",
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const a = await runner.run(agent, "check", { stream: true });
    for await (const _ of a) {
    }
    await a.completed;
    expect(JSON.stringify(a.history)).toContain("Checking.");
    expect(a.interruptions).toHaveLength(1);
    expect(a.rawResponses.at(-1)?.usage.inputTokens).toBe(120);
    a.state.approve(a.interruptions[0]!);
    const b = await runner.run(agent, a.state, { stream: true });
    for await (const _ of b) {
    }
    await b.completed;
    expect(b.finalOutput).toBe("Finished");
    expect(b.rawResponses.at(-1)?.usage.inputTokens).toBe(145);
    expect(b.rawResponses.at(-1)?.usage.inputTokensDetails).toContainEqual(
      expect.objectContaining({ cached_tokens: 120, cache_write_tokens_1h: 22 }),
    );
  } finally {
    host.close();
  }
});

test("host preemption cuts off text, aborts the engine and allows the new direction", async () => {
  const aborted = Promise.withResolvers<void>();
  let count = 0;
  const host = bridge(
    key,
    new Map<string, Factory>([
      [
        "fixture",
        () => ({
          async send(_, __, signal, observe) {
            if (count++) return { text: "New direction" };
            observe?.({ text: "Partial" });
            await new Promise<void>((done) =>
              signal.addEventListener("abort", () => {
                aborted.resolve();
                done();
              }),
            );
            throw Error("stopped");
          },
          close() {},
        }),
      ],
    ]),
  );
  try {
    const baseURL = await host.listen(0);
    const client = new ReplayableJsonOpenAI({ apiKey: key, baseURL, maxRetries: 0 });
    const model = new OpenGeniChatCompletionsModel(client, "fixture");
    const steer = new AbortController();
    const request = {
      input: "old",
      modelSettings: {},
      tools: [],
      handoffs: [],
      outputType: "text" as const,
      tracing: false as const,
    };
    let cutoff = "";
    for await (const event of streamWithPreemption(request, steer.signal, (r) =>
      model.getStreamedResponse(r),
    )) {
      if (event.type === "output_text_delta") steer.abort();
      if (isPreemptedModelResponse(event)) cutoff = preemptedResponseCutOffText(event);
    }
    await aborted.promise;
    expect(cutoff).toBe("Partial");
    const events = [];
    for await (const event of model.getStreamedResponse({ ...request, input: "new" }))
      events.push(event);
    expect(JSON.stringify(events)).toContain("New direction");
  } finally {
    host.close();
  }
});

test("steering stays in one engine conversation, mid-answer and while a tool runs", async () => {
  const sent: Payload[] = [];
  const added: Payload[] = [];
  const receipts: Payload[] = [];
  let instances = 0;
  const session = new Session(() => {
    instances++;
    return {
      async send(input, invoke: Invoke, signal, observe) {
        sent.push(input);
        if (input === "Count") {
          observe!({ text: "1 2 3" });
          await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
          throw new Interrupted(true);
        }
        receipts.push(...(await Promise.all([invoke("invoke", args), invoke("invoke", args)])));
        return { text: String(added[0]) };
      },
      steerable: true,
      add: (input) => void added.push(input),
      close() {},
    };
  }, "");
  const tools = [{ type: "function" as const, function: { name: "sample" } }];
  const user = (content: string) => ({ role: "user" as const, content, tool_calls: [] });
  const steer = new AbortController();
  const history = [user("Count")];
  await expect(session.step(history, tools, steer.signal, () => steer.abort())).rejects.toThrow();
  await session.settled();
  expect(session.open).toBe(true);
  const next = [...history, user("Use the tool")];
  expect(session.continues(next)).toBe(true);
  const signal = new AbortController().signal;
  const call = (await session.step(next, tools, signal)).message;
  const receipt = {
    role: "tool" as const,
    content: "done",
    tool_calls: [],
    tool_call_id: call.tool_calls[0]!.id,
  };
  const steered = [...next, call, receipt, user("New direction")];
  expect(session.continues(steered)).toBe(true);
  const final = await session.step(steered, tools, signal);
  expect(final.message.content).toBe("New direction");
  expect(sent).toEqual(["Count", "Use the tool"]);
  expect(receipts[0]).toBe("done");
  expect(receipts[1]).toContain("Not run");
  expect(instances).toBe(1);
  session.close();
});

test("a steered chat is not closed as idle while it answers", async () => {
  let sends = 0;
  const factory: Factory = () => ({
    async send(_input, _invoke, signal, observe) {
      if (sends++) {
        await Bun.sleep(150);
        return { text: "Answered" };
      }
      observe!({ text: "1 2 3" });
      await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
      await Bun.sleep(30);
      throw new Interrupted(false);
    },
    steerable: true,
    close() {},
  });
  const host = bridge(key, new Map([["fixture", factory]]), undefined, 50);
  try {
    const url = await host.listen(0);
    const ask = (messages: unknown[], signal?: AbortSignal) =>
      fetch(url + "/chat/completions", {
        method: "POST",
        ...(signal ? { signal } : {}),
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: "fixture",
          stream: true,
          prompt_cache_key: identity(url),
          messages,
          tools: [{ type: "function", function: { name: "sample" } }],
        }),
      });
    const steer = new AbortController();
    const first = await ask([{ role: "user", content: "Count" }], steer.signal);
    await first.body!.getReader().read();
    steer.abort();
    const next = await ask([
      { role: "user", content: "Count" },
      { role: "user", content: "Stop" },
    ]);
    expect(await next.text()).toContain("Answered");
    expect(sends).toBe(2);
  } finally {
    host.close();
  }
});

test("an engine that forgets a stopped message gets it again, in the same conversation", async () => {
  const sent: string[] = [];
  let instances = 0;
  const session = new Session(() => {
    instances++;
    return {
      async send(input, invoke: Invoke, signal, observe) {
        sent.push(JSON.stringify(input));
        const stopped = new Promise<never>((_, reject) =>
          signal.addEventListener("abort", () => reject(new Interrupted(false))),
        );
        stopped.catch(() => {});
        if (sent.length === 1) {
          observe!({ text: "1 2 3" });
          await stopped;
        }
        if (sent.length === 2) await Promise.race([invoke("invoke", args).catch(() => stopped)]);
        return { text: "Done" };
      },
      steerable: true,
      close() {},
    };
  }, "");
  const tools = [{ type: "function" as const, function: { name: "sample" } }];
  const user = (content: string) => ({ role: "user" as const, content, tool_calls: [] });
  const steer = new AbortController();
  const history = [user("Count")];
  await expect(session.step(history, tools, steer.signal, () => steer.abort())).rejects.toThrow();
  await session.settled();
  const signal = new AbortController().signal;
  const next = [...history, user("Use the tool")];
  expect(session.continues(next)).toBe(true);
  const call = (await session.step(next, tools, signal)).message;
  expect(sent[1]).toContain("Count");
  expect(sent[1]).toContain("Use the tool");
  const receipt = {
    role: "tool" as const,
    content: "receipt 4417",
    tool_calls: [],
    tool_call_id: call.tool_calls[0]!.id,
  };
  const steered = [...next, call, receipt, user("New direction")];
  expect(session.continues(steered)).toBe(true);
  expect((await session.step(steered, tools, signal)).message.content).toBe("Done");
  expect(sent[2]).toContain("receipt 4417");
  expect(sent[2]).toContain("New direction");
  expect(instances).toBe(1);
  session.close();
});

test("only completed matching native checkpoints survive restart; account and prefix changes rebuild", async () => {
  mkdirSync(".agent", { recursive: true });
  const root = mkdtempSync(resolve(".agent/resume-"));
  const received: unknown[] = [];
  const ask = async (account: string, messages: unknown[]) => {
    const f: Factory = Object.assign(
      (_: string, native?: string) => ({
        async send(input: Payload) {
          received.push({ native, input });
          return { text: "ok" };
        },
        checkpoint: () => "saved",
        close() {},
      }),
      { identity: account },
    );
    const host = bridge(key, new Map([["fixture", f]]), root);
    try {
      const url = await host.listen(0);
      const r = await fetch(url + "/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: "fixture",
          messages,
          prompt_cache_key: identity(url),
          tools: [{ type: "function", function: { name: "sample" } }],
        }),
      });
      expect(r.status).toBe(200);
      return (await r.json()).choices[0].message;
    } finally {
      host.close();
    }
  };
  try {
    const msgs = [{ role: "user", content: "first" }];
    msgs.push(await ask("a", msgs), { role: "user", content: "second" });
    await ask("a", msgs);
    await ask("b", msgs);
    await ask("a", [{ role: "user", content: "different" }]);
    expect(received[1]).toEqual({ native: "saved", input: "second" });
    expect(received[2]).toMatchObject({
      input: expect.stringContaining("first"),
      native: undefined,
    });
    expect(received[3]).toEqual({ native: undefined, input: "different" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a lost native transcript fails once, then rebuilds without a hidden retry or double counting", async () => {
  mkdirSync(".agent", { recursive: true });
  const root = mkdtempSync(resolve(".agent/lost-"));
  const inputs: unknown[] = [];
  const factory: Factory = Object.assign(
    (_: string, saved?: string) => ({
      async send(
        input: Payload,
        _invoke: unknown,
        _signal: AbortSignal,
        observe?: import("./protocol.ts").Observe,
      ) {
        inputs.push([input, saved]);
        if (saved) throw new Error("missing");
        const usage = { input: 100, read: 75, write: 20, output: 10 };
        observe?.({ usage, call: usage });
        return { text: "done", usage };
      },
      checkpoint: () => "native",
      close() {},
    }),
    { identity: "account" },
  );
  async function ask(messages: unknown[]) {
    const host = bridge(key, new Map([["fixture", factory]]), root);
    try {
      const url = await host.listen(0);
      const r = await fetch(url + "/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: "fixture",
          messages,
          prompt_cache_key: identity(url),
          tools: [{ type: "function", function: { name: "sample" } }],
        }),
      });
      return { status: r.status, body: await r.json() };
    } finally {
      host.close();
    }
  }
  try {
    const history = [{ role: "user", content: "private prompt" }];
    history.push((await ask(history)).body.choices[0].message, { role: "user", content: "second" });
    // The engine failed, not the request: the host may send it again.
    expect((await ask(history)).status).toBe(502);
    expect(inputs).toHaveLength(2);
    expect((await ask(history)).status).toBe(200);
    expect(inputs[2]).toEqual([expect.stringContaining("private prompt"), undefined]);
    const log = readFileSync(resolve(root, readdirSync(root)[0]!, "usage.jsonl"), "utf8");
    expect(log).not.toContain("private prompt");
    expect(log).not.toContain(key);
    const kinds = log
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s).kind);
    expect(kinds).toEqual(["call", "reply", "interrupted", "call", "reply"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
for (const approved of [true, false])
  test(`runtime routes the external call through approval: ${approved}`, async () => {
    let executions = 0,
      instances = 0;
    const results: Payload[] = [];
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
      expect(String(results[0]).includes("RECEIPT-42")).toBe(approved);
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
  const received: Payload[] = [];
  const factory: Factory = () => ({
    send: async (text, invoke) => {
      received.push(text);
      if (text === "Read") return { text: String(await invoke("invoke", args)) };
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
    expect(
      (
        await request([
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "https://example.test/external.png" } },
            ],
          },
        ])
      ).status,
    ).toBe(400);
    expect(
      (
        await request([
          {
            role: "user",
            content: [{ type: "image_url", image_url: { url: "data:image/png;base64,invalid!" } }],
          },
        ])
      ).status,
    ).toBe(400);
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

test("a tool the host has not listed yet is never a dead end", async () => {
  const listed = (name: string, description: string) => ({
    type: "function" as const,
    function: { name, description },
  });
  const answers: string[] = [];
  const session = new Session(
    () => ({
      async send(_input, invoke) {
        for (const query of ["note save", "read note", "read_note"])
          answers.push(String(await invoke("discover", { query })));
        return { text: "done" };
      },
      close() {},
    }),
    "",
  );
  await session.step(
    [{ role: "user", content: "Save a note", tool_calls: [] }],
    [listed("read_note", "Read one"), listed("tool_search", "Find tools")],
    new AbortController().signal,
  );
  expect(answers[0]).toStartWith("[]\n");
  expect(answers[0]).toContain("invoke tool_search");
  expect(answers[1]).toContain("read_note");
  expect(JSON.parse(answers[2]!)).toHaveLength(1);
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
        expect(JSON.parse(String(await invoke("discover", { query: "" })))).toHaveLength(150);
        expect(JSON.parse(String(await invoke("discover", { query: "example_3" })))).toEqual([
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
  expect(String(final.message.content).endsWith(";two")).toBe(true);
  session.close();
});

test("process loss during approval continues from the stored result without reissuing the call", async () => {
  const failed = Promise.withResolvers<void>();
  const received: Payload[] = [];
  const factory: Factory = () => ({
    async send(prompt, invoke) {
      received.push(prompt);
      if (received.length === 1) {
        void invoke("invoke", args).catch(() => {});
        await failed.promise;
        throw new Error("terminated");
      }
      const saved = await invoke("invoke", args);
      return { text: "Recovered " + String(saved) };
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
    expect(result.choices[0].message.content).toBe("Recovered saved result");
    expect(received[1]).toContain("saved result");
    const again = await ask([
      ...history,
      call,
      { role: "tool", tool_call_id: call.tool_calls[0].id, content: "saved result" },
      result.choices[0].message,
      { role: "user", content: "Run it again" },
    ]);
    expect(again.choices[0].message.tool_calls[0].function.name).toBe("sample");
  } finally {
    host.close();
  }
});

test("user pixels, tool pixels and restored history through the real chat projection", async () => {
  const data =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
  const image = `data:image/png;base64,${data}`;
  const pixel = { type: "image" as const, data, mimeType: "image/png" };
  const seen: Payload[] = [];
  let instances = 0;
  const factory: Factory = () => {
    instances++;
    return {
      async send(input, invoke) {
        seen.push(input);
        if (seen.length === 1) seen.push(await invoke("invoke", args));
        return { text: "Done" };
      },
      close() {},
    };
  };
  const host = bridge(
    key,
    new Map([
      ["fixture", factory],
      ["second", factory],
    ]),
  );
  try {
    const baseURL = await host.listen(0);
    const client = new ReplayableJsonOpenAI({ apiKey: key, baseURL, maxRetries: 0 });
    const agent = new Agent({
      name: "Test",
      model: new OpenGeniChatCompletionsModel(client, "fixture"),
      modelSettings: { providerData: { prompt_cache_key: identity(baseURL) } },
      tools: [
        tool({
          name: "sample",
          description: "Image",
          parameters: z.object({ key: z.string() }),
          execute: async () => [
            { type: "image" as const, image: { data, mediaType: "image/png" } },
          ],
        }),
      ],
    });
    const runner = new Runner({ tracingDisabled: true });
    const result = await runner.run(agent, [
      {
        role: "user",
        content: [
          { type: "input_text", text: "Compare" },
          { type: "input_image", image },
          { type: "input_image", image },
        ],
      },
    ]);
    expect(result.finalOutput).toBe("Done");
    expect(instances).toBe(1);
    expect(seen[0]).toEqual([{ type: "text", text: "Compare" }, pixel, pixel]);
    expect(seen[1]).toContainEqual(pixel);
    expect(claudeMessage(seen[0]!).message.content[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/png", data },
    });
    expect(cursorMessage(seen[0]!)).toEqual({
      text: "Compare\n[Image 1]\n[Image 2]",
      images: [
        { mimeType: "image/png", data },
        { mimeType: "image/png", data },
      ],
    });
    agent.model = new OpenGeniChatCompletionsModel(client, "second");
    await runner.run(agent, [
      ...JSON.parse(JSON.stringify(result.history)),
      { role: "user", content: "Continue" },
    ]);
    expect(instances).toBe(2);
    expect(seen).toHaveLength(3);
    expect(seen[2]?.slice(1)).toEqual([pixel, pixel, pixel]);
    expect(JSON.stringify(seen[2]?.[0])).not.toContain(data);
  } finally {
    host.close();
  }
});

test("each request names its own Cursor account, and a refused account says why", async () => {
  const used: string[] = [];
  let refuse: Error | undefined;
  const app = bridge(key, new Map(), undefined, undefined, undefined, (apiKey, model, effort) =>
    Object.assign(
      () => ({
        async send() {
          used.push([apiKey, model, effort].filter(Boolean).join(":"));
          if (refuse) throw cursorRefusal(refuse) ?? refuse;
          return { text: "ok", usage: undefined };
        },
        close() {},
      }),
      { identity: apiKey },
    ),
  );
  const url = await app.listen(0);
  const ask = (account: string | undefined, model = "composer-2.5", extra = {}) =>
    fetch(`${url}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        ...(account ? { "X-Cursor-Key": account } : {}),
      },
      body: JSON.stringify({ model, ...extra, messages: [{ role: "user", content: "hi" }] }),
    });
  try {
    expect((await ask("one")).status).toBe(200);
    expect((await ask("two")).status).toBe(200);
    expect(used).toEqual(["one:composer-2.5", "two:composer-2.5"]);
    // No account, or a model that isn't offered, never reaches Cursor.
    expect((await ask(undefined)).status).toBe(422);
    expect((await ask("one", "gpt-6")).status).toBe(422);
    expect(used).toHaveLength(2);
    // The chat's thinking level goes along.
    expect((await ask("one", "gpt-6.3-astra", { reasoning_effort: "low" })).status).toBe(200);
    expect(used.at(-1)).toBe("one:gpt-6.3-astra:low");
    refuse = Object.assign(new Error("private detail"), {
      name: "RateLimitError",
      retryAfterMs: 90_000,
    });
    const limited = await ask("one");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(89);
    expect(await limited.text()).not.toContain("private detail");
    refuse = Object.assign(new Error("private detail"), { name: "AuthenticationError" });
    expect((await ask("one")).status).toBe(401);
    refuse = new Error("network");
    const broken = await ask("one");
    expect(broken.status).toBe(502);
    expect(await broken.text()).not.toContain("network");
  } finally {
    app.close();
  }
});

test("a chat's own Cursor account runs through the real client and the real service", async () => {
  const used: string[] = [];
  let failure: unknown;
  const app = bridge(key, new Map(), undefined, undefined, undefined, (apiKey, model) =>
    Object.assign(
      () => ({
        async send(_prompt: Payload, _invoke: Invoke, _signal: AbortSignal, observe?: Observe) {
          used.push(`${apiKey}:${model}`);
          if (failure) throw cursorRefusal(failure) ?? failure;
          observe?.({ text: "hello" });
          return { text: "hello", usage: undefined };
        },
        close() {},
      }),
      { identity: apiKey },
    ),
  );
  const url = await app.listen(0);
  const settings = withCursorSubscriptionCatalogProvider(
    {
      ...testSettings(),
      cursorSubscriptionEnabled: true,
      localEnginesUrl: url,
      localEnginesKey: key,
    },
    ["cursor/composer-2.5"],
  );
  const settled: string[] = [];
  const context = (apiKey: string): CursorSubscriptionRequestContext => ({
    getToken: async () => ({ apiKey }),
    beforeProviderDispatch: () => {},
    onProviderRequestSettled: ({ outcome }) => void settled.push(outcome),
  });
  const ask = (apiKey: string) =>
    cursorSubscriptionRequestStorage.run(context(apiKey), async () => {
      const { client } = resolveTurnModel(settings, "cursor/composer-2.5")!;
      let text = "";
      const stream = await client.chat.completions.create({
        model: "composer-2.5",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
      });
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? "";
      return text;
    });
  try {
    expect(await ask("first")).toBe("hello");
    expect(await ask("second")).toBe("hello");
    expect(used).toEqual(["first:composer-2.5", "second:composer-2.5"]);
    expect(settled).toEqual(["response_received", "response_received"]);
    for (const [error, reason] of [
      [{ name: "RateLimitError", code: "RATE_LIMIT_EXCEEDED", retryAfterMs: 5_000 }, "busy"],
      [{ name: "RateLimitError", code: "PLAN_USAGE_LIMIT_REACHED" }, "limit"],
      [{ name: "AuthenticationError" }, "sign_in"],
    ] as const) {
      failure = Object.assign(new Error("private detail"), error);
      const refused = await ask("first").catch((caught: unknown) => caught);
      expect(cursorAccountRefusal(refused)).toBe(reason);
      expect(String(refused)).not.toContain("private detail");
    }
    expect(used).toHaveLength(5);
    // Too long is the conversation's fault, and the host shortens it.
    failure = new Error("outer", {
      cause: Object.assign(new Error("private detail"), { code: "CONVERSATION_TOO_LONG" }),
    });
    const long = await ask("first").catch((caught: unknown) => caught);
    expect(long).toMatchObject({ status: 400, code: "context_length_exceeded" });
    expect(cursorAccountRefusal(long)).toBeFalsy();
    expect(String(long)).not.toContain("private detail");
  } finally {
    app.close();
  }
});

test("only files of chats unused for an hour are removed", () => {
  mkdirSync(".agent", { recursive: true });
  const root = mkdtempSync(resolve(".agent/prune-"));
  try {
    const old = new Date(Date.now() - 61 * 60_000);
    for (const name of ["fresh", "unused", "open"]) mkdirSync(resolve(root, name));
    writeFileSync(resolve(root, "a.sock"), "");
    // Listed but not there to read, like a folder removed in between.
    symlinkSync(resolve(root, "nowhere"), resolve(root, "gone"));
    for (const name of ["unused", "open", "a.sock"]) utimesSync(resolve(root, name), old, old);
    prune(root, new Set([resolve(root, "open")]));
    expect(readdirSync(root).sort()).toEqual(["a.sock", "fresh", "gone", "open"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const sampleTools = [{ type: "function" as const, function: { name: "sample" } }];
const post = (url: string, messages: unknown[], signal?: AbortSignal) =>
  fetch(url + "/chat/completions", {
    method: "POST",
    ...(signal ? { signal } : {}),
    headers: { authorization: `Bearer ${key}` },
    body: JSON.stringify({
      model: "fixture",
      stream: !!signal,
      prompt_cache_key: identity(url),
      messages,
      tools: sampleTools,
    }),
  });

test("a request interrupted twice still gets its answer", async () => {
  mkdirSync(".agent", { recursive: true });
  const root = mkdtempSync(resolve(".agent/twice-"));
  const inputs: Payload[] = [];
  const factory: Factory = Object.assign(
    () => ({
      async send(input: Payload, _: Invoke, signal: AbortSignal, observe?: Observe) {
        inputs.push(input);
        if (inputs.length > 2) return { text: "Answered" };
        observe!({ text: "1" });
        await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
        throw new Interrupted(true);
      },
      steerable: true,
      checkpoint: () => "saved",
      close() {},
    }),
    { identity: "account" },
  );
  const host = bridge(key, new Map([["fixture", factory]]), root);
  try {
    const url = await host.listen(0);
    const history = [{ role: "user", content: "Count" }];
    for (let i = 0; i < 2; i++) {
      const stop = new AbortController();
      const response = await post(url, history, stop.signal);
      await response.body!.getReader().read();
      stop.abort();
      await Bun.sleep(50);
    }
    const answer = await post(url, history);
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("Answered");
    expect(inputs).toEqual(["Count", "Count", "Count"]);
  } finally {
    host.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an engine cut off after a tool result gets the call and its result again", async () => {
  const inputs: string[] = [];
  const session = new Session(
    () => ({
      async send(input, invoke, signal, observe) {
        inputs.push(JSON.stringify(input));
        if (inputs.length > 1) return { text: String(await invoke("invoke", args)) };
        await invoke("invoke", args);
        observe!({ text: "So" });
        if (!signal.aborted)
          await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
        throw new Interrupted(false);
      },
      steerable: true,
      close() {},
    }),
    "",
  );
  const history = [{ role: "user" as const, content: "Use it", tool_calls: [] }];
  const call = (await session.step(history, sampleTools, new AbortController().signal)).message;
  const settled = [
    ...history,
    call,
    {
      role: "tool" as const,
      content: "receipt 4417",
      tool_calls: [],
      tool_call_id: call.tool_calls[0]!.id,
    },
  ];
  const stop = new AbortController();
  await expect(
    session.step(settled, sampleTools, stop.signal, () => stop.abort()),
  ).rejects.toThrow();
  await session.settled();
  expect(session.continues(settled)).toBe(true);
  const again = await session.step(settled, sampleTools, new AbortController().signal);
  expect(again.message.content).toBe("receipt 4417");
  expect(inputs[1]).toContain("Use it");
  session.close();
});

test("a recovered chat reads a saved result once, then asks the host again", async () => {
  const session = new Session(
    () => ({
      async send(_, invoke) {
        const saved = await invoke("invoke", args);
        return { text: `${String(saved)}, then ${String(await invoke("invoke", args))}` };
      },
      close() {},
    }),
    "",
  );
  const call = {
    role: "assistant" as const,
    content: "",
    tool_calls: [
      {
        id: "a",
        type: "function" as const,
        function: { name: "sample", arguments: JSON.stringify(args.arguments) },
      },
    ],
  };
  const receipt = (content: string, id: string) => ({
    role: "tool" as const,
    content,
    tool_calls: [],
    tool_call_id: id,
  });
  const history = [
    { role: "user" as const, content: "Wait for it", tool_calls: [] },
    call,
    receipt("running", "a"),
  ];
  const { signal } = new AbortController();
  const { message } = await session.step(history, sampleTools, signal);
  expect(message.tool_calls[0]!.function.name).toBe("sample");
  const done = await session.step(
    [...history, message, receipt("finished", message.tool_calls[0]!.id)],
    sampleTools,
    signal,
  );
  expect(done.message.content).toBe("running, then finished");
  session.close();
});

test("a chat left waiting for a tool gives its process back, and continues from the result", async () => {
  let open = 0;
  const factory: Factory = () => {
    open++;
    return {
      async send(_, invoke) {
        return { text: String(await invoke("invoke", args)) };
      },
      close: () => void open--,
    };
  };
  const host = bridge(
    key,
    new Map([["fixture", factory]]),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    100,
  );
  try {
    const url = await host.listen(0);
    const history: unknown[] = [{ role: "user", content: "Read" }];
    const call = (await (await post(url, history)).json()).choices[0].message;
    // A refused request must not keep the process open either.
    expect((await post(url, history)).status).toBe(422);
    expect(open).toBe(1);
    await Bun.sleep(250);
    expect(open).toBe(0);
    history.push(call, { role: "tool", tool_call_id: call.tool_calls[0].id, content: "done" });
    const answer = await (await post(url, history)).json();
    expect(answer.choices[0].message.content).toBe("done");
  } finally {
    host.close();
  }
});
