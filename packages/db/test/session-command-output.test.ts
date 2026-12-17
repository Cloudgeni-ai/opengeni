import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { CommandReadResult } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  settleConnectedMachineSessionBackgroundCommand,
  settleClaimedConnectedMachineBackgroundCommand,
  type DbClient,
} from "../src";
import {
  appendSessionCommandOutput,
  appendSessionCommandOutputs,
  createConnectedCommandOutputCapture,
} from "../src/session-command-output";
import {
  readSessionBackgroundCommandOutput,
  recordConnectedMachineBackgroundCommandProof,
} from "../src/session-background-commands";
import { fromPostgresLosslessJson } from "../src/lossless-json";
import {
  FakeOpRunner,
  InMemoryOpStreamTransport,
} from "../../runtime/src/sandbox/selfhosted/op-testing";
import { SelfhostedSession } from "../../runtime/src/sandbox/selfhosted/session";
import { runWithToolCallCorrelation } from "../../runtime/src/sandbox/op-correlation";

let shared: SharedTestDatabase;
let client: DbClient;
let accountId: string, workspaceId: string, sessionId: string, sandboxGroupId: string;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-command-output");
  if (!acquired) throw new Error("Command output tests require PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Output capture",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Output capture",
    subjectId: `test-${suffix}`,
  });
  ({ accountId, workspaceId } = access.workspaceGrants[0]!);
  const session = await createSession(client.db, {
    accountId,
    workspaceId,
    initialMessage: "Output capture",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  sessionId = session.id;
  sandboxGroupId = session.sandboxGroupId;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function connected(
  enrollmentId: string = crypto.randomUUID(),
  opId: string = crypto.randomUUID(),
) {
  const commandId = crypto.randomUUID();
  await shared.admin`insert into session_background_commands ${shared.admin({
    id: commandId,
    account_id: accountId,
    workspace_id: workspaceId,
    session_id: sessionId,
    provider: "connected_machine",
    state: "running",
    control_workspace_id: workspaceId,
    enrollment_id: enrollmentId,
    connection_instance_id: "launch",
    op_id: opId,
    command_preview: "read postgres://u:demo-123@db.local",
  })}`;
  return { accountId, workspaceId, sessionId, commandId };
}

test("native zero-exit failure persists exact details in pending notification and a fresh reader", async () => {
  for (const failureCode of [
    "OP_OVERFLOW",
    "OP_PIPE_IO",
    "OP_SPOOL_IO",
    "OP.BAD:" + "x".repeat(140),
  ]) {
    const persistedCode = failureCode.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 128);
    const enrollmentId = crypto.randomUUID();
    const correlation = crypto.randomUUID();
    const opId = `${correlation}:0`;
    const identity = await connected(enrollmentId, opId);
    const transport = new InMemoryOpStreamTransport();
    const runner = new FakeOpRunner({
      transport,
      workspaceId,
      agentId: enrollmentId,
      connectionInstanceId: "launch",
    });
    const detail = { retained_bytes: "268435456", stdout_bytes: "7" };
    runner.script(opId, {
      live: true,
      holdUntilCancel: true,
      frames: [{ channel: "stdout", bytes: "partial" }],
      exit: { exitCode: 0, failureCode, failureDetail: detail },
    });
    const session = new SelfhostedSession({
      workspaceId,
      workspaceRoot: "/home/user/project",
      agentId: enrollmentId,
      connectionInstanceId: "launch",
      controlRpc: runner,
      relay: { host: "relay.test" },
      timeoutMs: 2000,
      execTimeoutMs: 5000,
      retryClock: { sleep: async () => {}, jitter: () => 0.5 },
      opStream: { transport },
      adoptBackgroundCommand: async () => ({ commandId: identity.commandId }),
      captureBackgroundCommandOutput: async (_id, frames) => {
        for (const frame of frames)
          await appendSessionCommandOutput(client.db, {
            ...identity,
            ...frame,
            chunkId: `op-frame:${frame.sequence}`,
          });
      },
      settleBackgroundCommand: async (command) => {
        await settleConnectedMachineSessionBackgroundCommand(client.db, {
          ...identity,
          ...command,
        });
      },
    });
    await runWithToolCallCorrelation(correlation, () =>
      session.execCommand({ cmd: "work", yieldTimeMs: 1 }),
    );
    runner.runs.get(opId)!.script.holdUntilCancel = false;
    await expect(session.refreshOwnedCommand(identity.commandId)).rejects.toMatchObject({
      detail: { failure_code: failureCode, ...detail },
    });
    const [notification] =
      await shared.admin`select classification, summary, payload, payload_codec_version, state from session_system_updates where session_id=${sessionId} and source_id=${identity.commandId} and kind='background_command_result'`;
    expect(notification).toMatchObject({ classification: "failure", state: "pending" });
    expect(notification!.summary).not.toContain("completed successfully");
    expect(notification!.summary).toContain(
      "postgres://u:[redacted secret: database password]@db.local",
    );
    expect(
      fromPostgresLosslessJson(notification!.payload, notification!.payload_codec_version),
    ).toMatchObject({ failure: { code: persistedCode, detail, retryable: false } });
    const newClient = createDb(shared.appUrl, { max: 1 });
    try {
      const read = await readSessionBackgroundCommandOutput(newClient.db, identity);
      const parsed = CommandReadResult.parse({
        ...read,
        waitedMs: 0,
        timedOut: false,
        aborted: false,
        liveFanout: false,
      });
      expect(parsed).toMatchObject({
        exitCode: 0,
        terminal: true,
        failure: { code: persistedCode, detail, retryable: false },
      });
      expect(parsed.chunks.map((chunk) => chunk.chunk).join("")).toBe("partial");
    } finally {
      await newClient.close();
    }
  }
});

test("restored failure detail outside the application contract does not hide retained output", async () => {
  for (const detail of [{ count: 7 }, { text: "x".repeat(3000) }]) {
    const identity = await connected();
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: "retained",
      stream: "stdout",
      chunk: "kept",
    });
    await shared.admin`update session_background_commands set state='exited', exit_code=0, settled_at=now(),
      runner_failure=${shared.admin.json({ code: "OP_OVERFLOW", retryable: false, detail })}
      where id=${identity.commandId}`;
    const result = await readSessionBackgroundCommandOutput(client.db, identity);
    expect(result?.failure).toMatchObject({
      code: "OP_OVERFLOW",
      retryable: false,
      detail: { metadata_error: expect.any(String) },
    });
    expect(result?.chunks.map((part) => part.chunk).join("")).toBe("kept");
  }
});

