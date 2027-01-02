import type {
  SDKAgent,
  AgentOptions,
  ModelListItem,
  Run,
  SDKUserMessage,
  TokenUsage,
  SendOptions,
} from "@cursor/sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  plus,
  Conflict,
  Interrupted,
  Refused,
  interfaceTools,
  type Factory,
  type Invoke,
  type Payload,
  type Usage,
  digest,
} from "./protocol.ts";
import { LIST_TIMEOUT_MS, within } from "./cursor-login.ts";
import { cursorStore } from "./cursor-store.ts";

export function cursorMessage(prompt: Payload): string | SDKUserMessage {
  if (typeof prompt === "string") return prompt;
  const images: NonNullable<SDKUserMessage["images"]> = [];
  const text = prompt
    .map((p) =>
      p.type === "text" ? p.text : `[Image ${images.push({ data: p.data, mimeType: p.mimeType })}]`,
    )
    .join("\n");
  return { text, images };
}

type Handle = {
  close: SDKAgent["close"];
  send: (
    text: string | SDKUserMessage,
    options: SendOptions & { signal: AbortSignal },
  ) => Promise<Pick<Run, "wait" | "cancel">>;
  agentId?: string;
  getUsage?: SDKAgent["getUsage"];
};
function usageOf(
  u: Omit<TokenUsage, "totalTokens" | "reasoningTokens"> & { reasoningTokens?: number | undefined },
): Usage {
  return {
    input: u.inputTokens,
    read: u.cacheReadTokens,
    write: u.cacheWriteTokens,
    output: u.outputTokens,
    ...(u.reasoningTokens === undefined ? {} : { reasoning: u.reasoningTokens }),
  };
}
/** Cursor's own typed refusals. Anything else says nothing about the account. */
export function cursorRefusal(error: unknown, now = Date.now()): Refused | undefined {
  for (let e = error, depth = 0; e instanceof Error && depth < 6; e = e.cause, depth++) {
    const { name, code, protoErrorCode, status, retryAfterMs, rateLimit } = e as Error & {
      code?: unknown;
      protoErrorCode?: unknown;
      status?: number;
      retryAfterMs?: number;
      rateLimit?: { reset?: number };
    };
    const codes = `${String(code)} ${String(protoErrorCode)}`.toUpperCase();
    if (
      name === "AuthenticationError" ||
      status === 401 ||
      /\b(?:AUTH_TOKEN_(?:EXPIRED|NOT_FOUND)|NOT_LOGGED_IN|UNAUTHENTICATED)\b/u.test(codes)
    )
      return new Refused("sign_in");
    const spent = /USAGE_LIMIT/u.test(codes);
    if (spent || name === "RateLimitError" || status === 429 || /RATE_LIMIT/u.test(codes)) {
      const reset = rateLimit?.reset === undefined ? undefined : rateLimit.reset * 1000;
      const until = retryAfterMs === undefined ? reset : now + retryAfterMs;
      return new Refused(
        spent ? "limit" : "busy",
        until !== undefined && until > now ? until : undefined,
      );
    }
  }
  return undefined;
}
type Create = (options: AgentOptions, resume?: string, effort?: string) => Promise<Handle>;
type InstructionMode = "system" | "project";
// How long a cancelled run may take to settle before the agent is given up.
const SETTLE_MS = 5_000;
const LIST_MS = 60 * 60_000;
const lists = new Map<string, { at: number; models: Promise<ModelListItem[]> }>();
/** The account's models with the settings each takes. */
async function listed(apiKey: string): Promise<ModelListItem[]> {
  const id = digest([apiKey]);
  for (const [key, { at }] of lists) if (Date.now() - at > LIST_MS) lists.delete(key);
  const known = lists.get(id);
  if (known) return await known.models;
  const { Cursor } = await import("@cursor/sdk");
  const models = within(LIST_TIMEOUT_MS, Cursor.models.list({ apiKey }));
  lists.set(id, { at: Date.now(), models });
  models.catch(() => lists.delete(id));
  return await models;
}
const start: Create = async (options, resume, effort) => {
  const { Agent } = await import("@cursor/sdk");
  const { id } = options.model!;
  let models = await listed(options.apiKey!);
  if (!models.some((model) => model.id === id)) {
    // The account may have got the model after its list was read.
    lists.delete(digest([options.apiKey!]));
    models = await listed(options.apiKey!);
  }
  const model = cursorModel(id, models, effort);
  const chosen = { ...options, model };
  return resume ? Agent.resume(resume, chosen) : Agent.create(chosen);
};
async function open(
  create: Create,
  cwd: string,
  model: string,
  apiKey: string,
  system: string,
  invoke: Invoke,
  mode: InstructionMode,
  resume?: string,
  effort?: string,
) {
  const sdk = await import("@cursor/sdk");
  // Opt-in project instructions keep the vendor system prompt. Never silently
  // switch modes on an account error or read a caller's checkout settings.
  const fs = sdk.tempFs(
    mode === "project" && system
      ? { "/.cursor/rules/host.mdc": `---\nalwaysApply: true\n---\n${system}` }
      : {},
  );
  return create(
    {
      apiKey,
      model: { id: model },
      tools: ["mcp"],
      ...(mode === "system" && system ? { systemPrompt: system } : {}),
      local: {
        cwd,
        fs,
        store: cursorStore(join(cwd, "history"), sdk),
        settingSources: mode === "project" ? ["project"] : [],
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
              execute: async (args: unknown) => {
                const result = await invoke(t.name, args);
                return typeof result === "string" ? result : { content: result };
              },
            },
          ]),
        ),
      },
    },
    resume,
    effort,
  );
}

