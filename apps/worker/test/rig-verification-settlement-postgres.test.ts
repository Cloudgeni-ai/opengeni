import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { WorkflowNotFoundError } from "@temporalio/client";
import {
  beginRigChangeVerificationAttempt,
  createDb,
  createRig,
  createRigChange,
  createRigVersionForChangePromotion,
  createWorkspace,
  getRigChange,
  RigVerificationSupersededError,
  updateRigChangeStatus,
} from "@opengeni/db";
import { createObservability } from "@opengeni/observability";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import type { InspectRigVerificationRun } from "../src/activities/types";
import {
  createRigVerificationSettlementActivities,
  RIG_VERIFICATION_ENDED_ERROR,
} from "../src/activities/rig-verification/settle-ended";
import { createRigVerificationRunInspector } from "../src/rig-verification-runs";

describe("sandbox environment verifications whose run ended without a result", () => {
  let shared: SharedTestDatabase;
  let client: ReturnType<typeof createDb>;
  let workspaceId: string;
  let accountId: string;

  beforeAll(async () => {
    const acquired = await acquireSharedTestDatabase("rig-verification-settlement");
    if (!acquired) throw new Error("Real PostgreSQL is required");
    shared = acquired;
    client = createDb(shared.appUrl);
    const [account] =
      await shared.admin`insert into managed_accounts (name) values ('Settlement') returning id`;
    accountId = String(account!.id);
    workspaceId = (await createWorkspace(client.db, { accountId, name: "Settlement" })).id;
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  });

  const grant = async (granted: boolean) => {
    await shared.admin.unsafe(
      granted
        ? "grant execute on function opengeni_private.list_verifying_rig_changes_v1(uuid, integer) to opengeni_app"
        : "revoke execute on function opengeni_private.list_verifying_rig_changes_v1(uuid, integer) from opengeni_app",
    );
  };

  /** A change being verified since `minutesAgo`, on its given attempt. */
  async function verifying(input: { attempt?: number; minutesAgo?: number } = {}) {
    const rig = await createRig(client.db, {
      accountId,
      workspaceId,
      name: `rig-${crypto.randomUUID()}`,
    });
    const change = await createRigChange(client.db, {
      accountId,
      workspaceId,
      rigId: rig.id,
      baseVersionId: rig.activeVersion!.id,
      kind: "setup_append",
      payload: { command: "true" },
      proposedBy: "session:s1",
    });
    for (let attempt = 1; attempt <= (input.attempt ?? 1); attempt += 1) {
      if (attempt > 1) {
        await updateRigChangeStatus(client.db, workspaceId, change.id, { status: "failed" });
      }
      await begin(change.id);
    }
    await age(change.id, input.minutesAgo ?? 6);
    return { rig, changeId: change.id };
  }
  const begin = async (changeId: string, options: { runId?: string } = {}) =>
    await beginRigChangeVerificationAttempt(client.db, workspaceId, changeId, {
      startedAt: new Date().toISOString(),
      allowAlreadyVerifying: true,
      ...options,
    });
  const age = async (changeId: string, minutes: number) => {
    await shared.admin`
      update rig_changes set updated_at = now() - make_interval(mins => ${minutes})
      where id = ${changeId}`;
  };
  const read = async (changeId: string) => (await getRigChange(client.db, workspaceId, changeId))!;
  const sweep = async (inspect: InspectRigVerificationRun | null) => {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-control" });
    return await createRigVerificationSettlementActivities(
      async () =>
        ({ settings, db: client.db, observability, inspectRigVerificationRun: inspect }) as never,
    ).settleEndedRigVerifications();
  };
  const runOf = (changeId: string, attempt: number) =>
    `rig-verification-change-${changeId}-attempt-${attempt}`;

  test("does nothing until the database lets the worker list them", async () => {
    const { changeId } = await verifying();
    await grant(false);
    expect(await sweep(async () => "ended")).toMatchObject({ skipped: true, settled: 0 });
    await grant(true);
    expect(await sweep(null)).toMatchObject({ skipped: true, settled: 0 });
    expect((await read(changeId)).status).toBe("verifying");
  });

  test("a change whose run ended becomes failed and can be verified again", async () => {
    await grant(true);
    const { rig, changeId } = await verifying();
    expect((await sweep(async () => "ended")).settled).toBeGreaterThan(0);
    const settled = await read(changeId);
    expect(settled.status).toBe("failed");
    expect(settled.verification).toMatchObject({
      attempt: 1,
      passed: false,
      error: RIG_VERIFICATION_ENDED_ERROR,
    });
    expect(settled.verification?.finishedAt).toBeString();
    const audits = await shared.admin`
      select 1 from audit_events
      where action = 'rig.change.failed' and target_id = ${rig.id}`;
    expect(audits).toHaveLength(1);
    expect((await begin(changeId)).verification).toMatchObject({ attempt: 2, finishedAt: null });
  });

  test("a run that is still open is left alone, however old it is", async () => {
    await grant(true);
    const { changeId } = await verifying({ minutesAgo: 60 * 24 * 30 });
    await sweep(async (id) => (id === runOf(changeId, 1) ? "running" : "ended"));
    expect((await read(changeId)).status).toBe("verifying");
  });

  test("the run of the attempt before is checked too", async () => {
    await grant(true);
    const { changeId } = await verifying({ attempt: 2 });
    await sweep(async (id) => (id === runOf(changeId, 1) ? "running" : "ended"));
    expect((await read(changeId)).status).toBe("verifying");
    await sweep(async () => "ended");
    expect((await read(changeId)).status).toBe("failed");
  });

  test("a verification that just started and an engine that cannot answer change nothing", async () => {
    await grant(true);
    const recent = await verifying({ minutesAgo: 1 });
    const unknown = await verifying();
    const result = await sweep(async (id) => {
      if (id === runOf(unknown.changeId, 1)) throw new Error("engine unreachable");
      return "ended";
    });
    expect(result.failed).toBe(1);
    expect((await read(recent.changeId)).status).toBe("verifying");
    expect((await read(unknown.changeId)).status).toBe("verifying");
  });

  test("a restart while the sweep is asking wins", async () => {
    await grant(true);
    const { changeId } = await verifying();
    await sweep(async (id) => {
      // Verify pressed again: the same attempt gets a new run.
      if (id === runOf(changeId, 1)) await begin(changeId);
      return "ended";
    });
    expect((await read(changeId)).status).toBe("verifying");
  });

  test("only the run that took the change over can write its result", async () => {
    const { rig, changeId } = await verifying();
    const [lost, current] = [crypto.randomUUID(), crypto.randomUUID()];
    expect((await begin(changeId, { runId: lost })).verification).toMatchObject({ attempt: 1 });
    expect((await begin(changeId, { runId: current })).verification).toMatchObject({ attempt: 1 });
    const stale = { attempt: 1, runId: lost };
    await expect(
      updateRigChangeStatus(client.db, workspaceId, changeId, {
        status: "rejected",
        expectedRun: stale,
      }),
    ).rejects.toBeInstanceOf(RigVerificationSupersededError);
    const promote = (runId: string) =>
      createRigVersionForChangePromotion(client.db, workspaceId, rig.id, changeId, {
        expectedActiveVersionId: rig.activeVersion!.id,
        setupScript: "true",
        expectedRun: { attempt: 1, runId },
      });
    await expect(promote(lost)).rejects.toBeInstanceOf(RigVerificationSupersededError);
    expect((await read(changeId)).status).toBe("verifying");
    expect((await promote(current)).change.status).toBe("merged");
  });

  test("a run that starts after its change was settled still reports its result", async () => {
    const { changeId } = await verifying();
    await updateRigChangeStatus(client.db, workspaceId, changeId, { status: "failed" });
    const runId = crypto.randomUUID();
    const started = await begin(changeId, { runId });
    expect(started.status).toBe("verifying");
    expect(started.verification).toMatchObject({ attempt: 1, runId, error: null });
  });
});

