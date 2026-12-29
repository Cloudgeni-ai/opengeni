// In-band fault legibility (the failure-visibility doctrine's in-band plane):
//   - G2: `renderSelfhostedFault` renders every fault class into the four mandatory
//     fields with a CORRECT retry verdict, and the routing proxy surfaces it as the
//     `exec_command` result instead of the SDK's misleading "Please try again".
//   - G5: PAYLOAD_TOO_LARGE is typed (a distinguishing flag) and rendered with the
//     size wall + recovery moves.
//   - G3-remnant: a PRE-SEND (never-sent) offline synthesis is retried for ANY op
//     (provably not executed), while an ambiguous post-send fault is not.

import { describe, expect, test } from "bun:test";
import { type ControlRequest, ErrorCode } from "@opengeni/agent-proto";
import {
  ComputeWakeGate,
  type ControlRpc,
  FakeOpRunner,
  InMemoryOpStreamTransport,
  type RoutableBackendSession,
  type SelfhostedRetryClock,
  NatsControlRpc,
  RoutingMutationOutcomeUnknownError,
  RoutingSandboxSession,
  RoutingUnsupportedError,
  SelfhostedControlError,
  SelfhostedSession,
  SELFHOSTED_NEVER_SENT_MAX_RETRIES,
  agentErrorToControlError,
  decideSelfhostedRetry,
  offlineAgentError,
  offlineControlResponse,
  renderSelfhostedFault,
  connectionReplacedAgentError,
  selfhostedFaultClass,
  SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES,
  timeoutAgentError,
  FAULT_FIELD_WHAT_HAPPENED,
  FAULT_FIELD_WHICH_LAYER,
  FAULT_FIELD_WHAT_PRESERVED,
  FAULT_FIELD_WHAT_TO_TRY,
} from "../src/sandbox";
import { isConnectedMachineOutcomeUnknownOutput } from "@opengeni/sdk";
import { commandOutcomeUnknownAfterReplacementAgentError } from "../src/sandbox/selfhosted/control-rpc";

const WS = "11111111-1111-1111-1111-111111111111";
const AGENT = "agent-abc";
const CONNECTION_INSTANCE = "connection-fault";
const RELAY = { host: "relay.test", port: 443, tls: true } as const;
const ALL_FIELDS = [
  FAULT_FIELD_WHAT_HAPPENED,
  FAULT_FIELD_WHICH_LAYER,
  FAULT_FIELD_WHAT_PRESERVED,
  FAULT_FIELD_WHAT_TO_TRY,
];

function mapped(code: ErrorCode, message = "", detail: Record<string, string> = {}) {
  return agentErrorToControlError({ code, message, retryable: false, detail });
}
function offlineErr(neverSent: boolean): SelfhostedControlError {
  return agentErrorToControlError(offlineAgentError(undefined, neverSent));
}

describe("renderSelfhostedFault — every fault class carries all four fields", () => {
  test.each(["control_delivery_expired", "control_delivery_conflict"])(
    "%s preserves uncertain execution instead of claiming the command failed",
    (failure) => {
      const error = mapped(ErrorCode.ERROR_CODE_PROTOCOL, "delivery refused", {
        failure_code: failure,
        outcome_unknown: "true",
      });
      const rendered = renderSelfhostedFault(error);
      for (const field of ALL_FIELDS) expect(rendered).toContain(field);
      expect(rendered).toContain("may have executed or may still be running");
      expect(rendered).toContain("inspect the command or its effects before retrying");
      expect(rendered).not.toContain("command failed");
      expect(error.retryable).toBe(false);
      expect(error.neverSent).toBe(false);
    },
  );

  const cases: Record<string, SelfhostedControlError> = {
    "offline (never-sent)": offlineErr(true),
    "offline (ambiguous)": offlineErr(false),
    draining: mapped(ErrorCode.ERROR_CODE_DRAINING),
    consent: mapped(ErrorCode.ERROR_CODE_CONSENT_REQUIRED),
    payload: mapped(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE, "", {
      op: "exec",
      encoded_bytes: "1500000",
      max_payload: "1048576",
    }),
    reconnecting: agentErrorToControlError(timeoutAgentError()),
    notFound: mapped(ErrorCode.ERROR_CODE_NOT_FOUND, "no such file: /x"),
    fenced: mapped(ErrorCode.ERROR_CODE_FENCED),
    os: mapped(ErrorCode.ERROR_CODE_OS, "disk write failed"),
  };

  for (const [name, error] of Object.entries(cases)) {
    test(`${name}: all four fields present, never an empty rendering`, () => {
      const out = renderSelfhostedFault(error);
      expect(out.length).toBeGreaterThan(0);
      for (const field of ALL_FIELDS) {
        expect(out).toContain(field);
      }
      // The typed wire code is always folded in (typed code + plain language).
      expect(out).toContain("control code ERROR_CODE_");
    });
  }
});

