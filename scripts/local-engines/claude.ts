import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  plus,
  Conflict,
  Interrupted,
  Refused,
  digest,
  parts,
  type Engine,
  type Factory,
  type Invoke,
  type Observe,
  type Usage,
  type Payload,
} from "./protocol.ts";

const profileEnv = (home: string, configDir: string) => ({
  PATH: process.env.PATH,
  HOME: home,
  LANG: "C.UTF-8",
  CLAUDE_CONFIG_DIR: configDir,
  DISABLE_TELEMETRY: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_ERROR_REPORTING: "1",
  // A tool may run, or wait for approval, for as long as the host lets it.
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0",
});
// The CLI adds a description of the machine it runs on, and has no switch for it.
const ABOUT_THE_SERVICE =
  'A message headed "# Environment" describes the service that runs you, not this chat\'s workspace. Ignore the working directory, platform, shell and OS version it gives.';
export function profileIdentity(value: unknown) {
  const profile = z
    .object({
      loggedIn: z.literal(true),
      authMethod: z.literal("claude.ai"),
      apiProvider: z.literal("firstParty"),
      subscriptionType: z.enum(["max", "pro"]),
      email: z.string().min(1),
      orgId: z.string().min(1),
    })
    .safeParse(value);
  if (!profile.success) throw new Conflict("Sign in with a dedicated Claude subscription profile.");
  return digest([profile.data.email.toLowerCase(), profile.data.orgId]);
}
export async function signedInClaude(
  root: string,
  model: string,
  configDir: string,
  executable = "claude",
): Promise<Factory> {
  const account = async () => {
    try {
      const { stdout } = await promisify(execFile)(executable, ["auth", "status", "--json"], {
        env: profileEnv(root, configDir),
        cwd: root,
      });
      return profileIdentity(JSON.parse(stdout));
    } catch {
      throw new Conflict("Sign in with a dedicated Claude subscription profile.");
    }
  };
  const expected = await account();
  const factory = claudeFactory(root, model, configDir, executable, async () => {
    if ((await account()) !== expected)
      throw new Conflict("Claude account changed. Restart with the intended profile.");
  });
  return Object.assign((...args: Parameters<Factory>) => factory(...args), {
    identity: digest([factory.identity, expected]),
  });
}

export function claudeMessage(input: Payload) {
  const content = parts(input).map((p) =>
    p.type === "text"
      ? p
      : { type: "image", source: { type: "base64", media_type: p.mimeType, data: p.data } },
  );
  return {
    type: "user",
    uuid: randomUUID(),
    message: { role: "user", content },
    parent_tool_use_id: null,
  };
}

/** An account Opengeni leased for this request, and how hard the model thinks. */
export type ClaudeAccount = { token: string; account: string; effort?: string | undefined };

// The CLI reports limits as events; Claude's API reports them as headers on the
// next response. Keep the latest per account and window.
const windows: Record<string, string> = {
  five_hour: "5h",
  seven_day: "7d",
  seven_day_opus: "7d-opus",
  seven_day_sonnet: "7d-sonnet",
  seven_day_overage_included: "7d_oi",
};
const rateLimit = z.object({
  status: z.enum(["allowed", "allowed_warning", "rejected"]),
  resetsAt: z.number().optional(),
  rateLimitType: z.string().optional(),
  utilization: z.number().optional(),
  overageStatus: z.string().optional(),
  overageResetsAt: z.number().optional(),
});
type RateLimit = z.infer<typeof rateLimit>;
const limits = new Map<string, Map<string, RateLimit>>();
/** The account's limits that count for this model: one family's week does not stop another. */
export function applicable(seen: Iterable<RateLimit>, model: string) {
  return [...seen].filter(({ rateLimitType }) => {
    const family = /^seven_day_(opus|sonnet)$/u.exec(rateLimitType ?? "")?.[1];
    return !family || model.includes(family);
  });
}
export function limitHeaders(seen: Iterable<RateLimit>, now = Date.now()): Record<string, string> {
  const p = "anthropic-ratelimit-unified-";
  const out: Record<string, string> = {};
  for (const info of seen) {
    const { rateLimitType: type, resetsAt, utilization, overageStatus, overageResetsAt } = info;
    if (!type || (resetsAt && resetsAt * 1000 <= now)) continue;
    // Claude Code usually says only "allowed". Passing that on would replace the
    // percentages the host already read for this account with nothing.
    if (info.status !== "rejected" && utilization === undefined) continue;
    // The latest event, or a refusal, speaks for the account.
    if (out[`${p}status`] !== "rejected" || info.status === "rejected") {
      out[`${p}status`] = info.status;
      out[`${p}representative-claim`] = type;
      if (resetsAt) out[`${p}reset`] = String(resetsAt);
    }
    const name = windows[type];
    if (name) {
      out[`${p}${name}-status`] = info.status;
      if (resetsAt) out[`${p}${name}-reset`] = String(resetsAt);
      if (utilization !== undefined) out[`${p}${name}-utilization`] = String(utilization);
    }
    if (overageStatus) out[`${p}overage-status`] = overageStatus;
    if (overageResetsAt) out[`${p}overage-reset`] = String(overageResetsAt);
  }
  return out;
}