test("checkpointed runner details survive settlement recovery and conflicting proof fails closed", async () => {
  const enrollmentId = crypto.randomUUID();
  const opId = crypto.randomUUID();
  const identity = await connected(enrollmentId, opId);
  const claimId = crypto.randomUUID();
  await shared.admin`update session_background_commands set reconcile_claim_id=${claimId}, reconcile_claimed_at=now() where id=${identity.commandId}`;
  const claim = {
    ...identity,
    enrollmentId,
    opId,
    claimId,
    state: "running" as const,
    controlWorkspaceId: workspaceId,
    connectionInstanceId: "launch",
    reconcileAttempts: 1,
    proof: null,
  };
  const failure = {
    code: "OP_OVERFLOW",
    detail: { retained_bytes: "4096" },
    retryable: false as const,
  };
  const proof = {
    outcome: "exited" as const,
    exitCode: 0,
    reason: "op_failure_OP_OVERFLOW",
    failure,
    observedAt: new Date(),
  };
  await recordConnectedMachineBackgroundCommandProof(client.db, { claim, proof });
  await expect(
    recordConnectedMachineBackgroundCommandProof(client.db, {
      claim,
      proof: { ...proof, failure: { ...failure, detail: { retained_bytes: "8192" } } },
    }),
  ).rejects.toThrow("conflicts with durable proof");
  expect(
    await settleConnectedMachineSessionBackgroundCommand(client.db, {
      ...identity,
      controlWorkspaceId: workspaceId,
      enrollmentId,
      connectionInstanceId: "launch",
      opId,
      outcome: "exited",
      exitCode: 0,
      reason: proof.reason,
      failure: { ...failure, detail: { retained_bytes: "8192" } },
    }),
  ).toBeNull();
  const freshClient = createDb(shared.appUrl, { max: 1 });
  try {
    expect(
      (await settleClaimedConnectedMachineBackgroundCommand(freshClient.db, { claim })).settled,
    ).toBe(true);
    const [notification] =
      await shared.admin`select classification, payload, payload_codec_version from session_system_updates where session_id=${sessionId} and source_id=${identity.commandId} and kind='background_command_result'`;
    expect(notification!.classification).toBe("failure");
    expect(
      fromPostgresLosslessJson(notification!.payload, notification!.payload_codec_version),
    ).toMatchObject({ failure });
    expect((await readSessionBackgroundCommandOutput(freshClient.db, identity)).failure).toEqual(
      failure,
    );
  } finally {
    await freshClient.close();
  }
});

