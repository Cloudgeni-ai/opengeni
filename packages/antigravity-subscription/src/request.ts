import { ANTIGRAVITY_GEMINI_SLUG } from "./constants";

type RecordValue = Record<string, unknown>;
type Content = { role: "user" | "model"; parts: RecordValue[] };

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

function argumentsObject(value: unknown): RecordValue {
  try {
    return record(typeof value === "string" ? JSON.parse(value || "{}") : value);
  } catch {
    throw new Error("Invalid function arguments in Antigravity history");
  }
}

/** Project a fresh request, never editing SDK history. Only contiguous parallel
 * calls and their replies belong together. A later instruction stays in place. */
function conversation(messages: unknown[]) {
  const system: RecordValue[] = [];
  const contents: Content[] = [];
  const pending = new Map<string, string>();
  let replies: RecordValue[] | undefined;
  for (const [index, item] of messages.entries()) {
    const message = record(item);
    const content = parts(message.content);
    if (message.role === "tool") {
      const id = name(message.tool_call_id);
      const functionName = pending.get(id);
      if (!functionName) throw new Error("Antigravity tool result has no matching call");
      pending.delete(id);
      if (!replies) {
        replies = [];
        contents.push({ role: "user", parts: replies });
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
      if (Array.isArray(message.tool_calls)) {
        for (const raw of message.tool_calls) {
          const call = record(raw);
          const fn = record(call.function);
          const id = name(call.id);
          const functionName = name(fn.name);
          if (pending.has(id)) throw new Error("Repeated Antigravity tool call id");
          pending.set(id, functionName);
          const signature = (
            call.extra_content as { google?: { thought_signature?: unknown } } | undefined
          )?.google?.thought_signature;
          content.push({
            functionCall: { id, name: functionName, args: argumentsObject(fn.arguments) },
            ...(typeof signature === "string" && signature ? { thoughtSignature: signature } : {}),
          });
        }
      }
      if (content.length) contents.push({ role: "model", parts: content });
    } else if (
      message.role === "user" ||
      message.role === "system" ||
      message.role === "developer"
    ) {
      // Only the fixed leading instruction belongs to the system prefix.
      // Compaction may replace later updates even before the first user message.
      if (index === 0 && message.role !== "user") system.push(...content);
      else if (content.length) contents.push({ role: "user", parts: content });
    } else throw new Error("Unsupported Antigravity message role");
  }
  if (pending.size || !contents.length) throw new Error("Incomplete Antigravity conversation");
  return { ...(system.length ? { systemInstruction: { parts: system } } : {}), contents };
}

function declarations(body: RecordValue) {
  if (body.tools == null || (Array.isArray(body.tools) && !body.tools.length)) return {};
  if (!Array.isArray(body.tools)) throw new Error("Invalid Antigravity tools");
  const functionDeclarations = body.tools.map((raw: unknown) => {
    const tool = record(raw);
    if (tool.type !== "function")
      throw new Error("Antigravity supports client function tools only");
    const fn = record(tool.function);
    return {
      name: name(fn.name),
      description: fn.description,
      parametersJsonSchema: fn.parameters,
    };
  });
  const choice = body.tool_choice;
  const selected =
    typeof choice === "object" && choice ? name(record(record(choice).function).name) : undefined;
  return {
    tools: [{ functionDeclarations }],
    toolConfig: {
      functionCallingConfig: {
        mode: selected || choice === "required" ? "ANY" : choice === "none" ? "NONE" : "AUTO",
        ...(selected ? { allowedFunctionNames: [selected] } : {}),
      },
    },
  };
}

export function antigravityRequest(
  source: unknown,
  models: ReadonlySet<string>,
  sessionId: string,
) {
  const body = record(source);
  const model = body.model;
  if (typeof model !== "string" || !ANTIGRAVITY_GEMINI_SLUG.test(model) || !models.has(model)) {
    throw new Error("Gemini model is unavailable on this Antigravity connection");
  }
  if (!Array.isArray(body.messages) || (body.n != null && body.n !== 1))
    throw new Error("Invalid Antigravity chat request");
  const format = body.response_format ? record(body.response_format) : undefined;
  const schema = format?.type === "json_schema" ? record(format.json_schema).schema : undefined;
  const json = format?.type === "json_object" || schema !== undefined;
  return {
    model,
    stream: body.stream === true,
    request: {
      ...conversation(body.messages),
      ...declarations(body),
      generationConfig: {
        ...(body.temperature != null ? { temperature: body.temperature } : {}),
        ...(body.top_p != null ? { topP: body.top_p } : {}),
        ...(body.max_completion_tokens != null || body.max_tokens != null
          ? { maxOutputTokens: body.max_completion_tokens ?? body.max_tokens }
          : {}),
        ...(body.stop != null
          ? { stopSequences: typeof body.stop === "string" ? [body.stop] : body.stop }
          : {}),
        ...(json
          ? {
              responseMimeType: "application/json",
              ...(schema ? { responseJsonSchema: schema } : {}),
            }
          : {}),
      },
      session_id: sessionId,
    },
  };
}