describe("renderSelfhostedFault — the retry verdict is correct per class", () => {
  test("offline (never-sent): nothing ran; do NOT suggest a blind retry", () => {
    const out = renderSelfhostedFault(offlineErr(true));
    expect(out).toContain("nothing ran");
    expect(out.toLowerCase()).toContain("offline");
    expect(out.toLowerCase()).toContain("will not help");
  });

  test("offline (ambiguous): the effect is unknown; check before re-running", () => {
    const out = renderSelfhostedFault(offlineErr(false)).toLowerCase();
    expect(out).toContain("may or may not have run");
    expect(out).toContain("re-running");
  });

  test("draining: nothing ran; retryable shortly", () => {
    const out = renderSelfhostedFault(mapped(ErrorCode.ERROR_CODE_DRAINING)).toLowerCase();
    expect(out).toContain("nothing ran");
    expect(out).toContain("try again shortly");
  });

  test("consent: not retryable — must be granted on the machine", () => {
    const out = renderSelfhostedFault(mapped(ErrorCode.ERROR_CODE_CONSENT_REQUIRED)).toLowerCase();
    expect(out).toContain("consent");
    expect(out).toContain("keep failing");
  });

  test("payload: cites the sizes, says dropped whole, gives the recovery moves", () => {
    const out = renderSelfhostedFault(
      mapped(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE, "", {
        encoded_bytes: "1500000",
        max_payload: "1048576",
      }),
    );
    expect(out).toContain("1500000");
    expect(out).toContain("1048576");
    expect(out).toContain("dropped whole");
    expect(out.toLowerCase()).toContain("/tmp/out.log");
    expect(out).toContain("head -c");
  });

  test("reconnecting: ambiguous — check effects before re-running", () => {
    const out = renderSelfhostedFault(agentErrorToControlError(timeoutAgentError())).toLowerCase();
    expect(out).toContain("may or may not have run");
  });

  test("never renders the SDK's misleading wrapper phrasing", () => {
    for (const error of [
      offlineErr(true),
      mapped(ErrorCode.ERROR_CODE_CONSENT_REQUIRED),
      mapped(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE),
    ]) {
      expect(renderSelfhostedFault(error)).not.toContain("Please try again");
    }
  });
});

describe("selfhostedFaultClass — the out-of-band class taxonomy + infra filter", () => {
  const expectations: Array<[ErrorCode, string, boolean]> = [
    [ErrorCode.ERROR_CODE_AGENT_OFFLINE, "offline", true],
    [ErrorCode.ERROR_CODE_DRAINING, "draining", true],
    [ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE, "payload_too_large", true],
    [ErrorCode.ERROR_CODE_TIMEOUT, "reconnecting", true],
    [ErrorCode.ERROR_CODE_OS, "os", true],
    [ErrorCode.ERROR_CODE_STREAM, "stream", true],
    [ErrorCode.ERROR_CODE_PROTOCOL, "protocol", true],
    // Semantic misses + routing — NOT infrastructure faults.
    [ErrorCode.ERROR_CODE_NOT_FOUND, "not_found", false],
    [ErrorCode.ERROR_CODE_CONSENT_REQUIRED, "consent", false],
    [ErrorCode.ERROR_CODE_FENCED, "fenced", false],
  ];

  for (const [code, expectedClass, isInfra] of expectations) {
    test(`${expectedClass}: class + infra=${isInfra}`, () => {
      const cls = selfhostedFaultClass(mapped(code));
      expect(cls).toBe(expectedClass);
      expect(SELFHOSTED_INFRASTRUCTURE_FAULT_CLASSES.has(cls)).toBe(isInfra);
    });
  }
});