const tokens = (size: string) => {
  const [, count, unit] = /^(\d+)([km])$/u.exec(size) ?? [];
  return count ? Number(count) * (unit === "m" ? 1_000_000 : 1_000) : Infinity;
};
/** Cursor's own default can be a fast variant at several times the price, or a
 * long context that costs more. Opengeni asks for the standard speed and the
 * smallest context, so the variant and its list price are known. Claude costs the
 * same per token in any context, so it gets the largest: Cursor's software would
 * otherwise summarize a chat before Opengeni does.
 * https://cursor.com/docs/models-and-pricing */
export function cursorModel(id: string, models: ModelListItem[], effort?: string) {
  const model = models.find((candidate) => candidate.id === id);
  // Without its settings, Cursor would pick the variant.
  if (!model) throw new Error("This Cursor account doesn't list the model");
  const usual = model.variants?.find((variant) => variant.isDefault)?.params ?? [];
  const params = (model.parameters ?? []).flatMap(({ id: name, values }) => {
    const offered = values.map(({ value }) => value);
    const normal = usual.find((param) => param.id === name)?.value;
    const value =
      name === "fast"
        ? "false"
        : name === "context"
          ? offered
              .toSorted((left, right) => tokens(left) - tokens(right))
              .at(id.startsWith("claude-") ? -1 : 0)
          : /^(?:reasoning|effort|reasoning_effort)$/u.test(name) &&
              effort &&
              offered.includes(effort)
            ? effort
            : normal;
    // A setting left out is Cursor's to choose, and so is its price.
    if (value === undefined) throw new Error("This Cursor model has a setting without a value");
    return [{ id: name, value }];
  });
  if (params.length) return { id, params };
  // Composer 2 has a fast variant also when the list leaves its settings out.
  if (/^composer-2(?:\.5)?$/u.test(id)) return { id, params: [{ id: "fast", value: "false" }] };
  if (!id.startsWith("composer-")) throw new Error("This Cursor model was listed without settings");
  return { id };
}

/** Project rules rank below the message itself. A one-off request, such as a
 * chat title, would be answered instead of titled, so its rules go in front. */
function withInstructions(system: string, prompt: Payload): Payload {
  const text = `${system}\n\nApply the instructions above to the text below.\n\n`;
  return typeof prompt === "string" ? text + prompt : [{ type: "text", text }, ...prompt];
}

