// Explicit, offline SDK contract check. No network, login, or model runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { cursorFactory, cursorModel } from "./cursor.ts";

mkdirSync(".agent", { recursive: true, mode: 0o700 });
const root = mkdtempSync(resolve(".agent/check-cursor-"));
try {
  for (const account of ["first", "second"]) {
    let closed = false;
    const engine = cursorFactory(root, "fixture", account, async (options) => {
      assert.equal(options.apiKey, account);
      assert.deepEqual(options.tools, ["mcp"]);
      assert.equal(options.cloud, undefined);
      assert.equal(options.systemPrompt, "Host rules");
      assert.deepEqual(options.local?.settingSources, []);
      assert.equal(options.local?.store?.persistRunEvents, false);
      const callbacks = options.local.customTools!;
      assert.deepEqual(Object.keys(callbacks), ["discover", "invoke"]);
      return {
        close() {
          closed = true;
        },
        async send(_input, { signal }) {
          return {
            cancel: async () => {},
            wait: async () => {
              const result = await callbacks.invoke!.execute(
                { name: "fixture", arguments: {} },
                { signal },
              );
              return {
                id: "fixture",
                status: "finished",
                result: String(result),
                usage: {
                  inputTokens: 90,
                  cacheReadTokens: 60,
                  cacheWriteTokens: 15,
                  outputTokens: 10,
                  totalTokens: 100,
                },
              };
            },
          };
        },
      };
    })("Host rules");
    const signal = new AbortController().signal;
    try {
      const first = await engine.send("Read", async () => account, signal);
      assert.equal(first.text, account);
      assert.deepEqual(first.usage, { input: 90, read: 60, write: 15, output: 10 });
      assert.equal((await engine.send("Follow up", async () => "denied", signal)).text, "denied");
    } finally {
      engine.close();
    }
    assert.ok(closed);
  }
  const usage = {
    inputTokens: 80,
    cacheReadTokens: 50,
    cacheWriteTokens: 0,
    outputTokens: 12,
    reasoningTokens: 4,
    totalTokens: 92,
  };
  const cost = { chargedCents: 0, rawCostCents: 0.42 };
  const reports: unknown[] = [];
  const check = cursorFactory(
    root,
    "fixture",
    "test",
    async (options) => {
      assert.deepEqual(options.local?.settingSources, ["project"]);
      assert.equal(options.systemPrompt, undefined);
      assert.ok(options.local?.fs);
      assert.deepEqual(options.tools, ["mcp"]);
      assert.equal(options.cloud, undefined);
      return {
        close() {},
        getUsage: async () => ({ usage, cost, runs: [{ runId: "row", usage, cost }] }),
        send: async (_, opts) => {
          const update = { type: "model-call-completed" as const, modelCallId: "same", usage };
          for (let i = 0; i < 2; i++) opts.onDelta?.({ update });
          return {
            wait: async () => ({ id: "turn", status: "finished", result: "ok", usage }),
            cancel: async () => {},
          };
        },
      };
    },
    "project",
  )("Host rules");
  try {
    const signal = new AbortController().signal;
    const result = await check.send(
      "test",
      async () => "",
      signal,
      (e) => {
        if ("usage" in e && e.call) reports.push(e.call);
      },
    );
    assert.deepEqual(reports, [{ input: 80, read: 50, write: 0, output: 12, reasoning: 4 }]);
    assert.equal(result.usage?.chargedUsd, 0);
    assert.equal(result.usage?.rawCostUsd, 0.0042);
    const later = await check.send("later", async () => "", signal);
    assert.equal(later.usage?.chargedUsd, undefined);
    assert.equal(later.usage?.rawCostUsd, undefined);
  } finally {
    check.close();
  }
  // A one-off request (a title) carries its rules in the message; a chat's are
  // project rules and its message goes as written.
  for (const directory of [undefined, join(root, "chat")]) {
    const sent: unknown[] = [];
    const engine = cursorFactory(
      root,
      "fixture",
      "test",
      async () => ({
        close() {},
        send: async (text) => {
          sent.push(text);
          return {
            wait: async () => ({ id: "turn", status: "finished", result: "ok", usage }),
            cancel: async () => {},
          };
        },
      }),
      "project",
    )("Name this chat.", undefined, directory);
    try {
      await engine.send("What is a viola?", async () => "", new AbortController().signal);
    } finally {
      engine.close();
    }
    if (directory) assert.deepEqual(sent, ["What is a viola?"]);
    else assert.match(String(sent[0]), /^Name this chat\.[\s\S]*What is a viola\?$/u);
  }
  const choice = (id: string, ...values: string[]) => ({
    id,
    values: values.map((value) => ({ value })),
  });
  const listed = [
    { id: "composer-2.5", displayName: "", parameters: [choice("fast", "false", "true")] },
    { id: "composer-9", displayName: "" },
    {
      id: "gpt-6.3-astra",
      displayName: "",
      parameters: [
        choice("context", "1m", "272k"),
        choice("reasoning", "low", "high", "max"),
        choice("fast", "false", "true"),
      ],
      variants: [
        {
          displayName: "",
          isDefault: true,
          params: [
            { id: "context", value: "1m" },
            { id: "reasoning", value: "high" },
            { id: "fast", value: "true" },
          ],
        },
      ],
    },
  ];
  assert.deepEqual(cursorModel("composer-2.5", listed, "high").params, [
    { id: "fast", value: "false" },
  ]);
  assert.deepEqual(cursorModel("composer-9", listed), { id: "composer-9" });
  // The smallest context, standard speed and the chat's own thinking level.
  for (const [asked, used] of [
    ["low", "low"],
    [undefined, "high"],
    ["unknown", "high"],
  ])
    assert.deepEqual(cursorModel("gpt-6.3-astra", listed, asked).params, [
      { id: "context", value: "272k" },
      { id: "reasoning", value: used },
      { id: "fast", value: "false" },
    ]);
  assert.throws(() => cursorModel("claude-opus-5-6", listed), /doesn't list/u);
  // Claude costs the same per token in the largest context.
  const opus = {
    id: "claude-opus-5-6",
    displayName: "",
    parameters: [
      choice("context", "300k", "1m"),
      choice("reasoning_effort", "low", "medium", "high"),
    ],
  };
  assert.deepEqual(cursorModel("claude-opus-5-6", [opus], "low").params, [
    { id: "context", value: "1m" },
    { id: "reasoning_effort", value: "low" },
  ]);
  // Cursor never picks a variant because its list was incomplete.
  const bare = ["composer-2.5", "gpt-6.3-astra"].map((id) => ({ id, displayName: "" }));
  assert.deepEqual(cursorModel("composer-2.5", bare).params, [{ id: "fast", value: "false" }]);
  assert.throws(() => cursorModel("gpt-6.3-astra", bare), /without settings/u);
  const noDefault = [{ ...listed[2]!, variants: [] }];
  assert.throws(() => cursorModel("gpt-6.3-astra", noDefault), /without a value/u);
  assert.ok(cursorModel("gpt-6.3-astra", noDefault, "low").params);
  const unavailable = cursorFactory(root, "fixture", "test", async () => {
    throw new Error("Custom system prompt is not enabled for this account.");
  })("Host rules");
  try {
    await assert.rejects(
      unavailable.send("Test", async () => "", new AbortController().signal),
      /cannot use custom system prompts/u,
    );
  } finally {
    unavailable.close();
  }
  console.log("Cursor Local offline contracts passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
