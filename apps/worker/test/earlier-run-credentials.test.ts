import { afterEach, describe, expect, test } from "bun:test";
import {
  clearRunCredentials,
  materializeRunCredentials,
  normalizeRunCredentialsResolution,
  runCredentialFilesRemain,
} from "@opengeni/runtime";
import {
  closeLiveBoxes,
  makeBox,
  type LiveLocalSession,
} from "../../../packages/runtime/test/run-credentials-fixture";
import { createEarlierRunCredentialWithdrawal } from "../src/activities/agent-turn/earlier-run-credentials";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-2222222222d4";
const GROUP = "33333333-3333-4333-8333-333333333333";
const EARLIER_ATTEMPT = "44444444-4444-4444-8444-44444444d111";

afterEach(closeLiveBoxes);

async function leaveFiles(box: LiveLocalSession, sessionId: string) {
  await materializeRunCredentials(
    box as never,
    normalizeRunCredentialsResolution(
      {
        status: "ok",
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId,
        environment: { AWS_SECRET_ACCESS_KEY: "secret" },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
      { accountId: ACCOUNT, workspaceId: WORKSPACE, sessionId },
    ),
    { sessionId, attemptId: EARLIER_ATTEMPT, executionGeneration: 1 },
  );
}

function withdrawal(
  sessionId: string,
  options: {
    running?: boolean | Error;
    keepForRunningCommands?: boolean;
    mutationError?: Error;
  } = {},
) {
  const queries: unknown[] = [];
  const mutations: string[] = [];
  const withdraw = createEarlierRunCredentialWithdrawal({
    db: {} as never,
    accountId: ACCOUNT,
    workspaceId: WORKSPACE,
    sessionId,
    sandboxGroupId: () => GROUP,
    keepForRunningCommands: options.keepForRunningCommands ?? true,
    runWorkspaceMutation: async (_sandbox, operation, mutation) => {
      mutations.push(operation);
      if (options.mutationError) throw options.mutationError;
      await mutation();
    },
    commandRunner: () => undefined,
    hasRunningCommand: async (_db, query) => {
      queries.push(query);
      if (options.running instanceof Error) throw options.running;
      return options.running ?? false;
    },
  });
  return { withdraw, queries, mutations };
}

const sandboxOf = (session: unknown, instanceId = "box-1", backendId = "modal", leaseEpoch = 1) =>
  ({ established: { session, instanceId, backendId }, leaseEpoch }) as never;

/** Counts the commands sent to a box. */
function counted(box: LiveLocalSession) {
  const commands: string[] = [];
  const session = {
    exec: async (args: Parameters<LiveLocalSession["exec"]>[0]) => {
      commands.push(args.cmd);
      return await box.exec(args);
    },
  };
  return { session: session as never, commands };
}

describe("withdrawing the credential files an earlier turn left", () => {
  test("removes them when no command of the chat runs on this box", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const { withdraw, queries, mutations } = withdrawal(sessionId);
    await withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
    expect(queries).toEqual([
      {
        accountId: ACCOUNT,
        workspaceId: WORKSPACE,
        sessionId,
        sandboxGroupId: GROUP,
        leaseEpoch: 1,
        providerInstanceId: "box-1",
      },
    ]);
    expect(mutations).toEqual(["runCredentialClear"]);
  });

  test("keeps them while a background command of the chat may use them", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const { withdraw, mutations } = withdrawal(sessionId, { running: true });
    await withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(true);
    expect(mutations).toEqual([]);
  });

  test("removes them despite a running command once their identity is withdrawn", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const { withdraw } = withdrawal(sessionId, { running: true, keepForRunningCommands: false });
    await withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
  });

  test("a box with nothing left costs one command, once", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    const { session, commands } = counted(box);
    const { withdraw, queries, mutations } = withdrawal(sessionId);
    await withdraw(session, sandboxOf(session));
    await withdraw(session, sandboxOf(session));
    expect(commands).toHaveLength(1);
    expect(queries).toEqual([]);
    expect(mutations).toEqual([]);
  });

  test("checks a replacement box and a new lease epoch again", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    const { session, commands } = counted(box);
    const { withdraw } = withdrawal(sessionId);
    await withdraw(session, sandboxOf(session));
    await leaveFiles(box, sessionId);
    await withdraw(session, sandboxOf(session, "box-2"));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
    const before = commands.length;
    await withdraw(session, sandboxOf(session, "box-2", "modal", 2));
    expect(commands.length).toBe(before + 1);
  });

  test("leaves another chat's files in a shared sandbox alone", async () => {
    const sessionId = crypto.randomUUID();
    const otherSessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    await leaveFiles(box, otherSessionId);
    await withdrawal(sessionId).withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
    expect(await runCredentialFilesRemain(box as never, otherSessionId)).toBe(true);
    await clearRunCredentials(box as never, otherSessionId);
  });

  test("throws every failure and tries again on the next call", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const failure = new Error("no answer");
    const silent = { exec: async () => Promise.reject(failure) } as never;
    const check = withdrawal(sessionId);
    await expect(check.withdraw(silent, sandboxOf(silent))).rejects.toThrow();
    await check.withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);

    await leaveFiles(box, sessionId);
    await expect(
      withdrawal(sessionId, { running: failure }).withdraw(box as never, sandboxOf(box)),
    ).rejects.toBe(failure);
    await expect(
      withdrawal(sessionId, { mutationError: failure }).withdraw(box as never, sandboxOf(box)),
    ).rejects.toBe(failure);
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(true);
  });

  test("sends nothing to a Connected Machine", async () => {
    const box = await makeBox();
    const { session, commands } = counted(box);
    const { withdraw } = withdrawal(crypto.randomUUID());
    await withdraw(session, sandboxOf(session, "machine", "selfhosted"));
    expect(commands).toEqual([]);
  });
});
