import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import {
  Conflict,
  ModelRequests,
  digest,
  parts,
  requestSchema,
  type Message,
  type Observe,
  type Part,
  type Payload,
  type Reply,
  type Request,
  type Usage,
} from "./protocol.ts";

// Claude's Messages format, so Opengeni's own Claude path needs no second one.
const text = z.object({ type: z.literal("text"), text: z.string() });
const image = z.object({
  type: z.literal("image"),
  source: z.object({ type: z.literal("base64"), media_type: z.string(), data: z.string() }),
});
const block = z.union([
  text,
  image,
  z.object({ type: z.literal("tool_use"), id: z.string(), name: z.string(), input: z.json() }),
  z.object({
    type: z.literal("tool_result"),
    tool_use_id: z.string(),
    is_error: z.boolean().optional(),
    content: z.union([z.string(), z.array(z.union([text, image]))]).default(""),
  }),
  // Only the account and model that wrote them can read these back.
  z.object({ type: z.enum(["thinking", "redacted_thinking"]) }),
]);
const schema = z.object({
  model: z.string().min(1),
  stream: z.boolean().default(false),
  system: z.array(text).default([]),
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "system"]),
      content: z.union([z.string(), z.array(block)]),
    }),
  ),
  tools: z
    .array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        input_schema: z.record(z.string(), z.json()).optional(),
      }),
    )
    .default([]),
  tool_choice: z.object({ type: z.string() }).optional(),
  output_config: z.object({ effort: z.string().optional() }).optional(),
  metadata: z.object({ user_id: z.string() }).optional(),
});
const owner = z.object({ account_uuid: z.string(), device_id: z.string() });
export const efforts = ["low", "medium", "high", "xhigh", "max"];

const part = (b: z.infer<typeof text> | z.infer<typeof image>): Part =>
  b.type === "text"
    ? { type: "text", text: b.text }
    : { type: "image", mimeType: b.source.media_type, data: b.source.data };
const plain = (value: Part[]): Payload =>
  value.every((p) => p.type === "text") ? value.map((p) => p.text).join("\n") : value;

/** One message per block, so a later request only ever adds messages at the end. */
function unfold(role: "user" | "assistant" | "system", content: z.infer<typeof block>[]) {
  const out: Message[] = [];
  for (const b of content) {
    if (b.type === "tool_use") {
      out.push({
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input) },
          },
        ],
      });
    } else if (b.type === "tool_result") {
      const value = typeof b.content === "string" ? b.content : plain(b.content.map(part));
      out.push({ role: "tool", content: value, tool_call_id: b.tool_use_id, tool_calls: [] });
    } else if (b.type === "text" || b.type === "image") {
      const payload = plain([part(b)]);
      out.push({ role, content: payload, tool_calls: [] });
    }
  }
  // Parallel calls are one assistant message in the host's history.
  return out.reduce<Message[]>((merged, message) => {
    const last = merged.at(-1);
    if (last?.tool_calls.length && message.tool_calls.length)
      last.tool_calls.push(...message.tool_calls);
    else merged.push(message);
    return merged;
  }, []);
}

export function messagesRequest(
  body: unknown,
  chat: string | undefined,
): { request: Request; effort: string | undefined; account: string } {
  const value = schema.parse(body);
  // Opengeni's direct requests open with a line for Anthropic's billing. Claude
  // Code writes its own.
  const system = value.system.filter((b) => !b.text.startsWith("x-anthropic-billing-header:"));
  const { account_uuid, device_id } = owner.parse(JSON.parse(value.metadata?.user_id ?? "{}"));
  const effort = value.output_config?.effort;
  if (effort && !efforts.includes(effort)) throw new Conflict("Unsupported thinking level.");
  const { messages: _checkedHere, ...rest } = requestSchema.parse({
    model: value.model,
    stream: value.stream,
    ...(chat ? { prompt_cache_key: digest(chat) } : {}),
    messages: [{ role: "system", content: "-" }],
    tools: value.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    })),
    ...(value.tool_choice?.type === "none" ? { tool_choice: "none" } : {}),
  });
  return {
    effort,
    account: digest([account_uuid, device_id]),
    request: {
      ...rest,
      messages: [
        ...system.map((b): Message => ({ role: "system", content: b.text, tool_calls: [] })),
        ...value.messages.flatMap((m) =>
          unfold(
            m.role,
            typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content,
          ),
        ),
      ],
    },
  };
}