test("runner failure storage rejects malformed or oversized metadata without changing command state", async () => {
  const identity = await connected();
  for (const failure of [
    { retryable: false },
    { code: "OP_OVERFLOW", retryable: true },
    { code: "OP_OVERFLOW", retryable: false, detail: { bytes: "x".repeat(9000) } },
  ]) {
    await expect(
      (async () => {
        await shared.admin`update session_background_commands set runner_failure=${JSON.stringify(failure)}::jsonb where id=${identity.commandId}`;
      })(),
    ).rejects.toThrow("session_background_commands_runner_failure_check");
  }
  expect((await readSessionBackgroundCommandOutput(client.db, identity)).state).toBe("running");
});

test("captured frames are idempotent, pageable while running, and do not observe completion", async () => {
  const identity = await connected();
  const chunk = "prefix\0" + "🙂".repeat(20_000);
  const input = { ...identity, chunkId: "op-frame:1", stream: "stdout" as const, chunk };
  const receipts = await Promise.all([
    appendSessionCommandOutput(client.db, input),
    appendSessionCommandOutput(client.db, input),
  ]);
  expect(receipts.flat()).toHaveLength(3);
  expect(receipts.flat().every((event) => event.type === "sandbox.command.output.delta")).toBe(
    true,
  );
  let cursor: string | undefined;
  let recovered = "";
  do {
    const page = await readSessionBackgroundCommandOutput(client.db, {
      ...identity,
      ...(cursor ? { cursor } : {}),
      maxOutputBytes: 65536,
    });
    expect(page.terminal).toBe(false);
    expect(page.completionObservedAt).toBeNull();
    recovered += page.chunks.map((item) => item.chunk).join("");
    cursor = page.hasMore ? page.nextCursor : undefined;
  } while (cursor);
  expect(recovered).toBe(chunk);
  const [count] =
    await shared.admin`select count(*)::int as n from session_events where session_id=${sessionId} and type='sandbox.command.output.delta' and payload->>'commandId'=${identity.commandId}`;
  expect(count!.n).toBe(3);
});

test("unknown and cross-session command identities cannot publish output", async () => {
  const identity = await connected();
  await expect(
    appendSessionCommandOutput(client.db, {
      ...identity,
      commandId: crypto.randomUUID(),
      chunkId: "one",
      stream: "stdout",
      chunk: "no",
    }),
  ).rejects.toThrow("retained command identity");
  await expect(
    appendSessionCommandOutput(client.db, {
      ...identity,
      sessionId: crypto.randomUUID(),
      chunkId: "one",
      stream: "stdout",
      chunk: "no",
    }),
  ).rejects.toThrow();
});

test("already-settled zero-exit runner failures survive durable output read and public parsing", async () => {
  for (const failureCode of ["OP_OVERFLOW", "OP_PIPE_IO", "OP_SPOOL_IO", ""]) {
    const identity = await connected();
    const reason = failureCode ? `op_failure_${failureCode}` : "op_exit";
    await shared.admin`update session_background_commands set state='exited', exit_code=0, settlement_reason=${reason}, settled_at=now() where id=${identity.commandId}`;
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: "op-frame:1",
      stream: "stdout",
      chunk: "retained partial",
    });
    const page = await readSessionBackgroundCommandOutput(client.db, identity);
    const parsed = CommandReadResult.parse({
      ...page,
      waitedMs: 0,
      timedOut: false,
      aborted: false,
      liveFanout: false,
    });
    expect(parsed).toMatchObject({ terminal: true, exitCode: 0, settlementReason: reason });
    expect(parsed.failure).toEqual(
      failureCode ? { code: failureCode, retryable: false } : undefined,
    );
    expect(parsed.chunks.map((chunk) => chunk.chunk).join("")).toBe("retained partial");
    expect(parsed.completionObservedAt).not.toBeNull();
  }
});

