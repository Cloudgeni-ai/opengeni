import { dbSearchPath, getSettings } from "@opengeni/config";
import { createDb, databasePasswordFileOptions, databasePoolOptions } from "@opengeni/db";
import { createNatsEventBus } from "@opengeni/events";
import { createObservability } from "@opengeni/observability";
import { createProductionAgentRuntime } from "@opengeni/runtime";
import {
  createOpenGeniWorker,
  createOrchestratorWorkerRuntime,
  createWorkerWorkflowSignaler,
  resolveWorkerShutdownTiming,
  startInternalMaintenanceCadences,
} from "@opengeni/worker-bundle";
import type { Model, ModelRequest, ModelResponse, StreamEvent } from "@openai/agents";
import {
  assistantMessage,
  functionCall,
  latestExecCommandState,
  ScriptedModel,
  type ScriptedModelStep,
} from "./scripted-model";

const settings = getSettings();
const role = process.env.OPENGENI_WORKER_ROLE;
if (role !== "control" && role !== "turn") {
  throw new Error("OPENGENI_WORKER_ROLE must be 'control' or 'turn' for the E2E worker");
}
// Same database scoping as the production worker entry point: a deployment
// with a dedicated schema (OPENGENI_DB_SCHEMA) is reached through it.
const searchPath = dbSearchPath(settings);
const dbClient = createDb(settings.databaseUrl, {
  ...(searchPath ? { searchPath } : {}),
  rlsStrategy: settings.rlsStrategy,
  ...databasePoolOptions(settings),
  ...databasePasswordFileOptions(settings),
});
const bus = await createNatsEventBus(settings.natsUrl);
const model = scriptedModelForScenario(process.env.OPENGENI_TEST_SCENARIO ?? "default");
const runtime = createProductionAgentRuntime({ model });
const observability = createObservability(settings, { component: `e2e-worker-${role}` });
// OPENGENI_ORCHESTRATOR=postgres: the wiring createOpenGeniWorkerService uses
// (undefined with default settings).
const orchestrator = await createOrchestratorWorkerRuntime({
  role,
  settings,
  db: dbClient.db,
  observability,
  shutdownTiming: resolveWorkerShutdownTiming(role, settings),
});
const temporalSignaler = () => createWorkerWorkflowSignaler(settings, dbClient.db);
const workflowSignaler = orchestrator
  ? await orchestrator.createSignaler(temporalSignaler)
  : await temporalSignaler();
// The browser acceptance must include the same durable wake-repair owner as a
// production control worker. Starting only the raw Temporal pollers makes a
// committed Pause/Resume look successful while a lost immediate trigger is
// never repaired, stranding the resumed queue forever.
// OPENGENI_TEST_SANDBOX_REAPER=1 adds the sandbox reaper, the owner that
// settles a background command still running when its turn ended.
const wakeSchedule =
  role === "control" && orchestrator?.engines.temporal !== false
    ? await startInternalMaintenanceCadences({
        settings,
        observability,
        db: dbClient.db,
        jobs:
          process.env.OPENGENI_TEST_SANDBOX_REAPER === "1"
            ? ["session-workflow-wake-dispatcher", "sandbox-lease-reaper"]
            : ["session-workflow-wake-dispatcher"],
      })
    : null;
const { worker, connection } = await createOpenGeniWorker({
  role,
  settings,
  ...(orchestrator ? { orchestrator: orchestrator.worker } : {}),
  activityDependencies: {
    settings,
    db: dbClient.db,
    bus,
    runtime,
    observability,
    wakeSessionWorkflow: workflowSignaler.wakeSessionWorkflow,
    signalSessionAttemptQuiesced: workflowSignaler.signalSessionAttemptQuiesced,
    inspectSessionAttemptActivity: workflowSignaler.inspectSessionAttemptActivity,
    signalCodexCapacityWorkflow: workflowSignaler.signalCodexCapacityWorkflow,
    startSandboxReaperWorkflow: workflowSignaler.startSandboxReaperWorkflow,
    startVideoGenerationWorkflow: workflowSignaler.startVideoGenerationWorkflow,
    startRecordingWorkflow: workflowSignaler.startRecordingWorkflow,
    startDocumentIndexRound: workflowSignaler.startDocumentIndexRound,
  },
});

