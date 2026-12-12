import { createParser } from "eventsource-parser";
import type { AntigravitySubscriptionRequestContext } from "./request-context";

type Usage = {
  promptTokenCount?: number;
  cachedContentTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
};
type Part = {
  thought?: boolean;
  text?: string;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
};
type Envelope = {
  response?: {
    candidates?: { index?: number; content?: { parts?: Part[] }; finishReason?: string }[];
    usageMetadata?: Usage;
    promptFeedback?: { blockReason?: string };
  };
};

function decode(data: string): NonNullable<Envelope["response"]> {
  let envelope: Envelope;
  try {
    envelope = JSON.parse(data);
  } catch {
    throw new Error("Invalid Gemini response");
  }
  if (!envelope?.response) throw new Error("Antigravity did not return a Gemini response");
  if (envelope.response.promptFeedback?.blockReason) throw new Error("Gemini declined this prompt");
  return envelope.response;
}

function tokens(value: number | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function chatUsage(usage: Usage) {
  const input = tokens(usage.promptTokenCount);
  const thinking = tokens(usage.thoughtsTokenCount);
  const output = tokens(usage.candidatesTokenCount) + thinking;
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: tokens(usage.totalTokenCount) || input + output,
    prompt_tokens_details: { cached_tokens: tokens(usage.cachedContentTokenCount) },
    completion_tokens_details: { reasoning_tokens: thinking },
  };
}

/** No tool is complete on EOF alone. Release the finish marker only after
 * Gemini's explicit STOP and any trailing usage have both been processed. */
export async function antigravityResponse(
  response: Response,
  model: string,
  id: string,
  stream: boolean,
  report: AntigravitySubscriptionRequestContext["onFinalContextUsage"],
): Promise<Response> {
  const base = {
    id,
    model,
    created: Math.floor(Date.now() / 1000),
    object: stream ? "chat.completion.chunk" : "chat.completion",
  };
  let calls = 0;
  let finish: string | undefined;
  let usage: ReturnType<typeof chatUsage> | undefined;
  let first = true;
  const seen = new Set<string>();
  function read(data: string) {
    const value = decode(data);
    if (value.usageMetadata) usage = chatUsage(value.usageMetadata);
    const candidate = value.candidates?.find((item) => (item.index ?? 0) === 0);
    if (!candidate) return;
    if (finish) throw new Error("Unexpected Gemini data after completion");
    const tool_calls = [];
    let content = "";
    for (const part of candidate.content?.parts ?? []) {
      if (part.thought) continue;
      if (typeof part.text === "string") content += part.text;
      const fn = part.functionCall;
      if (!fn) continue;
      if (
        !fn.name ||
        typeof fn.name !== "string" ||
        (fn.args != null && (typeof fn.args !== "object" || Array.isArray(fn.args)))
      )
        throw new Error("Malformed Gemini tool call");
      const callId = fn.id || `call_${id}_${calls}`;
      if (typeof callId !== "string" || seen.has(callId))
        throw new Error("Invalid Gemini tool call id");
      seen.add(callId);
      tool_calls.push({
        ...(stream ? { index: calls } : {}),
        id: callId,
        type: "function",
        function: { name: fn.name, arguments: JSON.stringify(fn.args ?? {}) },
        ...(part.thoughtSignature
          ? { extra_content: { google: { thought_signature: part.thoughtSignature } } }
          : {}),
      });
      calls++;
    }
    if (candidate.finishReason && candidate.finishReason !== "FINISH_REASON_UNSPECIFIED") {
      if (candidate.finishReason === "STOP") finish = calls ? "tool_calls" : "stop";
      else if (candidate.finishReason === "MAX_TOKENS" && !calls) finish = "length";
      else throw new Error("Gemini stopped before completing its response");
    }
    if (!content && !tool_calls.length) return;
    const message = {
      ...(first ? { role: "assistant" } : {}),
      ...(content ? { content } : stream ? {} : { content: null }),
      ...(tool_calls.length ? { tool_calls } : {}),
    };
    first = false;
    return message;
  }
  function end() {
    if (stream && !finish) {
      throw Object.assign(new Error("Incomplete Gemini response"), {
        code: "antigravity_stream_interrupted",
      });
    }
    if (!finish || first) throw new Error("Incomplete Gemini response");
    if (usage)
      report?.({
        inputTokens: usage.prompt_tokens,
        outputTokens: usage.completion_tokens,
        totalTokens: usage.total_tokens,
      });
    return finish;
  }
  if (!stream) {
    const message = read(await response.text());
    return Response.json({
      ...base,
      choices: [{ index: 0, message, finish_reason: end() }],
      usage,
    });
  }
  if (!response.body) throw new Error("Missing Gemini stream");
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const event = (choices: unknown[], counters?: typeof usage) =>
    encoder.encode(`data: ${JSON.stringify({ ...base, choices, usage: counters })}\n\n`);
  let parser: ReturnType<typeof createParser>;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      start(controller) {
        parser = createParser({
          onEvent({ data }) {
            const delta = read(data);
            if (delta) controller.enqueue(event([{ index: 0, delta, finish_reason: null }]));
          },
        });
      },
      transform(chunk) {
        parser.feed(decoder.decode(chunk, { stream: true }));
      },
      flush(controller) {
        parser.feed(decoder.decode() + "\n\n");
        controller.enqueue(event([{ index: 0, delta: {}, finish_reason: end() }]));
        if (usage) controller.enqueue(event([], usage));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      },
    }),
  );
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
