import { describe, expect, test } from "bun:test";
import { moduleSource, sourceUnit } from "@opengeni/testing/module-source";

const SCHEDULED_TASKS = "apps/worker/src/activities/scheduled-tasks";

describe("scheduled task Connected Machine dispatch", () => {
  test("shares fail-closed route seeding across first dispatch and recovery", async () => {
    const source = moduleSource(`${SCHEDULED_TASKS}/activities`);
    const routeSource = moduleSource(`${SCHEDULED_TASKS}/session-route`);
    const recoverySource = moduleSource(`${SCHEDULED_TASKS}/dispatch-recovery`);
    const normalDispatch = source.indexOf("const executeDispatch = async");
    const normalSeed = source.indexOf(
      "session = await seedScheduledGeneratedSessionRoute(",
      normalDispatch,
    );
    const normalInitialize = source.indexOf("await initializeSessionStartAtomically(", normalSeed);
    const sharedSeed = routeSource.indexOf("async function seedScheduledGeneratedSessionRoute(");
    const swap = routeSource.indexOf("await swapActiveSandbox(", sharedSeed);
    const atomicFailure = routeSource.indexOf("await failScheduledGeneratedSessionRoute(", swap);
    const recovery = recoverySource.indexOf("async function recoverBoundScheduledTaskDispatch(");
    const recoverySeed = recoverySource.indexOf(
      "session = await seedScheduledGeneratedSessionRoute(",
      recovery,
    );
    const pointerInvariant = recoverySource.indexOf("session.activeSandboxId !==", recoverySeed);
    const recoveryInitialize = recoverySource.indexOf(
      "await initializeSessionStartAtomically(",
      pointerInvariant,
    );

    expect(normalDispatch).toBeGreaterThan(0);
    expect(normalSeed).toBeGreaterThan(normalDispatch);
    expect(normalInitialize).toBeGreaterThan(normalSeed);
    expect(sharedSeed).toBeGreaterThan(0);
    expect(swap).toBeGreaterThan(sharedSeed);
    expect(atomicFailure).toBeGreaterThan(swap);
    expect(recovery).toBeGreaterThan(0);
    expect(recoverySeed).toBeGreaterThan(recovery);
    expect(pointerInvariant).toBeGreaterThan(recoverySeed);
    expect(recoveryInitialize).toBeGreaterThan(pointerInvariant);
  });

  test("freezes the selected machine backend and OS during occurrence acceptance", async () => {
    const acceptance = sourceUnit(
      moduleSource(`${SCHEDULED_TASKS}/occurrence-steps/execution`),
      "if (generatedTarget && resolvedMachineTarget)",
    );
    const source = moduleSource(`${SCHEDULED_TASKS}/activities`);
    const sessionCreate = source.indexOf("const sessionInput:");
    const sessionInitialize = source.indexOf(
      "await initializeSessionStartAtomically(",
      sessionCreate,
    );

    expect(sessionCreate).toBeGreaterThan(0);
    expect(acceptance).toContain('sandboxBackend = "selfhosted"');
    expect(acceptance).toContain("sandboxOs = enrollment.os");
    expect(source.slice(sessionCreate, sessionInitialize)).toContain("sandboxBackend,");
    expect(source.slice(sessionCreate, sessionInitialize)).toContain("sandboxOs,");
    expect(source.slice(sessionCreate, sessionInitialize)).not.toContain('sandboxOs: "linux"');
  });
});
