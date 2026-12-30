import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { bridge } from "./bridge.ts";
import { claudeFactory } from "./claude.ts";
import { cursorFactory } from "./cursor.ts";
import type { Factory } from "./protocol.ts";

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
          apiKeyEnv: z.string().regex(/^CURSOR_[A-Z0-9_]+$/u),
        })
        .strict(),
    ]),
  )
  .parse(JSON.parse(process.env.LOCAL_CHAT_MODELS ?? "[]"));
const root = resolve(".agent/local-engines");
mkdirSync(root, { recursive: true, mode: 0o700 });
const factories = new Map<string, Factory>();
for (const choice of choices) {
  if (factories.has(choice.id)) throw new Error("Use a different id per account and model");
  factories.set(
    choice.id,
    choice.engine === "claude"
      ? claudeFactory(root, choice.model, resolve(choice.configDir))
      : cursorFactory(root, choice.model, process.env[choice.apiKeyEnv] ?? ""),
  );
}
const app = bridge(process.env.LOCAL_CHAT_KEY ?? "", factories);
const baseUrl = await app.listen(Number(process.env.LOCAL_CHAT_PORT ?? 4021));
const models = choices.map(({ id, engine, model, contextWindowTokens }) => ({
  id: `local-engines/${id}`,
  upstreamModelId: id,
  label: `${engine === "claude" ? "Claude Code" : "Cursor Local"} · ${model} (${id})`,
  contextWindowTokens,
}));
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
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => app.close());