function counts(usage: Usage | undefined) {
  const u = usage ?? { input: 0, read: 0, write: 0, output: 0 };
  return {
    input_tokens: u.input - u.read - u.write,
    cache_read_input_tokens: u.read,
    cache_creation_input_tokens: u.write,
    ...(u.fiveMinute === undefined || u.oneHour === undefined
      ? {}
      : {
          cache_creation: {
            ephemeral_5m_input_tokens: u.fiveMinute,
            ephemeral_1h_input_tokens: u.oneHour,
          },
        }),
    output_tokens: u.output,
    ...(u.reasoning === undefined
      ? {}
      : { output_tokens_details: { thinking_tokens: u.reasoning } }),
  };
}

/** Writes one answer as Claude does. `headers` carry the account's latest limits. */
export function messagesResponse(
  res: ServerResponse,
  request: Request,
  headers: () => Record<string, string>,
) {
  const id = `msg_${randomUUID().replaceAll("-", "")}`;
  const base = { id, type: "message", role: "assistant", model: request.model };
  let index = 0;
  let started = false;
  let open = false;
  let sent = "";
  const event = (type: string, data: object) => {
    if (res.destroyed || res.writableEnded) return;
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };
  const begin = (usage: Usage | undefined) => {
    if (started) return;
    started = true;
    res.writeHead(200, {
      ...headers(),
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "request-id": id,
    });
    event("message_start", {
      message: { ...base, content: [], stop_reason: null, usage: counts(usage) },
    });
  };
  const write = (value: string) => {
    if (!value) return;
    begin(undefined);
    if (!open) event("content_block_start", { index, content_block: { type: "text", text: "" } });
    open = true;
    event("content_block_delta", { index, delta: { type: "text_delta", text: value } });
    sent += value;
  };
  const requests = new ModelRequests();
  const total = (usage: Usage | undefined) => {
    const each = requests.of(usage);
    return { ...counts(usage), ...(each ? { engine_requests: each.map(counts) } : {}) };
  };
  const observe: Observe = (e) => {
    if ("usage" in e) requests.observe(e);
    if (!request.stream) return;
    if ("usage" in e) begin(e.usage);
    else write(e.text);
  };
  function finish({ message, usage }: Reply) {
    const content = parts(message.content)
      .map((p) => (p.type === "text" ? p.text : ""))
      .join("");
    const calls = message.tool_calls.map((c) => ({
      type: "tool_use",
      id: c.id,
      name: c.function.name,
      input: JSON.parse(c.function.arguments),
    }));
    const stop_reason = calls.length ? "tool_use" : "end_turn";
    if (!request.stream) {
      res
        .writeHead(200, { ...headers(), "Content-Type": "application/json", "request-id": id })
        .end(
          JSON.stringify({
            ...base,
            content: [...(content ? [{ type: "text", text: content }] : []), ...calls],
            stop_reason,
            usage: total(usage),
          }),
        );
      return;
    }
    if (!content.startsWith(sent)) throw new Conflict();
    begin(usage);
    write(content.slice(sent.length));
    if (open) event("content_block_stop", { index: index++ });
    for (const { input, ...call } of calls) {
      event("content_block_start", { index, content_block: { ...call, input: {} } });
      event("content_block_delta", {
        index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
      });
      event("content_block_stop", { index: index++ });
    }
    event("message_delta", { delta: { stop_reason }, usage: total(usage) });
    event("message_stop", {});
    res.end();
  }
  function fail(status: number, type: string, message: string, extra: Record<string, string>) {
    if (res.destroyed) return;
    if (started) {
      event("error", { error: { type, message } });
      res.end();
      return;
    }
    res
      .writeHead(status, { ...headers(), ...extra, "Content-Type": "application/json" })
      .end(JSON.stringify({ type: "error", error: { type, message } }));
  }
  return { observe, finish, fail };
}
