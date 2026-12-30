import type { SDKAgent, AgentOptions, Run } from "@cursor/sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Conflict, interfaceTools, type Factory, type Invoke } from "./protocol.ts";

type Handle = {
  close: SDKAgent["close"];
  send: (text: string, options: { signal: AbortSignal }) => Promise<Pick<Run, "wait" | "cancel">>;
};
type Create = (options: AgentOptions) => Promise<Handle>;
const start: Create = async (options) => (await import("@cursor/sdk")).Agent.create(options);
async function open(
  create: Create,
  cwd: string,
  model: string,
  apiKey: string,
  system: string,
  invoke: Invoke,
) {
  const { JsonlLocalAgentStore } = await import("@cursor/sdk");
  return create({
    apiKey,
    model: { id: model },
    tools: ["mcp"],
    ...(system ? { systemPrompt: system } : {}),
    local: {
      cwd,
      store: new JsonlLocalAgentStore(join(cwd, "history")),
      settingSources: [],
      loadParentRules: false,
      onToolApproval: async () => ({
        kind: "rejected",
        reason: "Only host tool requests are available.",
      }),
      customTools: Object.fromEntries(
        interfaceTools.map((t) => [
          t.name,
          {
            description: t.description,
            inputSchema: t.inputSchema,
            execute: (args: unknown) => invoke(t.name, args),
          },
        ]),
      ),
    },
  });
}

export function cursorFactory(
  root: string,
  model: string,
  apiKey: string,
  create = start,
): Factory {
  if (!apiKey.trim()) throw new Error("A specific Cursor account is required");
  return (system) => {
    const cwd = mkdtempSync(join(root, "s-"));
    let agent: Handle | undefined;
    let active: Invoke | undefined;
    let closed = false;
    return {
      async send(prompt, invoke, signal) {
        active = invoke;
        try {
          agent ??= await open(create, cwd, model, apiKey, system, (name, args) => {
            if (!active) throw new Error("No active turn");
            return active(name, args);
          });
          if (closed) {
            agent.close();
            throw new Error("Chat closed");
          }
          signal.throwIfAborted();
          const run = await agent.send(prompt, { signal });
          const cancel = () => {
            void run.cancel().catch(() => {});
          };
          signal.addEventListener("abort", cancel, { once: true });
          try {
            if (signal.aborted) cancel();
            const result = await run.wait();
            if (result.status !== "finished" || result.result === undefined)
              throw new Error(result.error?.message ?? "Cursor did not complete");
            const u = result.usage;
            return {
              text: result.result,
              usage: u
                ? {
                    input: u.inputTokens,
                    read: u.cacheReadTokens,
                    write: u.cacheWriteTokens,
                    output: u.outputTokens,
                  }
                : undefined,
            };
          } finally {
            signal.removeEventListener("abort", cancel);
          }
        } catch (error) {
          if (error instanceof Error && /custom system prompt is not enabled/i.test(error.message))
            throw new Conflict(
              "This Cursor account cannot use custom system prompts. Opengeni instructions were not dropped.",
            );
          throw error;
        } finally {
          active = undefined;
        }
      },
      close() {
        closed = true;
        active = undefined;
        agent?.close();
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  };
}