const counters = z.object({
  input_tokens: z.number(),
  cache_read_input_tokens: z.number().default(0),
  cache_creation_input_tokens: z.number().default(0),
  output_tokens: z.number(),
  output_tokens_details: z.object({ thinking_tokens: z.number() }).nullish(),
  cache_creation: z
    .object({ ephemeral_5m_input_tokens: z.number(), ephemeral_1h_input_tokens: z.number() })
    .optional(),
});
function usageOf(u: z.infer<typeof counters>): Usage {
  return {
    input: u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens,
    read: u.cache_read_input_tokens,
    write: u.cache_creation_input_tokens,
    output: u.output_tokens,
    ...(u.output_tokens_details ? { reasoning: u.output_tokens_details.thinking_tokens } : {}),
    ...(u.cache_creation
      ? {
          fiveMinute: u.cache_creation.ephemeral_5m_input_tokens,
          oneHour: u.cache_creation.ephemeral_1h_input_tokens,
        }
      : {}),
  };
}
const lifecycle = z.object({
  type: z.literal("command_lifecycle"),
  command_uuid: z.string(),
  state: z.string(),
});
const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.literal(false),
  result: z.string(),
  usage: counters,
});
const mcpPath = fileURLToPath(new URL("./mcp.ts", import.meta.url));

async function bind(path: string, invoke: Invoke) {
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const call = z.object({ name: z.string(), arguments: z.unknown() }).parse(JSON.parse(body));
      res.end(JSON.stringify(parts(await invoke(call.name, call.arguments))));
    } catch {
      res.writeHead(409).end();
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(path, resolve));
  return server;
}

// How long an interrupted turn may take to settle before the process is given up.
const SETTLE_MS = 5_000;

type Turn = {
  invoke: Invoke;
  observe: Observe | undefined;
  // Every message written for this turn, by its id, with the CLI's last word on it.
  messages: Map<string, string>;
  started: boolean;
  interrupted: boolean;
  failed: boolean;
  refusal: Refused | undefined;
  text: string | undefined;
  usage: Usage;
  streamed: Usage;
  current: Usage | undefined;
  done: ReturnType<typeof Promise.withResolvers<{ text: string; usage: Usage }>>;
};

/** Claude Code on an account Opengeni leased. Its files live and go with the chat. */
export const leasedClaude = (root: string, model: string, account: ClaudeAccount) =>
  claudeFactory(root, model, "", "claude", undefined, account);

