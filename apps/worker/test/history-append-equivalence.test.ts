import { Agent, RunContext, type AgentInputItem, type RunItem } from "@openai/agents-core";
import { boundModelToolOutputItems } from "@opengeni/codex";
import {
  normalizeProtocolJsonValue,
  repairHistoryProtocolItems,
  TURN_OPERATIONAL_NOTICE_PREFIX,
} from "@opengeni/runtime";
import { expect, test } from "bun:test";
import { historyItemsOf } from "../../../packages/runtime/src/agent-loop/items";
import { RunState } from "../../../packages/runtime/src/agent-loop/run-state";
import { historyRows } from "../src/activities/agent-turn/history";
import { HistoryPrefixGuard } from "../src/activities/agent-turn/history-prefix";
import { UnsavedHistory } from "../src/activities/agent-turn/unsaved-history";

type Item = Record<string, unknown>;
type Row = { position: number; item: Item };

/**
 * A turn saves what its conversation gained, and applies the pairing rules to
 * that part only. It used to rebuild and repair the whole conversation at every
 * save. That computation stays here as the reference: both must write the same
 * rows at the same positions, whatever the run produced and whenever it saved.
 */
function referenceRows(
  conversation: Item[],
  savedCount: number,
  firstPosition: number,
  truncationTokens: number,
): { rows: Row[]; savedCount: number } {
  const repaired = repairHistoryProtocolItems(conversation);
  if (repaired.length <= savedCount) return { rows: [], savedCount };
  const rows: Row[] = [];
  for (const item of boundModelToolOutputItems(repaired.slice(savedCount), truncationTokens)) {
    if (item.type === "message" && item.role === "system") {
      const content = typeof item.content === "string" ? item.content : "";
      if (!content.startsWith(TURN_OPERATIONAL_NOTICE_PREFIX)) continue;
    }
    rows.push({ position: firstPosition + rows.length, item: normalizeProtocolJsonValue(item) });
  }
  return { rows, savedCount: repaired.length };
}

/** One run of a turn, saved both ways. Every save must write the same rows. */
class ComparedRun {
  readonly state: RunState;
  private readonly guard = new HistoryPrefixGuard();
  private readonly unsaved: UnsavedHistory;
  private savedCount: number;

  constructor(
    private readonly input: Item[],
    savedCount: number,
    private nextPosition: number,
    private readonly truncationTokens: number,
  ) {
    const items = input as unknown as AgentInputItem[];
    this.state = new RunState(new RunContext(), items, new Agent({ name: "test" }), null);
    this.unsaved = new UnsavedHistory(input, savedCount);
    this.guard.seed(input, savedCount, truncationTokens);
    this.savedCount = savedCount;
  }

  add(items: Item[], waiting: Item[] = []) {
    this.state.addResponse([
      ...items.map((rawItem) => ({ type: "tool_call_item", rawItem }) as unknown as RunItem),
      ...waiting.map((rawItem) => ({ type: "tool_approval_item", rawItem }) as unknown as RunItem),
    ]);
  }

  save(): Row[] {
    const reference = referenceRows(
      [...this.input, ...(historyItemsOf(this.state._generatedItems) as unknown as Item[])],
      this.savedCount,
      this.nextPosition,
      this.truncationTokens,
    );
    const conversation = this.state.history as unknown as Item[];
    // Also the comparison that guards saved items in production, on every save.
    this.guard.verify(conversation, this.truncationTokens);
    const items = [...this.unsaved.collect(conversation)];
    const rows = historyRows(items, {
      savedCount: this.savedCount,
      firstPosition: this.nextPosition,
      toolOutputTruncationTokens: this.truncationTokens,
    });
    expect(rows).toEqual(reference.rows);
    expect(this.savedCount + items.length).toBe(reference.savedCount);
    this.guard.acknowledge(this.guard.identify(items, this.truncationTokens));
    this.unsaved.markSaved();
    this.savedCount += items.length;
    this.nextPosition += rows.length;
    return rows;
  }
}

const text = (role: string, content: string, extra: Item = {}): Item => ({
  type: "message",
  role,
  content: [{ type: role === "assistant" ? "output_text" : "input_text", text: content }],
  ...extra,
});
const reasoning = (id: string): Item => ({
  type: "reasoning",
  id,
  content: [],
  providerData: { encrypted_content: `opaque-${id}` },
});
const call = (callId: string, args = "{}"): Item => ({
  type: "function_call",
  callId,
  name: "lookup",
  arguments: args,
});
const result = (callId: string, output: string): Item => ({
  type: "function_call_result",
  callId,
  name: "lookup",
  status: "completed",
  output: { type: "text", text: output },
});
const search = (callId: string): Item => ({
  type: "tool_search_call",
  status: "completed",
  arguments: { query: "mail" },
  providerData: { call_id: callId, execution: "client" },
});
const searchResult = (callId: string): Item => ({
  type: "tool_search_output",
  status: "completed",
  tools: [],
  providerData: { call_id: callId, execution: "client" },
});
const hosted = (id: string): Item => ({
  type: "hosted_tool_call",
  id,
  name: "web_search_call",
  status: "completed",
  output: undefined,
  providerData: { type: "web_search_call", id },
});

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1_664_525 + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
  return {
    chance: (share: number) => next() < share,
    int: (max: number) => Math.floor(next() * max),
  };
}