console.log(
  `Opengeni ${role} test worker listening on ${settings.temporalTaskQueue} ` +
    `(ownership=${settings.sandboxOwnershipEnabled} capture=${settings.workspaceCaptureEnabled} storage=${Boolean(settings.objectStorageEndpoint)})`,
);
try {
  await worker.run();
} finally {
  await Promise.allSettled([
    wakeSchedule?.close(),
    workflowSignaler.close(),
    orchestrator?.close(),
    bus.close(),
    dbClient.close(),
    connection.close(),
  ]);
}

function scriptedModelForScenario(scenario: string): Model {
  if (scenario === "child-wait-boundary") return new ChildWaitBoundaryModel();
  if (scenario === "background-command-wait") return new BackgroundCommandWaitModel();
  if (scenario === "held-wait-person-turn") return new HeldWaitPersonTurnModel();
  if (scenario === "held-wait-consumed-by-person-turn") {
    return new HeldWaitConsumedByPersonTurnModel();
  }
  if (scenario === "sandbox") {
    return new SandboxScriptedModel();
  }
  if (scenario === "directive") {
    return new DirectiveScriptedModel();
  }
  if (scenario === "browser-command-control") {
    return new BrowserCommandControlModel();
  }
  if (scenario === "session-usage-limit-restart") {
    return new SessionUsageLimitRestartModel(process.env.OPENGENI_TEST_USAGE_LIMIT_PHASE);
  }
  if (scenario === "slow") {
    return new ScriptedModel([
      {
        chunks: [
          "slow **stream**\n\n",
          "| Name | Value |\n| --- | --- |\n| inline code | `ok` |\n\n",
          "```ts\nconst ok = true;\n```\n\n",
          "still ",
          "running ",
          "long ",
          "enough ",
          "to interrupt",
        ],
        outputText:
          "slow **stream**\n\n| Name | Value |\n| --- | --- |\n| inline code | `ok` |\n\n```ts\nconst ok = true;\n```\n\nstill running long enough to interrupt",
        delayMs: 1_000,
      },
    ]);
  }
  return new ScriptedModel([
    {
      chunks: ["hello ", "from ", "e2e"],
      outputText: "hello from e2e",
    },
  ]);
}

/**
 * Task usage-limit crash/wake fixture. Each worker generation is a separate
 * process, so the phase comes from its environment: `hold` streams the main
 * turn until the test kills the worker (no usage is ever reported for it), and
 * `answer` replies with a priced 200-token response. Non-streamed auxiliary
 * calls (such as titles) cost one token so they never hold or dominate.
 */
class SessionUsageLimitRestartModel implements Model {
  constructor(private readonly phase: string | undefined) {}

  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return await new ScriptedModel([
      { inputTokens: 1, outputText: "Usage limit fixture" },
    ]).getResponse(request);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    const step: ScriptedModelStep =
      this.phase === "hold"
        ? {
            chunks: Array.from({ length: 6_000 }, () => "working "),
            outputText: "never finished",
            delayMs: 100,
          }
        : {
            inputTokens: 200,
            chunks: ["usage ", "limit ", "answer"],
            outputText: "usage limit answer",
          };
    yield* new ScriptedModel([step]).getStreamedResponse(request);
  }
}

class BrowserCommandControlModel implements Model {
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return await new ScriptedModel([browserCommandStepForRequest(request)]).getResponse(request);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([browserCommandStepForRequest(request)]).getStreamedResponse(request);
  }
}