describe("whether a verification run ended", () => {
  const temporal = (describeRun: () => Promise<{ status: { name: string } }>) => ({
    getHandle: () => ({ describe: describeRun }),
    withDeadline: async <R>(_deadline: number, call: () => Promise<R>) => await call(),
  });
  const status = (name: string) => temporal(async () => ({ status: { name } }));
  const missing = temporal(async () => {
    throw new WorkflowNotFoundError("missing", "run", undefined);
  });
  const ask = async (
    client: ReturnType<typeof temporal> | null,
    postgres: string | null,
  ): Promise<string> =>
    await createRigVerificationRunInspector({
      temporal: client,
      postgresRun: async () => postgres,
    })("run");

  test("takes every engine's word", async () => {
    expect(await ask(null, null)).toBe("ended");
    expect(await ask(null, "FAILED")).toBe("ended");
    expect(await ask(null, "RUNNING")).toBe("running");
    expect(await ask(missing, null)).toBe("ended");
    expect(await ask(missing, "RUNNING")).toBe("running");
    expect(await ask(status("RUNNING"), "FAILED")).toBe("running");
    for (const name of ["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"]) {
      expect(await ask(status(name), null)).toBe("ended");
    }
    // A status this release does not know is not proof that the run ended.
    expect(await ask(status("PAUSED"), null)).toBe("running");
  });

  test("an engine that cannot answer is an error, not an ended run", async () => {
    const unreachable = temporal(async () => {
      throw new Error("unavailable");
    });
    await expect(ask(unreachable, null)).rejects.toThrow("unavailable");
  });
});
