import {
  AGENT_STEP_PHASE_BUCKETS,
  agentToolMetricFamily,
  type AgentToolMetricFamily,
  type Observability,
} from "@opengeni/observability";
import type { AgentToolCallTimingEvent } from "@opengeni/runtime";

/** Every bound is one more series per tool family and phase, so the per-call
 * metric keeps fewer than the step metric. */
const AGENT_TOOL_CALL_PHASE_BUCKETS = [0.005, 0.025, 0.1, 0.5, 2.5, 10, 60];

/**
 * Where one agent step goes, from a model response's end to the next model
 * request's dispatch, measured on the producer side of one stream with one
 * clock. The phases are exclusive and add up to `total`:
 *
 *   - `response_processing` — the SDK turns the response into run items and
 *     streams them, up to the tool gate, apart from `catalog_wait`.
 *   - `catalog_wait` — inside that, resolving called tools the request did not
 *     list, which can wait for the remote tool catalog.
 *   - `call_durability` — the gate: the response's tool calls are made
 *     durable before any of them runs.
 *   - `tool_wait` — the gate's release to the first tool start (argument
 *     parsing, approval policy, ordering).
 *   - `tool_execution` — the first tool start to the last tool end.
 *   - `after_tools` — the last tool end (or the gate, without tools) to the
 *     next model request's entry: output handling and the run loop.
 *   - `pre_dispatch` — that entry to the literal provider dispatch (split
 *     further by `opengeni_model_request_pre_dispatch_stage_seconds`).
 *
 * Each tool call is split too (`opengeni_agent_tool_call_phase_seconds`):
 * `wait` (gate release to its start), `run` (its start to its end), the
 * routed sandbox phases inside the run (`sandbox_route`, `sandbox_admission`,
 * `sandbox_snapshot_wait`, `sandbox_provider`, `sandbox_settlement`,
 * `sandbox_other`, each summed per operation, so overlapping operations can
 * add up to more than the run), `wrapper` (the run minus the wall time in
 * which any of its routed operations was running, for calls that used the
 * sandbox), `sibling_wait` (its end to the step's last tool end) and, on the
 * consumer side, `output_persistence`.
 *
 * A call's `family` is the one the consumer derives from the stored call
 * (`noteToolCallFamily`), so every phase of one call carries one label;
 * before that note, it falls back to the tool name alone.
 *
 * Diagnostics only: no method throws, and nothing here waits.
 */
export type AgentStepPhase =
  | "response_processing"
  | "catalog_wait"
  | "call_durability"
  | "tool_wait"
  | "tool_execution"
  | "after_tools"
  | "pre_dispatch"
  | "total";

type StepTools = "none" | "shell" | "apply_patch" | "other" | "mixed";

type OpenCall = { family: AgentToolMetricFamily; startedAt: number; endedAt: number | null };

type OpenStep = {
  responseAt: number;
  gateEnteredAt: number | null;
  gateReleasedAt: number | null;
  firstToolStartAt: number | null;
  lastToolEndAt: number | null;
  modelEntryAt: number | null;
  /** Tool resolutions under way, since when, and their wall time so far. */
  resolving: number;
  resolvingSince: number;
  catalogWaitMs: number;
  calls: Map<string, OpenCall>;
};

/** Bound on calls kept open and families noted; the oldest goes first. */
const MAX_OPEN_CALLS = 512;

