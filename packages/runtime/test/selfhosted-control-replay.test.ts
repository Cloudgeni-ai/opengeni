import { describe, expect, spyOn, test } from "bun:test";
import { ControlRequest, ControlResponse, ErrorCode } from "@opengeni/agent-proto";
import {
  agentErrorToControlError,
  connectionReplacedAgentError,
  NatsControlRpc,
  RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY,
  timeoutAgentError,
} from "../src/sandbox/selfhosted/control-rpc";
import {
  AGENT_LINK_LOST_HEADER,
  AGENT_UNANSWERED_HEADER,
  ANSWER_IF_FULL_HEADER,
  ControlReplyRecovery,
} from "../src/sandbox/selfhosted/control-replay";
import { decideSelfhostedRetry } from "../src/sandbox/selfhosted/retry-policy";

const subject = "agent.workspace.machine.connection.process.rpc";
const mutation = ControlRequest.fromPartial({
  requestId: "original-request",
  op: { $case: "fsRemove", fsRemove: { path: "/tmp/synthetic", recursive: false } },
});
const result = ControlResponse.encode({ requestId: mutation.requestId }).finish();
/** An older machine's answer to a request: it names the request it answers. */
const answer = (payload: Uint8Array) =>
  ControlResponse.encode({ requestId: ControlRequest.decode(payload).requestId }).finish();
const timeout = () => Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" });
/** The machine's answer to a negotiation probe: it names the probe it answers. */
function leaseReply(payload: Uint8Array) {
  return {
    data: ControlResponse.encode(
      ControlResponse.fromPartial({
        requestId: ControlRequest.decode(payload).requestId,
        result: {
          $case: "ping",
          ping: { controlReplayTokens: Array.from({ length: 64 }, () => crypto.randomUUID()) },
        },
      }),
    ).finish(),
    headers: { get: () => "2" },
  };
}