describe("G5 — PAYLOAD_TOO_LARGE is a typed, distinguishable fault", () => {
  test("agentErrorToControlError sets the payloadTooLarge flag", () => {
    const err = mapped(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE);
    expect(err.payloadTooLarge).toBe(true);
    expect(err.code).toBe(ErrorCode.ERROR_CODE_PAYLOAD_TOO_LARGE);
    expect(err.retryable).toBe(false);
  });
});

describe("G3-remnant — never-sent retry safety in the pure policy", () => {
  const NON_READONLY = ["exec", "git", "fsWrite", "fsMove"];

  test("a never-sent offline fault is retried for ANY op kind (provably not executed)", () => {
    const error = offlineErr(true);
    for (const opKind of NON_READONLY) {
      expect(
        decideSelfhostedRetry({
          opKind,
          error,
          drainingRetries: 0,
          timeoutRetries: 0,
          neverSentRetries: 0,
          jitter: 0,
        }).action,
      ).toBe("retry");
      // Exhausted after the bounded budget.
      expect(
        decideSelfhostedRetry({
          opKind,
          error,
          drainingRetries: 0,
          timeoutRetries: 0,
          neverSentRetries: SELFHOSTED_NEVER_SENT_MAX_RETRIES,
          jitter: 0,
        }).action,
      ).toBe("fail");
    }
  });

  test("an AMBIGUOUS offline fault (not never-sent) is never retried", () => {
    const error = offlineErr(false);
    for (const opKind of [...NON_READONLY, "fsRead"]) {
      expect(
        decideSelfhostedRetry({
          opKind,
          error,
          drainingRetries: 0,
          timeoutRetries: 0,
          neverSentRetries: 0,
          jitter: 0,
        }).action,
      ).toBe("fail");
    }
  });
});

describe("G3-remnant — the transport marks never-sent only pre-send", () => {
  const req: ControlRequest = {
    requestId: "req-1",
    epoch: 0,
    op: { $case: "ping", ping: { nonce: "1", controlReplayWindowMs: "0" } },
  };

  test("offlineControlResponse threads never-sent through the mapping", () => {
    expect(agentErrorToControlError(offlineControlResponse("r", true).error!).neverSent).toBe(true);
    expect(agentErrorToControlError(offlineControlResponse("r", false).error!).neverSent).toBe(
      false,
    );
  });

  test("no NATS connection → offline + never-sent (the request never left)", async () => {
    const rpc = new NatsControlRpc(async () => null);
    const res = await rpc.request("subj", req, { timeoutMs: 10 });
    const err = agentErrorToControlError(res.error!);
    expect(err.agentOffline).toBe(true);
    expect(err.neverSent).toBe(true);
  });

  test("no responders (503) → offline + never-sent (reached no responder)", async () => {
    const conn = {
      request: async () => {
        throw { code: "503" };
      },
    };
    const rpc = new NatsControlRpc(async () => conn);
    const err = agentErrorToControlError(
      (await rpc.request("subj", req, { timeoutMs: 10 })).error!,
    );
    expect(err.agentOffline).toBe(true);
    expect(err.neverSent).toBe(true);
  });

  test("a request timeout → reconnecting, NOT never-sent (ambiguous, post-send)", async () => {
    const conn = {
      request: async () => {
        throw { code: "TIMEOUT" };
      },
    };
    const rpc = new NatsControlRpc(async () => conn);
    const err = agentErrorToControlError(
      (await rpc.request("subj", req, { timeoutMs: 10 })).error!,
    );
    expect(err.reason).toBe("agent_reconnecting");
    expect(err.neverSent).toBe(false);
  });

  test("any other transport error → offline but NOT never-sent (ambiguous mid-send)", async () => {
    const conn = {
      request: async () => {
        throw new Error("connection reset by peer");
      },
    };
    const rpc = new NatsControlRpc(async () => conn);
    const err = agentErrorToControlError(
      (await rpc.request("subj", req, { timeoutMs: 10 })).error!,
    );
    expect(err.agentOffline).toBe(true);
    expect(err.neverSent).toBe(false);
  });
});

