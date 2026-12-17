import { ANTIGRAVITY_GEMINI_SLUG } from "./constants";
import { antigravityWireSlug, type AntigravityModelFamily } from "./models";
import { geminiSchema } from "./schema";

type RecordValue = Record<string, unknown>;
export type AntigravityContent = { role: "user" | "model"; parts: RecordValue[] };

function record(value: unknown): RecordValue {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Invalid Antigravity request item");
  }
  return value as RecordValue;
}

function name(value: unknown): string {
  if (typeof value !== "string" || !value)
    throw new Error("Missing Antigravity function name or id");
  return value;
}

/** Gemini's thought signature as the chat history keeps it on a replayed item. */
function signatureOf(item: RecordValue): string | undefined {
  const signature = (item.extra_content as { google?: { thought_signature?: unknown } } | undefined)
    ?.google?.thought_signature;
  return typeof signature === "string" && signature ? signature : undefined;
}

function parts(value: unknown): RecordValue[] {
  if (value == null || value === "") return [];
  if (typeof value === "string") return [{ text: value }];
  if (!Array.isArray(value)) throw new Error("Invalid Antigravity content");
  return value.map((item: unknown) => {
    const part = record(item);
    if (part.type === "text" && typeof part.text === "string") return { text: part.text };
    if (part.type === "image_url") {
      const url = record(part.image_url).url;
      const match = typeof url === "string" && /^data:(image\/[a-z0-9.+-]+);base64,/iu.exec(url);
      if (match && typeof url === "string") {
        return { inlineData: { mimeType: match[1], data: url.slice(match[0].length) } };
      }
    }
    throw new Error("Antigravity needs text or an inline image");
  });
}

/**
 * A model turn's text the way the CLI replays it: one text part carrying the
 * thought signature Gemini returned with it.
 */
function modelText(value: unknown): RecordValue[] {
  if (value == null || value === "") return [];
  if (typeof value === "string") return [{ text: value }];
  if (!Array.isArray(value)) throw new Error("Invalid Antigravity content");
  let text = "";
  let signature: string | undefined;
  for (const item of value) {
    const part = record(item);
    if (part.type === "refusal") continue;
    if (part.type !== "text" || typeof part.text !== "string")
      throw new Error("Antigravity model history holds text only");
    text += part.text;
    signature = signatureOf(part) ?? signature;
  }
  if (!text && !signature) return [];
  return [{ text, ...(signature ? { thoughtSignature: signature } : {}) }];
}

function argumentsObject(value: unknown): RecordValue {
  try {
    return record(typeof value === "string" ? JSON.parse(value || "{}") : value);
  } catch {
    throw new Error("Invalid function arguments in Antigravity history");
  }
}

/** Project a fresh request, never editing SDK history. Only contiguous parallel
 * calls and their replies belong together. A later instruction stays in place.
 * Like the CLI, every message is its own content and a tool's reply is sent
 * back in a `model` content. */
function conversation(messages: unknown[]) {
  const system: RecordValue[] = [];
  const contents: AntigravityContent[] = [];
  const pending = new Map<string, string>();
  let replies: RecordValue[] | undefined;
  for (const [index, item] of messages.entries()) {
    const message = record(item);
    if (message.role === "tool") {
      const content = parts(message.content);
      const id = name(message.tool_call_id);
      const functionName = pending.get(id);
      if (!functionName) throw new Error("Antigravity tool result has no matching call");
      pending.delete(id);
      if (!replies) {
        replies = [];
        contents.push({ role: "model", parts: replies });
      }
      const images = content.filter((part) => part.inlineData);
      const output = content.map((part) => part.text ?? "").join("");
      replies.push({
        functionResponse: {
          id,
          name: functionName,
          response: { output },
          ...(images.length ? { parts: images } : {}),
        },
      });
      continue;
    }
    replies = undefined;
    if (pending.size) throw new Error("Antigravity tool call is missing its result");
    if (message.role === "assistant") {
      const content = modelText(message.content);
      if (Array.isArray(message.tool_calls)) {
        for (const raw of message.tool_calls) {
          const call = record(raw);
          const fn = record(call.function);
          const id = name(call.id);
          const functionName = name(fn.name);
          if (pending.has(id)) throw new Error("Repeated Antigravity tool call id");
          pending.set(id, functionName);
          const signature = signatureOf(call);
          content.push({
            functionCall: { id, name: functionName, args: argumentsObject(fn.arguments) },
            ...(signature ? { thoughtSignature: signature } : {}),
          });
        }
      }
      if (content.length) contents.push({ role: "model", parts: content });
    } else if (
      message.role === "user" ||
      message.role === "system" ||
      message.role === "developer"
    ) {
      const content = parts(message.content);
      // Only the fixed leading instruction belongs to the system prefix.
      // Compaction may replace later updates even before the first user message.
      if (index === 0 && message.role !== "user") system.push(...content);
      else if (content.length) contents.push({ role: "user", parts: content });
    } else throw new Error("Unsupported Antigravity message role");
  }
  if (pending.size || !contents.length) throw new Error("Incomplete Antigravity conversation");
  return {
    contents,
    ...(system.length ? { systemInstruction: { role: "user" as const, parts: system } } : {}),
  };
}

