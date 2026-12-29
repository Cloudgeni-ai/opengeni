import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as codex from "@opengeni/codex";
import {
  DEFAULT_OPENROUTER_MODEL_ID,
  OPENGENI_OPENROUTER_MODELS,
  getSettings,
  type Settings,
} from "@opengeni/config";
import { TurnExecutionPolicyV1 } from "@opengeni/contracts";
import { resolveScheduledTaskPreflightModel } from "@opengeni/core";
import {
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  getScheduledTask,
  encryptEnvironmentValue,
  getScheduledTaskRunAcceptedExecution,
  listScheduledTaskRuns,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

let restoreModelsProbe = () => {};
beforeAll(async () => {
  const modelsProbe = spyOn(codex, "fetchCodexModels").mockResolvedValue({
    ok: true,
    status: 200,
    slugs: ["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-sol", "gpt-6-luna"],
  });
  restoreModelsProbe = () => modelsProbe.mockRestore();
  shared = await acquireSharedTestDatabase("worker-scheduled-default-model");
  if (!shared) {
    available = false;
    console.warn("[worker-scheduled-default-model] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  restoreModelsProbe();
  await client?.close().catch(() => undefined);
  await shared?.release();
});

// Hosted-like deployment: free OpenRouter default, Opengeni credits billing,
// and the ChatGPT/Codex subscription rail enabled.
function settings(overrides: Partial<Settings> = {}): Settings {
  return testSettings({
    databaseUrl: shared!.appUrl,
    sandboxBackend: "none",
    openrouterApiKey: "openrouter-test-key",
    resolvedOpenRouterModelsJson: JSON.stringify(OPENGENI_OPENROUTER_MODELS),
    openaiModel: DEFAULT_OPENROUTER_MODEL_ID,
    openaiAllowedModels: "gpt-6-astra,gpt-6-sol,gpt-6-luna",
    billingMode: "stripe",
    codexSubscriptionEnabled: true,
    environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    ...overrides,
  });
}

function activities(overrides: Partial<Settings> = {}) {
  const current = settings(overrides);
  return createScheduledTaskActivities(
    async () =>
      ({
        settings: current,
        db: client.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );
}

async function workspace() {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `scheduled-default-account-${crypto.randomUUID()}`,
    accountName: "Scheduled default model account",
    workspaceExternalSource: "test",
    workspaceExternalId: `scheduled-default-workspace-${crypto.randomUUID()}`,
    workspaceName: "Scheduled default model workspace",
    subjectId: `user:scheduled-default-${crypto.randomUUID()}`,
  });
  const grant = access.workspaceGrants[0]!;
  const [personal] = await shared!
    .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal default model fixture') returning id`;
  await shared!
    .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
  return grant;
}

async function dailyReport(
  grant: Awaited<ReturnType<typeof workspace>>,
  model?: string,
  reasoningEffort?: Settings["openaiReasoningEffort"],
): Promise<string> {
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    name: "Daily report",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `scheduled-default-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: {
      prompt: "Write the daily report",
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      resources: [],
      tools: [],
      metadata: {},
    },
    metadata: {},
  });
  return task.id;
}

async function occurrence(
  grant: Awaited<ReturnType<typeof workspace>>,
  taskId: string,
  options: { producerKey?: string; settings?: Partial<Settings> } = {},
) {
  const result = await activities(options.settings).dispatchScheduledTaskRun({
    workspaceId: grant.workspaceId,
    taskId,
    triggerType: "scheduled",
    producerKey: options.producerKey ?? `scheduled-default-${crypto.randomUUID()}`,
  });
  expect(result.action).toBe("start");
  const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, taskId, 1);
  const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
    workspaceId: grant.workspaceId,
    runId: run!.id,
  });
  return {
    runId: run!.id,
    sessionId: result.action === "start" ? result.sessionId : null,
    model: accepted!.resolvedModel,
    reasoningEffort: accepted!.resolvedReasoningEffort,
    policy: TurnExecutionPolicyV1.parse(accepted!.turnExecutionPolicy),
  };
}

async function addCredits(grant: Awaited<ReturnType<typeof workspace>>) {
  await applyCreditLedgerEntry(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    type: "test_credit",
    amountMicros: 5_000_000,
    sourceType: "test",
    sourceId: grant.workspaceId,
    idempotencyKey: `test:scheduled-default-credit:${grant.workspaceId}`,
  });
}

describe("scheduled occurrences without a model use the resolved default", () => {
  test("free default, then credits, then a connected subscription; explicit models stay", async () => {
    if (!available) return;
    const grant = await workspace();
    const report = await dailyReport(grant);
    const pinned = await dailyReport(grant, DEFAULT_OPENROUTER_MODEL_ID);

    expect(await occurrence(grant, report)).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      policy: { modelSource: "deployment" },
    });

    await addCredits(grant);
    expect(await occurrence(grant, report)).toMatchObject({
      model: "gpt-6-luna",
      reasoningEffort: "xhigh",
      policy: { productModelId: "gpt-6-luna", modelSource: "deployment" },
    });
    expect(await occurrence(grant, pinned)).toMatchObject({
      model: DEFAULT_OPENROUTER_MODEL_ID,
      policy: { modelSource: "explicit" },
    });

    const key = Buffer.from(settings().environmentsEncryptionKey!, "base64");
    // Connected Codex after the drained cutover (0680 seeds every
    // organization enabled): a shared core connection, never the frozen
    // legacy tables.
    const credential = encryptEnvironmentValue(
      key,
      JSON.stringify({ access_token: "test", refresh_token: "test", id_token: "test" }),
    );
    await shared!.admin`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        provider_account_id, plan_type, provider_state, expires_at, last_refresh_at
      ) values (
        ${grant.accountId}::uuid, 'codex', 'subscription', ${credential}, 'shared',
        'organization', ${`scheduled-default-${grant.workspaceId}`}, 'pro',
        ${shared!.admin.json({ isFedramp: false })}::jsonb,
        ${new Date(Date.now() + 3_600_000).toISOString()}::timestamptz, now()
      )`;
    expect(await occurrence(grant, report)).toMatchObject({
      model: "codex/gpt-6.3-astra",
      reasoningEffort: "high",
    });
  }, 120_000);

  test("a saved effort the model does not offer runs at the nearest one below", async () => {
    if (!available) return;
    const grant = await workspace();
    await addCredits(grant);
    const report = await dailyReport(grant, "gpt-6-sol", "max");
    expect(
      await occurrence(grant, report, {
        settings: {
          openaiAllowedReasoningEfforts: "low,medium,high",
          openaiReasoningEffort: "medium",
        },
      }),
    ).toMatchObject({
      model: "gpt-6-sol",
      reasoningEffort: "high",
      policy: { reasoningEffort: "high", reasoningSource: "explicit" },
    });
  }, 120_000);

  test("a retried occurrence keeps its accepted model after credits arrive", async () => {
    if (!available) return;
    const grant = await workspace();
    const report = await dailyReport(grant);
    const producerKey = `scheduled-default-${crypto.randomUUID()}`;
    const first = await occurrence(grant, report, { producerKey });
    expect(first).toMatchObject({ model: DEFAULT_OPENROUTER_MODEL_ID });

    await addCredits(grant);
    // The same occurrence replays its accepted execution; it never resolves again.
    const replayed = await occurrence(grant, report, { producerKey });
    expect(replayed).toMatchObject({
      runId: first.runId,
      sessionId: first.sessionId,
      model: DEFAULT_OPENROUTER_MODEL_ID,
      reasoningEffort: first.reasoningEffort,
    });
    const [session] = await shared!.admin<{ model: string }[]>`
      select model from sessions where id = ${first.sessionId}`;
    expect(session?.model).toBe(DEFAULT_OPENROUTER_MODEL_ID);
    // The next fresh occurrence uses the credits default.
    expect(await occurrence(grant, report)).toMatchObject({ model: "gpt-6-luna" });
  }, 120_000);

  test("a manual trigger's limit pre-check uses the model the occurrence will run", async () => {
    if (!available) return;
    const grant = await workspace();
    const report = await getScheduledTask(client.db, grant.workspaceId, await dailyReport(grant));
    const pinned = await getScheduledTask(
      client.db,
      grant.workspaceId,
      await dailyReport(grant, DEFAULT_OPENROUTER_MODEL_ID),
    );
    expect(await resolveScheduledTaskPreflightModel(client.db, settings(), report!)).toBe(
      DEFAULT_OPENROUTER_MODEL_ID,
    );
    await addCredits(grant);
    expect(await resolveScheduledTaskPreflightModel(client.db, settings(), report!)).toBe(
      "gpt-6-luna",
    );
    expect(await resolveScheduledTaskPreflightModel(client.db, settings(), pinned!)).toBe(
      DEFAULT_OPENROUTER_MODEL_ID,
    );
    // The pre-check agrees with the occurrence the worker then resolves.
    expect(await occurrence(grant, report!.id)).toMatchObject({ model: "gpt-6-luna" });
  }, 120_000);

  test("a schedule with no saved model follows the shipped credits effort at each run", async () => {
    if (!available) return;
    // The shared test settings pin xhigh; use what a deployment gets when it
    // sets no OPENGENI_CREDITS_DEFAULT_REASONING_EFFORT.
    const shipped = getSettings({}).creditsDefaultReasoningEffort;
    expect(shipped).toBe("medium");
    const grant = await workspace();
    const report = await dailyReport(grant);
    await addCredits(grant);
    const run = await occurrence(grant, report, {
      settings: { creditsDefaultReasoningEffort: shipped },
    });
    expect(run).toMatchObject({ model: "gpt-6-luna", reasoningEffort: "medium" });
    const [session] = await shared!.admin<{ reasoning_effort: string }[]>`
      select reasoning_effort from sessions where id = ${run.sessionId}`;
    expect(session?.reasoning_effort).toBe("medium");
  }, 120_000);

  test("an install without any usable model provider refuses the occurrence", async () => {
    if (!available) return;
    const grant = await workspace();
    const report = await dailyReport(grant);
    const dispatch = (overrides: Partial<Settings>) =>
      activities({
        openaiModel: "gpt-6.3-astra",
        openaiAllowedModels: "gpt-6.3-astra",
        resolvedOpenRouterModelsJson: undefined,
        billingMode: "disabled",
        ...overrides,
      }).dispatchScheduledTaskRun({
        workspaceId: grant.workspaceId,
        taskId: report,
        triggerType: "scheduled",
        producerKey: `scheduled-default-${crypto.randomUUID()}`,
      });

    // Only an OpenRouter key, which offers no models.
    const refused = await dispatch({ openaiApiKey: undefined });
    expect(refused.action).not.toBe("start");
    const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, report, 1);
    // Skipped, not failed: a later run needs no change to the task.
    expect(run).toMatchObject({
      status: "skipped",
      error: "scheduled_model_unavailable",
      sessionId: null,
      admissionRefusal: { reason: "scheduled_model_unavailable", retryable: true },
    });

    // The same task runs once the provider has its key.
    expect((await dispatch({ openaiApiKey: "test-key" })).action).toBe("start");
  }, 120_000);

  test.each([DEFAULT_OPENROUTER_MODEL_ID, "gpt-6.3-astra"])(
    "a removed deployment default skips a task without a model (allowed: %s)",
    async (openaiAllowedModels) => {
      if (!available) return;
      const grant = await workspace();
      const report = await dailyReport(grant);
      const pinned = await dailyReport(grant, DEFAULT_OPENROUTER_MODEL_ID);
      const dispatch = (taskId: string, openaiApiKey: string | undefined) =>
        activities({
          openaiModel: DEFAULT_OPENROUTER_MODEL_ID,
          openaiAllowedModels,
          resolvedOpenRouterModelsJson: undefined,
          billingMode: "disabled",
          openaiApiKey,
        }).dispatchScheduledTaskRun({
          workspaceId: grant.workspaceId,
          taskId,
          triggerType: "scheduled",
          producerKey: `scheduled-default-${crypto.randomUUID()}`,
        });
      const refusal = async (taskId: string) => {
        expect((await dispatch(taskId, undefined)).action).not.toBe("start");
        const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, taskId, 1);
        return run;
      };

      expect(await refusal(report)).toMatchObject({
        status: "skipped",
        error: "scheduled_model_unavailable",
        sessionId: null,
        admissionRefusal: { reason: "scheduled_model_unavailable", retryable: true },
      });
      // A task that names the removed model itself needs a change.
      expect(await refusal(pinned)).toMatchObject({
        status: "failed",
        admissionRefusal: { reason: "scheduled_model_unavailable", retryable: false },
      });
      if (openaiAllowedModels === DEFAULT_OPENROUTER_MODEL_ID) return;
      expect((await dispatch(report, "test-key")).action).toBe("start");
    },
    120_000,
  );
});