// ── call()-level never-sent heal (a reconnect blip that provably never sent) ────

function fakeClock(jitter = 0): SelfhostedRetryClock {
  return { sleep: async () => {}, jitter: () => jitter };
}

function sessionWithNeverSentStarts(failures: number) {
  const transport = new InMemoryOpStreamTransport();
  const runner = new FakeOpRunner({
    transport,
    workspaceId: WS,
    agentId: AGENT,
    connectionInstanceId: CONNECTION_INSTANCE,
    defaultScript: () => ({ frames: [{ channel: "stdout", bytes: "ok\n" }] }),
  });
  const requests: ControlRequest[] = [];
  let remaining = failures;
  const controlRpc: ControlRpc = {
    request: async (subject, request, opts) => {
      requests.push(request);
      if (request.op?.$case === "opStart" && remaining > 0) {
        remaining -= 1;
        return offlineControlResponse(request.requestId, true);
      }
      return await runner.request(subject, request, opts);
    },
  };
  const session = new SelfhostedSession({
    workspaceId: WS,
    workspaceRoot: "/home/user/project",
    agentId: AGENT,
    connectionInstanceId: CONNECTION_INSTANCE,
    controlRpc,
    opStream: { transport },
    relay: RELAY,
    retryClock: fakeClock(),
  });
  return { requests, session };
}

describe("G3-remnant — OpStart heals a never-sent blip and surfaces a real outage", () => {
  test("never-sent then success: one durable exec admission is safely re-issued", async () => {
    const { requests, session } = sessionWithNeverSentStarts(2);
    const res = await session.exec({ cmd: "true" });
    expect(res.exitCode).toBe(0);
    const starts = requests.filter((request) => request.op?.$case === "opStart");
    expect(starts).toHaveLength(3);
    expect(new Set(starts.map((request) => request.requestId)).size).toBe(1);
  });

  test("persistent never-sent surfaces offline after the bounded budget", async () => {
    const { requests, session } = sessionWithNeverSentStarts(Number.POSITIVE_INFINITY);
    let err: unknown;
    try {
      await session.exec({ cmd: "true" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SelfhostedControlError);
    expect((err as SelfhostedControlError).agentOffline).toBe(true);
    expect(requests.filter((request) => request.op?.$case === "opStart")).toHaveLength(
      SELFHOSTED_NEVER_SENT_MAX_RETRIES + 1,
    );
  });
});

// ── G2 — the routing proxy surfaces the rendering as the exec_command result ────

function proxyOverBackend(
  backend: RoutableBackendSession,
  kind = "selfhosted",
): RoutingSandboxSession {
  const resolved = { session: backend, sandboxId: null, kind };
  return new RoutingSandboxSession({
    defaultResolved: resolved,
    readPointer: async () => ({ activeSandboxId: null, activeEpoch: 0 }),
    resolveActiveBackend: async () => resolved,
  });
}

describe("G2 — RoutingSandboxSession.execCommand renders a terminal fault as its result", () => {
  test("an offline fault becomes a four-field string (never a thrown wrapper)", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        throw offlineErr(true);
      },
    };
    const out = await proxyOverBackend(backend).execCommand({ cmd: "ls" });
    for (const field of ALL_FIELDS) {
      expect(out).toContain(field);
    }
    expect(out).not.toContain("Please try again");
  });

  test("a fence after mutation admission becomes a non-replayable unknown outcome", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        throw mapped(ErrorCode.ERROR_CODE_FENCED);
      },
    };
    let threw = false;
    try {
      await proxyOverBackend(backend).execCommand({ cmd: "ls" });
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(RoutingMutationOutcomeUnknownError);
      expect((e as RoutingMutationOutcomeUnknownError).op).toBe("execCommand");
      expect((e as RoutingMutationOutcomeUnknownError).retryable).toBe(false);
      expect((e as RoutingMutationOutcomeUnknownError).cause).toBeInstanceOf(
        SelfhostedControlError,
      );
      expect(
        ((e as RoutingMutationOutcomeUnknownError).cause as SelfhostedControlError).fenced,
      ).toBe(true);
    }
    expect(threw).toBe(true);
  });

  test("a non-selfhosted error is re-thrown unchanged", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        throw new RoutingUnsupportedError("execCommand", "modal");
      },
    };
    let threw = false;
    try {
      await proxyOverBackend(backend).execCommand({ cmd: "ls" });
    } catch (e) {
      threw = true;
      expect(e).toBeInstanceOf(RoutingUnsupportedError);
    }
    expect(threw).toBe(true);
  });

  test("a healthy command is unaffected (returns real stdout)", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => "hello\n",
    };
    expect(await proxyOverBackend(backend).execCommand({ cmd: "echo hello" })).toBe("hello\n");
  });
});