describe("control reply recovery", () => {
  test("warm calls have no negotiation round trip and replenish without blocking", async () => {
    let probes = 0;
    let releaseRefill: (() => void) | undefined;
    const deliveries: string[] = [];
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target.endsWith(".rpc")) {
          probes++;
          if (probes === 2)
            await new Promise<void>((resolve) => {
              releaseRefill = resolve;
            });
          return leaseReply(payload);
        }
        deliveries.push(target);
        return { data: result };
      },
    };
    const recovery = new ControlReplyRecovery();
    for (let index = 0; index < 60; index++) {
      await recovery.request(connection, subject, new Uint8Array(), 100);
    }
    expect(probes).toBe(2);
    expect(deliveries).toHaveLength(60);
    expect(
      new Set(deliveries.map((target) => target.split(".replay.")[1]?.split(".")[0])).size,
    ).toBe(60);
    for (let index = 60; index < 64; index++) {
      await recovery.request(connection, subject, new Uint8Array(), 100);
    }
    const exhausted = recovery.request(connection, subject, new Uint8Array(), 100);
    await Promise.resolve();
    expect(deliveries).toHaveLength(64);
    expect(probes).toBe(2); // Exhaustion joins the one refill already in flight.
    releaseRefill!();
    await exhausted;
    expect(deliveries).toHaveLength(65);
    // run_on creates a fresh RPC facade; it still shares the bus-scoped pool.
    await new ControlReplyRecovery().request(connection, subject, new Uint8Array(), 100);
    // A replacement process must not inherit another process's token pool.
    await recovery.request(
      connection,
      subject.replace("process", "successor"),
      new Uint8Array(),
      100,
    );
    expect(probes).toBe(3);
  });

  test("an exhausted pool shares the refill, and a longer budget obtains fresh tokens", async () => {
    let probes = 0;
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target === subject) {
          probes++;
          return leaseReply(payload);
        }
        return { data: result };
      },
    };
    const recovery = new ControlReplyRecovery(10);
    await Promise.all(
      Array.from({ length: 100 }, () =>
        recovery.request(connection, subject, new Uint8Array(), 1_000),
      ),
    );
    expect(probes).toBe(2);
    await recovery.request(connection, subject, new Uint8Array(), 10_000);
    expect(probes).toBe(3);
  });

  test("an older token stays usable when the caller's clock runs faster than the machine's", async () => {
    // Time synchronization may steer two hosts' elapsed clocks apart by up to
    // 500 ppm. Model the worst case with no network latency at all: the
    // machine refuses any offset that would place the call after its present.
    let callerNow = 1_000_000;
    const machineNow = () => callerNow * (1 - 0.0005);
    const clock = spyOn(performance, "now").mockImplementation(() => callerNow);
    try {
      const issued = new Map<string, number>();
      const offsets: number[] = [];
      const connection = {
        supportsHeaders: true,
        async request(target: string, payload: Uint8Array) {
          if (target === subject) {
            const reply = leaseReply(payload);
            const ping = ControlResponse.decode(reply.data).result;
            if (ping?.$case === "ping")
              for (const token of ping.ping.controlReplayTokens) issued.set(token, machineNow());
            return reply;
          }
          const [token, age] = target.split(".replay.")[1]!.split(".");
          offsets.push(Number(age));
          if (issued.get(token!)! + Number(age) > machineNow()) {
            return {
              data: ControlResponse.encode(
                ControlResponse.fromPartial({
                  requestId: mutation.requestId,
                  error: {
                    code: ErrorCode.ERROR_CODE_PROTOCOL,
                    message: "future offset",
                    detail: { failure_code: "control_delivery_expired" },
                  },
                }),
              ).finish(),
            };
          }
          return { data: result };
        },
      };
      const recovery = new ControlReplyRecovery();
      const payload = ControlRequest.encode(mutation).finish();
      await recovery.request(connection, subject, payload, 100);
      // The same batch, one hundred seconds later: still inside its window.
      callerNow += 100_000;
      const reply = await recovery.request(connection, subject, payload, 100);
      expect(ControlResponse.decode(reply.data).error).toBeUndefined();
      // Understated by 1% and the clock allowance, so the machine charges more
      // elapsed time, never less.
      expect(offsets.at(-1)).toBe(98_900);
    } finally {
      clock.mockRestore();
    }
  });

  test("a token used soon after it was issued passes on a machine whose clock moves in ticks", async () => {
    // Windows' elapsed clock (GetTickCount64) moves every 15.625 ms, and a busy
    // machine takes some steps late. Model no network latency, and a token
    // issued at every point within a tick, used one step and a late one later.
    const TICK_MS = 15.625;
    let callerNow = 0;
    let stepsLate = 0;
    const machineNow = () => Math.floor((Math.floor(callerNow / TICK_MS) - stepsLate) * TICK_MS);
    const clock = spyOn(performance, "now").mockImplementation(() => callerNow);
    try {
      const refused: string[] = [];
      for (let issuedInTick = 0; issuedInTick < 16; issuedInTick += 1) {
        for (const wait of [1, 5, 10, 15, 16, 40, 200, 1_000, 5_000]) {
          callerNow = 1_000_000 * TICK_MS + issuedInTick;
          stepsLate = 0;
          let issuedAt = 0;
          const connection = {
            supportsHeaders: true,
            async request(target: string, payload: Uint8Array) {
              if (target === subject) {
                issuedAt = machineNow();
                return leaseReply(payload);
              }
              const age = Number(target.split(".replay.")[1]!.split(".")[1]);
              expect(age).toBeGreaterThanOrEqual(0);
              // A late step delays the clock; it never turns it back.
              if (issuedAt + age > Math.max(issuedAt, machineNow()))
                refused.push(`${issuedInTick}+${wait}`);
              return { data: result };
            },
          };
          const recovery = new ControlReplyRecovery();
          const payload = ControlRequest.encode(mutation).finish();
          await recovery.request(connection, subject, payload, 100);
          callerNow += wait;
          stepsLate = 1;
          await recovery.request(connection, subject, payload, 100);
        }
      }
      expect(refused).toEqual([]);
    } finally {
      clock.mockRestore();
    }
  });

  test("the clock allowance never lets a token work twice, nor a call that is too old", async () => {
    // The machine's own admission rules (rpc_replay.rs), on a clock in 15.625 ms steps.
    let callerNow = 1_000_000;
    const machineNow = () => Math.floor(Math.floor(callerNow / 15.625) * 15.625);
    const clock = spyOn(performance, "now").mockImplementation(() => callerNow);
    try {
      const issued = new Map<string, { at: number; delivery?: string; payload?: string }>();
      const executed: string[] = [];
      const admit = (delivery: string, payload: Uint8Array) => {
        const [token, age, lifetime] = delivery.split(".replay.")[1]!.split(".");
        const lease = issued.get(token!);
        const start = (lease?.at ?? 0) + Number(age);
        if (!lease || start > machineNow() || start + Number(lifetime) <= machineNow())
          return "refused";
        const body = Buffer.from(payload).toString("hex");
        if (lease.delivery)
          return lease.delivery === delivery && lease.payload === body ? "joined" : "conflict";
        Object.assign(lease, { delivery, payload: body });
        executed.push(token!);
        return "executed";
      };
      let transitMs = 0;
      const seen: { delivery: string; payload: Uint8Array; answer: string }[] = [];
      const connection = {
        supportsHeaders: true,
        async request(target: string, payload: Uint8Array) {
          if (target === subject) {
            const reply = leaseReply(payload);
            const ping = ControlResponse.decode(reply.data).result;
            if (ping?.$case === "ping")
              for (const token of ping.ping.controlReplayTokens)
                issued.set(token, { at: machineNow() });
            return reply;
          }
          callerNow += transitMs;
          seen.push({ delivery: target, payload, answer: admit(target, payload) });
          return { data: result };
        },
      };
      const recovery = new ControlReplyRecovery(1_000);
      const payload = ControlRequest.encode(mutation).finish();
      for (let call = 0; call < 200; call += 1) {
        callerNow += call % 23;
        await recovery.request(connection, subject, payload, 1_000);
      }
      // Every call ran once, on a token of its own.
      expect(seen.map((call) => call.answer)).toEqual(Array(200).fill("executed"));
      expect(new Set(executed).size).toBe(200);
      // The same delivery again joins the first one; the token takes no other call.
      const last = seen.at(-1)!;
      expect(admit(last.delivery, last.payload)).toBe("joined");
      expect(admit(last.delivery, new Uint8Array([1]))).toBe("conflict");
      const [name, token] = last.delivery.split(".replay.") as [string, string];
      expect(admit(`${name}.replay.${token.split(".")[0]}.0.2000`, last.payload)).toBe("conflict");
      expect(executed).toHaveLength(200);
      // A call that arrives once its 2 s are over is still refused.
      for (transitMs of [2_000, 2_016, 60_000]) {
        await recovery.request(connection, subject, payload, 1_000);
        expect(seen.at(-1)!.answer).toBe("refused");
      }
      expect(executed).toHaveLength(200);
    } finally {
      clock.mockRestore();
    }
  });

  test("wall-clock jumps and correction do not change lease identity or the retry budget", async () => {
    const realNow = Date.now();
    const wall = spyOn(Date, "now");
    try {
      for (const offset of [7 * 3600_000, -7 * 3600_000, 0]) {
        wall.mockReturnValue(realNow + offset);
        const deliveries: string[] = [];
        let probes = 0;
        const rpc = new NatsControlRpc(async () => ({
          supportsHeaders: true,
          async request(target, payload) {
            if (target === subject) {
              probes++;
              const ping = ControlRequest.decode(payload).op;
              expect(ping?.$case).toBe("ping");
              if (ping?.$case === "ping") expect(ping.ping.controlReplayWindowMs).toBe("240200");
              return leaseReply(payload);
            }
            deliveries.push(target);
            if (deliveries.length === 1) {
              wall.mockReturnValue(realNow + 24 * 3600_000);
              throw timeout();
            }
            wall.mockReturnValue(realNow);
            return { data: result };
          },
        }));
        expect((await rpc.request(subject, mutation, { timeoutMs: 100 })).error).toBeUndefined();
        expect(probes).toBe(1);
        expect(deliveries).toHaveLength(2);
        expect(deliveries[0]).toBe(deliveries[1]);
        expect(deliveries[0]).toMatch(/\.replay\.[0-9a-f-]{36}\.\d+\.120100$/);
      }
    } finally {
      wall.mockRestore();
    }
  });

  test("expired receipt replies stop promptly without erasing a prior uncertain execution", async () => {
    let probes = 0;
    let deliveries = 0;
    const refusal = ControlResponse.fromPartial({
      requestId: mutation.requestId,
      error: {
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        message: "receipt expired; earlier execution may have occurred",
        retryable: false,
        detail: { failure_code: "control_delivery_expired", outcome_unknown: "true" },
      },
    });
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(target, payload) {
        if (target === subject) {
          probes++;
          return leaseReply(payload);
        }
        deliveries++;
        if (deliveries === 1) throw timeout();
        return { data: ControlResponse.encode(refusal).finish() };
      },
    }));
    expect(await rpc.request(subject, mutation, { timeoutMs: 100 })).toEqual(refusal);
    expect(deliveries).toBe(2);
    expect(probes).toBe(1); // Never mint a new identity to retry the mutation.
    expect(refusal.error?.detail.never_sent).toBeUndefined();
  });

  test("an expired refusal is never reissued, even when it answers the attempt's only request call", async () => {
    // One request call is not one transmission: the transport resends the same
    // delivery on the agent's hello and on its own reconnect, and resolves with
    // whatever answers the resend. After a self-update handover the predecessor
    // may have run the delivery and lost its reply; the successor, which never
    // issued the token, then refuses the resend as expired. That refusal cannot
    // prove nothing ran, so minting a fresh token would run the mutation twice.
    let probes = 0;
    const deliveries: Array<{ target: string; resendOn?: string }> = [];
    const refusal = ControlResponse.fromPartial({
      requestId: mutation.requestId,
      error: {
        code: ErrorCode.ERROR_CODE_PROTOCOL,
        message: "receipt expired or unknown; earlier execution may have occurred",
        retryable: false,
        detail: { failure_code: "control_delivery_expired", outcome_unknown: "true" },
      },
    });
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(target, payload, options) {
        if (target === subject) {
          probes++;
          return leaseReply(payload);
        }
        // The predecessor ran this delivery; the successor answered its resend.
        deliveries.push({ target, resendOn: options.resendOn });
        return { data: ControlResponse.encode(refusal).finish() };
      },
    }));
    expect(await rpc.request(subject, mutation, { timeoutMs: 100 })).toEqual(refusal);
    expect(deliveries).toHaveLength(1);
    // The delivery was resendable on the agent's hello, so one call may carry
    // several transmissions.
    expect(deliveries[0]?.resendOn).toBe(subject.replace(/\.rpc$/, ".hello"));
    expect(probes).toBe(1); // Never mint a new identity to retry the mutation.
  });

  test("a v2 peer that omits its lease fails before publishing the mutation", async () => {
    let calls = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request() {
        calls++;
        return { data: result, headers: { get: () => "2" } };
      },
    }));
    expect((await rpc.request(subject, mutation, { timeoutMs: 100 })).error).toMatchObject({
      code: ErrorCode.ERROR_CODE_PROTOCOL,
      retryable: false,
    });
    expect(calls).toBe(1);
  });

  test("a corrupt lease response remains a protocol error, never an offline retry", async () => {
    let calls = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request() {
        calls++;
        return { data: new Uint8Array([0xff]), headers: { get: () => "2" } };
      },
    }));
    expect((await rpc.request(subject, mutation, { timeoutMs: 100 })).error).toMatchObject({
      code: ErrorCode.ERROR_CODE_PROTOCOL,
      retryable: false,
    });
    expect(calls).toBe(1);
  });

  test("a process that never answers within the recovery window is not waited for again", async () => {
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request() {
          throw Object.assign(new Error("no responders"), { code: "503" });
        },
      }),
      { recoveryMs: 5 },
    );
    const response = await rpc.request(subject, mutation, { timeoutMs: 1 });
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBe("1");
    const error = agentErrorToControlError(response.error!, mutation.requestId);
    // Still provably never sent, but re-issuing would only wait the same window.
    expect(error.neverSent).toBe(true);
    expect(
      decideSelfhostedRetry({
        opKind: "browserControlEnsure",
        error,
        drainingRetries: 0,
        timeoutRetries: 0,
        neverSentRetries: 0,
        jitter: 0,
      }),
    ).toEqual({ action: "fail" });
  });

  test("a wake hook that outlasts the recovery window still spends it", async () => {
    let hooks = 0;
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request() {
          throw Object.assign(new Error("no responders"), { code: "503" });
        },
      }),
      {
        // Room for one wake before the 250 ms retry delay, but the wake
        // itself spends the rest.
        recoveryMs: 300,
        onNoResponders: async () => {
          hooks += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
          return false;
        },
      },
    );
    const response = await rpc.request(subject, mutation, { timeoutMs: 1 });
    expect(hooks).toBe(1);
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBe("1");
    expect(
      decideSelfhostedRetry({
        opKind: "browserControlEnsure",
        error: agentErrorToControlError(response.error!, mutation.requestId),
        drainingRetries: 0,
        timeoutRetries: 0,
        neverSentRetries: 0,
        jitter: 0,
      }),
    ).toEqual({ action: "fail" });
  });

  test("an early refusal by the wake hook leaves the request to be sent again", async () => {
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request() {
          throw Object.assign(new Error("no responders"), { code: "503" });
        },
      }),
      { recoveryMs: 10_000, onNoResponders: async () => false },
    );
    const startedAt = Date.now();
    const response = await rpc.request(subject, mutation, { timeoutMs: 1_000 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBeUndefined();
    expect(agentErrorToControlError(response.error!, mutation.requestId).neverSent).toBe(true);
  });

  test("a responder without reply recovery that vanishes is still retried", async () => {
    // The probe answers without the replay header, so the operation is sent once
    // directly; its no-responder did not wait out any recovery window.
    let probes = 0;
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(_target: string, payload: Uint8Array) {
          if (probes++ === 0) return { data: answer(payload), headers: { get: () => "" } };
          throw Object.assign(new Error("no responders"), { code: "503" });
        },
      }),
      { recoveryMs: 10_000 },
    );
    const startedAt = Date.now();
    const response = await rpc.request(subject, mutation, { timeoutMs: 1_000 });
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBeUndefined();
    expect(
      decideSelfhostedRetry({
        opKind: "browserControlEnsure",
        error: agentErrorToControlError(response.error!, mutation.requestId),
        drainingRetries: 0,
        timeoutRetries: 0,
        neverSentRetries: 0,
        jitter: 0,
      }).action,
    ).toBe("retry");
  });

  test("a connection without reply recovery still retries a missing responder", async () => {
    const rpc = new NatsControlRpc(async () => ({
      async request() {
        throw Object.assign(new Error("no responders"), { code: "503" });
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 1 });
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBeUndefined();
    expect(
      decideSelfhostedRetry({
        opKind: "browserControlEnsure",
        error: agentErrorToControlError(response.error!, mutation.requestId),
        drainingRetries: 0,
        timeoutRetries: 0,
        neverSentRetries: 0,
        jitter: 0,
      }).action,
    ).toBe("retry");
  });

  test("only safe probes and journaled deliveries opt into exact-process recovery", async () => {
    for (const journaled of [false, true]) {
      const calls: Array<{ target: string; resendOn?: string }> = [];
      const rpc = new NatsControlRpc(async () => ({
        supportsHeaders: true,
        async request(target, payload, options) {
          calls.push({ target, resendOn: options.resendOn });
          return journaled ? leaseReply(payload) : { data: result, headers: { get: () => "1" } };
        },
      }));
      await rpc.request(subject, mutation, { timeoutMs: 60_000 });
      expect(calls[0]?.resendOn).toBe(subject.replace(/\.rpc$/, ".hello"));
      expect(calls[1]?.resendOn).toBe(journaled ? calls[0]?.resendOn : undefined);
    }
  });

  test("permanent failures underneath a transport resend stop without erasing uncertainty", async () => {
    let deliveries = 0;
    const recovery = new ControlReplyRecovery(100, 1);
    await expect(
      recovery.request(
        {
          supportsHeaders: true,
          async request(target, payload) {
            if (target === subject) return leaseReply(payload);
            deliveries += 1;
            throw Object.assign(timeout(), { cause: { code: "PERMISSIONS_VIOLATION" } });
          },
        },
        subject,
        new Uint8Array(),
        100,
      ),
    ).rejects.toMatchObject({ code: "TIMEOUT" });
    expect(deliveries).toBe(1);
  });
  for (const code of ["MAX_PAYLOAD_EXCEEDED", "PERMISSIONS_VIOLATION"]) {
    test(`a later ${code} refusal cannot rewrite an earlier unknown outcome`, async () => {
      let deliveries = 0;
      const recovery = new ControlReplyRecovery(100, 1);
      await expect(
        recovery.request(
          {
            supportsHeaders: true,
            async request(target: string, payload: Uint8Array) {
              if (target === subject) return leaseReply(payload);
              deliveries += 1;
              if (deliveries === 1) throw timeout();
              throw Object.assign(new Error(code), { code });
            },
          },
          subject,
          new Uint8Array(),
          1,
        ),
      ).rejects.toMatchObject({ code: "TIMEOUT" });
      expect(deliveries).toBe(2);
    });
  }

  test("a later no-responder cannot erase an earlier unknown mutation outcome", async () => {
    let deliveries = 0;
    const recovery = new ControlReplyRecovery(15, 1);
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target === subject) return leaseReply(payload);
        deliveries += 1;
        if (deliveries === 1) throw timeout();
        throw Object.assign(new Error("no responders"), { code: "503" });
      },
    };
    await expect(recovery.request(connection, subject, new Uint8Array(), 1)).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    expect(deliveries).toBeGreaterThan(1);
  });

  test("permission denial never becomes a retryable outage", async () => {
    let deliveries = 0;
    const recovery = new ControlReplyRecovery(15, 1);
    await expect(
      recovery.request(
        {
          supportsHeaders: true,
          async request(target: string, payload: Uint8Array) {
            if (target === subject) return leaseReply(payload);
            deliveries += 1;
            throw Object.assign(new Error("denied"), { code: "PERMISSIONS_VIOLATION" });
          },
        },
        subject,
        new Uint8Array(),
        1,
      ),
    ).rejects.toMatchObject({ code: "PERMISSIONS_VIOLATION" });
    expect(deliveries).toBe(1);
  });

  test("concurrent calls recover safe probes but receive independent leases", async () => {
    let probes = 0;
    const deliveries: string[] = [];
    const recovery = new ControlReplyRecovery(100, 1);
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target === subject) {
          probes += 1;
          if (probes === 1) throw Object.assign(new Error("disconnected"), { code: "503" });
          return leaseReply(payload);
        }
        deliveries.push(target);
        return { data: result };
      },
    };
    await Promise.all([
      recovery.request(connection, subject, new Uint8Array(), 10),
      recovery.request(connection, subject, new Uint8Array(), 10),
    ]);
    expect(probes).toBe(2);
    expect(deliveries).toHaveLength(2);
    expect(new Set(deliveries).size).toBe(2);
    expect(deliveries.every((target) => target.startsWith(`${subject}.replay.`))).toBe(true);
  });

  test("a call that joined another call's negotiation survives that call giving up", async () => {
    let releaseProbe!: () => void;
    const held = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    let probes = 0;
    let firstCurrent = true;
    const deliveries: string[] = [];
    const recovery = new ControlReplyRecovery();
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target === subject) {
          probes += 1;
          if (probes === 1) {
            await held;
            throw timeout();
          }
          return leaseReply(payload);
        }
        deliveries.push(target);
        return { data: result };
      },
    };
    const first = recovery
      .request(connection, subject, new Uint8Array(), 5_000, async () => firstCurrent)
      .catch((error: unknown) => error);
    const second = recovery.request(connection, subject, new Uint8Array(), 5_000, async () => true);
    second.catch(() => {});
    await Bun.sleep(20);
    firstCurrent = false;
    releaseProbe();
    expect(await first).toBeInstanceOf(Error);
    expect((await second).data).toEqual(result);
    expect(deliveries).toHaveLength(1);
  });

  test("a call that negotiates again after joining keeps its own time limit", async () => {
    let firstCurrent = true;
    const recovery = new ControlReplyRecovery(600, 20);
    const connection = {
      supportsHeaders: true,
      async request(_target: string, _payload: Uint8Array, options: { timeout: number }) {
        await Bun.sleep(options.timeout);
        throw timeout();
      },
    };
    const first = recovery
      .request(connection, subject, new Uint8Array(), 100, async () => firstCurrent)
      .catch((error: unknown) => error);
    const startedAt = performance.now();
    const second = recovery
      .request(connection, subject, new Uint8Array(), 100, async () => true)
      .catch((error: unknown) => error);
    await Bun.sleep(400);
    firstCurrent = false;
    expect(await first).toBeInstanceOf(Error);
    expect(await second).toBeInstanceOf(Error);
    // One limit is 700 ms; a fresh one after the first call gave up ends past 1,100 ms.
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  test("lost mutation reply is recovered with the same delivery, never a second execution", async () => {
    const deliveries: string[] = [];
    let executions = 0;
    const receipts = new Map<string, Uint8Array>();
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        const request = ControlRequest.decode(payload);
        if (request.op?.$case === "ping") {
          return leaseReply(payload);
        }
        deliveries.push(target);
        const receipt = receipts.get(target);
        if (receipt) return { data: receipt };
        executions += 1;
        receipts.set(target, result);
        throw timeout(); // Side effect committed; old socket lost only the reply.
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 100 });
    expect(response.error).toBeUndefined();
    expect(response.requestId).toBe(mutation.requestId);
    expect(executions).toBe(1);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[0]).toStartWith(`${subject}.replay.`);
    expect(deliveries[1]).toBe(deliveries[0]);
  });

  test("an older responder never receives an ambiguous mutation twice", async () => {
    let executions = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(_target: string, payload: Uint8Array) {
        if (ControlRequest.decode(payload).op?.$case === "ping") return { data: answer(payload) };
        executions += 1;
        throw timeout();
      },
    }));
    expect((await rpc.request(subject, mutation, { timeoutMs: 100 })).error).toBeDefined();
    expect(executions).toBe(1);
  });

  test("a real tool failure is returned unchanged, not retried", async () => {
    const failure = ControlResponse.fromPartial({
      requestId: mutation.requestId,
      error: { code: 1, message: "synthetic tool failure", retryable: false },
    });
    let executions = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(_target: string, payload: Uint8Array) {
        if (ControlRequest.decode(payload).op?.$case === "ping") {
          return leaseReply(payload);
        }
        executions += 1;
        return { data: ControlResponse.encode(failure).finish() };
      },
    }));
    expect(await rpc.request(subject, mutation, { timeoutMs: 100 })).toEqual(failure);
    expect(executions).toBe(1);
  });
});