function browserCommandStepForRequest(request: ModelRequest): ScriptedModelStep {
  const body = JSON.stringify(request.input ?? request);
  const latestHold = body.lastIndexOf("E2E HOLD");
  const latestFast = body.lastIndexOf("E2E FAST");
  if (latestHold >= 0 && latestHold > latestFast) {
    // The browser acceptance performs real autosaves, queue mutations, reloads,
    // and lost-response reconciliation before it cancels this call. Keep the
    // fixture alive for the whole finite test budget so queue rows cannot start
    // merely because a fast CI host reached the old synthetic stream boundary.
    const chunks = Array.from({ length: 6_000 }, (_, index) =>
      index === 0 ? "E2E HOLD ACTIVE " : "working ",
    );
    return {
      id: `browser-command-hold-${crypto.randomUUID()}`,
      chunks,
      outputText: chunks.join(""),
      delayMs: 50,
    };
  }
  if (latestFast >= 0) {
    return {
      id: `browser-command-fast-${crypto.randomUUID()}`,
      chunks: ["E2E ", "FAST ", "COMPLETE"],
      outputText: "E2E FAST COMPLETE",
      delayMs: 25,
    };
  }
  return {
    id: `browser-command-markdown-${crypto.randomUUID()}`,
    chunks: [
      "slow **stream**\n\n",
      "| Name | Value |\n| --- | --- |\n| inline code | `ok` |\n\n",
      "```ts\nconst ok = true;\n```\n\n",
      "still ",
      "running ",
      "long ",
      "enough ",
      "to interrupt",
    ],
    outputText:
      "slow **stream**\n\n| Name | Value |\n| --- | --- |\n| inline code | `ok` |\n\n```ts\nconst ok = true;\n```\n\nstill running long enough to interrupt",
    delayMs: 1_000,
  };
}

class SandboxScriptedModel implements Model {
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return await new ScriptedModel([sandboxStepForRequest(request)]).getResponse(request);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([sandboxStepForRequest(request)]).getStreamedResponse(request);
  }
}

function sandboxStepForRequest(request: ModelRequest): ScriptedModelStep {
  const body = JSON.stringify(request.input ?? request);
  const completionMarkers = [
    "sandbox-ok",
    "file-mounted-ok",
    "sandbox-view-image",
    "workbench-capture-e2e-complete",
  ];
  const execState = latestExecCommandState(body);
  if (execState?.status === "running") {
    return {
      output: [
        functionCall(
          "write_stdin",
          {
            session_id: execState.sessionId,
            chars: "",
            yield_time_ms: 10_000,
            max_output_tokens: 20_000,
          },
          `sandbox-shell-poll-${execState.sessionId}-${execState.occurrence}`,
        ),
      ],
    };
  }
  if (execState?.status === "exited") {
    if (completionMarkers.some((marker) => body.lastIndexOf(marker) > execState.index)) {
      return sandboxDoneStep();
    }
    return {
      chunks: ["sandbox command exited without its acceptance marker"],
      outputText: "sandbox command exited without its acceptance marker",
    };
  }
  if (completionMarkers.some((marker) => body.includes(marker))) {
    return sandboxDoneStep();
  }
  if (body.includes("workbench capture acceptance fixture")) {
    return workspaceCaptureShellStep();
  }
  if (body.includes("verify mounted image")) {
    return {
      output: [
        functionCall(
          "view_image",
          {
            path: "/workspace/files/e2e-image/sandbox-image.png",
          },
          "sandbox-view-image",
        ),
      ],
    };
  }
  if (body.includes("verify mounted file")) {
    return mountedFileShellStep();
  }
  return sandboxShellStep();
}

function workspaceCaptureShellStep(): ScriptedModelStep {
  return {
    output: [
      functionCall(
        "exec_command",
        {
          cmd: [
            "set -euo pipefail",
            "rm -rf api web",
            "mkdir -p api web",
            "git -C api init -q",
            "git -C api config user.email e2e@opengeni.dev",
            "git -C api config user.name 'Opengeni E2E'",
            "printf 'base api\\n' > api/app.txt",
            "git -C api add app.txt",
            "git -C api commit -qm base",
            "printf 'changed api\\n' > api/app.txt",
            "printf 'untracked api\\n' > api/notes.txt",
            "git -C web init -q",
            "git -C web config user.email e2e@opengeni.dev",
            "git -C web config user.name 'Opengeni E2E'",
            "printf 'rename me\\n' > web/old.txt",
            "printf 'delete me\\n' > web/deleted.txt",
            "git -C web add -A",
            "git -C web commit -qm base",
            "git -C web mv old.txt renamed.txt",
            "git -C web rm -q deleted.txt",
            "printf 'workbench-capture-e2e-complete\\n'",
          ].join("\n"),
          yield_time_ms: 10_000,
          max_output_tokens: 20_000,
        },
        "workbench-capture-e2e-shell",
      ),
    ],
  };
}

