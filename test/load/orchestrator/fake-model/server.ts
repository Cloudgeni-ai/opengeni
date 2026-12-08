/**
 * Deterministic fake OpenAI-compatible model server for orchestrator load and
 * chaos tests. Zero dependencies; run with `bun server.ts`.
 *
 * Endpoints: POST /v1/responses, POST /v1/chat/completions (both streaming and
 * non-streaming), POST /v1/embeddings, GET /v1/models, GET /healthz,
 * GET /metrics (Prometheus text), GET /stats (JSON), GET /arrivals?since=<ms>.
 *
 * Behaviour is chosen by a directive in the latest user message:
 *
 *   [[fake {"id":"m-123","ttfbMs":200,"streamMs":5000,"chunks":10,
 *           "tool":"wait_for_input","toolArgs":{"timeoutSeconds":60}}]]
 *
 * - ttfbMs: delay before the first streamed event (default FAKE_TTFB_MS, 100)
 * - streamMs: time spread across the text deltas (default FAKE_STREAM_MS, 500)
 * - chunks: number of text deltas (default 5)
 * - tool: name (or suffix) of a tool offered in the request; the first model
 *   call of the turn calls it with toolArgs, and the call after its output
 *   answers with text. Unknown tools fall back to text and are counted.
 * - id: a caller id recorded with the arrival time of the turn's first model
 *   request (GET /arrivals), so load generators can measure "first model
 *   request sent" without product instrumentation.
 * - steps: [{tool, toolArgs} | {text}, ...] a multi-step plan. The step is the
 *   number of tool outputs after the directive's user message, so the plan
 *   continues across model calls and across turns of the same message (resumed
 *   human input, timer wakes). Past the last step: final text. A step's tool
 *   may be "name|tool_invoke" (with invokeName) for deferred tools.
 * - wakeSteps: steps for later turns of the same message that add user-role
 *   items (goal continuations, child-result wakes); the step counts tool
 *   outputs since the latest user item, ledger step = 100 × wakes + step.
 *
 * Model ledger: with SOAK_DATABASE_URL set, every model request is also
 * written (batched) to the soak database table model_requests
 * (directive id, step, kind, at), so the soak invariant checker can prove that
 * each turn's model work ran once (no double execution) across restarts.
 *
 * Without a directive (titles, compaction, continuations) the server answers a
 * short text immediately. Everything is deterministic: same input, same output.
 */

type Json = Record<string, unknown>;
type Step = { tool?: string; toolArgs?: Json; invokeName?: string; text?: string; ttfbMs?: number; streamMs?: number; chunks?: number };
type Directive = {
  id?: string;
  ttfbMs?: number;
  streamMs?: number;
  chunks?: number;
  tool?: string;
  toolArgs?: Json;
  text?: string;
  steps?: Step[];
  /** steps for later turns of the same message (goal continuations, child-result wakes): user-role items after the directive's message */
  wakeSteps?: Step[];
  /** overrides applied when the same id's first model request is seen again (e.g. a turn re-run after pause/resume) */
  onRepeat?: Omit<Directive, "id" | "onRepeat">;
};

const PORT = Number(process.env.PORT ?? 8080);
const DEFAULT_TTFB = Number(process.env.FAKE_TTFB_MS ?? 100);
const DEFAULT_STREAM = Number(process.env.FAKE_STREAM_MS ?? 500);
const MAX_ARRIVALS = Number(process.env.FAKE_MAX_ARRIVALS ?? 200_000);

const counters = new Map<string, number>();
const bump = (key: string, by = 1) => counters.set(key, (counters.get(key) ?? 0) + by);
let inflight = 0;
// first model request arrival per directive id (stage 7 signal)
const arrivals: Array<{ id: string; at: number; kind: string; call: number }> = [];
const seenIds = new Map<string, number>();
let lastToolNames: string[] = [];

