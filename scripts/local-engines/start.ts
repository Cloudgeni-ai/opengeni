import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { bridge } from "./bridge.ts";
import { leasedClaude, signedInClaude } from "./claude.ts";
import { cursorFactory } from "./cursor.ts";
import { pool } from "./pool.ts";
import type { Factory } from "./protocol.ts";
import { comparisonPrice } from "./prices.ts";

const common = {
  id: z.string().regex(/^[\w-]+$/u),
  model: z.string().min(1),
  contextWindowTokens: z.number().int().positive(),
};
const choices = z
  .array(
    z.discriminatedUnion("engine", [
      z.object({ ...common, engine: z.literal("claude"), configDir: z.string().min(1) }).strict(),
      z
        .object({
          ...common,
          engine: z.literal("cursor"),
          instructions: z.enum(["system", "project"]).default("system"),
          apiKeyEnv: z.string().regex(/^CURSOR_[A-Z0-9_]+$/u),
        })
        .strict(),
    ]),
  )
  .parse(JSON.parse(process.env.LOCAL_CHAT_MODELS ?? "[]"));
const root = resolve(process.env.LOCAL_CHAT_ROOT ?? ".agent/local-engines");
mkdirSync(root, { recursive: true, mode: 0o700 });
const processes = z.coerce
  .number()
  .int()
  .min(1)
  .parse(process.env.LOCAL_CHAT_PROCESSES ?? 1);
if (new Set(choices.map(({ id }) => id)).size < choices.length)
  throw new Error("Use a different id per account and model");
const factories = new Map<string, Factory>();
// With several processes, each of them signs in and this one only passes on.
for (const choice of processes > 1 ? [] : choices) {
  factories.set(
    choice.id,
    choice.engine === "claude"
      ? await signedInClaude(root, choice.model, resolve(choice.configDir))
      : cursorFactory(
          root,
          choice.model,
          process.env[choice.apiKeyEnv] ?? "",
          undefined,
          choice.instructions,
        ),
  );
}
// Opengeni keeps the accounts and sends the chosen one with each request. Most
// accounts cannot replace Cursor's own instructions, so ours are project rules.
const app =
  processes > 1
    ? pool(process.env.LOCAL_CHAT_KEY ?? "", root, processes, process.argv[1]!)
    : bridge(
        process.env.LOCAL_CHAT_KEY ?? "",
        factories,
        root,
        undefined,
        undefined,
        (apiKey, model, effort) => cursorFactory(root, model, apiKey, undefined, "project", effort),
        (model, account) => leasedClaude(root, model, account),
      );
const baseUrl = await app.listen(
  Number(process.env.LOCAL_CHAT_PORT ?? 4021),
  process.env.LOCAL_CHAT_HOST,
);
const off = { upstream: "unknown", runnable: false };
const on = { upstream: "supported", runnable: true };
const models = choices.map((choice) => {
  const { id, engine, model, contextWindowTokens } = choice;
  // The generic Chat registry defaults to text only. Advertise the input
  // path for tested models without claiming hosted tools or file support.
  const vision =
    engine === "claude"
      ? ["claude-sonnet-5-5", "claude-haiku-5-5"].includes(model)
      : model === "composer-2.5";
  return {
    id: `local-engines/${id}`,
    upstreamModelId: id,
    capabilities: {
      reasoning: { ...off, efforts: [], defaultEffort: null, required: false },
      functionCalling: on,
      structuredOutput: off,
      hostedTools: { webSearch: off, xSearch: off, codeExecution: off, imageGeneration: off },
      inputModalities: vision ? ["text", "image"] : ["text"],
      inputFileMediaTypes: [],
      outputModalities: ["text"],
      transports: { sse: on, responsesWebSocket: off, realtimeAudio: off },
      latencyModes: [{ id: "standard", ...on }],
    },
    ...comparisonPrice(engine, model),
    label: `${engine === "claude" ? "Claude Code" : choice.instructions === "project" ? "Cursor Local · Project rules" : "Cursor Local"} · ${model} (${id})`,
    contextWindowTokens,
  };
});
console.log(
  JSON.stringify([
    {
      id: "local-engines",
      api: "chat",
      label: "Local engines",
      baseUrl,
      apiKeyEnv: "LOCAL_CHAT_KEY",
      models,
    },
  ]),
);
// Started by the pool, which needs the port and must not be outlived.
if (process.send) {
  process.send(new URL(baseUrl).port);
  process.once("disconnect", () => process.exit(0));
}
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => app.close());
