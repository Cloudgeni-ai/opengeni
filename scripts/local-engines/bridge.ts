import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import {
  Conflict,
  Session,
  digest,
  requestSchema,
  type Factory,
  type Reply,
  type Request,
} from "./protocol.ts";

function respond(res: ServerResponse, request: Request, { message, usage }: Reply) {
  const common = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
  };
  const tokens = usage
    ? {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        prompt_tokens_details: { cached_tokens: usage.read },
        cache_read_input_tokens: usage.read,
        cache_creation_input_tokens: usage.write,
      }
    : undefined;
  const calls = message.tool_calls;
  const body = calls.length ? { tool_calls: calls } : { content: message.content };
  const finish_reason = calls.length ? "tool_calls" : "stop";
  if (!request.stream) {
    res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(
        JSON.stringify({
          ...common,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", ...body }, finish_reason }],
          usage: tokens,
        }),
      );
    return;
  }
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  const send = (choices: unknown[], counts?: unknown) =>
    res.write(
      `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices, usage: counts })}\n\n`,
    );
  const delta = calls.length ? { tool_calls: calls.map((c, index) => ({ ...c, index })) } : body;
  send([{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }]);
  send([{ index: 0, delta: {}, finish_reason }]);
  if (tokens) send([], tokens);
  res.end("data: [DONE]\n\n");
}

type Slot = { session: Session; scope: string; seen: Set<string> };
export function bridge(key: string, models: Map<string, Factory>) {
  if (!/^[\da-f]{64}$/u.test(key) || !models.size)
    throw new Error("Set a random 32-byte hex key and at least one model");
  const auth = Buffer.from(`Bearer ${key}`);
  const sessions = new Map<string, Slot>();
  const server = createServer(async (req, res) => {
    if (req.url !== "/v1/chat/completions" || req.method !== "POST")
      return res.writeHead(404).end();
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth))
      return res.writeHead(401).end();
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    let owned: Slot | undefined;
    let id: string | undefined;
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const request = requestSchema.parse(JSON.parse(raw));
      const factory = models.get(request.model);
      if (!factory) throw new Conflict();
      const tools = request.tool_choice === "none" ? [] : request.tools;
      const messages = request.messages.slice();
      const instructions = [];
      while (messages[0]?.role === "system" || messages[0]?.role === "developer")
        instructions.push(messages.shift()!.content);
      const system = instructions.join("\n\n");
      // Lazy search appends the newly disclosed schemas *after* its receipt.
      // Keep those messages in the prefix and deliver them with that receipt.
      const lastIndex = messages.findLastIndex(
        (m) => m.role !== "system" && m.role !== "developer",
      );
      const last = messages[lastIndex];
      if (!last || !["tool", "user"].includes(last.role)) throw new Conflict();
      // A tool result must immediately follow its call, including on a cold
      // rebuild. Never turn a detached result into a fresh command.
      if (
        last.role === "tool" &&
        !messages[lastIndex - 1]?.tool_calls.some((call) => call.id === last.tool_call_id)
      )
        throw new Conflict();
      if (tools.length && !request.prompt_cache_key) throw new Conflict();
      // No-tools requests (titles, summaries) must not resume a user chat.
      id = tools.length ? request.prompt_cache_key : undefined;
      const scope = digest([request.model, system, tools]);
      const fingerprint = digest(messages);
      let slot = id ? sessions.get(id) : undefined;
      const seen = slot?.seen ?? new Set<string>();
      if (slot) {
        if (slot.session.running || seen.has(fingerprint)) throw new Conflict();
        if (slot.session.waiting && last.role === "tool" && !slot.session.follows(messages))
          throw new Conflict();
        if (
          slot.session.interrupted ||
          slot.scope !== scope ||
          !slot.session.follows(messages) ||
          (slot.session.waiting && last.role !== "tool")
        ) {
          slot.session.close();
          sessions.delete(id!);
          slot = undefined;
        }
      }
      controller.signal.throwIfAborted();
      owned = slot ?? { session: new Session(factory, system), scope, seen };
      if (id) sessions.set(id, owned);
      const reply = await owned.session.step(messages, tools, controller.signal);
      seen.add(fingerprint);
      respond(res, request, reply);
    } catch (error) {
      if (owned) {
        owned.session.close();
        if (id) sessions.delete(id);
      }
      // Never send prompts, command lines, SDK errors, or secrets to logs.
      const conflict = error instanceof Conflict;
      const message = conflict
        ? error.message ||
          "Local engine failed or history conflicts. Check sign-in and the chat before retrying."
        : "Unsupported local engine request.";
      res
        .writeHead(conflict ? 422 : 400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { message } }));
    } finally {
      if (!id) owned?.session.close();
    }
  });
  return {
    async listen(port: number) {
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(port, "127.0.0.1", resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback listener");
      return `http://127.0.0.1:${address.port}/v1`;
    },
    close() {
      for (const slot of sessions.values()) slot.session.close();
      sessions.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
