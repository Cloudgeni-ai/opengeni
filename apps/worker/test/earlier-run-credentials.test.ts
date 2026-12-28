import { afterEach, describe, expect, test } from "bun:test";
import { ToolCallError } from "@openai/agents";
import {
  clearRunCredentials,
  materializeBackgroundRunCredentials,
  materializeRunCredentials,
  normalizeRunCredentialsResolution,
  runCredentialFilesRemain,
  withRunCredentialEnvironment,
} from "@opengeni/runtime";
import {
  closeLiveBoxes,
  makeBox,
  type LiveLocalSession,
} from "../../../packages/runtime/test/run-credentials-fixture";
import { createEarlierRunCredentialWithdrawal } from "../src/activities/agent-turn/earlier-run-credentials";
import { agentRunFailurePayload } from "../src/activities/agent-turn/errors/failure-payload";
import { isSandboxProcessStartFailure } from "../src/activities/agent-turn/sandbox-setup-agent-failure";

const ACCOUNT = "11111111-1111-4111-8111-111111111111";
const WORKSPACE = "22222222-2222-4222-8222-2222222222d4";
const GROUP = "33333333-3333-4333-8333-333333333333";
const EARLIER_ATTEMPT = "44444444-4444-4444-8444-44444444d111";
const OLDER_ATTEMPT = "44444444-4444-4444-8444-44444444d000";

afterEach(closeLiveBoxes);

const materialFor = (sessionId: string, token = "earlier-token") =>
  normalizeRunCredentialsResolution(
    {
      status: "ok",
      accountId: ACCOUNT,
      workspaceId: WORKSPACE,
      sessionId,
      environment: { AWS_SECRET_ACCESS_KEY: "secret" },
      files: [
        { path: "azure/one/token.jwt", content: token, mode: "0400", renewable: true },
        { path: "azure/one/expires-at", content: "9999999999", mode: "0400", renewable: true },
      ],
      fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: "azure/one/token.jwt" },
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
    { accountId: ACCOUNT, workspaceId: WORKSPACE, sessionId },
  )!;

async function leaveFiles(box: LiveLocalSession, sessionId: string, attemptId = EARLIER_ATTEMPT) {
  await materializeRunCredentials(box as never, materialFor(sessionId), {
    sessionId,
    attemptId,
    executionGeneration: 1,
  });
}

const liveToken = async (box: LiveLocalSession, sessionId: string) =>
  (
    await box.exec({
      cmd: `cat /tmp/opengeni-run-credentials/${sessionId}/live/files/azure/one/token.jwt 2>/dev/null || echo gone`,
    })
  ).stdout.trim();

const versionsOf = async (box: LiveLocalSession, sessionId: string) =>
  (
    await box.exec({
      cmd: `ls -A /tmp/opengeni-run-credentials/${sessionId}/versions 2>/dev/null || true`,
    })
  ).stdout
    .split("\n")
    .filter(Boolean);

