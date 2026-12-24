// A quiet command retains one "still alive" tick every few seconds, and an
// attach replays every retained frame after the frontier it names. These prove
// that repeated looks receive only what is new, and that nothing of the output,
// its order or its integrity proof depends on it.

import { describe, expect, test } from "bun:test";
import { ExecRequest } from "@opengeni/agent-proto";
import { OpReadCheckpoints, OpStreamExecClient, subjectFor } from "../src/sandbox";
import type {
  OpStreamExecClientDeps,
  OpStreamOutputFrame,
} from "../src/sandbox/selfhosted/op-stream/types";
import {
  FakeOpRunner,
  type FakeOpScript,
  InMemoryOpStreamTransport,
} from "../src/sandbox/selfhosted/op-testing";

const WORKSPACE = "ws-1";
const AGENT = "agent-1";
const OP = "quiet:0";

async function rig(script: FakeOpScript, connectionInstanceId = "connection-1") {
  const transport = new InMemoryOpStreamTransport();
  const runner = new FakeOpRunner({
    transport,
    workspaceId: WORKSPACE,
    agentId: AGENT,
    connectionInstanceId,
  });
  const rpcSubject = subjectFor(WORKSPACE, AGENT, connectionInstanceId);
  runner.script(OP, script);
  await runner.request(
    rpcSubject,
    {
      requestId: OP,
      epoch: 0,
      op: {
        $case: "opStart",
        opStart: {
          op: { $case: "exec", exec: ExecRequest.fromPartial({ command: ["work"] }) },
          windowBytes: "65536",
          deadlineMs: "0",
          originId: "origin",
        },
      },
    },
    { timeoutMs: 1000 },
  );
  const seen = { delivered: 0, fromSeqs: [] as string[] };
  const deps: OpStreamExecClientDeps = {
    workspaceId: WORKSPACE,
    agentId: AGENT,
    connectionInstanceId,
    epoch: 0,
    rpcSubject,
    controlRpc: {
      request: async (subject, request, options) => {
        if (request.op?.$case === "opAttach") seen.fromSeqs.push(request.op.opAttach.fromSeq);
        return await runner.request(subject, request, options);
      },
    },
    transport: {
      subscribe: async (subject, handler) =>
        await transport.subscribe(subject, (payload) => {
          seen.delivered += 1;
          handler(payload);
        }),
      publish: (subject, payload) => transport.publish(subject, payload),
    },
    controlTimeoutMs: 1000,
    retryClock: { sleep: async () => {}, jitter: () => 0.5 },
  };
  /** One look, by a client of its own, as each pass of a reconciler takes. */
  const look = async (
    readCheckpoints: OpReadCheckpoints | undefined,
    capture: (frames: OpStreamOutputFrame[]) => Promise<void>,
    options: { untilCaughtUp?: boolean } = { untilCaughtUp: true },
  ) => {
    seen.delivered = 0;
    const client = new OpStreamExecClient({
      ...deps,
      ...(readCheckpoints ? { readCheckpoints } : {}),
    });
    const result = await client.readExisting(OP, 1000, capture, options);
    return { result, delivered: seen.delivered };
  };
  const creditAcks = () => transport.decodedAcks().filter((ack) => !ack.detach);
  return { transport, runner, deps, seen, look, creditAcks };
}

const ticks = (count: number) => Array.from({ length: count }, () => "progress" as const);
const smile = new TextEncoder().encode("🙂");