function sandboxShellStep(): ScriptedModelStep {
  return {
    output: [
      functionCall(
        "exec_command",
        {
          cmd: [
            "set -e",
            "terraform version",
            "checkov --version",
            "az version --output none",
            "gh --version",
            "git --version",
            "jq --version",
            "curl --version",
            'for root in /workspace/.opengeni/files /workspace/files; do if [ -d "$root" ]; then find "$root" -maxdepth 3 -type f -print -exec cat {} \\; ; fi; done',
            "mkdir -p repos/e2e/repo && echo sandbox-ok > repos/e2e/repo/agent-output.txt && cat repos/e2e/repo/agent-output.txt",
          ].join("\n"),
          yield_time_ms: 10_000,
          max_output_tokens: 20_000,
        },
        "sandbox-shell",
      ),
    ],
  };
}

function mountedFileShellStep(): ScriptedModelStep {
  return {
    output: [
      functionCall(
        "exec_command",
        {
          cmd: "set -e\ntest -d /workspace/.opengeni/files\nfind /workspace/.opengeni/files -maxdepth 3 -type f -print -exec cat {} \\;",
          yield_time_ms: 10_000,
          max_output_tokens: 20_000,
        },
        "sandbox-file-shell",
      ),
    ],
  };
}

function sandboxDoneStep(): ScriptedModelStep {
  return {
    chunks: ["sandbox ", "ok"],
    outputText: "sandbox ok",
  };
}

class ChildWaitBoundaryModel implements Model {
  private step(request: ModelRequest): ScriptedModelStep {
    const body = JSON.stringify(request.input);
    const isRoot = body.includes("CHILD_WAIT_PARENT_FIXTURE");
    const name = (suffix: string) =>
      request.tools.find((tool) => tool.name?.endsWith(suffix))?.name ?? `opengeni__${suffix}`;
    if (isRoot) {
      if (!body.includes("opengeni__session_create"))
        return {
          output: [
            functionCall(name("session_create"), {
              initialMessage: "CHILD_WAIT_CHILD_FIXTURE",
              sandboxBackend: "none",
              goal: {
                text: "Wait for the controlled deadline, then finish",
                successCriteria: "Deadline elapsed",
              },
            }),
          ],
        };
      return { outputText: "Parent is awaiting its child." };
    }
    if (!body.includes("opengeni__wait_for_input"))
      return {
        output: [
          functionCall(name("wait_for_input"), {
            reason: "Controlled child wait, work is not finished",
            timeoutSeconds: 40,
          }),
        ],
      };
    if (body.includes("session_wait_timeout") && !body.includes("opengeni__goal_complete"))
      return {
        output: [functionCall(name("goal_complete"), { evidence: "Controlled deadline elapsed" })],
      };
    return { outputText: "Child completed after its deadline." };
  }
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return new ScriptedModel([this.step(request)]).getResponse(request);
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([this.step(request)]).getStreamedResponse(request);
  }
}

/**
 * Wake-latency fixture. The first message names the case:
 * `BGWAIT mode=command sleep=<s> timeout=<s>` starts `sleep` as a background
 * command, then waits; `BGWAIT mode=deadline timeout=<s>` only waits. The turn
 * after the wait reports what woke it, so the test can time the wake.
 */
class BackgroundCommandWaitModel implements Model {
  private step(request: ModelRequest): ScriptedModelStep {
    const body = JSON.stringify(request.input ?? request);
    const spec = /BGWAIT mode=(command|deadline)(?: sleep=(\d+))? timeout=(\d+)/u.exec(body);
    if (!spec) return { outputText: "BGWAIT title" };
    const [, mode, sleepSeconds, timeoutSeconds] = spec;
    const waitName = request.tools.find((tool) => tool.name?.endsWith("wait_for_input"))?.name;
    // Auxiliary calls such as the session title carry no agent tools.
    if (!waitName) return { outputText: "Background wait fixture" };
    const items = Array.isArray(request.input) ? (request.input as unknown[]) : [];
    const called = (name: string) =>
      items.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          (item as { type?: unknown }).type === "function_call" &&
          (item as { name?: unknown }).name === name,
      );
    if (called(waitName)) {
      const woke = body.includes("session_wait_timeout") ? "timeout" : "input";
      return { outputText: `BGWAIT DONE ${woke}` };
    }
    if (mode === "command" && !called("exec_command")) {
      return {
        output: [
          functionCall("exec_command", {
            cmd: `sleep ${sleepSeconds ?? "5"}; echo bgwait-finished`,
            yield_time_ms: 250,
            // Deliberately backgrounded: without it, a command this short
            // finishes inside the exec_command call's finish floor.
            background: true,
            max_output_tokens: 200,
          }),
        ],
      };
    }
    return {
      output: [
        // A turn that answers a person must reply visibly before it waits.
        assistantMessage("Waiting for the fixture."),
        functionCall(waitName, {
          reason: "Waiting for the background command fixture.",
          timeoutSeconds: Number(timeoutSeconds),
        }),
      ],
    };
  }
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return new ScriptedModel([this.step(request)]).getResponse(request);
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([this.step(request)]).getStreamedResponse(request);
  }
}