test("managed initial output persists before background adoption", async () => {
  const commandId = crypto.randomUUID(),
    leaseId = crypto.randomUUID(),
    admissionId = crypto.randomUUID(),
    actorId = crypto.randomUUID();
  await shared.admin`insert into sandbox_leases ${shared.admin({ id: leaseId, account_id: accountId, workspace_id: workspaceId, sandbox_group_id: sandboxGroupId, backend: "local", expires_at: new Date(Date.now() + 60_000) })}`;
  await shared.admin`insert into sandbox_lease_holders ${shared.admin({ account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, kind: "process", holder_id: `process:${commandId}`, subject_id: sessionId })}`;
  await shared.admin`insert into sandbox_workspace_mutation_admissions ${shared.admin({ id: admissionId, account_id: accountId, workspace_id: workspaceId, lease_id: leaseId, sandbox_group_id: sandboxGroupId, session_id: sessionId, actor_kind: "direct", actor_id: actorId, holder_kind: "direct", holder_id: `direct:${actorId}`, lease_epoch: 0, provider_backend: "local", provider_instance_id: "test-instance", route_kind: "active", route_epoch: 0, workspace_generation: 1, operation: "terminalExec", provider_outcome: "retained" })}`;
  await shared.admin`insert into sandbox_retained_processes ${shared.admin({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: sessionId, lease_id: leaseId, sandbox_group_id: sandboxGroupId, parent_admission_id: admissionId, holder_id: `process:${commandId}`, owner_actor_kind: "direct", owner_actor_id: actorId, lease_epoch: 0, provider_backend: "local", provider_instance_id: "test-instance", route_kind: "active", route_epoch: 0, provider_session_id: 1 })}`;
  await appendSessionCommandOutput(client.db, {
    accountId,
    workspaceId,
    sessionId,
    commandId,
    chunkId: "initial",
    stream: "stdout",
    chunk: "started\n",
  });
  await shared.admin`insert into session_background_commands ${shared.admin({ id: commandId, account_id: accountId, workspace_id: workspaceId, session_id: sessionId, provider: "managed", state: "running", retained_process_id: commandId })}`;
  const page = await readSessionBackgroundCommandOutput(client.db, {
    accountId,
    workspaceId,
    sessionId,
    commandId,
  });
  expect(page.chunks.map((item) => item.chunk).join("")).toBe("started\n");
  expect(page.completionObservedAt).toBeNull();
});

test("a replay that extends a captured chunk inserts only its missing parts, in order", async () => {
  const identity = await connected();
  const head = "a".repeat(16_384);
  const input = { ...identity, chunkId: "op-frame:replay", stream: "stdout" as const };
  expect(await appendSessionCommandOutput(client.db, { ...input, chunk: head })).toHaveLength(1);
  const extended = await appendSessionCommandOutput(client.db, {
    ...input,
    chunk: head + "b".repeat(50),
  });
  expect(extended).toHaveLength(1);
  expect((extended[0]!.payload as { chunk: string }).chunk).toBe("b".repeat(50));
  const rows =
    await shared.admin`select sequence, payload->>'chunk' as chunk from session_events where session_id=${sessionId} and type='sandbox.command.output.delta' and payload->>'commandId'=${identity.commandId} order by sequence`;
  expect(rows.map((row) => row.chunk)).toEqual([head, "b".repeat(50)]);
  expect(Number(rows[1]!.sequence)).toBe(Number(rows[0]!.sequence) + 1);
});

test("a replay that changes a captured part is rejected without inserting anything", async () => {
  const identity = await connected();
  const input = { ...identity, chunkId: "op-frame:changed", stream: "stdout" as const };
  await appendSessionCommandOutput(client.db, { ...input, chunk: "a".repeat(16_384) });
  await expect(
    appendSessionCommandOutput(client.db, {
      ...input,
      chunk: "c".repeat(16_384) + "d".repeat(10),
    }),
  ).rejects.toThrow("retry changed the captured chunk");
  const [count] =
    await shared.admin`select count(*)::int as n from session_events where session_id=${sessionId} and type='sandbox.command.output.delta' and payload->>'commandId'=${identity.commandId}`;
  expect(count!.n).toBe(1);
});

