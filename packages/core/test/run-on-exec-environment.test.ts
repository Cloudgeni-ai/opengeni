import { expect, spyOn, test } from "bun:test";
import * as db from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import { testSettings } from "@opengeni/testing/settings";
import { runOnSandbox } from "../src/sandbox/fleet";

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const TARGET = "22222222-2222-4222-8222-222222222222";
const ENROLLMENT = "33333333-3333-4333-8333-333333333333";

async function runOn(options: { machine: boolean; environment: () => Promise<never> }) {
  const sandbox = spyOn(db, "getSandbox").mockResolvedValue(
    options.machine
      ? ({
          id: TARGET,
          workspaceId: WORKSPACE,
          kind: "selfhosted",
          enrollmentId: ENROLLMENT,
          name: "Synthetic machine",
          scope: "workspace",
        } as db.SandboxRecord)
      : null,
  );
  const enrollment = spyOn(db, "getLiveEnrollmentConnection").mockResolvedValue({
    id: ENROLLMENT,
    workspaceId: WORKSPACE,
    status: "active",
    connectionInstanceId: "runner-a",
    workspaceRoot: "/workspace",
    agentCapabilities: {},
    opStream: false,
  } as unknown as db.EnrollmentRecord);
  let requests = 0;
  try {
    return {
      result: await runOnSandbox(
        {
          db: {} as db.Database,
          settings: testSettings(),
          bus: {
            getRequestConnection: async () => ({
              request: async () => {
                requests += 1;
                throw new Error("nothing is sent to the machine");
              },
            }),
          } as unknown as EventBus,
        },
        {
          accountId: WORKSPACE,
          workspaceId: WORKSPACE,
          sessionId: TARGET,
          sessionBackend: "selfhosted",
          sessionGroupId: TARGET,
        },
        TARGET,
        { kind: "exec", cmd: "gh api user" },
        { transientExecEnvironment: options.environment },
      ).catch((error: unknown) => error),
      requests,
    };
  } finally {
    sandbox.mockRestore();
    enrollment.mockRestore();
  }
}

test("run_on prepares the command's environment only for a resolved machine, and a failure stops the command", async () => {
  let calls = 0;
  const refusal = new Error("Your GitHub could not be prepared for this command.");
  const environment = async () => {
    calls += 1;
    throw refusal;
  };

  const missing = await runOn({ machine: false, environment });
  expect(missing.result).toMatchObject({ ok: false });
  expect(calls).toBe(0);

  const resolved = await runOn({ machine: true, environment });
  expect(resolved.result).toBe(refusal);
  expect(calls).toBe(1);
  expect(resolved.requests).toBe(0);
});