/**
 * A goalless root spawns a child and waits for it. A person's question was
 * queued before the spawn, so it runs right after the wait and is answered
 * without waiting again. The child finishes only after its own 30 s wait
 * deadline, so its result always arrives after that answer turn has ended.
 */
class HeldWaitPersonTurnModel implements Model {
  private async step(request: ModelRequest): Promise<ScriptedModelStep> {
    const body = JSON.stringify(request.input);
    const name = (suffix: string) =>
      request.tools.find((tool) => tool.name?.endsWith(suffix))?.name ?? `opengeni__${suffix}`;
    if (body.includes("HELD_WAIT_ROOT_FIXTURE")) {
      if (!body.includes("opengeni__session_create")) {
        // Keep the first turn busy long enough for the person's question to be
        // queued before the child exists.
        await Bun.sleep(3_000);
        return {
          output: [
            functionCall(name("session_create"), {
              initialMessage: "HELD_WAIT_CHILD_FIXTURE",
              sandboxBackend: "none",
            }),
          ],
        };
      }
      if (!body.includes("opengeni__wait_for_input"))
        return {
          output: [
            // A person's turn must say something visible before it waits.
            assistantMessage("HELD_WAIT_STARTED: a child is counting; I'll wait for it."),
            functionCall(name("wait_for_input"), {
              reason: "Waiting for the child's count",
              timeoutSeconds: 600,
            }),
          ],
        };
      if (body.includes("worker session you spawned") || body.includes("child_terminal_result"))
        return { outputText: "HELD_WAIT_ROOT_FINAL: the child counted 25 customers." };
      return { outputText: "HELD_WAIT_STATUS_REPLY: the child is still counting." };
    }
    if (!body.includes("opengeni__wait_for_input"))
      return {
        output: [
          functionCall(name("wait_for_input"), {
            reason: "Controlled child delay before reporting",
            timeoutSeconds: 30,
          }),
        ],
      };
    return { outputText: "HELD_WAIT_CHILD_RESULT: 25 customers." };
  }
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return new ScriptedModel([await this.step(request)]).getResponse(request);
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([await this.step(request)]).getStreamedResponse(request);
  }
}

/**
 * The reverse ordering: the child's result is already pending when a person's
 * queued question is claimed, so the question turn consumes it. The root's
 * first turn spawns the child, then holds before `wait_for_input` until the
 * test writes the marker file named in the root prompt, which it does only
 * after the child result is pending and the question is queued.
 */