type Declarations = {
  tools?: { functionDeclarations: RecordValue[] }[];
  toolConfig?: { functionCallingConfig: { mode: string; allowedFunctionNames?: string[] } };
};

function declarations(body: RecordValue): Declarations {
  if (body.tools == null || (Array.isArray(body.tools) && !body.tools.length)) return {};
  if (!Array.isArray(body.tools)) throw new Error("Invalid Antigravity tools");
  const functionDeclarations = body.tools.map((raw: unknown) => {
    const tool = record(raw);
    if (tool.type !== "function")
      throw new Error("Antigravity supports client function tools only");
    const fn = record(tool.function);
    return {
      name: name(fn.name),
      ...(typeof fn.description === "string" ? { description: fn.description } : {}),
      parameters: geminiSchema(fn.parameters ?? { type: "object", properties: {} }),
    };
  });
  const choice = body.tool_choice;
  const selected =
    typeof choice === "object" && choice ? name(record(record(choice).function).name) : undefined;
  // The CLI sends no tool config; one is added only when a caller forces or forbids calls.
  const mode = selected || choice === "required" ? "ANY" : choice === "none" ? "NONE" : undefined;
  return {
    tools: [{ functionDeclarations }],
    ...(mode
      ? {
          toolConfig: {
            functionCallingConfig: {
              mode,
              ...(selected ? { allowedFunctionNames: [selected] } : {}),
            },
          },
        }
      : {}),
  };
}

/**
 * The conversation and tool part of a CLI generate request. Sampling settings
 * (temperature, top_p, stop, token limits) are not sent: the CLI sends none
 * and its output limit comes from the model's own reported maximum.
 *
 * The request names the model family and its reasoning effort; the CLI's
 * slug for that level (`gemini-4-neon` at `high` is `gemini-4-neon-high`) is
 * what goes on the wire.
 */
export function antigravityRequest(
  source: unknown,
  models: ReadonlyMap<string, AntigravityModelFamily>,
) {
  const body = record(source);
  const requested = body.model;
  const family = typeof requested === "string" ? models.get(requested) : undefined;
  const model = family ? antigravityWireSlug(family, body.reasoning_effort) : undefined;
  if (typeof requested !== "string" || !model || !ANTIGRAVITY_GEMINI_SLUG.test(model)) {
    throw new Error("Gemini model is unavailable on this Antigravity connection");
  }
  if (!Array.isArray(body.messages) || (body.n != null && body.n !== 1))
    throw new Error("Invalid Antigravity chat request");
  const format = body.response_format ? record(body.response_format) : undefined;
  const schema = format?.type === "json_schema" ? record(format.json_schema).schema : undefined;
  const json = format?.type === "json_object" || schema !== undefined;
  return {
    model,
    /** The model the caller asked for, as its response names it. */
    requestedModel: requested,
    stream: body.stream === true,
    ...conversation(body.messages),
    ...declarations(body),
    ...(json
      ? {
          responseFormat: {
            responseMimeType: "application/json",
            ...(schema ? { responseJsonSchema: schema } : {}),
          },
        }
      : {}),
  };
}
