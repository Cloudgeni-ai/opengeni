// bun cpu.ts <root> [model calls]: one turn's history work with the root's own code, without model or database.
import { join } from "node:path";
const [root, n = "300"] = process.argv.slice(2);
const { RunState } = await import(join(root!, "packages/runtime/src/agent-loop/run-state.ts"));
const { createTurnHistorySink } = await import(join(root!, "apps/worker/src/activities/agent-turn/history-sink.ts"));
const { Agent, RunContext } = await import(Bun.resolveSync("@openai/agents-core", join(root!, "packages/runtime")));
const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: "Go" }] }];
const state = new RunState(new RunContext(), input, new Agent({ name: "cpu" }), null);
const sink = createTurnHistorySink({
  db: {}, observability: { warn() {}, incrementCounter() {} },
  accountId: "a", workspaceId: "w", sessionId: "s", attemptId: "t",
  getTurnId: () => "turn", getExecutionGeneration: () => 1, getStream: () => ({ state }),
  getModelRunSettings: () => ({ modelToolOutputTruncationTokens: 10_000 }),
  media: { retainNativeGeneratedImagesFromHistory: async () => {}, retainedScreenshotReceiptsByCallId: new Map(), generatedImageReceiptsByProviderItemId: new Map() },
} as any);
sink.seedHistory([...state.history], 0);
const save = () => sink.reconcileConversationTruth({ requireDurable: true, persist: async () => true });
const words = "The quick brown fox jumps over the lazy dog. ";
Bun.gc(true);
const before = process.cpuUsage(); const t0 = performance.now(); let requests = 0;
for (let i = 0; i < Number(n); i++) {
  requests += [...state.history].length; // the next request reads the conversation
  await save(); // before the request
  await save(); // with the response's usage
  const callId = `call-${i}`;
  const items = [
    { type: "function_call", callId, name: "exec", arguments: JSON.stringify({ cmd: words.repeat(4), i }) },
    { type: "function_call_result", callId, name: "exec", status: "completed", output: { type: "text", text: words.repeat(40) } },
  ].map((rawItem) => ({ type: "tool_call_item", rawItem }));
  if (state.addResponse) state.addResponse(items); else state._generatedItems = [...state._generatedItems, ...items];
  await save(); await save(); await save(); // the result, its batch, the next check
}
const cpu = process.cpuUsage(before);
console.log(JSON.stringify({ calls: Number(n), saved: sink.persistedHistoryCount, cpuMs: Math.round((cpu.user + cpu.system) / 1000), wallMs: Math.round(performance.now() - t0), requests }));
process.exit(0);