describe("looks at a running command", () => {
  test("receive only what is new, and end in the same output and proof as one full replay", async () => {
    // Three quiet hours, with a character split across the end of the first look.
    const start: FakeOpScript["frames"] = [
      { channel: "stdout", bytes: "started\n" },
      ...ticks(2_160),
      { channel: "stdout", bytes: smile.slice(0, 2) },
    ];
    const { runner, seen, look } = await rig({ runningRetained: true, frames: start });
    const kept = new OpReadCheckpoints();
    const captured: OpStreamOutputFrame[] = [];
    const capture = async (frames: OpStreamOutputFrame[]) => void captured.push(...frames);

    expect((await look(kept, capture)).delivered).toBe(start.length);
    for (let pass = 0; pass < 3; pass += 1) {
      const quiet = await look(kept, capture);
      expect(quiet.delivered).toBe(0);
      expect(quiet.result).toMatchObject({ status: "running", replaySequence: "2162" });
    }
    const more = [...start, ...ticks(6), { channel: "stdout" as const, bytes: smile.slice(2) }];
    runner.advance(OP, { runningRetained: true, frames: more });
    expect((await look(kept, capture)).delivered).toBe(7);

    const all = [...more, ...ticks(2), { channel: "stderr" as const, bytes: "bye" }];
    runner.advance(OP, { frames: all });
    const end = await look(kept, capture, {});
    expect(end.delivered).toBe(4);
    expect(end.result).toMatchObject({
      status: "completed",
      outputReceipt: { exitSeq: String(all.length + 1) },
    });
    expect(seen.fromSeqs).toEqual(["0", "2162", "2162", "2162", "2162", "2169"]);
    expect(kept.size).toBe(0);

    // A reader that starts over gets the very same frames, under the same sequences.
    const replayed: OpStreamOutputFrame[] = [];
    const full = await look(undefined, async (frames) => void replayed.push(...frames), {});
    expect(full.delivered).toBe(all.length + 1);
    expect(captured).toEqual(replayed);
    expect(captured.map((frame) => frame.chunk)).toEqual(["started\n", "🙂", "bye"]);
  });

  test("replay from the start after a look that could not store its output", async () => {
    const { runner, seen, look } = await rig({
      runningRetained: true,
      frames: [{ channel: "stdout", bytes: "one" }, ...ticks(3)],
    });
    const kept = new OpReadCheckpoints();
    const captured: string[] = [];
    const capture = async (frames: OpStreamOutputFrame[]) =>
      void captured.push(...frames.map((frame) => frame.chunk));
    await look(kept, capture);
    runner.advance(OP, {
      runningRetained: true,
      frames: [
        { channel: "stdout", bytes: "one" },
        ...ticks(3),
        { channel: "stdout", bytes: "two" },
      ],
    });
    await expect(
      look(kept, async () => {
        throw new Error("not stored");
      }),
    ).rejects.toThrow("not stored");
    expect(kept.size).toBe(0);
    await look(kept, capture);
    expect(seen.fromSeqs).toEqual(["0", "4", "0"]);
    expect(captured).toEqual(["one", "one", "two"]);
  });

  test("an exit that disagrees with what was read is refused, then replayed in full", async () => {
    const frames: FakeOpScript["frames"] = [{ channel: "stdout", bytes: "one" }, ...ticks(3)];
    const { runner, seen, look } = await rig({ runningRetained: true, frames });
    const kept = new OpReadCheckpoints();
    await look(kept, async () => {});
    runner.advance(OP, { frames, exit: { digests: { stdout: "wrong", stderr: "wrong" } } });
    await expect(look(kept, async () => {}, {})).rejects.toThrow("digest mismatch");
    runner.advance(OP, { frames });
    expect((await look(kept, async () => {}, {})).result.status).toBe("completed");
    expect(seen.fromSeqs).toEqual(["0", "4", "0"]);
  });

  test("two looks at once never share one checkpoint", async () => {
    const { seen, look } = await rig({ runningRetained: true, frames: ticks(5) });
    const kept = new OpReadCheckpoints();
    await look(kept, async () => {});
    await Promise.all([look(kept, async () => {}), look(kept, async () => {})]);
    expect(seen.fromSeqs).toEqual(["0", "5", "0"]);
    expect(kept.size).toBe(1);
  });
});