// ── The chat's own workspace machine is named as such, never a Connected Machine ───

describe("a compute box's fault names this chat's workspace machine", () => {
  test("a box that stops answering mid-command is named as a workspace machine that is most likely restarting", async () => {
    for (const neverSent of [true, false]) {
      const backend: RoutableBackendSession = {
        execCommand: async () => {
          throw offlineErr(neverSent);
        },
      };
      const out = await proxyOverBackend(backend, "compute").execCommand({ cmd: "sleep 30" });
      const lines = out.split("\n");
      expect(lines[0]).toBe(
        "[workspace machine] this chat's workspace machine stopped answering; it is most likely restarting",
      );
      expect(lines[1]).toBe(
        "What happened: this chat's workspace machine did not answer, most likely because it is restarting (control code ERROR_CODE_AGENT_OFFLINE).",
      );
      for (const field of ALL_FIELDS) expect(out).toContain(field);
      expect(out).not.toContain("connected machine");
      expect(out).not.toContain("enrolled machine");
      expect(out).not.toContain("appears offline");
      expect(out).not.toContain("powered on");
    }
  });

  test("a command that never reached the box says nothing ran and to retry", () => {
    const out = renderSelfhostedFault(offlineErr(true), { workspaceMachine: true });
    expect(out).toContain(
      "What was preserved: nothing ran; the command never reached the workspace machine.",
    );
    expect(out).toContain(
      "What to try: retry the command; the workspace machine is usually back within seconds.",
    );
  });

  test("an in-flight command leads with checking its effects before any re-run", () => {
    const out = renderSelfhostedFault(offlineErr(false), { workspaceMachine: true });
    expect(out).toContain("What was preserved: unknown — ");
    expect(out).toContain(
      "What to try: once the workspace machine is back (usually within seconds), check whether a command that changes state took effect, fully or partly, before re-running it; programs started earlier may have stopped.",
    );
  });

  test("a box that does not come back after a wake says nothing ran, without 'within seconds'", async () => {
    let clock = 0;
    const gate = new ComputeWakeGate({
      control: { wake: async () => undefined },
      sandboxId: "sandbox-1",
      enrollmentId: "enrollment-1",
      resolveConnection: async () => null,
      probe: async () => false,
      readyTimeoutMs: 120_000,
      now: () => clock,
      sleep: async (ms) => {
        clock += Math.max(ms, 1);
      },
    });
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        await gate.admit();
        return "unreachable";
      },
    };
    const out = await proxyOverBackend(backend, "compute").execCommand({ cmd: "ls" });
    expect(out.split("\n")).toEqual([
      "[workspace machine] this chat's workspace machine did not come back",
      "What happened: this chat's workspace machine did not answer within 120s of being woken (control code ERROR_CODE_AGENT_OFFLINE).",
      "Which layer: the workspace machine itself, not your command",
      "What was preserved: nothing ran; the command was never sent.",
      "What to try: retry once; if it still does not answer, stop and tell the person the workspace machine is not starting.",
    ]);
    // Not an outcome-unknown receipt: the command provably never started.
    expect(isConnectedMachineOutcomeUnknownOutput(out)).toBe(false);
  });

  test("every other fault keeps its fields under the workspace machine's name", () => {
    for (const error of [
      agentErrorToControlError(timeoutAgentError()),
      mapped(ErrorCode.ERROR_CODE_OS, "disk write failed"),
      mapped(ErrorCode.ERROR_CODE_DRAINING),
    ]) {
      const machine = renderSelfhostedFault(error);
      const cloud = renderSelfhostedFault(error, { workspaceMachine: true });
      expect(machine).toStartWith("[connected machine] ");
      expect(cloud).toBe(`[workspace machine] ${machine.slice("[connected machine] ".length)}`);
    }
  });

  test("a real Connected Machine keeps its offline copy", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        throw offlineErr(true);
      },
    };
    const out = await proxyOverBackend(backend, "selfhosted").execCommand({ cmd: "ls" });
    expect(out).toStartWith("[connected machine] the machine is unreachable\n");
    expect(out).toContain("the enrolled machine did not respond; it appears offline");
  });
});