export function cursorFactory(
  root: string,
  model: string,
  apiKey: string,
  create = start,
  mode: InstructionMode = "system",
  effort?: string,
): Factory {
  if (!apiKey.trim()) throw new Error("A specific Cursor account is required");
  return Object.assign(
    (system: string, saved?: string, directory?: string) => {
      const cwd = directory ?? mkdtempSync(join(root, "s-"));
      let agent: Handle | undefined;
      let active: Invoke | undefined;
      let closed = false;
      let completed = 0;
      const settled = new Set<string>();
      const inline = mode === "project" && !directory && system !== "";
      return {
        steerable: true,
        checkpoint: () => agent?.agentId,
        async send(prompt, invoke, signal, observe) {
          active = invoke;
          try {
            agent ??= await open(
              create,
              cwd,
              model,
              apiKey,
              inline ? "" : system,
              (name, args) => {
                if (!active) throw new Error("No active turn");
                return active(name, args);
              },
              mode,
              saved,
              effort,
            );
            if (closed) {
              agent.close();
              throw new Error("Chat closed");
            }
            signal.throwIfAborted();
            const calls = new Set<string>();
            let sum: Usage = { input: 0, output: 0, read: 0, write: 0 };
            const run = await agent.send(
              cursorMessage(inline ? withInstructions(system, prompt) : prompt),
              {
                signal,
                onDelta: ({ update }) => {
                  if (update.type === "text-delta") observe?.({ text: update.text });
                  if (update.type !== "model-call-completed" || calls.has(update.modelCallId))
                    return;
                  calls.add(update.modelCallId);
                  const call = usageOf(update.usage);
                  sum = plus(sum, call);
                  observe?.({ usage: { ...sum }, call });
                },
              },
            );
            const stuck = Promise.withResolvers<never>();
            stuck.promise.catch(() => {});
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cancel = () => {
              timer = setTimeout(() => stuck.reject(new Error("Cursor did not stop")), SETTLE_MS);
              void run.cancel().catch(() => {});
            };
            signal.addEventListener("abort", cancel, { once: true });
            try {
              if (signal.aborted) cancel();
              const result = await Promise.race([
                run.wait().catch((error: unknown) => {
                  if (signal.aborted) return undefined;
                  throw error;
                }),
                stuck.promise,
              ]);
              // Cursor usually forgets the message a cancelled run was
              // answering, so the host always sends it again.
              if (signal.aborted || !result) throw new Interrupted(false);
              if (result.usage) observe?.({ usage: usageOf(result.usage) });
              if (result.status !== "finished" || result.result === undefined)
                throw Object.assign(new Error(result.error?.message ?? "Cursor did not complete"), {
                  code: result.error?.code,
                });
              const u = result.usage;
              // Local billing arrives asynchronously and uses different IDs. Do
              // not assign a prior turn's or a whole conversation's cost here.
              completed++;
              const receipt =
                !saved && u ? await agent.getUsage?.().catch(() => undefined) : undefined;
              const pending = receipt?.runs.filter((r) => !settled.has(r.runId));
              const row =
                receipt?.runs.length === completed && pending?.length === 1
                  ? pending[0]
                  : undefined;
              const matched =
                row &&
                u &&
                row.usage.inputTokens === u.inputTokens &&
                row.usage.outputTokens === u.outputTokens &&
                row.usage.cacheReadTokens === u.cacheReadTokens &&
                row.usage.cacheWriteTokens === u.cacheWriteTokens;
              if (matched) settled.add(row.runId);
              const cost = matched ? row.cost : undefined;
              return {
                text: result.result,
                usage: u
                  ? {
                      ...usageOf(u),
                      ...(cost
                        ? {
                            rawCostUsd: cost.rawCostCents / 100,
                            chargedUsd: cost.chargedCents / 100,
                          }
                        : {}),
                    }
                  : undefined,
              };
            } finally {
              clearTimeout(timer);
              signal.removeEventListener("abort", cancel);
            }
          } catch (error) {
            if (
              error instanceof Error &&
              /custom system prompt is not enabled/i.test(error.message)
            )
              throw new Conflict(
                "This Cursor account cannot use custom system prompts. Opengeni instructions were not dropped.",
              );
            throw cursorRefusal(error) ?? error;
          } finally {
            active = undefined;
          }
        },
        close() {
          closed = true;
          active = undefined;
          agent?.close();
          if (!directory) rmSync(cwd, { recursive: true, force: true });
        },
      } satisfies import("./protocol.ts").Engine;
    },
    // Another thinking level continues the same conversation in a new agent.
    // The number is the format of the chat's files. A chat in an older one is
    // rebuilt from the host's history.
    { identity: digest(["cursor", 2, apiKey, model, mode]), run: effort ?? "" },
  );
}