function setBounded<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  if (map.size >= MAX_OPEN_CALLS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export class AgentStepTiming {
  private readonly now: () => number;
  private step: OpenStep | null = null;
  /** Calls started and not yet ended, inside or outside a step. */
  private readonly calls = new Map<string, OpenCall>();
  /** The consumer's family for calls of the stream, by call id. */
  private readonly families = new Map<string, AgentToolMetricFamily>();

  constructor(
    private readonly observability: Pick<Observability, "observeHistogram">,
    options: { now?: () => number } = {},
  ) {
    this.now = options.now ?? (() => performance.now());
  }

  /** Producer: a model response ended. A new step starts here. */
  onModelResponse(): void {
    this.guard(() => {
      this.step = {
        responseAt: this.now(),
        gateEnteredAt: null,
        gateReleasedAt: null,
        firstToolStartAt: null,
        lastToolEndAt: null,
        modelEntryAt: null,
        resolving: 0,
        resolvingSince: 0,
        catalogWaitMs: 0,
        calls: new Map(),
      };
    });
  }

  /** Consumer: a stored tool call's metric family (its id is the SDK call id). */
  noteToolCallFamily(callId: string, family: AgentToolMetricFamily): void {
    this.guard(() => {
      setBounded(this.families, callId, family);
      const open = this.calls.get(callId);
      if (open) open.family = family;
    });
  }

  /** Producer: the response's tool gate was entered. */
  onToolGateEnter(): void {
    this.guard(() => {
      if (this.step && this.step.gateEnteredAt === null) this.step.gateEnteredAt = this.now();
    });
  }

  /** Producer: the response's tool calls are durable; its tools may run. */
  onToolGateRelease(): void {
    this.guard(() => {
      const step = this.step;
      if (step && step.gateEnteredAt !== null && step.gateReleasedAt === null)
        step.gateReleasedAt = this.now();
    });
  }

  onToolCall(event: AgentToolCallTimingEvent): void {
    this.guard(() => {
      const at = this.now();
      if (event.kind === "resolve_start" || event.kind === "resolve_end") {
        const step = this.step;
        if (!step || step.gateEnteredAt !== null) return;
        if (event.kind === "resolve_start") {
          if (step.resolving === 0) step.resolvingSince = at;
          step.resolving += 1;
        } else if (step.resolving > 0) {
          step.resolving -= 1;
          if (step.resolving === 0) step.catalogWaitMs += Math.max(0, at - step.resolvingSince);
        }
        return;
      }
      if (event.kind === "start") {
        const call: OpenCall = {
          family: this.families.get(event.callId) ?? agentToolMetricFamily(null, event.toolName),
          startedAt: at,
          endedAt: null,
        };
        setBounded(this.calls, event.callId, call);
        const step = this.step;
        if (step && step.modelEntryAt === null) {
          step.firstToolStartAt ??= at;
          step.calls.set(event.callId, call);
          if (step.gateReleasedAt !== null)
            this.observeCall(call.family, "wait", at - step.gateReleasedAt);
        }
        return;
      }
      const call = this.calls.get(event.callId);
      if (!call) return;
      this.calls.delete(event.callId);
      this.families.delete(event.callId);
      call.endedAt = at;
      const runMs = at - call.startedAt;
      this.observeCall(call.family, "run", runMs);
      const sandbox = event.sandbox;
      if (sandbox && sandbox.operations > 0) {
        for (const [phase, ms] of Object.entries(sandbox.phasesMs)) {
          if (typeof ms === "number") this.observeCall(call.family, `sandbox_${phase}`, ms);
        }
        this.observeCall(call.family, "wrapper", runMs - sandbox.routedMs);
      }
      const step = this.step;
      if (step && step.calls.get(event.callId) === call) {
        step.lastToolEndAt = Math.max(step.lastToolEndAt ?? at, at);
      }
    });
  }

  /** Producer: the SDK entered the next model request. */
  onModelEntry(point: "model_entry" | "transport" = "model_entry"): void {
    if (point !== "model_entry") return;
    this.guard(() => {
      if (this.step && this.step.modelEntryAt === null) this.step.modelEntryAt = this.now();
    });
  }

  /** Producer: the next model request left this process. The step ends here. */
  onDispatch(): void {
    this.guard(() => {
      const step = this.step;
      if (!step || step.modelEntryAt === null) return;
      this.step = null;
      const at = this.now();
      const tools = stepTools(new Set([...step.calls.values()].map((call) => call.family)));
      const marks: Array<[number | null, AgentStepPhase]> = [
        [step.responseAt, "response_processing"],
        [step.gateEnteredAt, "call_durability"],
        [step.gateReleasedAt, step.firstToolStartAt === null ? "after_tools" : "tool_wait"],
        [step.firstToolStartAt, "tool_execution"],
        [step.lastToolEndAt, "after_tools"],
        [step.modelEntryAt, "pre_dispatch"],
      ];
      const present = marks.filter((mark): mark is [number, AgentStepPhase] => mark[0] !== null);
      const phaseMs = new Map<AgentStepPhase, number>();
      for (let i = 0; i < present.length; i += 1) {
        const [start, phase] = present[i]!;
        const end = i + 1 < present.length ? present[i + 1]![0] : at;
        phaseMs.set(phase, (phaseMs.get(phase) ?? 0) + Math.max(0, end - start));
      }
      // Tool resolution happens while the response is processed.
      const catalogWaitMs = Math.min(step.catalogWaitMs, phaseMs.get("response_processing") ?? 0);
      if (catalogWaitMs > 0) {
        phaseMs.set("response_processing", phaseMs.get("response_processing")! - catalogWaitMs);
        phaseMs.set("catalog_wait", catalogWaitMs);
      }
      for (const [phase, ms] of phaseMs) this.observeStep(tools, phase, ms);
      this.observeStep(tools, "total", at - step.responseAt);
      const lastEnd = step.lastToolEndAt;
      if (lastEnd !== null) {
        for (const call of step.calls.values()) {
          if (call.endedAt !== null)
            this.observeCall(call.family, "sibling_wait", lastEnd - call.endedAt);
        }
      }
    });
  }

  /** Consumer: a tool call's output event was made durable in this long. */
  onOutputPersisted(family: AgentToolMetricFamily, durationMs: number): void {
    this.guard(() => this.observeCall(family, "output_persistence", durationMs));
  }

  private observeStep(tools: StepTools, phase: AgentStepPhase, ms: number): void {
    this.observability.observeHistogram({
      name: "opengeni_agent_step_phase_seconds",
      help: "Seconds of one agent step, from a model response's end to the next model request's dispatch, by exclusive phase; total is the whole step. tools is the step's tool family (none, shell, apply_patch, other or mixed).",
      buckets: AGENT_STEP_PHASE_BUCKETS,
      labels: { tools, phase },
      value: Math.max(0, ms) / 1_000,
    });
  }

  private observeCall(family: AgentToolMetricFamily, phase: string, ms: number): void {
    if (!Number.isFinite(ms)) return;
    this.observability.observeHistogram({
      name: "opengeni_agent_tool_call_phase_seconds",
      help: "Seconds of one agent tool call by phase: wait, run, the routed sandbox phases inside the run (sandbox_*, summed per operation), wrapper (run minus the time routed operations were running), sibling_wait and output_persistence.",
      buckets: AGENT_TOOL_CALL_PHASE_BUCKETS,
      labels: { family, phase },
      value: Math.max(0, ms) / 1_000,
    });
  }

  private guard(fn: () => void): void {
    try {
      fn();
    } catch {
      // Metrics never affect a model call or a tool call.
    }
  }
}

function stepTools(families: ReadonlySet<AgentToolMetricFamily>): StepTools {
  if (families.size === 0) return "none";
  if (families.size > 1) return "mixed";
  const [family] = families;
  return family === "shell" || family === "apply_patch" ? family : "other";
}