// ── durable model ledger (soak) ─────────────────────────────────────────────
type LedgerRow = { directive_id: string | null; step: number; kind: string; aux: boolean; tool: string | null; at: Date };
const ledgerQueue: LedgerRow[] = [];
const ledgerUrl = process.env.SOAK_DATABASE_URL;
// Bun's built-in Postgres client (no dependencies).
const ledgerDb = ledgerUrl ? new (Bun as unknown as { SQL: new (url: string, opts?: Json) => any }).SQL(ledgerUrl, { max: 2 }) : null;
function ledger(row: LedgerRow) {
  if (!ledgerDb) return;
  ledgerQueue.push(row);
  if (ledgerQueue.length > 50_000) ledgerQueue.splice(0, ledgerQueue.length - 50_000), bump("ledger_dropped");
}
async function flushLedger() {
  if (!ledgerDb || ledgerQueue.length === 0) return;
  const batch = ledgerQueue.splice(0, 1000);
  try {
    await ledgerDb`insert into model_requests ${ledgerDb(batch, "directive_id", "step", "kind", "aux", "tool", "at")}`;
  } catch (error) {
    bump("ledger_errors");
    ledgerQueue.unshift(...batch);
    console.error(`ledger write failed: ${String(error).slice(0, 200)}`);
    await sleep(2000);
  }
}
if (ledgerDb) setInterval(() => void flushLedger(), 1000);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
// Greedy: a directive may carry another (a child session's initial message) in its arguments.
const DIRECTIVE = /\[\[fake (\{.*\})\]\]/s;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : String((part as Json)?.text ?? "")))
      .join("\n");
  }
  return "";
}

/** Inspect conversation items; return the directive, whether a tool output follows it, and how many. */
function analyse(items: Json[]): { directive: Directive | null; afterTool: boolean; lastUserIndex: number; toolOutputs: number; ledgerStep: number } {
  let lastUserIndex = -1;
  let directive: Directive | null = null;
  // The directive is in the latest user message that carries one (goal
  // continuations and system wakes add user-role items without a directive).
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    const role = item.role;
    if (role === "user" && (item.type === undefined || item.type === "message")) {
      if (lastUserIndex < 0) lastUserIndex = i;
      const match = DIRECTIVE.exec(textOf(item.content));
      if (match) {
        try {
          directive = JSON.parse(match[1]!) as Directive;
          lastUserIndex = i;
        } catch {
          bump("directive_parse_errors");
        }
        break;
      }
    }
  }
  if (lastUserIndex < 0) return { directive: null, afterTool: false, lastUserIndex, toolOutputs: 0, ledgerStep: 0 };
  const isOutput = (item: Json) => item.type === "function_call_output" || item.role === "tool";
  if (directive?.wakeSteps) {
    // Later turns of the same message: plan from wakeSteps, step = tool outputs since the latest user item.
    let wakes = 0;
    let latest = lastUserIndex;
    for (let i = lastUserIndex + 1; i < items.length; i++) {
      const item = items[i]!;
      if (item.role === "user" && (item.type === undefined || item.type === "message")) {
        wakes++;
        latest = i;
      }
    }
    if (wakes > 0) {
      const toolOutputs = items.slice(latest + 1).filter(isOutput).length;
      bump("wake_turn_requests");
      return { directive: { ...directive, steps: directive.wakeSteps }, afterTool: true, lastUserIndex: latest, toolOutputs, ledgerStep: 100 * wakes + toolOutputs };
    }
  }
  const toolOutputs = items.slice(lastUserIndex + 1).filter(isOutput).length;
  return { directive, afterTool: toolOutputs > 0, lastUserIndex, toolOutputs, ledgerStep: toolOutputs };
}

/**
 * Auxiliary calls (session titles, summaries, compaction) carry the user's text
 * but offer no tools; agent turns always offer tools. Auxiliary calls ignore
 * directives so they neither delay nor count as a turn's first model request.
 */
const noDirective = { directive: null, afterTool: false, lastUserIndex: -1, toolOutputs: 0, ledgerStep: 0 } as const;
function isAuxiliary(body: Json): boolean {
  const aux = !Array.isArray(body.tools) || body.tools.length === 0;
  if (aux) bump("auxiliary_requests");
  return aux;
}

function toolNameOf(tool: Json): string | null {
  if (typeof tool.name === "string") return tool.name;
  const fn = tool.function as Json | undefined;
  if (fn && typeof fn.name === "string") return fn.name;
  return null;
}

function pickTool(tools: Json[], wanted: string): string | null {
  const names = tools.map(toolNameOf).filter((n): n is string => !!n);
  lastToolNames = names.slice(0, 200);
  return names.find((n) => n === wanted) ?? names.find((n) => n.endsWith(wanted)) ?? null;
}

// Tool definitions offered by the product (name → definition), for
// discovering tool argument schemas: GET /tools[?name=<suffix>].
const toolDefs = new Map<string, Json>();
function rememberTools(tools: Json[]) {
  for (const tool of tools) {
    const name = toolNameOf(tool);
    if (name && !toolDefs.has(name) && toolDefs.size < 2000) toolDefs.set(name, tool);
  }
}

