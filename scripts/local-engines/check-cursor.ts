// Explicit, offline SDK contract check. No network, login, or model runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { cursorFactory } from "./cursor.ts";
import { JsonlLocalAgentStore } from "@cursor/sdk";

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
      assert.ok(options.local?.store instanceof JsonlLocalAgentStore);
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