describe("a request whose agent link ends before the answer", () => {
  const linkLost = {
    data: new Uint8Array(0),
    headers: { get: (name: string) => (name === AGENT_LINK_LOST_HEADER ? "1" : "") },
  };

  test("is delivered again at once under the same delivery, not after its timeout", async () => {
    const deliveries: string[] = [];
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (ControlRequest.decode(payload).op?.$case === "ping") {
          return leaseReply(payload);
        }
        deliveries.push(target);
        // The gateway that held the link answers for it as the link ends.
        if (deliveries.length === 1) return linkLost;
        return { data: result };
      },
    }));
    const startedAt = Date.now();
    const response = await rpc.request(subject, mutation, { timeoutMs: 30_000 });
    expect(response.error).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toBe(deliveries[0]);
  });

  test("is never sent to another connection instance: once replaced, its outcome is unknown", async () => {
    const deliveries: string[] = [];
    let replaced = false;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (ControlRequest.decode(payload).op?.$case === "ping") {
          return leaseReply(payload);
        }
        deliveries.push(target);
        // The link ends, and the sandbox comes back as a new agent process.
        replaced = true;
        return linkLost;
      },
    }));
    const response = await rpc.request(subject, mutation, {
      timeoutMs: 30_000,
      connectionCurrent: async () => !replaced,
    });
    expect(response.error).toEqual(connectionReplacedAgentError(false));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.startsWith(`${subject}.`)).toBe(true);
  });

  test("a one-shot request ends as the ambiguous timeout it is, never as never-sent", async () => {
    const rpc = new NatsControlRpc(async () => ({
      async request() {
        return linkLost;
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 30_000 });
    expect(response.error?.code).toBe(timeoutAgentError().code);
    expect(response.error?.detail ?? {}).not.toHaveProperty("_never_sent");
  });

  test("an agent's own reply is never mistaken for the link's end", async () => {
    const recovery = new ControlReplyRecovery(100, 1);
    const reply = await recovery.request(
      {
        async request() {
          return { data: result, headers: { get: () => "1" } };
        },
      },
      subject,
      new Uint8Array(),
      10,
    );
    expect(reply.data).toEqual(result);
  });
});

