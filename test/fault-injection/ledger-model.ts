import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Context } from "@temporalio/activity";
import type { Model, ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import {
  assistantMessage,
  functionCall,
  ScriptedModel,
  type ScriptedModelStep,
} from "@opengeni/testing/scripted-model";

/**
 * The fault-injection harness's fake model. It runs inside a real worker
 * process and appends one JSON line per event to this process's ledger file,
 * so the ledger survives SIGKILL (the kernel already holds every appended
 * line) and is readable by the harness while the process is stopped or cut
 * off from the network.
 *
 * The harness writes a directive into every user message it sends:
 *
 *   FI[key=<session key>.<message seq> ms=<stream ms> kind=plain|wait wait=<s>]
 *
 * A model call answers the latest directive in its input. `plain` streams for
 * `ms` and replies `ACK <key> <nonce>`; `wait` first calls the agent's
 * `wait_for_input` tool with `wait` seconds (a durable timer), and after the
 * wait ends replies like `plain`. The nonce is unique per model call, so the
 * committed reply names exactly which execution produced it.
 *
 * Ledger events: `model.start`, `model.end` (the reply was fully streamed),
 * `model.abandon` (the consumer stopped early: cancel, crash path, fencing),
 * each with the activity identity the engine gave the call (activity id,
 * workflow run id, attempt), which is the fencing generation of the turn.
 */

export type FaultDirective = {
  key: string;
  ms: number;
  kind: "plain" | "wait";
  waitSeconds: number;
};

export type LedgerEntry = {
  ev: "model.start" | "model.end" | "model.abandon" | "model.aux" | "process.start";
  t: number;
  proc: string;
  pid: number;
  key?: string;
  nonce?: string;
  step?: "tool" | "reply" | "no_tools" | "no_directive";
  activityId?: string | undefined;
  workflowId?: string | undefined;
  runId?: string | undefined;
  attempt?: number | undefined;
};

const DIRECTIVE = /FI\[key=([A-Za-z0-9_.-]+) ms=(\d+) kind=(plain|wait)(?: wait=(\d+))?\]/u;

export function parseDirective(text: string): FaultDirective | null {
  const match = DIRECTIVE.exec(text);
  if (!match) return null;
  return {
    key: match[1]!,
    ms: Number(match[2]),
    kind: match[3] as "plain" | "wait",
    waitSeconds: Number(match[4] ?? 30),
  };
}

export function formatDirective(directive: FaultDirective): string {
  return `FI[key=${directive.key} ms=${directive.ms} kind=${directive.kind}${
    directive.kind === "wait" ? ` wait=${directive.waitSeconds}` : ""
  }]`;
}

function itemText(item: unknown): string {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  const content = (item as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" ? String((part as { text?: unknown }).text ?? "") : "",
      )
      .join("\n");
  }
  return "";
}

/** The latest user item carrying a directive, and the items after it. */
export function latestDirective(
  input: unknown,
): { directive: FaultDirective; after: unknown[] } | null {
  const items: unknown[] = Array.isArray(input) ? input : [input];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index] as { role?: unknown } | string;
    if (typeof item === "object" && item !== null && item.role !== "user") continue;
    const directive = parseDirective(itemText(item));
    if (directive) return { directive, after: items.slice(index + 1) };
  }
  return null;
}

export class Ledger {
  private readonly file: string;
  constructor(
    dir: string,
    readonly proc: string,
  ) {
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${proc}.${process.pid}.jsonl`);
  }

  write(entry: Omit<LedgerEntry, "t" | "proc" | "pid">): void {
    appendFileSync(
      this.file,
      `${JSON.stringify({ t: Date.now(), proc: this.proc, pid: process.pid, ...entry })}\n`,
    );
  }
}

function activityIdentity(): Pick<LedgerEntry, "activityId" | "workflowId" | "runId" | "attempt"> {
  try {
    const info = Context.current().info;
    return {
      activityId: info.activityId,
      workflowId: info.workflowExecution?.workflowId,
      runId: info.workflowExecution?.runId,
      attempt: info.attempt,
    };
  } catch {
    return {};
  }
}

export class LedgerModel implements Model {
  constructor(private readonly ledger: Ledger) {}

  /** Auxiliary non-streamed calls (titles, summaries) are not turn effects. */
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    // Real providers return unique response ids; usage is keyed on them.
    return await new ScriptedModel([
      { id: `fi-aux-${crypto.randomUUID()}`, inputTokens: 1, outputText: "Fault injection" },
    ]).getResponse(request);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const found = latestDirective(request.input);
    const waitTool = (request.tools ?? []).find((tool) =>
      (tool as { name?: string }).name?.endsWith("wait_for_input"),
    ) as { name?: string } | undefined;
    if (!found || (request.tools ?? []).length === 0) {
      // Recorded so a turn that answered without its directive (no
      // directive in its input, or a call without tools) is visible.
      this.ledger.write({
        ev: "model.aux",
        ...(found ? { key: found.directive.key } : {}),
        step: (request.tools ?? []).length === 0 ? "no_tools" : "no_directive",
        ...activityIdentity(),
      });
      yield* new ScriptedModel([
        { id: `fi-aux-${crypto.randomUUID()}`, inputTokens: 1, outputText: "Fault injection" },
      ]).getStreamedResponse(request);
      return;
    }
    const { directive, after } = found;
    const waited = after.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        (item as { type?: unknown }).type === "function_call" &&
        String((item as { name?: unknown }).name ?? "").endsWith("wait_for_input"),
    );
    // 64 random bits: an 8-hex nonce (32 bits) collides about once in three
    // 8-hour runs (~56k model calls), which mismatched a reply to another
    // message's call.
    const nonce = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
    const identity = activityIdentity();
    let step: ScriptedModelStep;
    let kind: "tool" | "reply";
    if (directive.kind === "wait" && !waited && waitTool?.name) {
      kind = "tool";
      // A turn that answers a person must show a reply before it may wait.
      step = {
        id: `fi-${directive.key}-${nonce}`,
        inputTokens: 10,
        output: [
          assistantMessage(`Waiting on timer ${directive.key}`),
          functionCall(
            waitTool.name,
            { reason: `Fault timer ${directive.key}`, timeoutSeconds: directive.waitSeconds },
            `fi-wait-${nonce}`,
          ),
        ],
      };
    } else {
      kind = "reply";
      const chunkCount = Math.max(1, Math.ceil(directive.ms / 250));
      const text = `ACK ${directive.key} ${nonce}`;
      step = {
        id: `fi-${directive.key}-${nonce}`,
        inputTokens: 10,
        chunks: [...Array.from({ length: chunkCount - 1 }, () => "."), ` ${text}`],
        outputText: `${".".repeat(chunkCount - 1)} ${text}`,
        delayMs: Math.floor(directive.ms / chunkCount),
      };
    }
    this.ledger.write({ ev: "model.start", key: directive.key, nonce, step: kind, ...identity });
    let finished = false;
    try {
      yield* new ScriptedModel([step]).getStreamedResponse(request);
      finished = true;
    } finally {
      this.ledger.write({
        ev: finished ? "model.end" : "model.abandon",
        key: directive.key,
        nonce,
        step: kind,
        ...identity,
      });
    }
  }
}
