import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Factory, Invoke, Usage } from "./protocol.ts";

const resultSchema = z.object({
  type: z.literal("result"),
  subtype: z.literal("success"),
  is_error: z.literal(false),
  result: z.string(),
  usage: z.object({
    input_tokens: z.number(),
    cache_read_input_tokens: z.number().default(0),
    cache_creation_input_tokens: z.number().default(0),
    output_tokens: z.number(),
  }),
});
const mcpPath = fileURLToPath(new URL("./mcp.ts", import.meta.url));

async function bind(path: string, invoke: Invoke) {
  const server = createServer(async (req, res) => {
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const call = z.object({ name: z.string(), arguments: z.unknown() }).parse(JSON.parse(body));
      res.end(await invoke(call.name, call.arguments));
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
  return (system) => {
    const cwd = mkdtempSync(join(root, "c-"));
    const id = randomUUID();
    const instructions = join(cwd, "system.txt");
    if (system) writeFileSync(instructions, system, { mode: 0o600 });
    let resume = false;
    return {
      async send(prompt, invoke, signal) {
        const socket = join(cwd, "host.sock");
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
              resume ? "--resume" : "--session-id",
              id,
            ],
            {
              cwd,
              signal,
              env: {
                PATH: process.env.PATH,
                HOME: cwd,
                LANG: "C.UTF-8",
                CLAUDE_CONFIG_DIR: configDir,
                DISABLE_TELEMETRY: "1",
                DISABLE_AUTOUPDATER: "1",
                DISABLE_ERROR_REPORTING: "1",
              },
              stdio: ["pipe", "pipe", "ignore"],
            },
          );
          const exit = new Promise<boolean>((resolve) => {
            child.once("error", () => resolve(false));
            child.once("close", (code) => resolve(code === 0));
          });
          child.stdin.on("error", () => child.kill());
          child.stdin.end(prompt);
          let answer: { text: string; usage: Usage } | undefined;
          try {
            for await (const line of createInterface({ input: child.stdout })) {
              const event = resultSchema.safeParse(JSON.parse(line));
              if (!event.success) continue;
              const { usage, result } = event.data;
              const read = usage.cache_read_input_tokens,
                write = usage.cache_creation_input_tokens;
              answer = {
                text: result,
                usage: {
                  input: usage.input_tokens + read + write,
                  read,
                  write,
                  output: usage.output_tokens,
                },
              };
            }
          } catch {
            child.kill();
          }
          if (!(await exit) || !answer) throw new Error("Claude Code did not complete");
          resume = true;
          return answer;
        } finally {
          server.closeAllConnections();
          server.close();
        }
      },
      close() {
        rmSync(cwd, { recursive: true, force: true });
      },
    };
  };
}