function withdrawal(
  sessionId: string,
  options: {
    running?: boolean | Error | (() => boolean);
    keepForRunningCommands?: boolean;
    mutationError?: Error;
  } = {},
) {
  const queries: unknown[] = [];
  const mutations: string[] = [];
  const outcomes: string[] = [];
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
    onOutcome: (outcome) => {
      outcomes.push(outcome);
    },
    sleep: async () => undefined,
    hasRunningCommand: async (_db, query) => {
      queries.push(query);
      if (options.running instanceof Error) throw options.running;
      return typeof options.running === "function" ? options.running() : (options.running ?? false);
    },
  });
  return { withdraw, queries, mutations, outcomes };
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

  test("keeps only what a running background command of the chat reads", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId, OLDER_ATTEMPT);
    await leaveFiles(box, sessionId);
    expect(await versionsOf(box, sessionId)).toHaveLength(2);
    const { withdraw, mutations, outcomes } = withdrawal(sessionId, { running: true });
    await withdraw(box as never, sandboxOf(box));
    const kept = await versionsOf(box, sessionId);
    expect(kept).toHaveLength(1);
    expect(kept[0]).toStartWith(`${EARLIER_ATTEMPT}-1-`);
    expect(await liveToken(box, sessionId)).toBe("earlier-token");
    expect(mutations).toEqual(["runCredentialClear"]);
    expect(outcomes).toEqual(["kept_for_command"]);

    // The renewal that keeps the command's files fresh goes on.
    const renewed = await materializeBackgroundRunCredentials(
      box as never,
      materialFor(sessionId, "renewed-token"),
      { sessionId, attemptId: EARLIER_ATTEMPT, executionGeneration: 1 },
    );
    expect(renewed).toBe("written");
    expect(await liveToken(box, sessionId)).toBe("renewed-token");

    // Once the command has ended, the next turn removes the rest.
    await withdrawal(sessionId).withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
  });

  test("removes kept files at the turn's next setup once the command has ended", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    let running = true;
    const { withdraw, outcomes } = withdrawal(sessionId, { running: () => running });
    await withdraw(box as never, sandboxOf(box));
    await withdraw(box as never, sandboxOf(box));
    expect(await liveToken(box, sessionId)).toBe("earlier-token");
    running = false;
    await withdraw(box as never, sandboxOf(box));
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
    expect(outcomes).toEqual(["kept_for_command", "removed"]);
  });

  test("a renewal of the earlier attempt cannot bring its files back", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    await withdrawal(sessionId).withdraw(box as never, sandboxOf(box));
    const renewed = await materializeBackgroundRunCredentials(
      box as never,
      materialFor(sessionId, "renewed-token"),
      { sessionId, attemptId: EARLIER_ATTEMPT, executionGeneration: 1 },
    );
    expect(renewed).toBe("superseded");
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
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

  for (const running of [false, true]) {
    test(`leaves another chat's files in a shared sandbox alone (own command running: ${running})`, async () => {
      const sessionId = crypto.randomUUID();
      const otherSessionId = crypto.randomUUID();
      const box = await makeBox();
      await leaveFiles(box, sessionId);
      await leaveFiles(box, otherSessionId);
      // A command of the other chat, running across this turn's removal.
      const go = `/tmp/opengeni-test-go-${otherSessionId}`;
      const command = box.exec({
        cmd: withRunCredentialEnvironment(
          `for i in $(seq 200); do [ -e ${go} ] && break; sleep 0.05; done; rm -f ${go}; printf '%s|' "$AWS_SECRET_ACCESS_KEY"; cat "$AZURE_FEDERATED_TOKEN_FILE"`,
          otherSessionId,
        ),
      });
      const before = await versionsOf(box, otherSessionId);
      await withdrawal(sessionId, { running }).withdraw(box as never, sandboxOf(box));
      expect(await versionsOf(box, otherSessionId)).toEqual(before);
      await box.exec({ cmd: `touch ${go}` });
      expect((await command).stdout).toContain("secret|earlier-token");
      // Its next command still starts with its credentials.
      const next = await box.exec({
        cmd: withRunCredentialEnvironment('printf %s "$AWS_SECRET_ACCESS_KEY"', otherSessionId),
      });
      expect(next.stdout).toBe("secret");
      await clearRunCredentials(box as never, otherSessionId);
      await clearRunCredentials(box as never, sessionId);
    });
  }

  test("a refused removal stops the turn with its own error, and the next turn recovers", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const refusing = {
      exec: async (args: { cmd: string }) =>
        args.cmd.includes("rm -rf")
          ? { exitCode: 1, output: "rm: cannot remove 'env': Read-only file system" }
          : await box.exec(args),
    } as never;
    const refused = withdrawal(sessionId);
    const error = await refused.withdraw(refusing, sandboxOf(refusing)).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toMatchObject({ name: "RunCredentialFilesNotRemovedError" });
    expect(refused.outcomes).toEqual(["refused"]);
    const failure = agentRunFailurePayload(
      new ToolCallError("Failed to run function tools", error as Error),
    );
    expect(failure).toEqual({
      error:
        "Sign-in files from an earlier turn couldn't be removed from the workspace machine, so nothing was run there. Retry, or start a new chat if it keeps failing.",
      code: "run_credential_files_not_removed",
      retryable: false,
    });

    const next = withdrawal(sessionId);
    await next.withdraw(box as never, sandboxOf(box));
    expect(next.outcomes).toEqual(["removed"]);
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
  });

  test("a check that fails for a moment does not stop the turn", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    let failures = 2;
    const flaky = {
      exec: async (args: { cmd: string }) =>
        failures-- > 0 ? { exitCode: 137, output: "Killed" } : await box.exec(args),
    } as never;
    const check = withdrawal(sessionId);
    await check.withdraw(flaky, sandboxOf(flaky));
    expect(check.outcomes).toEqual([]);
  });

  test("a check that keeps failing says so, not that files remain", async () => {
    const killed = { exec: async () => ({ exitCode: 137, output: "Killed" }) } as never;
    const check = withdrawal(crypto.randomUUID());
    const error = await check.withdraw(killed, sandboxOf(killed)).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(check.outcomes).toEqual(["check_failed"]);
    expect(agentRunFailurePayload(error)).toEqual({
      error:
        "The workspace machine couldn't be checked for sign-in files from an earlier turn, so nothing was run there. Retry, or start a new chat if it keeps failing.",
      code: "run_credential_files_not_checked",
      retryable: false,
    });
  });

  test("a removal that fails for a moment is tried again", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    let refusals = 1;
    const busy = {
      exec: async (args: { cmd: string }) =>
        args.cmd.includes("rm -rf") && refusals-- > 0
          ? { exitCode: 1, output: "" }
          : await box.exec(args),
    } as never;
    const check = withdrawal(sessionId);
    await check.withdraw(busy, sandboxOf(busy));
    expect(check.outcomes).toEqual(["removed"]);
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(false);
  });

  test("a Modal box that cannot start a shell keeps its own recovery", async () => {
    const broken = {
      exec: async () => ({
        exitCode: 128,
        output:
          "Modal could not start the sandbox shell: failed to load /bin/sh: no such file or directory.\nThis command did not run.",
      }),
    } as never;
    const check = withdrawal(crypto.randomUUID());
    const error = await check.withdraw(broken, sandboxOf(broken)).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(isSandboxProcessStartFailure(error)).toBe(true);
    expect(check.outcomes).toEqual([]);
  });

  test("a failed removal whose answer repeats the command is not a removal", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const echoing = {
      exec: async (args: { cmd: string }) =>
        args.cmd.includes("rm -rf")
          ? { exitCode: 128, output: `cannot run: ${args.cmd}` }
          : await box.exec(args),
    } as never;
    const check = withdrawal(sessionId);
    await expect(check.withdraw(echoing, sandboxOf(echoing))).rejects.toMatchObject({
      code: "run_credential_files_not_removed",
    });
    expect(check.outcomes).toEqual(["refused"]);
    expect(await runCredentialFilesRemain(box as never, sessionId)).toBe(true);
  });

  test("files that were found are reported even when a later check fails", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    let checks = 1;
    const failing = {
      exec: async (args: { cmd: string }) =>
        !args.cmd.includes("rm -rf") && checks-- > 0
          ? await box.exec(args)
          : { exitCode: 137, output: "Killed" },
    } as never;
    const check = withdrawal(sessionId);
    await expect(check.withdraw(failing, sandboxOf(failing))).rejects.toMatchObject({
      code: "run_credential_files_not_removed",
    });
    expect(check.outcomes).toEqual(["refused"]);
  });

  test("throws every failure and tries again on the next call", async () => {
    const sessionId = crypto.randomUUID();
    const box = await makeBox();
    await leaveFiles(box, sessionId);
    const failure = new Error("no answer");
    const silent = { exec: async () => Promise.reject(failure) } as never;
    const check = withdrawal(sessionId);
    await expect(check.withdraw(silent, sandboxOf(silent))).rejects.toBe(failure);
    expect(check.outcomes).toEqual([]);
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