test("a replay stores many frames a batch at a time, and a later replay of the same frames adds only what is new", async () => {
  const identity = await connected();
  const capture = createConnectedCommandOutputCapture(client.db, identity);
  const frames = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => ({
      sequence: String(from + index),
      stream: (index % 3 === 0 ? "stderr" : "stdout") as "stdout" | "stderr",
      chunk: `line ${from + index}\n`,
    }));
  // An earlier collector stored a prefix before its claim ended.
  await capture(identity.commandId, frames(1, 300));
  // The next one replays from the start and reaches the exit.
  await capture(identity.commandId, frames(1, 700));
  const rows =
    await shared.admin`select sequence, payload->>'chunk' as chunk, payload->>'stream' as stream from session_events where session_id=${sessionId} and type='sandbox.command.output.delta' and payload->>'commandId'=${identity.commandId} order by sequence`;
  expect(rows.map((row) => row.chunk)).toEqual(frames(1, 700).map((frame) => frame.chunk));
  expect(rows.map((row) => row.stream)).toEqual(frames(1, 700).map((frame) => frame.stream));
  // A batch belongs to one command.
  const other = await connected();
  await expect(
    appendSessionCommandOutputs(client.db, [
      { ...identity, chunkId: "op-frame:701", stream: "stdout", chunk: "x" },
      { ...other, chunkId: "op-frame:1", stream: "stdout", chunk: "y" },
    ]),
  ).rejects.toThrow("belongs to one command");
});

test("a head-and-tail read returns the start and end of large output, and paging still visits every byte", async () => {
  const identity = await connected();
  const lines = Array.from({ length: 300 }, (_, index) => `line ${index} ${"x".repeat(60)}\n`);
  for (const [index, line] of lines.entries()) {
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: `op-frame:${index}`,
      stream: index % 7 === 0 ? ("stderr" as const) : ("stdout" as const),
      chunk: line,
    });
  }
  const full = lines.join("");
  const read = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    maxOutputBytes: 4096,
    headAndTail: true,
  });
  expect(
    CommandReadResult.safeParse({
      ...read,
      waitedMs: 0,
      timedOut: false,
      aborted: false,
      liveFanout: true,
    }).success,
  ).toBe(true);
  const head = read.chunks.map((item) => item.chunk).join("");
  const tail = (read as { tail?: { chunks: Array<{ chunk: string }> } })
    .tail!.chunks.map((item) => item.chunk)
    .join("");
  const omitted = (read as { omitted?: { bytes: number; cursor: string } }).omitted!;
  expect(full.startsWith(head)).toBe(true);
  expect(full.endsWith(tail)).toBe(true);
  expect(head.startsWith("line 0 ")).toBe(true);
  expect(tail.endsWith(`line 299 ${"x".repeat(60)}\n`)).toBe(true);
  expect(Buffer.byteLength(head) + Buffer.byteLength(tail)).toBeLessThanOrEqual(4096);
  expect(Buffer.byteLength(head) + Buffer.byteLength(tail)).toBeGreaterThan(4000);
  // Whole rows in the middle are estimated from the average fetched row.
  const exactOmitted = Buffer.byteLength(full) - Buffer.byteLength(head) - Buffer.byteLength(tail);
  expect(Math.abs(omitted.bytes - exactOmitted)).toBeLessThan(exactOmitted * 0.02);
  expect(
    read.chunks.length + (read as { tail?: { chunks: unknown[] } }).tail!.chunks.length,
  ).toBeLessThanOrEqual(64);
  expect(read.hasMore).toBe(true);
  expect(read.nextCursor).toBe(omitted.cursor);
  expect(read.terminal).toBe(false);
  expect(read.completionObservedAt).toBeNull();

  // Paging on from nextCursor, as programmatic callers do, recovers everything.
  let recovered = head;
  let cursor: string | undefined = read.nextCursor;
  while (cursor) {
    const page = await readSessionBackgroundCommandOutput(client.db, {
      ...identity,
      cursor,
      maxOutputBytes: 4096,
      headAndTail: true,
    });
    recovered += page.chunks.map((item) => item.chunk).join("");
    cursor = page.hasMore ? page.nextCursor : undefined;
  }
  expect(recovered).toBe(full);

  // endCursor follows the newest output: nothing new, then only the new frame.
  const endCursor = (read as { endCursor?: string }).endCursor!;
  const quiet = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    cursor: endCursor,
    headAndTail: true,
  });
  expect(quiet.chunks).toEqual([]);
  expect(quiet.hasMore).toBe(false);
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:new",
    stream: "stdout",
    chunk: "fresh\n",
  });
  const fresh = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    cursor: endCursor,
    headAndTail: true,
  });
  expect(fresh.chunks.map((item) => item.chunk).join("")).toBe("fresh\n");
  expect(fresh.hasMore).toBe(false);
});