// The person-facing sentences, spelled out here (not imported) so this file
// fails on code that never says them.
const OFFLINE_DURING_COMMAND_NOTICE =
  "Your machine went offline while running a command that may have stopped the Opengeni agent. " +
  "It restarts automatically; if it doesn't come back, open the Opengeni app on that machine (or reinstall).";
const RECONNECTED_DURING_COMMAND_NOTICE =
  "The Opengeni agent on your machine reconnected during a command that may have stopped it. It's back now.";

const reconnectCases = [
  {
    name: "start confirmed",
    error: commandOutcomeUnknownAfterReplacementAgentError({
      startConfirmed: true,
      stopRequested: false,
    }),
    headline: "reconnected while running this command",
    known: "while this command was running, so its outcome is unknown",
  },
  {
    name: "start confirmed, stop requested",
    error: commandOutcomeUnknownAfterReplacementAgentError({
      startConfirmed: true,
      stopRequested: true,
    }),
    headline: "reconnected while running this command",
    known: "A stop has been requested for it (control code",
  },
  {
    name: "start unconfirmed",
    error: commandOutcomeUnknownAfterReplacementAgentError({
      startConfirmed: false,
      stopRequested: true,
    }),
    headline: "reconnected before this command's outcome was known",
    known: "the command may not have started",
  },
  {
    name: "request in flight",
    error: connectionReplacedAgentError(false),
    headline: "reconnected while running this command",
    known: "while this request was in flight",
  },
];