function recordArrival(directive: Directive | null, kind: string, afterTool: boolean): Directive | null {
  if (!directive?.id || afterTool) return directive;
  const call = (seenIds.get(directive.id) ?? 0) + 1;
  seenIds.set(directive.id, call);
  if (call > 1) bump(directive.onRepeat ? "expected_repeat_first_requests" : "repeat_first_requests"); // a retried/duplicated turn start
  arrivals.push({ id: directive.id, at: Date.now(), kind, call });
  if (arrivals.length > MAX_ARRIVALS) arrivals.splice(0, arrivals.length - MAX_ARRIVALS);
  if (seenIds.size > MAX_ARRIVALS) seenIds.clear();
  return call > 1 && directive.onRepeat ? { ...directive, ...directive.onRepeat } : directive;
}

type Plan = {
  ttfbMs: number;
  streamMs: number;
  chunks: number;
  text: string;
  toolCall: { name: string; args: string } | null;
};

function plan(directive: Directive | null, afterTool: boolean, tools: Json[], toolOutputs = 0): Plan {
  if (directive?.steps) {
    const step = directive.steps[toolOutputs];
    const ttfbMs = step?.ttfbMs ?? directive.ttfbMs ?? DEFAULT_TTFB;
    const streamMs = step?.streamMs ?? directive.streamMs ?? DEFAULT_STREAM;
    const chunks = Math.max(1, Math.min(2000, step?.chunks ?? directive.chunks ?? 5));
    if (step?.tool) {
      // A deferred tool (offered only after tool_search) can be named as
      // "<tool>|tool_invoke": call it directly when offered, else through
      // tool_invoke with {name: invokeName, arguments: toolArgs}.
      let name: string | null = null;
      let args: Json = step.toolArgs ?? {};
      for (const wanted of step.tool.split("|")) {
        name = pickTool(tools, wanted);
        if (name && wanted === "tool_invoke" && step.invokeName) args = { name: step.invokeName, arguments: step.toolArgs ?? {} };
        if (name) break;
      }
      if (name) {
        bump(`tool_calls{tool="${step.tool}"}`);
        return { ttfbMs, streamMs: 0, chunks: 1, text: "", toolCall: { name, args: JSON.stringify(args) } };
      }
      bump("tool_not_offered");
    }
    return { ttfbMs, streamMs, chunks, text: step?.text ?? directive.text ?? "Soak step done.", toolCall: null };
  }
  const ttfbMs = directive?.ttfbMs ?? DEFAULT_TTFB;
  const streamMs = directive?.streamMs ?? DEFAULT_STREAM;
  const chunks = Math.max(1, Math.min(2000, directive?.chunks ?? 5));
  if (directive?.tool && !afterTool) {
    const name = pickTool(tools, directive.tool);
    if (name) {
      bump(`tool_calls{tool="${directive.tool}"}`);
      return { ttfbMs, streamMs: 0, chunks: 1, text: "", toolCall: { name, args: JSON.stringify(directive.toolArgs ?? {}) } };
    }
    bump("tool_not_offered");
  }
  const base = directive?.text ?? (afterTool ? "Tool finished. Done." : directive ? "Fake answer for load test." : "OK.");
  return { ttfbMs, streamMs: directive ? streamMs : 0, chunks: directive ? chunks : 1, text: base, toolCall: null };
}

function splitText(text: string, chunks: number): string[] {
  if (chunks <= 1) return [text];
  const out: string[] = [];
  for (let i = 0; i < chunks; i++) out.push(i === 0 ? text : ` ${i}`);
  return out;
}