class HeldWaitConsumedByPersonTurnModel implements Model {
  private async step(request: ModelRequest): Promise<ScriptedModelStep> {
    const body = JSON.stringify(request.input);
    const name = (suffix: string) =>
      request.tools.find((tool) => tool.name?.endsWith(suffix))?.name ?? `opengeni__${suffix}`;
    if (body.includes("CONSUMED_WAIT_ROOT_FIXTURE")) {
      if (!body.includes("opengeni__session_create")) {
        return {
          output: [
            functionCall(name("session_create"), {
              initialMessage: "CONSUMED_WAIT_CHILD_FIXTURE",
              sandboxBackend: "none",
            }),
          ],
        };
      }
      if (!body.includes("opengeni__wait_for_input")) {
        const marker = /CONSUMED_WAIT_MARKER=([^\s"\\]+)/u.exec(body)?.[1];
        if (!marker) throw new Error("CONSUMED_WAIT_ROOT_FIXTURE requires a marker path");
        const deadline = Date.now() + 120_000;
        while (!(await Bun.file(marker).exists())) {
          if (Date.now() > deadline) throw new Error(`marker ${marker} was never written`);
          await Bun.sleep(250);
        }
        return {
          output: [
            // A person's turn must say something visible before it waits.
            assistantMessage("CONSUMED_WAIT_STARTED: a child is counting; I'll wait for it."),
            functionCall(name("wait_for_input"), {
              reason: "Waiting for the child's count",
              timeoutSeconds: 45,
            }),
          ],
        };
      }
      if (body.includes("session_wait_timeout"))
        return { outputText: "CONSUMED_WAIT_TIMEOUT_TURN: the wait timed out." };
      if (body.includes("worker session you spawned") || body.includes("child_terminal_result"))
        return { outputText: "CONSUMED_WAIT_ROOT_FINAL: the child counted 25 customers." };
      return { outputText: "CONSUMED_WAIT_STATUS_REPLY: the child is still counting." };
    }
    return { outputText: "CONSUMED_WAIT_CHILD_RESULT: 25 customers." };
  }
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return new ScriptedModel([await this.step(request)]).getResponse(request);
  }
  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([await this.step(request)]).getStreamedResponse(request);
  }
}

/**
 * Generic scripted driver for the secrets e2e harness (scripts/verify/secrets-e2e).
 * The latest user message carries `E2E-DIRECTIVE {"steps":[{"tool":"exec_command",
 * "args":{...}}]} E2E-END`. The model calls each tool in order and then answers
 * `E2E-REPORT {"tools":[...],"outputs":[...]}` with the tool names it was offered
 * and every step's output, so the harness can assert on both without a real model.
 */
class DirectiveScriptedModel implements Model {
  async getResponse(request: ModelRequest): Promise<ModelResponse> {
    return await new ScriptedModel([directiveStepForRequest(request)]).getResponse(request);
  }

  async *getStreamedResponse(request: ModelRequest): AsyncIterable<StreamEvent> {
    yield* new ScriptedModel([directiveStepForRequest(request)]).getStreamedResponse(request);
  }
}

type DirectiveStep = { tool: string; args: unknown };

function directiveItemText(item: unknown): string {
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

function directiveOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output)) return output.map(directiveOutputText).join("\n");
  if (output && typeof output === "object") {
    const text = (output as { text?: unknown }).text;
    if (typeof text === "string") return text;
  }
  return JSON.stringify(output ?? null);
}

function directiveStepForRequest(request: ModelRequest): ScriptedModelStep {
  const items: unknown[] = Array.isArray(request.input) ? request.input : [request.input];
  let start = -1;
  let steps: DirectiveStep[] = [];
  for (let index = items.length - 1; index >= 0 && start < 0; index -= 1) {
    const item = items[index] as { role?: unknown };
    if (item && typeof item === "object" && item.role !== "user") continue;
    const match = /E2E-DIRECTIVE\s*([\s\S]*?)\s*E2E-END/u.exec(directiveItemText(item));
    if (!match) continue;
    start = index;
    steps = (JSON.parse(match[1]!) as { steps: DirectiveStep[] }).steps;
  }
  if (start < 0)
    return { outputText: 'E2E-REPORT {"error":"no E2E-DIRECTIVE in the latest user message"}' };
  const after = items.slice(start + 1) as { type?: string; callId?: string; output?: unknown }[];
  const issued = after.filter(
    (item) => item.type === "function_call" && item.callId?.startsWith("e2e-step-"),
  );
  if (issued.length < steps.length) {
    const step = steps[issued.length]!;
    return {
      output: [
        functionCall(step.tool, step.args, `e2e-step-${issued.length}-${crypto.randomUUID()}`),
      ],
    };
  }
  const outputs = after
    .filter((item) => item.type === "function_call_result" && item.callId?.startsWith("e2e-step-"))
    .map((item) => directiveOutputText(item.output).slice(0, 8_000));
  const tools = (request.tools ?? []).map(
    (tool) => (tool as { name?: string; type?: string }).name ?? tool.type,
  );
  const report = `E2E-REPORT ${JSON.stringify({ tools, outputs })}`;
  return { outputText: report };
}