test("many small frames, interleaved with another command, stay within one page of chunks", async () => {
  const identity = await connected();
  const other = await connected();
  const frames = Array.from(
    { length: 100 },
    (_, index) => `${String(index % 1000).padStart(3, "0")}\n`,
  );
  for (const [index, frame] of frames.entries()) {
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: `op-frame:${index}`,
      stream: "stdout",
      chunk: frame,
    });
    await appendSessionCommandOutput(client.db, {
      ...other,
      chunkId: `op-frame:${index}`,
      stream: "stdout",
      chunk: "other\n",
    });
  }
  const read = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    headAndTail: true,
  });
  const parsed = CommandReadResult.safeParse({
    ...read,
    waitedMs: 0,
    timedOut: false,
    aborted: false,
    liveFanout: true,
  });
  expect(parsed.success).toBe(true);
  const tail = (read as { tail?: { chunks: Array<{ chunk: string }> } }).tail!;
  expect(read.chunks.length + tail.chunks.length).toBeLessThanOrEqual(64);
  expect(read.chunks.map((item) => item.chunk)).toEqual(frames.slice(0, 32));
  expect(tail.chunks.map((item) => item.chunk)).toEqual(frames.slice(68));
  // Uniform frames make the estimate exact, and it is never zero.
  expect((read as { omitted?: { bytes: number } }).omitted!.bytes).toBe(36 * 4);
  expect(read.hasMore).toBe(true);
  // Paging the middle from nextCursor without the tail recovers it in order.
  const middle = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    cursor: read.nextCursor,
  });
  expect(middle.chunks.map((item) => item.chunk).slice(0, 36)).toEqual(frames.slice(32, 68));
});

test("a head-and-tail read of one oversized frame keeps both ends of that frame", async () => {
  const identity = await connected();
  const chunk = `START${"🙂".repeat(5_000)}END`;
  await appendSessionCommandOutput(client.db, {
    ...identity,
    chunkId: "op-frame:big",
    stream: "stdout",
    chunk,
  });
  const read = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    maxOutputBytes: 1001,
    headAndTail: true,
  });
  const head = read.chunks.map((item) => item.chunk).join("");
  const tail = (read as { tail?: { chunks: Array<{ chunk: string }> } })
    .tail!.chunks.map((item) => item.chunk)
    .join("");
  const omitted = (read as { omitted?: { bytes: number } }).omitted!;
  expect(head.startsWith("START")).toBe(true);
  expect(tail.endsWith("END")).toBe(true);
  expect(chunk.startsWith(head) && chunk.endsWith(tail)).toBe(true);
  expect(Buffer.byteLength(head) + Buffer.byteLength(tail)).toBeLessThanOrEqual(1001);
  expect(omitted.bytes).toBe(
    Buffer.byteLength(chunk) - Buffer.byteLength(head) - Buffer.byteLength(tail),
  );
});

test("a head-and-tail read of output within the budget returns it whole", async () => {
  const identity = await connected();
  for (const [index, line] of ["one\n", "two\n", "three\n"].entries()) {
    await appendSessionCommandOutput(client.db, {
      ...identity,
      chunkId: `op-frame:${index}`,
      stream: "stdout",
      chunk: line,
    });
  }
  const read = await readSessionBackgroundCommandOutput(client.db, {
    ...identity,
    headAndTail: true,
  });
  expect(read.chunks.map((item) => item.chunk).join("")).toBe("one\ntwo\nthree\n");
  expect(read.hasMore).toBe(false);
  expect((read as { omitted?: unknown }).omitted).toBeUndefined();
  expect((read as { endCursor?: string }).endCursor).toBe(read.nextCursor);
});