describe("a check whether the agent was replaced that has no answer", () => {
  const unanswerable = async () => await Promise.reject(new Error("database unavailable"));

  test("does not end the wait for a reply", async () => {
    let checks = 0;
    const connection = {
      supportsHeaders: false,
      async request(_target: string, payload: Uint8Array) {
        await Bun.sleep(1_500);
        return { data: answer(payload) };
      },
    };
    const rpc = new NatsControlRpc(async () => connection);
    const reply = await rpc.request(subject, mutation, {
      timeoutMs: 5_000,
      connectionCurrent: async () => {
        checks++;
        return await unanswerable();
      },
    });
    expect(reply.error).toBeUndefined();
    expect(checks).toBeGreaterThan(0);
  });

  test("does not end the retries of a machine nobody answers for yet", async () => {
    let sends = 0;
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request(_target: string, payload: Uint8Array) {
        if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
        if (++sends < 3) throw Object.assign(new Error("no responders"), { code: "503" });
        return { data: answer(payload) };
      },
    }));
    const reply = await rpc.request(subject, mutation, {
      timeoutMs: 5_000,
      connectionCurrent: unanswerable,
    });
    expect(reply.error).toBeUndefined();
    expect(sends).toBe(3);
  });
});

describe("a reply that answers a different request", () => {
  const otherAnswer = ControlResponse.fromPartial({
    requestId: "another-request",
    result: { $case: "fsRemove", fsRemove: {} },
  });
  const malformed = {
    code: ErrorCode.ERROR_CODE_PROTOCOL,
    message: "The machine returned a malformed control response.",
    retryable: false,
  };

  test("is refused, never returned as this request's result", async () => {
    const rpc = new NatsControlRpc(async () => ({
      async request() {
        return { data: ControlResponse.encode(otherAnswer).finish() };
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 100 });
    expect(response.requestId).toBe(mutation.requestId);
    expect(response.result).toBeUndefined();
    expect(response.error).toMatchObject(malformed);
  });

  test("is refused for a request that never wakes its sandbox", async () => {
    const rpc = new NatsControlRpc(async () => ({
      supportsHeaders: true,
      async request() {
        return { data: ControlResponse.encode(otherAnswer).finish() };
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 100, noWake: true });
    expect(response.result).toBeUndefined();
    expect(response.error).toMatchObject(malformed);
  });

  test("an answer naming no request is refused too", async () => {
    const rpc = new NatsControlRpc(async () => ({
      async request() {
        return {
          data: ControlResponse.encode({ ...otherAnswer, requestId: "" }).finish(),
        };
      },
    }));
    const response = await rpc.request(subject, mutation, { timeoutMs: 100 });
    expect(response.result).toBeUndefined();
    expect(response.error).toMatchObject(malformed);
  });

  test("to the negotiation probe issues no tokens, sends nothing and keeps delivery recovery", async () => {
    const deliveries: string[] = [];
    let probes = 0;
    const lease = (payload: Uint8Array, requestId = ControlRequest.decode(payload).requestId) => ({
      data: ControlResponse.encode(
        ControlResponse.fromPartial({
          requestId,
          result: { $case: "ping", ping: { controlReplayTokens: [crypto.randomUUID()] } },
        }),
      ).finish(),
      headers: { get: () => "" },
    });
    const connection = {
      supportsHeaders: true,
      async request(target: string, payload: Uint8Array) {
        if (target === subject) {
          probes++;
          // The first answer to arrive names some other probe, and has no
          // replay header, as an older machine's would not.
          return probes === 1 ? lease(payload, "another-probe") : leaseReply(payload);
        }
        deliveries.push(target);
        return { data: answer(payload) };
      },
    };
    const rpc = new NatsControlRpc(async () => connection);
    const refused = await rpc.request(subject, mutation, { timeoutMs: 100 });
    expect(refused.requestId).toBe(mutation.requestId);
    expect(refused.error).toMatchObject(malformed);
    expect(deliveries).toEqual([]);
    // The subject was not downgraded to one-shot delivery: the next request
    // negotiates again and is sent under a delivery token.
    const next = await rpc.request(subject, mutation, { timeoutMs: 100 });
    expect(next.error).toBeUndefined();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.startsWith(`${subject}.replay.`)).toBe(true);
  });
});

describe("a request whose host has no room to wake its sandbox", () => {
  /** The host's own answer to a request that asked to be told: it never
   *  handed this copy to the agent. */
  const full = (resent = false) => ({
    data: new Uint8Array(0),
    headers: { get: (name: string) => (name === AGENT_UNANSWERED_HEADER ? "full" : "") },
    ...(resent ? { resent: true } : {}),
  });
  type Opts = { timeout: number; resendOn?: string; headers?: Record<string, string> };

  test("asks to be told only when it can wake the sandbox elsewhere", async () => {
    for (const hooked of [true, false]) {
      const asked: boolean[] = [];
      const rpc = new NatsControlRpc(
        async () => ({
          supportsHeaders: true,
          async request(_target: string, payload: Uint8Array, opts: Opts) {
            asked.push(opts.headers?.[ANSWER_IF_FULL_HEADER] === "1");
            if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
            return { data: answer(payload) };
          },
        }),
        hooked ? { onNoResponders: async () => true } : {},
      );
      expect((await rpc.request(subject, mutation, { timeoutMs: 100 })).error).toBeUndefined();
      // The probe and the delivery both ask, or neither does.
      expect(asked).toEqual([hooked, hooked]);
    }
  });

  test("wakes the sandbox at once and sends the same delivery again", async () => {
    const deliveries: string[] = [];
    const wakes: string[] = [];
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(target: string, payload: Uint8Array) {
          if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
          deliveries.push(target);
          // Its host is full; once woken elsewhere, the agent answers.
          return wakes.length === 0 ? full() : { data: result };
        },
      }),
      {
        onNoResponders: async (target) => {
          wakes.push(target);
          return true;
        },
      },
    );
    const startedAt = Date.now();
    const response = await rpc.request(subject, mutation, { timeoutMs: 180_000 });
    expect(response.error).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(wakes).toEqual([subject]);
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toBe(deliveries[0]);
  });

  test("that stays full for the whole window was never sent, and is not waited for again", async () => {
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(_target: string, payload: Uint8Array) {
          if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
          return full();
        },
      }),
      { recoveryMs: 300, onNoResponders: async () => true },
    );
    const response = await rpc.request(subject, mutation, { timeoutMs: 1 });
    expect(response.error?.detail[RESPONDER_WAIT_EXHAUSTED_DETAIL_KEY]).toBe("1");
    expect(agentErrorToControlError(response.error!, mutation.requestId).neverSent).toBe(true);
  });

  test("answered for a resent copy keeps an earlier copy's unknown outcome", async () => {
    let deliveries = 0;
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(_target: string, payload: Uint8Array) {
          if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
          deliveries += 1;
          // The first copy may have reached the agent before the transport
          // sent it again; the host's answer speaks only for the last copy.
          return full(deliveries === 1);
        },
      }),
      { recoveryMs: 300, onNoResponders: async () => true },
    );
    const response = await rpc.request(subject, mutation, { timeoutMs: 1 });
    expect(response.error?.code).toBe(timeoutAgentError().code);
    expect(agentErrorToControlError(response.error!, mutation.requestId).neverSent).toBe(false);
  });

  test("whose connection was replaced while it moved was never sent", async () => {
    let replaced = false;
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(_target: string, payload: Uint8Array) {
          if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
          return full();
        },
      }),
      {
        // The wake moves the sandbox, and it comes back as a new agent process.
        onNoResponders: async () => {
          replaced = true;
          return true;
        },
      },
    );
    const response = await rpc.request(subject, mutation, {
      timeoutMs: 30_000,
      connectionCurrent: async () => !replaced,
    });
    expect(response.error).toEqual(connectionReplacedAgentError(true));
  });

  test("asks a host that stays full less and less often", async () => {
    const recoveryMs = 3_000;
    const deliveredAt: number[] = [];
    const rpc = new NatsControlRpc(
      async () => ({
        supportsHeaders: true,
        async request(_target: string, payload: Uint8Array) {
          if (ControlRequest.decode(payload).op?.$case === "ping") return leaseReply(payload);
          deliveredAt.push(performance.now());
          return full();
        },
      }),
      { recoveryMs, onNoResponders: async () => true },
    );
    const startedAt = performance.now();
    await rpc.request(subject, mutation, { timeoutMs: 1 });
    // 250, 500 and 1000 ms apart, not every 250 ms, then once more as the
    // recovery time ends. That last wait ends at the deadline itself, so a timer
    // that fires a moment early allows one harmless extra delivery.
    expect(deliveredAt.length).toBeGreaterThanOrEqual(3);
    expect(deliveredAt.length).toBeLessThanOrEqual(6);
    for (const [index, delayMs] of [250, 500, 1_000].entries()) {
      if (index + 1 >= deliveredAt.length) break;
      // On a slow machine the wait is cut short, to leave time for a last try.
      const leftMs = startedAt + recoveryMs - 250 - deliveredAt[index]!;
      const expectedMs = Math.max(250, Math.min(delayMs, leftMs));
      expect(deliveredAt[index + 1]! - deliveredAt[index]!).toBeGreaterThan(expectedMs - 20);
    }
  });
});