// One CLI process per active chat. It holds the conversation: later messages,
// interruptions and steering go to the same process, never to a copy. The CLI
// alone reads its signed-in profile. Never inherit API keys, provider
// endpoints, or worker credentials from the parent process.
export function claudeFactory(
  root: string,
  model: string,
  configDir: string,
  executable = "claude",
  verify?: () => Promise<void>,
  leased?: ClaudeAccount,
): Factory {
  const seen = () => limits.get(leased?.account ?? "") ?? new Map<string, RateLimit>();
  return Object.assign(
    (system: string, saved?: string, directory?: string) => {
      const cwd = directory ?? mkdtempSync(join(root, "c-"));
      const id = saved ?? randomUUID();
      const instructions = join(cwd, "system.txt");
      if (system) writeFileSync(instructions, `${system}\n\n${ABOUT_THE_SERVICE}`, { mode: 0o600 });
      let child: ChildProcess | undefined;
      let tools: Server | undefined;
      let turn: Turn | undefined;
      let closed = false;
      let lost = false;
      let completed = saved !== undefined;

      const write = (value: unknown) => child!.stdin!.write(JSON.stringify(value) + "\n");
      function say(input: Payload) {
        const message = claudeMessage(input);
        turn!.messages.set(message.uuid, "written");
        write(message);
      }
      function stop() {
        child?.kill();
        tools?.closeAllConnections();
        tools?.close();
      }
      // The process cannot be trusted to match the host any more.
      function lose() {
        lost = true;
        stop();
        turn?.done.reject(turn.refusal ?? new Error("Claude Code did not complete"));
        turn = undefined;
      }
      function settle() {
        const ended = turn;
        if (!ended) return;
        const states = [...ended.messages.values()];
        // A message added late can run as its own native turn. Wait for all.
        if (!states.every((s) => s === "completed" || s === "cancelled")) return;
        turn = undefined;
        if (ended.interrupted) {
          completed ||= ended.started;
          ended.done.reject(new Interrupted(ended.started));
        } else if (ended.failed || ended.text === undefined) {
          turn = ended;
          lose();
        } else {
          completed = true;
          ended.done.resolve({ text: ended.text, usage: ended.usage });
        }
      }
      function receive(line: string) {
        const raw = JSON.parse(line);
        const active = turn;
        if (!active) return;
        if (raw.type === "stream_event" && !raw.parent_tool_use_id) {
          const e = raw.event;
          if (e.type === "content_block_delta" && e.delta?.type === "text_delta")
            active.observe?.({ text: e.delta.text });
          if (e.type === "message_start") {
            active.current = usageOf(counters.parse(e.message.usage));
            active.observe?.({ usage: plus(active.streamed, active.current) });
          }
          if (
            e.type === "message_delta" &&
            active.current &&
            typeof e.usage?.output_tokens === "number"
          ) {
            active.current.output = e.usage.output_tokens;
            if (typeof e.usage.output_tokens_details?.thinking_tokens === "number")
              active.current.reasoning = e.usage.output_tokens_details.thinking_tokens;
          }
          if (e.type === "message_stop" && active.current) {
            active.streamed = plus(active.streamed, active.current);
            active.observe?.({ usage: { ...active.streamed }, call: active.current });
            active.current = undefined;
          }
          return;
        }
        if (raw.type === "rate_limit_event" && leased) {
          const info = rateLimit.safeParse(raw.rate_limit_info);
          if (!info.success) return;
          const known = seen();
          // Set again, so the newest event comes last.
          known.delete(info.data.rateLimitType ?? "");
          known.set(info.data.rateLimitType ?? "", info.data);
          limits.set(leased.account, known);
          return;
        }
        if (raw.type === "assistant" && raw.error) {
          const rejected = applicable(seen().values(), model).findLast(
            (i) => i.status === "rejected" && (!i.resetsAt || i.resetsAt * 1000 > Date.now()),
          );
          const until = rejected?.resetsAt && rejected.resetsAt * 1000;
          if (["authentication_failed", "oauth_org_not_allowed"].includes(raw.error))
            active.refusal = new Refused("sign_in");
          else if (raw.error === "rate_limit" || raw.error === "billing_error")
            active.refusal = new Refused(rejected ? "limit" : "busy", until || undefined);
          else if (raw.error === "model_not_found") active.refusal = new Refused("model");
          else if (raw.error === "overloaded") active.refusal = new Refused("overloaded");
          return;
        }
        const state = lifecycle.safeParse(raw);
        if (state.success) {
          const { command_uuid, state: value } = state.data;
          if (!active.messages.has(command_uuid)) return;
          if (value === "started") active.started = true;
          active.messages.set(command_uuid, value);
          settle();
          return;
        }
        if (raw.type !== "result") return;
        const result = resultSchema.safeParse(raw);
        if (!result.success) {
          active.failed = true;
          return;
        }
        // total_cost_usd covers the whole process. Price each request once in
        // the host from its token and cache lifetime fields.
        active.text = active.text ? `${active.text}\n${result.data.result}` : result.data.result;
        active.usage = plus(active.usage, usageOf(result.data.usage));
      }
      async function start() {
        await verify?.();
        // A Unix socket path is limited to about 100 bytes; the chat folder is longer.
        const socket = join(root, randomUUID().slice(0, 8) + ".sock");
        tools = await bind(socket, (name, args) => {
          if (!turn) throw new Conflict();
          return turn.invoke(name, args);
        });
        if (closed) {
          stop();
          throw new Error("Chat closed");
        }
        const config = {
          mcpServers: {
            opengeni: {
              type: "stdio",
              command: process.execPath,
              args: ["--experimental-strip-types", mcpPath, socket],
            },
          },
        };
        child = spawn(
          executable,
          [
            "-p",
            "--model",
            model,
            "--verbose",
            "--include-partial-messages",
            "--replay-user-messages",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--tools",
            "",
            "--strict-mcp-config",
            "--mcp-config",
            JSON.stringify(config),
            "--allowedTools",
            "mcp__opengeni__discover",
            "mcp__opengeni__invoke",
            "--setting-sources",
            "",
            "--disable-slash-commands",
            "--permission-mode",
            "dontAsk",
            ...(leased?.effort ? ["--effort", leased.effort] : []),
            ...(system ? ["--system-prompt-file", instructions] : []),
            ...(saved ? ["--resume", id] : ["--session-id", id]),
          ],
          {
            cwd,
            env: {
              ...profileEnv(cwd, leased ? join(cwd, "profile") : configDir),
              // Anthropic's documented sign-in for running Claude Code unattended.
              ...(leased ? { CLAUDE_CODE_OAUTH_TOKEN: leased.token } : {}),
            },
            stdio: ["pipe", "pipe", "ignore"],
          },
        );
        child.once("error", lose);
        child.once("close", lose);
        child.stdin!.on("error", lose);
        createInterface({ input: child.stdout! }).on("line", (line) => {
          try {
            receive(line);
          } catch {
            lose();
          }
        });
      }
      return {
        checkpoint: () => (completed && !turn && !lost ? id : undefined),
        async send(prompt, invoke, signal, observe) {
          if (turn || closed || lost) throw new Conflict();
          signal.throwIfAborted();
          const zero = { input: 0, output: 0, read: 0, write: 0 };
          const active: Turn = (turn = {
            invoke,
            observe,
            messages: new Map(),
            started: false,
            interrupted: false,
            failed: false,
            refusal: undefined,
            text: undefined,
            usage: { ...zero },
            streamed: { ...zero },
            current: undefined,
            done: Promise.withResolvers(),
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const interrupt = () => {
            active.interrupted = true;
            timer = setTimeout(lose, SETTLE_MS);
            write({
              type: "control_request",
              request_id: randomUUID(),
              request: { subtype: "interrupt", cancel_queued: true },
            });
          };
          try {
            if (!child) await start();
            if (signal.aborted) {
              turn = undefined;
              throw new Interrupted(false);
            }
            say(prompt);
            signal.addEventListener("abort", interrupt, { once: true });
            return await active.done.promise;
          } catch (error) {
            if (turn === active) turn = undefined;
            if (!(error instanceof Interrupted)) lost = true;
            throw error;
          } finally {
            clearTimeout(timer);
            signal.removeEventListener("abort", interrupt);
          }
        },
        steerable: true,
        add(prompt) {
          if (!turn || turn.interrupted) throw new Conflict();
          say(prompt);
        },
        alive: () => !lost,
        close() {
          closed = true;
          lose();
          if (!directory) rmSync(cwd, { recursive: true, force: true });
        },
      } satisfies Engine;
    },
    {
      identity: digest(["claude", leased?.account ?? configDir, model]),
      ...(leased ? { run: digest([leased.token, leased.effort ?? null]) } : {}),
      limits: () => limitHeaders(applicable(seen().values(), model)),
    },
  );
}
