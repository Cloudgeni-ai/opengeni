import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ModelRequest } from "@openai/agents";
import {
  configuredModels,
  parseClaudeUsageHeaders,
  withClaudeConnectionCatalog,
  withClaudeConnectionCredential,
} from "@opengeni/config";
import {
  MultiProviderModelProvider,
  resolveTurnModel,
  withClaudeUsageObserver,
} from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { classifyClaudeProviderError } from "../../apps/worker/src/activities/agent-turn/errors/codex-credentials";
import { bridge } from "./bridge.ts";
import { applicable, claudeFactory, limitHeaders } from "./claude.ts";
import { messagesRequest } from "./messages.ts";
import { ModelRequests } from "./protocol.ts";

const key = randomBytes(32).toString("hex");
const model = "claude/claude-code/claude-opus-5-6";
const identity = {
  accountUuid: "0d2f1f0c-52c5-4c52-9a3c-3b7d2d7a8f11",
  deviceId: "a".repeat(64),
};
// Speaks the CLI's stream format and writes down how it was started and asked.
const fake = `#!/usr/bin/env node
const { appendFileSync } = require("node:fs");
const log = (v) => appendFileSync(process.env.HOME + "/../log.jsonl", JSON.stringify(v) + "\\n");
const say = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const argv = process.argv.slice(2);
const at = (name) => argv[argv.indexOf(name) + 1];
  log({ token: process.env.CLAUDE_CODE_OAUTH_TOKEN, key: process.env.ANTHROPIC_API_KEY ?? null,
  effort: argv.includes("--effort") ? at("--effort") : null,
  session: argv.includes("--resume") ? "resumed" : "new" });
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.type !== "user") return;
  const text = m.message.content.map((c) => c.text ?? c.type).join("|");
  log({ said: text });
  const life = (state) => say({ type: "command_lifecycle", command_uuid: m.uuid, state });
  life("started");
  const usage = { input_tokens: 3, cache_read_input_tokens: 90, cache_creation_input_tokens: 7,
    cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 7 }, output_tokens: 5 };
  if (text.includes("lacks")) {
    say({ type: "assistant", error: "model_not_found", message: { content: [] } });
    say({ type: "result", subtype: "success", is_error: true, result: "private detail", usage });
    return life("completed");
  }
  if (text.includes("refuse")) {
    say({ type: "rate_limit_event", rate_limit_info: { status: "rejected",
      resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: "five_hour", utilization: 1 } });
    say({ type: "assistant", error: "rate_limit", message: { content: [] } });
    say({ type: "result", subtype: "success", is_error: true, result: "private detail", usage });
    life("completed");
    return;
  }
  say({ type: "rate_limit_event", rate_limit_info: { status: "allowed",
    resetsAt: Math.floor(Date.now() / 1000) + 7200, rateLimitType: "seven_day", utilization: 0.4 } });
  const twice = text.includes("twice");
  if (twice) {
    say({ type: "stream_event", event: { type: "message_start", message: { usage: { ...usage, output_tokens: 1 } } } });
    say({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 5 } } });
    say({ type: "stream_event", event: { type: "message_stop" } });
  }
  say({ type: "stream_event", event: { type: "message_start", message: { usage: { ...usage, output_tokens: 1 } } } });
  say({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello" } } });
  say({ type: "stream_event", event: { type: "message_delta", usage: { output_tokens: 5 } } });
  say({ type: "stream_event", event: { type: "message_stop" } });
  say({ type: "result", subtype: "success", is_error: false, result: "hello",
    usage: twice ? { input_tokens: 6, cache_read_input_tokens: 180, cache_creation_input_tokens: 14,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 14 }, output_tokens: 10 } : usage });
  life("completed");
});
`;

function catalog(url: string, enabled = true) {
  return withClaudeConnectionCatalog(
    {
      ...testSettings(),
      claudeSubscriptionEnabled: true,
      claudeCodeEngineEnabled: enabled,
      localEnginesUrl: url,
      localEnginesKey: key,
    },
    { claude_subscription: { models: [{ upstreamModelId: "claude-opus-5-6" }] } },
  );
}

test("Claude Code is a second entry of the same model, and off unless enabled", () => {
  const models = (on: boolean) =>
    configuredModels(catalog("http://127.0.0.1:1/v1", on)).filter((m) =>
      m.providerId.endsWith("claude-subscription"),
    );
  expect(models(false).map((m) => m.label)).toEqual(["Claude Opus 5.6"]);
  const [own, code] = models(true);
  expect(code!.label).toBe("Claude Opus 5.6 · Claude Code");
  expect(code!.upstreamModelId).toBe(own!.upstreamModelId);
  expect(code!.aliases).toContain(model);
  expect(own!.aliases).not.toContain(model);
  expect(code!.hostedWebSearch).toBe(false);
});