const usage = { input_tokens: 100, output_tokens: 20, total_tokens: 120, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } };
let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}${(++seq).toString(36)}`;

function sse(events: AsyncGenerator<Json | string>, signal: AbortSignal): Response {
  const encoder = new TextEncoder();
  inflight++;
  // Pull-based: one event per pull, so nothing is produced for a client that
  // stopped reading, and cancel() (client gone) ends the generator. A
  // start()-driven loop that kept enqueueing into a cancelled stream wedged
  // a server's event loop at 3x load (P-3x-mt, 2026-12-07).
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    inflight--;
  };
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        if (signal.aborted) throw new Error("aborted");
        const next = await events.next();
        if (next.done || signal.aborted) {
          finish();
          controller.close();
          return;
        }
        const data = typeof next.value === "string" ? next.value : JSON.stringify(next.value);
        controller.enqueue(encoder.encode(`data: ${data}\n\n`));
      } catch {
        if (!signal.aborted) bump("stream_errors");
        finish();
        try {
          controller.close();
        } catch {}
        void events.return(undefined);
      }
    },
    cancel() {
      bump("streams_cancelled");
      finish();
      void events.return(undefined);
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

async function* responsesEvents(model: string, p: Plan): AsyncGenerator<Json> {
  const responseId = nextId("resp");
  const base = { id: responseId, object: "response", created_at: Math.floor(Date.now() / 1000), model, status: "in_progress", output: [] as Json[] };
  await sleep(p.ttfbMs);
  let n = 0;
  yield { type: "response.created", sequence_number: n++, response: base };
  yield { type: "response.in_progress", sequence_number: n++, response: base };
  const output: Json[] = [];
  if (p.toolCall) {
    const item = { type: "function_call", id: nextId("fc"), call_id: nextId("call"), name: p.toolCall.name, arguments: "", status: "in_progress" };
    yield { type: "response.output_item.added", sequence_number: n++, output_index: 0, item };
    yield { type: "response.function_call_arguments.delta", sequence_number: n++, item_id: item.id, output_index: 0, delta: p.toolCall.args };
    yield { type: "response.function_call_arguments.done", sequence_number: n++, item_id: item.id, output_index: 0, arguments: p.toolCall.args };
    const done = { ...item, arguments: p.toolCall.args, status: "completed" };
    output.push(done);
    yield { type: "response.output_item.done", sequence_number: n++, output_index: 0, item: done };
  } else {
    const msgId = nextId("msg");
    const item = { type: "message", id: msgId, role: "assistant", status: "in_progress", content: [] };
    yield { type: "response.output_item.added", sequence_number: n++, output_index: 0, item };
    yield { type: "response.content_part.added", sequence_number: n++, item_id: msgId, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } };
    const parts = splitText(p.text, p.chunks);
    const gap = parts.length > 1 ? p.streamMs / (parts.length - 1) : p.streamMs;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await sleep(gap);
      yield { type: "response.output_text.delta", sequence_number: n++, item_id: msgId, output_index: 0, content_index: 0, delta: parts[i], logprobs: [] };
    }
    const text = parts.join("");
    yield { type: "response.output_text.done", sequence_number: n++, item_id: msgId, output_index: 0, content_index: 0, text, logprobs: [] };
    const part = { type: "output_text", text, annotations: [], logprobs: [] };
    yield { type: "response.content_part.done", sequence_number: n++, item_id: msgId, output_index: 0, content_index: 0, part };
    const done = { type: "message", id: msgId, role: "assistant", status: "completed", content: [part] };
    output.push(done);
    yield { type: "response.output_item.done", sequence_number: n++, output_index: 0, item: done };
  }
  yield { type: "response.completed", sequence_number: n++, response: { ...base, status: "completed", output, usage } };
}

async function* chatEvents(model: string, p: Plan): AsyncGenerator<Json | string> {
  const id = nextId("chatcmpl");
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Json, finish: string | null = null, extra: Json = {}) => ({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
  await sleep(p.ttfbMs);
  if (p.toolCall) {
    yield chunk({ role: "assistant", content: null, tool_calls: [{ index: 0, id: nextId("call"), type: "function", function: { name: p.toolCall.name, arguments: p.toolCall.args } }] });
    yield chunk({}, "tool_calls");
  } else {
    const parts = splitText(p.text, p.chunks);
    const gap = parts.length > 1 ? p.streamMs / (parts.length - 1) : p.streamMs;
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) await sleep(gap);
      yield chunk(i === 0 ? { role: "assistant", content: parts[i] } : { content: parts[i] });
    }
    yield chunk({}, "stop");
  }
  yield { id, object: "chat.completion.chunk", created, model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
  yield "[DONE]";
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of gen) out.push(item);
  return out;
}

function metricsText(): string {
  const lines = ["# TYPE fake_model_inflight gauge", `fake_model_inflight ${inflight}`];
  for (const [key, value] of counters) {
    const [name, labels] = key.includes("{") ? [key.slice(0, key.indexOf("{")), key.slice(key.indexOf("{"))] : [key, ""];
    lines.push(`fake_model_${name}_total${labels} ${value}`);
  }
  return lines.join("\n") + "\n";
}

Bun.serve({
  port: PORT,
  idleTimeout: 255,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/openai/, "");
    if (req.method === "GET" && (path === "/healthz" || path === "/")) return new Response("ok");
    if (req.method === "GET" && path === "/metrics") return new Response(metricsText());
    if (req.method === "GET" && path === "/stats") {
      return Response.json({ inflight, counters: Object.fromEntries(counters), arrivals: arrivals.length, lastToolNames, ledgerQueue: ledgerQueue.length });
    }
    if (req.method === "GET" && path === "/arrivals") {
      const since = Number(url.searchParams.get("since") ?? 0);
      return Response.json(arrivals.filter((a) => a.at >= since));
    }
    if (req.method === "GET" && path === "/tools") {
      const name = url.searchParams.get("name");
      if (!name) return Response.json([...toolDefs.keys()].sort());
      return Response.json([...toolDefs.entries()].filter(([n]) => n.endsWith(name)).map(([, d]) => d));
    }
    if (req.method === "GET" && path === "/v1/models") {
      return Response.json({ object: "list", data: [{ id: "fake", object: "model", owned_by: "loadtest" }] });
    }
    if (req.method !== "POST") return new Response("not found", { status: 404 });
    let body: Json;
    try {
      body = (await req.json()) as Json;
    } catch {
      return Response.json({ error: { message: "bad json" } }, { status: 400 });
    }
    const model = String(body.model ?? "fake");
    if (Array.isArray(body.tools)) rememberTools(body.tools as Json[]);
    if (path === "/v1/embeddings") {
      bump(`requests{kind="embeddings"}`);
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const dims = Number(body.dimensions ?? 1536);
      // encoding_format "base64" (the OpenAI SDK default) is little-endian float32.
      const vector = (index: number) => new Array(dims).fill(0).map((_, i) => ((i * 7 + index + 1) % 13) / 13);
      const encode = (v: number[]) => (body.encoding_format === "base64" ? Buffer.from(new Float32Array(v).buffer).toString("base64") : v);
      return Response.json({ object: "list", model, data: inputs.map((_, index) => ({ object: "embedding", index, embedding: encode(vector(index)) })), usage: { prompt_tokens: 1, total_tokens: 1 } });
    }
    if (path === "/v1/responses") {
      const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : ((body.input as Json[]) ?? []);
      const aux = isAuxiliary(body);
      const analysed = aux ? noDirective : analyse(input);
      const afterTool = analysed.afterTool;
      const directive = recordArrival(analysed.directive, "responses", afterTool);
      bump(`requests{kind="responses",directive="${directive ? "yes" : "no"}"}`);
      const p = plan(directive, afterTool, (body.tools as Json[]) ?? [], analysed.toolOutputs);
      ledger({ directive_id: directive?.id ?? null, step: analysed.ledgerStep, kind: "responses", aux, tool: p.toolCall?.name ?? null, at: new Date() });
      if (body.stream === false || body.stream === undefined) {
        const events = await collect(responsesEvents(model, p));
        return Response.json((events.at(-1) as Json).response);
      }
      return sse(responsesEvents(model, p), req.signal);
    }
    if (path === "/v1/chat/completions") {
      const messages = (body.messages as Json[]) ?? [];
      const aux = isAuxiliary(body);
      const analysed = aux ? noDirective : analyse(messages);
      const afterTool = analysed.afterTool;
      const directive = recordArrival(analysed.directive, "chat", afterTool);
      bump(`requests{kind="chat",directive="${directive ? "yes" : "no"}"}`);
      const p = plan(directive, afterTool, (body.tools as Json[]) ?? [], analysed.toolOutputs);
      ledger({ directive_id: directive?.id ?? null, step: analysed.ledgerStep, kind: "chat", aux, tool: p.toolCall?.name ?? null, at: new Date() });
      if (!body.stream) {
        await sleep(p.ttfbMs + p.streamMs);
        const message = p.toolCall
          ? { role: "assistant", content: null, tool_calls: [{ id: nextId("call"), type: "function", function: { name: p.toolCall.name, arguments: p.toolCall.args } }] }
          : { role: "assistant", content: p.text };
        return Response.json({ id: nextId("chatcmpl"), object: "chat.completion", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: p.toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      }
      return sse(chatEvents(model, p), req.signal);
    }
    bump(`unknown_paths`);
    return Response.json({ error: { message: `unsupported ${path}` } }, { status: 404 });
  },
});
console.log(`fake model server listening on :${PORT}`);