test("saves the same rows as repairing the whole conversation each time, on random turns", () => {
  const seen: Record<string, number> = {};
  const count = (kind: string) => (seen[kind] = (seen[kind] ?? 0) + 1);

  for (let seed = 1; seed <= 600; seed++) {
    const rng = random(seed);
    const truncationTokens = rng.chance(0.3) ? 16 : 4_000;
    let ids = 0;
    const usedCallIds: string[] = [];
    const callId = () => {
      if (usedCallIds.length > 0 && rng.chance(0.1)) {
        count("a call id used again");
        return usedCallIds[rng.int(usedCallIds.length)]!;
      }
      return `call-${++ids}`;
    };
    const output = () => {
      if (!rng.chance(0.2)) return "found";
      if (truncationTokens === 16) count("an output cut to its limit");
      return "long output ".repeat(100);
    };
    /** A call and its result; `extra` puts other items between them. */
    const finished = (id: string): [Item, Item] => {
      usedCallIds.push(id);
      if (rng.chance(0.2)) {
        count("a tool search with its result");
        return [search(id), searchResult(id)];
      }
      return [call(id), result(id, output())];
    };
    const stored: Item[] = [];
    const loaded = () => stored.map((item) => JSON.parse(JSON.stringify(item)) as Item);

    // What the chat held before the turn.
    const before: Item[] = [text("user", "Hello")];
    for (let i = 0; i < rng.int(4); i++) {
      before.push(reasoning(`rs-old-${i}`), ...finished(callId()), text("assistant", "Done."));
    }
    if (rng.chance(0.2)) {
      count("a call without a result from before the turn");
      before.splice(rng.int(before.length) + 1, 0, reasoning("rs-lost"), call("call-lost"));
    }
    stored.push(...repairHistoryProtocolItems(before));
    let input = [...before, text("user", "Go on")];
    if (rng.chance(0.2)) {
      input.push({ type: "message", role: "system", content: "Only for this attempt" });
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const run = new ComparedRun(input, stored.length, stored.length, truncationTokens);
      const save = () => stored.push(...run.save().map((row) => row.item));
      let waiting: Item[] = [];
      for (let step = 0; step < 1 + rng.int(6); step++) {
        const items: Item[] = [];
        if (rng.chance(0.4)) items.push(reasoning(`rs-${attempt}-${step}`));
        if (rng.chance(0.4)) items.push(text("assistant", `Step ${step}`));
        if (rng.chance(0.2)) items.push(hosted(`ws-${attempt}-${step}`));
        const calls = Array.from({ length: 1 + rng.int(3) }, () => finished(callId()));
        if (calls.length > 1) count("parallel calls");
        if (rng.chance(0.15)) {
          // The run ends here: these calls wait for a person, or were stopped.
          count("open calls beside finished ones");
          waiting = Array.from({ length: 1 + rng.int(2) }, () => call(`call-${++ids}`));
          run.add(
            [
              ...items,
              ...calls.map(([made]) => made),
              ...(rng.chance(0.5) ? [reasoning("rs-open")] : []),
              ...waiting,
              ...calls.map(([, settled]) => settled).reverse(),
            ],
            waiting,
          );
          break;
        }
        run.add([
          ...items,
          ...calls.map(([made]) => made),
          ...(rng.chance(0.5) ? calls : calls.toReversed()).map(([, settled]) => settled),
        ]);
        if (rng.chance(0.7)) save();
        else count("a step saved together with a later one");
      }
      if (waiting.length === 0) {
        const cutOff = rng.chance(0.3);
        if (cutOff) count("a reply cut off halfway");
        run.add([
          ...(rng.chance(0.5) ? [reasoning(`rs-${attempt}-end`)] : []),
          text("assistant", "Here it", cutOff ? { status: "incomplete" } : {}),
        ]);
      }
      // A worker that is shut down here never saves its last steps.
      if (rng.chance(0.2)) count("a worker shut down before a save");
      else save();

      // The next attempt reads what was saved. Calls that waited come back with
      // their results as part of its input.
      if (waiting.length > 0) count("an open call that returns with its result");
      input = [
        ...loaded(),
        ...waiting.flatMap((open) => {
          usedCallIds.push(open.callId as string);
          return [open, result(open.callId as string, output())];
        }),
        text("user", "Next"),
      ];
    }
  }

  expect(Object.keys(seen).toSorted()).toEqual([
    "a call id used again",
    "a call without a result from before the turn",
    "a reply cut off halfway",
    "a step saved together with a later one",
    "a tool search with its result",
    "a worker shut down before a save",
    "an open call that returns with its result",
    "an output cut to its limit",
    "open calls beside finished ones",
    "parallel calls",
  ]);
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(50);
});

test("a call id that was only used by a call without a result can still be used", () => {
  // Repairing the whole conversation would pair the lost call with the new
  // result, and so change what is saved already. Such a call never reaches a
  // run: the conversation is repaired when it is read.
  const unsaved = new UnsavedHistory([text("user", "Go"), call("call-1")], 1);
  const conversation = [text("user", "Go"), call("call-1"), call("call-1"), result("call-1", "ok")];
  expect(unsaved.collect(conversation)).toEqual([call("call-1"), result("call-1", "ok")]);
});
