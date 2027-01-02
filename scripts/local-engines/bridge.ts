import { randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as setTimeoutAsync } from "node:timers/promises";
import { z } from "zod";
import { toolImageEnvelope } from "../../packages/runtime/src/chat-tool-images.ts";
import {
  Conflict,
  Failed,
  Refused,
  TooLong,
  ModelRequests,
  Session,
  callOf,
  digest,
  pairedImageEnvelope,
  hostMessages,
  requestSchema,
  type Factory,
  type Reply,
  type Request,
  type Observe,
  type Usage,
  type Message,
} from "./protocol.ts";
import { messagesRequest, messagesResponse } from "./messages.ts";
import type { ClaudeAccount } from "./claude.ts";
import { cursorLogins, cursorModels, OFFERED_CURSOR_MODEL } from "./cursor-login.ts";

function counts(usage: Usage | undefined) {
  return usage
    ? {
        prompt_tokens: usage.input,
        completion_tokens: usage.output,
        total_tokens: usage.input + usage.output,
        prompt_tokens_details: {
          cached_tokens: usage.read,
          cache_write_tokens: usage.write,
          cache_write_tokens_5m: usage.fiveMinute,
          cache_write_tokens_1h: usage.oneHour,
        },
        completion_tokens_details:
          usage.reasoning === undefined ? undefined : { reasoning_tokens: usage.reasoning },
        raw_cost_usd: usage.rawCostUsd,
        charged_usd: usage.chargedUsd,
        cache_read_input_tokens: usage.read,
        cache_creation_input_tokens: usage.write,
      }
    : undefined;
}
function response(res: ServerResponse, request: Request, directory?: string) {
  const common = {
    id: `chatcmpl-${randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: request.model,
  };
  const started = performance.now();
  let latest: Usage | undefined;
  let finished = false;
  // A provider call and a host reply are different units. Diagnostic records
  // are never added to host accounting. Never persist content or credentials here.
  function trace(kind: "call" | "reply" | "interrupted", usage: Usage | undefined) {
    if (!directory) return;
    const event = {
      ...common,
      kind,
      elapsedMs: Math.round(performance.now() - started),
      usage: usage ?? null,
    };
    try {
      appendFileSync(join(directory, "usage.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    } catch {
      console.error("Local engine diagnostic write failed.");
    }
  }
  res.once("close", () => {
    if (!finished) trace("interrupted", latest);
  });
  let sent = "";
  const requests = new ModelRequests();
  const total = (usage: Usage | undefined) => {
    const each = requests.of(usage);
    return usage && { ...counts(usage), ...(each ? { engine_requests: each.map(counts) } : {}) };
  };
  const send = (choices: unknown[], usage?: Usage) => {
    if (res.destroyed || res.writableEnded) return;
    if (!res.headersSent)
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
    res.write(
      `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices, usage: total(usage) })}\n\n`,
    );
  };
  const observe: Observe = (event) => {
    if ("usage" in event) {
      latest = event.usage;
      requests.observe(event);
      if (event.call) trace("call", event.call);
    }
    if (!request.stream) return;
    if ("usage" in event) {
      send([], event.usage);
      return;
    }
    if (!event.text) return;
    send([
      {
        index: 0,
        delta: { ...(!sent ? { role: "assistant" } : {}), content: event.text },
        finish_reason: null,
      },
    ]);
    sent += event.text;
  };
  function finish({ message, usage }: Reply) {
    const calls = message.tool_calls;
    const body = calls.length
      ? { tool_calls: calls, ...(message.content ? { content: message.content } : {}) }
      : { content: message.content };
    const finish_reason = calls.length ? "tool_calls" : "stop";
    if (
      request.stream &&
      (typeof message.content !== "string" || !message.content.startsWith(sent))
    )
      throw new Conflict();
    trace("reply", usage);
    finished = true;
    if (!request.stream) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(
        JSON.stringify({
          ...common,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", ...body }, finish_reason }],
          usage: total(usage),
        }),
      );
      return;
    }
    observe({ text: String(message.content).slice(sent.length) });
    if (calls.length)
      send([
        {
          index: 0,
          delta: {
            ...(!sent ? { role: "assistant" } : {}),
            tool_calls: calls.map((c, index) => ({ ...c, index })),
          },
          finish_reason: null,
        },
      ]);
    send([{ index: 0, delta: {}, finish_reason }]);
    if (usage) send([], usage);
    res.end("data: [DONE]\n\n");
  }
  return { observe, finish };
}

const savedSchema = z.object({
  native: z.string().min(1),
  length: z.number().int().positive(),
  prefix: z.string().regex(/^[a-f0-9]{64}$/u),
});
function restore(path: string, messages: Message[]) {
  try {
    const s = savedSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    if (s.length <= messages.length && digest(messages.slice(0, s.length)) === s.prefix) return s;
  } catch {
    /* Native state is optional: the host transcript always wins. */
  }
  return undefined;
}
type Slot = {
  session: Session;
  scope: string;
  run: string | undefined;
  seen: Set<string>;
  directory?: string | undefined;
  idle?: ReturnType<typeof setTimeout>;
};
// An idle chat gives its process back. The engine resumes the same saved
// conversation on the next message, so this costs start-up time only. Short,
// because many one-answer chats a minute would otherwise fill the memory.
const IDLE_MS = 10_000;
// A chat waiting for a tool or an approval keeps its process longer. After this
// the host's history rebuilds it when the result comes.
const WAITING_MS = 60 * 60_000;
// An unused chat's files go after an hour; the host's history then rebuilds it.
// An answer leaves about half a megabyte, so thousands of short chats an hour
// would otherwise fill the volume and take every chat down with it.
const KEEP_MS = 60 * 60_000;
// Looking through the kept files blocks the process, so closing chats share it.
const PRUNE_MS = 60_000;
export function prune(root: string, open: ReadonlySet<string>, now = Date.now()) {
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    // A socket belongs to a running process, which removes it itself.
    if (name.endsWith(".sock") || open.has(path)) continue;
    // Runs on a timer: an error here would end the process and every open chat.
    try {
      if (now - statSync(path).mtimeMs < KEEP_MS) continue;
      rmSync(path, { recursive: true, force: true });
    } catch {
      /* Gone already, or the next look removes it. */
    }
  }
}
function save(session: Session, state: string) {
  const checkpoint = session.checkpoint();
  if (!checkpoint) return;
  writeFileSync(state + ".tmp", JSON.stringify(checkpoint), { mode: 0o600 });
  renameSync(state + ".tmp", state);
}
export function bridge(
  key: string,
  models: Map<string, Factory>,
  root?: string,
  idleMs: number = IDLE_MS,
  logins = cursorLogins(),
  /** Runs a Cursor model on the account whose key the request carries. */
  cursor?: (apiKey: string, model: string, effort?: string) => Factory,
  /** Runs a Claude model on the account whose bearer the request carries. */
  claude?: (model: string, account: ClaudeAccount) => Factory,
  waitingMs: number = WAITING_MS,
  listModels = cursorModels,
) {
  if (!/^[\da-f]{64}$/u.test(key) || (!models.size && !cursor && !claude))
    throw new Error("Set a random 32-byte hex key and at least one model");
  const auth = Buffer.from(`Bearer ${key}`);
  const sessions = new Map<string, Slot>();
  let pruned = 0;
  const server = createServer(async (req, res) => {
    if (req.url === "/healthz" && req.method === "GET") return res.writeHead(200).end("ok");
    // A Claude request's own authorization is the account's.
    const native = !!claude && /^\/v1\/messages(?:\?|$)/u.test(req.url ?? "");
    const supplied = Buffer.from(
      native ? `Bearer ${req.headers["x-engine-key"]}` : (req.headers.authorization ?? ""),
    );
    if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth))
      return res.writeHead(401).end();
    const json = (status: number, body: unknown) =>
      res
        .writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" })
        .end(JSON.stringify(body));
    if (req.url === "/v1/cursor/logins" && req.method === "POST")
      return await logins.start().then(
        (started) => json(200, started),
        () => json(502, { error: { message: "Cursor sign-in could not start." } }),
      );
    const login = /^\/v1\/cursor\/logins\/([\da-f-]{36})\/take$/u.exec(req.url ?? "");
    if (login && req.method === "POST") return json(200, logins.take(login[1]!));
    if (req.url === "/v1/cursor/models" && req.method === "POST") {
      const account = req.headers["x-cursor-key"];
      if (typeof account !== "string" || !account) return res.writeHead(422).end();
      return await listModels(account).then(
        (offered) => json(200, { models: offered }),
        () => json(502, { error: { message: "Cursor's models could not be listed." } }),
      );
    }
    if ((!native && req.url !== "/v1/chat/completions") || req.method !== "POST")
      return res.writeHead(404).end();
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    let owned: Slot | undefined;
    let id: string | undefined;
    let state: string | undefined;
    let answer: ReturnType<typeof messagesResponse> | undefined;
    let model = "";
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const session = req.headers["x-claude-code-session-id"];
      const parsed = native
        ? messagesRequest(JSON.parse(raw), typeof session === "string" ? session : undefined)
        : undefined;
      const request = parsed?.request ?? requestSchema.parse(JSON.parse(raw));
      model = request.model;
      const account = req.headers["x-cursor-key"];
      const token = /^Bearer (sk-ant-oat\S+)$/u.exec(req.headers.authorization ?? "")?.[1];
      if (parsed && !token)
        return json(401, { type: "error", error: { type: "authentication_error" } });
      const factory = parsed
        ? claude!(request.model, { token: token!, account: parsed.account, effort: parsed.effort })
        : typeof account === "string" && account && OFFERED_CURSOR_MODEL.test(request.model)
          ? cursor?.(account, request.model, request.reasoning_effort)
          : models.get(request.model);
      if (!factory) throw new Conflict();
      if (parsed) answer = messagesResponse(res, request, factory.limits ?? (() => ({})));
      const tools = request.tool_choice === "none" ? [] : request.tools;
      const messages = request.messages.flatMap(hostMessages);
      const instructions = [];
      while (messages[0]?.role === "system" || messages[0]?.role === "developer")
        instructions.push(messages.shift()!.content);
      const system = instructions.join("\n\n");
      // Lazy search appends the newly disclosed schemas *after* its receipt.
      // Keep those messages in the prefix and deliver them with that receipt.
      const lastIndex = messages.findLastIndex(
        (m) => m.role !== "system" && m.role !== "developer",
      );
      const receiptIndex = pairedImageEnvelope(messages[lastIndex], messages[lastIndex - 1])
        ? lastIndex - 1
        : lastIndex;
      const last = messages[receiptIndex];
      if (!last || !["tool", "user"].includes(last.role)) throw new Conflict();
      if (
        last.role === "user" &&
        messages[receiptIndex - 1]?.role === "tool" &&
        typeof last.content !== "string" &&
        last.content[0]?.type === "text" &&
        last.content[0].text === toolImageEnvelope
      )
        throw new Conflict("Mismatched tool image receipt.");
      // A tool result must immediately follow its call, including on a cold
      // rebuild. Never turn a detached result into a fresh command.
      if (
        last.role === "tool" &&
        !callOf(messages, receiptIndex)?.tool_calls.some((call) => call.id === last.tool_call_id)
      )
        throw new Conflict();
      if (tools.length && !request.prompt_cache_key) throw new Conflict();
      // No-tools requests (titles, summaries) must not resume a user chat.
      id = tools.length ? request.prompt_cache_key : undefined;
      // Engines only see discover and invoke, so a changed catalog is not a new chat.
      const scope = digest([request.model, factory.identity, system]);
      const fingerprint = digest(messages);
      let slot = id ? sessions.get(id) : undefined;
      const seen = slot?.seen ?? new Set<string>();
      if (slot) {
        clearTimeout(slot.idle);
        // A steering request can arrive just before its predecessor's
        // disconnect does. Give that a moment, then let the turn settle.
        for (let i = 0; slot.session.running && i < 50; i++) await setTimeoutAsync(20);
        await slot.session.settled();
        if (slot.session.running || seen.has(fingerprint)) throw new Conflict();
        if (slot.session.waiting && last.role === "tool" && !slot.session.follows(messages))
          throw new Conflict();
        if (
          !slot.session.open ||
          slot.session.interrupted ||
          slot.scope !== scope ||
          // A renewed sign-in or another thinking level: the same conversation
          // continues in a new process, but never in the middle of a tool call.
          (slot.run !== factory.run && !slot.session.waiting) ||
          !slot.session.continues(messages)
        ) {
          slot.session.close();
          sessions.delete(id!);
          slot = undefined;
        }
      }
      controller.signal.throwIfAborted();
      const directory =
        root && id && factory.identity
          ? join(root, digest([key, id, scope]).slice(0, 32))
          : undefined;
      state = directory ? join(directory, "resume.json") : undefined;
      if (directory) mkdirSync(directory, { recursive: true, mode: 0o700 });
      const resumable = !slot && state ? restore(state, messages) : undefined;
      // Interrupted again before it answered: nothing new to send that
      // conversation, so the host's history starts another.
      const saved = resumable?.length === messages.length ? undefined : resumable;
      // The engine's conversation moves on with this send. Until it settles
      // again, only the host's history can rebuild the chat.
      if (state) rmSync(state, { force: true });
      owned = slot ?? {
        session: new Session(factory, system, saved, directory),
        scope,
        run: factory.run,
        seen,
        directory,
      };
      if (id) sessions.set(id, owned);
      const output = answer ?? response(res, request, directory);
      const reply = await owned.session.step(messages, tools, controller.signal, output.observe);
      controller.signal.throwIfAborted();
      if (state) save(owned.session, state);
      seen.add(fingerprint);
      output.finish(reply);
    } catch (error) {
      if (owned) {
        // A disconnect is a steer or a stop, and a steerable engine keeps its
        // conversation. Anything else closes it; only the host may retry.
        if (controller.signal.aborted) await owned.session.settled();
        else owned.session.close();
        if (owned.session.open) {
          if (state) save(owned.session, state);
        } else if (id && sessions.get(id) === owned) sessions.delete(id);
      }
      // Never send prompts, command lines, SDK errors, or secrets to logs.
      const failed = error instanceof Failed;
      const conflict = error instanceof Conflict && !failed;
      if (answer && !res.writableEnded) {
        const reason = error instanceof Refused ? error.reason : undefined;
        const [status, type] =
          reason === "sign_in"
            ? [401, "authentication_error"]
            : reason === "overloaded"
              ? [529, "overloaded_error"]
              : reason === "model"
                ? [404, "not_found_error"]
                : reason
                  ? [429, "rate_limit_error"]
                  : conflict
                    ? [error instanceof TooLong ? 400 : 422, "invalid_request_error"]
                    : [502, "api_error"];
        const until = error instanceof Refused ? error.until : undefined;
        const wait = until && Math.max(1, Math.ceil((until - Date.now()) / 1000));
        answer.fail(
          Number(status),
          String(type),
          // Claude's own words, which the host reads as this account's refusal.
          reason === "model"
            ? `model: ${model}`
            : conflict && error.message
              ? error.message
              : "Claude Code could not complete this request.",
          wait ? { "Retry-After": String(wait) } : {},
        );
        return;
      }
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      if (error instanceof Refused) {
        const wait = error.until && Math.max(1, Math.ceil((error.until - Date.now()) / 1000));
        res
          .writeHead(error.reason === "sign_in" ? 401 : 429, {
            "Content-Type": "application/json",
            ...(wait ? { "Retry-After": String(wait) } : {}),
          })
          .end(JSON.stringify({ error: { message: error.message, code: error.reason } }));
        return;
      }
      if (error instanceof TooLong) {
        res
          .writeHead(400, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({ error: { message: error.message, code: "context_length_exceeded" } }),
          );
        return;
      }
      const message = failed
        ? "The local engine could not complete this request."
        : conflict
          ? error.message ||
            "Local engine failed or history conflicts. Check sign-in and the chat before retrying."
          : "Unsupported local engine request.";
      res
        .writeHead(failed ? 502 : conflict ? 422 : 400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ error: { message } }));
    } finally {
      // A request refused before it ran had already stopped the chat's timer.
      const slot = owned ?? (id ? sessions.get(id) : undefined);
      if (!slot || !id) slot?.session.close();
      else if (slot.session.open && !slot.session.running) {
        const chat = id;
        const { waiting } = slot.session;
        clearTimeout(slot.idle);
        slot.idle = setTimeout(
          () => {
            // A steered request settles after its successor has started, so this
            // timer can outlive the idle time it was set for.
            if (slot.session.running || slot.session.waiting !== waiting) return;
            slot.session.close();
            if (sessions.get(chat) === slot) sessions.delete(chat);
            if (!root || Date.now() - pruned < PRUNE_MS) return;
            pruned = Date.now();
            prune(root, new Set([...sessions.values()].flatMap((s) => s.directory ?? [])));
          },
          waiting ? waitingMs : idleMs,
        );
        slot.idle.unref();
      }
    }
  });
  return {
    async listen(port: number, host = "127.0.0.1") {
      await new Promise<void>((resolve, reject) =>
        server.once("error", reject).listen(port, host, resolve),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No loopback listener");
      return `http://127.0.0.1:${address.port}/v1`;
    },
    close() {
      logins.close();
      for (const slot of sessions.values()) {
        clearTimeout(slot.idle);
        slot.session.close();
      }
      sessions.clear();
      server.close();
      server.closeAllConnections();
    },
  };
}