describe("kept checkpoints", () => {
  const checkpoint = () => ({}) as Parameters<OpReadCheckpoints["keep"]>[2];

  test("belong to one runner process and one op, and are taken once", () => {
    const kept = new OpReadCheckpoints();
    const one = checkpoint();
    kept.keep(subjectFor(WORKSPACE, AGENT, "connection-1"), OP, one);
    expect(kept.take(subjectFor(WORKSPACE, AGENT, "connection-2"), OP)).toBeUndefined();
    expect(kept.take(subjectFor(WORKSPACE, AGENT, "connection-1"), "other:0")).toBeUndefined();
    expect(kept.take(subjectFor(WORKSPACE, AGENT, "connection-1"), OP)).toBe(one);
    expect(kept.take(subjectFor(WORKSPACE, AGENT, "connection-1"), OP)).toBeUndefined();
  });

  test("are bounded: the least recently kept go first", () => {
    const kept = new OpReadCheckpoints(2);
    for (const op of ["a", "b", "a", "c"]) kept.keep("runner", op, checkpoint());
    expect(kept.size).toBe(2);
    expect(kept.take("runner", "b")).toBeUndefined();
    expect(kept.take("runner", "a")).toBeDefined();
    expect(kept.take("runner", "c")).toBeDefined();
  });

  test("of commands no look returns to are dropped", async () => {
    const kept = new OpReadCheckpoints(100, 30);
    kept.keep("runner", "ended elsewhere", checkpoint());
    await Bun.sleep(40);
    kept.keep("runner", "running", checkpoint());
    expect(kept.size).toBe(1);
    expect(kept.take("runner", "running")).toBeDefined();
  });
});

describe("liveness ticks", () => {
  test("of a replay share an ack instead of getting one each", async () => {
    const { look, creditAcks } = await rig({ runningRetained: true, frames: ticks(2_000) });
    expect((await look(undefined, async () => {})).delivered).toBe(2_000);
    // One, or one more for each second a slow machine takes.
    expect(creditAcks().length).toBeGreaterThan(0);
    expect(creditAcks().length).toBeLessThan(20);
  });

  test("of a live op are each answered", async () => {
    const { deps, transport, creditAcks } = await rig({ runningRetained: true, frames: [] });
    let handler: ((payload: Uint8Array) => void) | undefined;
    const client = new OpStreamExecClient({
      ...deps,
      ackIntervalMs: 250, // a tick is answered from 50 ms after the last ack
      transport: {
        ...deps.transport,
        subscribe: async (subject, onMessage) => {
          handler = onMessage;
          return await transport.subscribe(subject, onMessage);
        },
      },
    });
    const reading = client.readExisting(OP, 1000, async () => {});
    const { OpFrame } = await import("@opengeni/agent-proto");
    let answered = 0;
    for (let seq = 1; seq <= 3; seq += 1) {
      await Bun.sleep(65);
      // A periodic ack just before the tick has granted the same credit.
      const before = creditAcks().length;
      if (before > answered) await Bun.sleep(65);
      const unanswered = creditAcks().length;
      handler!(
        OpFrame.encode({
          opId: OP,
          seq: String(seq),
          body: { $case: "progress", progress: {} },
        }).finish(),
      );
      answered = creditAcks().length;
      expect(answered).toBe(unanswered + 1);
    }
    await reading;
  });

  test("are all answered once the read attached again, which grants no window", async () => {
    const { deps, runner, creditAcks } = await rig({ runningRetained: true, frames: ticks(6) });
    // The wire loses the first frame once, so the read heals the gap.
    let lost = false;
    const client = new OpStreamExecClient({
      ...deps,
      transport: {
        ...deps.transport,
        subscribe: async (subject, onMessage) =>
          await deps.transport.subscribe(subject, (payload) => {
            if (!lost) lost = true;
            else onMessage(payload);
          }),
      },
    });
    const result = await client.readExisting(OP, 1000, async () => {}, { untilCaughtUp: true });
    expect(result).toMatchObject({ status: "running", replaySequence: "6" });
    expect(runner.runs.get(OP)!.attachCount).toBeGreaterThan(1);
    expect(creditAcks()).toHaveLength(6);
  });
});