test("a leased Claude account runs Claude Code through Opengeni's own Claude path", async () => {
  mkdirSync(".agent", { recursive: true });
  const root = mkdtempSync(resolve(".agent/claude-"));
  const program = resolve(root, "claude.cjs");
  writeFileSync(program, fake);
  chmodSync(program, 0o700);
  const app = bridge(key, new Map(), root, undefined, undefined, undefined, (name, account) =>
    claudeFactory(root, name, "", program, undefined, account),
  );
  const url = await app.listen(0);
  const input: ModelRequest["input"] = [];
  const quota: (number | null | undefined)[] = [];
  const ask = async (text: string, token: string, effort: "low" | "high" = "low") => {
    input.push({ role: "user", content: text });
    const settings = withClaudeConnectionCredential(
      catalog(url),
      "claude_subscription",
      JSON.stringify({ version: 1, token, identity }),
    );
    const response = await withClaudeUsageObserver(
      (_provider, answer) =>
        void quota.push(parseClaudeUsageHeaders(answer.headers)?.windows[0]?.usedPercent),
      () =>
        resolveTurnModel(settings, model)!.model.getResponse({
          systemInstructions: "Be brief.",
          input: [...input],
          modelSettings: {
            reasoning: { effort },
            providerData: { prompt_cache_key: "5b1f9a52-6d0e-4b39-8a51-0a4f0f3a9d10" },
          },
          tools: [
            {
              type: "function",
              name: "sample",
              description: "Sample",
              parameters: {
                type: "object",
                properties: {},
                required: [],
                additionalProperties: false,
              },
              strict: false,
            },
          ],
          outputType: "text",
          handoffs: [],
          tracing: false,
        } as unknown as ModelRequest),
    );
    input.push(...(response.output as typeof input));
    return response;
  };
  const log = () =>
    readFileSync(resolve(root, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  try {
    const first = await ask("one", "sk-ant-oat01-first");
    expect(JSON.stringify(first.output)).toContain("hello");
    expect(first.usage.inputTokens).toBe(100);
    expect(first.usage.inputTokensDetails[0]).toMatchObject({
      cached_tokens: 90,
      cache_write_tokens_1h: 7,
    });
    await ask("two", "sk-ant-oat01-first");
    // One process, one conversation: only the new message goes in.
    expect(log()).toEqual([
      { token: "sk-ant-oat01-first", key: null, effort: "low", session: "new" },
      { said: "one" },
      { said: "two" },
    ]);
    // The weekly limit reaches Opengeni as it does from Claude itself.
    expect(quota.at(-1)).toBe(40);
    // A renewed sign-in and another thinking level continue the conversation.
    await ask("three", "sk-ant-oat01-renewed");
    await ask("four", "sk-ant-oat01-renewed", "high");
    expect(log().slice(3)).toEqual([
      { token: "sk-ant-oat01-renewed", key: null, effort: "low", session: "resumed" },
      { said: "three" },
      { token: "sk-ant-oat01-renewed", key: null, effort: "high", session: "resumed" },
      { said: "four" },
    ]);
    // Both requests are billed, but the chat is only as large as the last one.
    const twice = await ask("twice", "sk-ant-oat01-renewed", "high");
    expect(twice.usage.inputTokens).toBe(200);
    expect(twice.usage.requestUsageEntries?.map((e) => e.inputTokens)).toEqual([100, 100]);
    const refused = await ask("refuse", "sk-ant-oat01-renewed", "high").catch((e: unknown) => e);
    expect(refused).toMatchObject({ status: 429 });
    expect(String(refused)).not.toContain("private detail");
    // A plan without the model reads as Claude's own answer, so the host moves on.
    const lacks = await ask("lacks", "sk-ant-oat01-renewed", "high").catch((e: unknown) => e);
    expect(classifyClaudeProviderError(lacks, model)).toEqual({
      kind: "entitlement_missing",
      modelId: model,
    });
  } finally {
    app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("only the agent's own requests go to Claude Code", () => {
  const settings = withClaudeConnectionCredential(
    catalog("http://127.0.0.1:1/v1"),
    "claude_subscription",
    JSON.stringify({ version: 1, token: "sk-ant-oat01-x", identity }),
  );
  const models = new MultiProviderModelProvider(settings);
  const code = models.resolveBinding(model);
  // Titles and summaries are built from the provider.
  expect(code.provider).toEqual(models.resolveBinding("claude/claude-opus-5-6").provider);
  expect(code.claudeCode).toBe(true);
});

test("one answer's model requests add up, and a started one counts as the last", () => {
  const u = (input: number, output: number) => ({ input, output, read: 0, write: 0 });
  const requests = new ModelRequests();
  requests.observe({ usage: u(100, 1) });
  requests.observe({ usage: u(100, 5), call: u(100, 5) });
  expect(requests.of(u(100, 5))).toBeUndefined();
  expect(requests.of(u(210, 6))).toEqual([u(100, 5), u(110, 1)]);
  requests.observe({ usage: u(210, 9), call: u(110, 4) });
  expect(requests.of(u(210, 10))).toEqual([u(100, 5), u(110, 5)]);
});

test("the service refuses a Claude request without its own key or an account", async () => {
  const app = bridge(key, new Map(), undefined, undefined, undefined, undefined, () => {
    throw new Error("must not start");
  });
  const url = await app.listen(0);
  const post = (headers: Record<string, string>) =>
    fetch(`${url}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "claude-opus-5-6",
        messages: [{ role: "user", content: "hi" }],
        metadata: { user_id: JSON.stringify({ account_uuid: "", device_id: "d" }) },
      }),
    });
  try {
    expect((await post({ authorization: "Bearer sk-ant-oat01-x" })).status).toBe(401);
    expect((await post({ authorization: `Bearer ${key}` })).status).toBe(401);
    expect((await post({ "x-engine-key": key })).status).toBe(401);
  } finally {
    app.close();
  }
});

test("a growing Claude history only ever adds messages, with parallel tool results", () => {
  const body = (messages: unknown[]) => ({
    model: "claude-opus-5-6",
    system: [
      { type: "text", text: `x-anthropic-billing-header: ${Math.random()}` },
      { type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } },
    ],
    metadata: { user_id: JSON.stringify({ account_uuid: "", device_id: "d" }) },
    messages,
  });
  const calls = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "", signature: "s" },
      { type: "text", text: "Looking." },
      { type: "tool_use", id: "a", name: "sample", input: {} },
      { type: "tool_use", id: "b", name: "sample", input: {} },
    ],
  };
  const results = [
    { type: "tool_result", tool_use_id: "a", content: "1" },
    { type: "tool_result", tool_use_id: "b", content: [{ type: "text", text: "2" }] },
  ];
  const ask = { role: "user", content: [{ type: "text", text: "hi" }] };
  const before = messagesRequest(body([ask, calls, { role: "user", content: results }]), "chat");
  const after = messagesRequest(
    body([ask, calls, { role: "user", content: [...results, { type: "text", text: "and?" }] }]),
    "chat",
  );
  const { messages } = before.request;
  expect(after.request.messages.slice(0, messages.length)).toEqual(messages);
  expect(after.request.messages).toHaveLength(messages.length + 1);
  expect(messages[0]!.content).toBe("Be brief.");
  expect(messages.map((m) => m.role)).toEqual([
    "system",
    "user",
    "assistant",
    "assistant",
    "tool",
    "tool",
  ]);
  expect(messages[3]!.tool_calls.map((c) => c.id)).toEqual(["a", "b"]);
});

test("an ended limit is not reported, and a refusal speaks for the account", () => {
  const now = 1_000_000;
  const headers = limitHeaders(
    [
      { status: "rejected", rateLimitType: "five_hour", resetsAt: 2_000, utilization: 1 },
      { status: "allowed", rateLimitType: "seven_day", resetsAt: 9_000, utilization: 0.2 },
      { status: "rejected", rateLimitType: "seven_day_opus", resetsAt: 500 },
    ],
    now,
  );
  // No percentage is no news: the host keeps what it knows.
  expect(
    limitHeaders([{ status: "allowed", rateLimitType: "seven_day", resetsAt: 9_000 }], now),
  ).toEqual({});
  expect(headers["anthropic-ratelimit-unified-status"]).toBe("rejected");
  expect(headers["anthropic-ratelimit-unified-representative-claim"]).toBe("five_hour");
  expect(headers["anthropic-ratelimit-unified-7d-utilization"]).toBe("0.2");
  expect(headers["anthropic-ratelimit-unified-7d-opus-status"]).toBeUndefined();
});

test("one model family's weekly limit says nothing about another family", () => {
  const spent = [
    { status: "rejected" as const, rateLimitType: "seven_day_opus", resetsAt: 9_000 },
    { status: "allowed" as const, rateLimitType: "seven_day", utilization: 0.2, resetsAt: 9_000 },
  ];
  const status = (name: string) =>
    limitHeaders(applicable(spent, name), 1_000_000)["anthropic-ratelimit-unified-status"];
  expect(status("claude-opus-5-6")).toBe("rejected");
  expect(status("claude-sonnet-5-6")).toBe("allowed");
});

test("only Opus 5.6 and Sonnet 5.6 are offered through Claude Code", () => {
  const offered = (upstreamModelId: string) =>
    configuredModels(
      withClaudeConnectionCatalog(
        {
          ...testSettings(),
          claudeSubscriptionEnabled: true,
          claudeCodeEngineEnabled: true,
          localEnginesUrl: "http://127.0.0.1:1/v1",
          localEnginesKey: key,
        },
        { claude_subscription: { models: [{ upstreamModelId }] } },
      ),
    ).filter((m) => m.providerId.endsWith("claude-subscription")).length;
  expect(offered("claude-opus-4-6")).toBe(1);
  expect(offered("claude-sonnet-4-6")).toBe(1);
  expect(offered("claude-opus-5-5")).toBe(1);
  expect(offered("claude-haiku-4-5")).toBe(1);
  expect(offered("claude-opus-5-6")).toBe(2);
  expect(offered("claude-sonnet-5-6")).toBe(2);
});