describe("a Connected Machine that goes offline during a command says the command may have stopped the agent", () => {
  test("a dropped link after the command was sent names both causes and hands over the notice", () => {
    const out = renderSelfhostedFault(offlineErr(false), {
      connectedMachine: true,
    });
    for (const field of ALL_FIELDS) expect(out).toContain(field);
    expect(out).toContain(
      "[connected machine] the machine went offline while running this command",
    );
    expect(out).toContain("it may have gone to sleep or lost its network");
    expect(out).toContain("the command may have stopped the Opengeni agent");
    expect(out).toContain("once the machine is on and connected again");
    expect(out).toContain("don't re-run a command that stops or deletes the Opengeni agent");
    expect(out).toContain(`Tell the person: "${OFFLINE_DURING_COMMAND_NOTICE}"`);
    expect(out).toContain("control code ERROR_CODE_AGENT_OFFLINE");
    expect(out).not.toContain("the machine itself, not your command");
    // The UI still marks the result as an unknown outcome.
    expect(isConnectedMachineOutcomeUnknownOutput(out)).toBe(true);
  });

  test.each(reconnectCases)(
    "an agent that came back on a new connection ($name) says it reconnected, not that the machine is offline",
    ({ error, headline, known }) => {
      const out = renderSelfhostedFault(agentErrorToControlError(error), {
        connectedMachine: true,
      });
      for (const field of ALL_FIELDS) expect(out).toContain(field);
      expect(out).toContain(`[connected machine] the machine's Opengeni agent ${headline}`);
      expect(out).toContain(known);
      expect(out).toContain("the agent is connected again");
      expect(out).toContain(`Tell the person: "${RECONNECTED_DURING_COMMAND_NOTICE}"`);
      expect(out).not.toContain(OFFLINE_DURING_COMMAND_NOTICE);
      expect(out).not.toContain("is unreachable");
      expect(out).not.toContain("appears offline");
      expect(isConnectedMachineOutcomeUnknownOutput(out)).toBe(true);
    },
  );

  test("a command that never reached the machine keeps its 'nothing ran' copy", () => {
    for (const error of [
      offlineErr(true),
      agentErrorToControlError(connectionReplacedAgentError(true)),
    ]) {
      const out = renderSelfhostedFault(error, { connectedMachine: true });
      expect(out).toContain("nothing ran");
      expect(out).not.toContain(OFFLINE_DURING_COMMAND_NOTICE);
      expect(out).not.toContain(RECONNECTED_DURING_COMMAND_NOTICE);
    }
  });

  test("an agent that reconnected before the command reached it says so and to retry, not that the machine is offline", () => {
    const out = renderSelfhostedFault(
      agentErrorToControlError(connectionReplacedAgentError(true)),
      {
        connectedMachine: true,
      },
    );
    for (const field of ALL_FIELDS) expect(out).toContain(field);
    expect(out).toContain(
      "[connected machine] the machine's Opengeni agent reconnected before this command reached it",
    );
    expect(out).toContain("nothing ran; the command never reached the machine.");
    expect(out).toContain("the agent is connected again; retry the command.");
    expect(out).not.toContain("appears offline");
    expect(out).not.toContain("is unreachable");
    expect(isConnectedMachineOutcomeUnknownOutput(out)).toBe(false);
  });

  test("without a Connected Machine (a compute box, or no context) the copy is unchanged", () => {
    const errors = [
      offlineErr(false),
      ...reconnectCases.map((c) => agentErrorToControlError(c.error)),
    ];
    for (const error of errors) {
      for (const out of [
        renderSelfhostedFault(error),
        renderSelfhostedFault(error, { connectedMachine: false }),
      ]) {
        expect(out).toContain("[connected machine] the machine is unreachable");
        expect(out).toContain("may or may not have run");
        expect(out).not.toContain(OFFLINE_DURING_COMMAND_NOTICE);
        expect(out).not.toContain(RECONNECTED_DURING_COMMAND_NOTICE);
      }
    }
  });

  test("the routing proxy renders the notice for a Connected Machine exec, not for a compute box", async () => {
    const backend: RoutableBackendSession = {
      execCommand: async () => {
        throw offlineErr(false);
      },
    };
    const onMachine = await proxyOverBackend(backend, "selfhosted").execCommand({
      cmd: "pkill -f opengeni",
    });
    expect(onMachine).toContain(`Tell the person: "${OFFLINE_DURING_COMMAND_NOTICE}"`);
    const onCompute = await proxyOverBackend(backend, "compute").execCommand({
      cmd: "pkill -f opengeni",
    });
    expect(onCompute).toStartWith(
      "[workspace machine] this chat's workspace machine stopped answering; it is most likely restarting\n",
    );
    expect(onCompute).not.toContain(OFFLINE_DURING_COMMAND_NOTICE);
  });
});
