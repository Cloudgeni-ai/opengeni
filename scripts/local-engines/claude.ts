import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  plus,
  Conflict,
  digest,
  parts,
  type Engine,
  type Factory,
  type Invoke,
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
});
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
  const factory = claudeFactory(root, model, configDir, executable);
  return Object.assign(
    (...args: Parameters<Factory>) => {
      const engine = factory(...args);
      return {
        ...engine,
        async send(...params: Parameters<Engine["send"]>) {
          if ((await account()) !== expected)
            throw new Conflict("Claude account changed. Restart with the intended profile.");
          return engine.send(...params);
        },
      };
    },
    { identity: digest([factory.identity, expected]), forksOnSend: true },
  );
}

export function claudeMessage(input: Payload) {
  const content = parts(input).map((p) =>
    p.type === "text"
      ? p
      : { type: "image", source: { type: "base64", media_type: p.mimeType, data: p.data } },
  );
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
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

// The CLI alone reads its signed-in profile. Never inherit API keys, provider
// endpoints, or worker credentials from the parent process.
export function claudeFactory(
  root: string,
  model: string,
  configDir: string,
  executable = "claude",
): Factory {
  return Object.assign(
    (system: string, saved?: string, directory?: string) => {
      const cwd = directory ?? mkdtempSync(join(root, "c-"));
      let committed = saved;
      const instructions = join(cwd, "system.txt");
      if (system) writeFileSync(instructions, system, { mode: 0o600 });
      return {
        checkpoint: () => committed,
        async send(prompt, invoke, signal, observe) {
          // Keep the last completed conversation immutable. A preempted CLI
          // process may already have written an uncommitted user or tool turn.
          const id = randomUUID();
          const socket = join(root, randomUUID() + ".sock");
          const server = await bind(socket, invoke);
          try {
            signal.throwIfAborted();
            const config = {
              mcpServers: {
                opengeni: {
                  type: "stdio",
                  command: process.execPath,
                  args: ["--experimental-strip-types", mcpPath, socket],
                },
              },
            };
            const child = spawn(
              executable,
              [
                "-p",
                "--model",
                model,
                "--verbose",
                "--include-partial-messages",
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
                ...(system ? ["--system-prompt-file", instructions] : []),
                ...(committed ? ["--resume", committed, "--fork-session"] : []),
                "--session-id",
                id,
              ],
              {
                cwd,
                signal,
                env: profileEnv(cwd, configDir),
                stdio: ["pipe", "pipe", "ignore"],
              },
            );
            const exit = new Promise<boolean>((resolve) => {
              child.once("error", () => resolve(false));
              child.once("close", (code) => resolve(code === 0));
            });
            child.stdin.on("error", () => child.kill());
            child.stdin.end(JSON.stringify(claudeMessage(prompt)) + "\n");
            let answer: { text: string; usage: Usage } | undefined;
            let accumulated: Usage = { input: 0, output: 0, read: 0, write: 0 };
            let current: Usage | undefined;
            try {
              for await (const line of createInterface({ input: child.stdout })) {
                const raw = JSON.parse(line);
                if (raw.type === "stream_event" && !raw.parent_tool_use_id) {
                  const e = raw.event;
                  if (e.type === "content_block_delta" && e.delta?.type === "text_delta")
                    observe?.({ text: e.delta.text });
                  if (e.type === "message_start") {
                    current = usageOf(counters.parse(e.message.usage));
                    observe?.({ usage: plus(accumulated, current) });
                  }
                  if (
                    e.type === "message_delta" &&
                    current &&
                    typeof e.usage?.output_tokens === "number"
                  ) {
                    current.output = e.usage.output_tokens;
                    if (typeof e.usage.output_tokens_details?.thinking_tokens === "number")
                      current.reasoning = e.usage.output_tokens_details.thinking_tokens;
                  }
                  if (e.type === "message_stop" && current) {
                    accumulated = plus(accumulated, current);
                    observe?.({ usage: { ...accumulated }, call: current });
                    current = undefined;
                  }
                  continue;
                }
                const event = resultSchema.safeParse(raw);
                if (!event.success) continue;
                const { usage, result } = event.data;
                answer = {
                  text: result,
                  // total_cost_usd includes earlier sends after --resume. Price
                  // this request once in the host from its token and TTL fields.
                  usage: usageOf(usage),
                };
              }
            } catch {
              child.kill();
            }
            if (!(await exit) || !answer) throw new Error("Claude Code did not complete");
            committed = id;
            return answer;
          } finally {
            server.closeAllConnections();
            server.close();
          }
        },
        close() {
          if (!directory) rmSync(cwd, { recursive: true, force: true });
        },
      } satisfies Engine;
    },
    { identity: digest(["claude", configDir, model]), forksOnSend: true },
  );
}
