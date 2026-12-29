import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createTurnActivities } from "../src/activities-turn";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { createObservability } from "@opengeni/observability";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
  RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
  RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES,
  RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES,
  type Database,
  type RuntimeDatabasePostureOptions,
} from "@opengeni/db";
import * as opengeniDb from "@opengeni/db";
import {
  createOpenGeniWorker,
  createOpenGeniWorkerService,
  resolveOpenGeniWorkflowDefinition,
  workerOwnsInternalSchedules,
} from "../src";
import {
  createWorkerHttpHandler,
  dbReadyCheck,
  NATS_READINESS_GRACE_MS,
  natsReadyCheck,
  type ReadinessChecks,
  type WorkerLifecycleState,
} from "../src/http";
import {
  combineWorkerRunTargets,
  constructWithOwnedConnection,
  createWorkerServiceLifecycle,
  createWorkerCleanupContainment,
} from "../src/worker-service-lifecycle";

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

describe("embedded worker lifecycle contract", () => {
  test("bare turn activities refuse execution without the host cleanup drain edge", async () => {
    const activities = createTurnActivities();
    await expect(activities.runAgentTurn({} as never)).rejects.toThrow(
      "host requestWorkerDrain lifecycle edge",
    );
  });

  test("cleanup containment drains once and keeps the host exit backstop until successful shutdown", async () => {
    const observability = createObservability(testSettings(), { component: "worker-turn" });
    let drains = 0;
    let exits = 0;
    const containment = createWorkerCleanupContainment({
      drain: () => {
        drains++;
        return true;
      },
      terminate: () => {
        exits++;
      },
      observability,
      timeoutMs: 40,
    });
    containment.request();
    containment.request();
    expect(drains).toBe(1);
    expect(exits).toBe(0);
    await Bun.sleep(60);
    expect(exits).toBe(1);
    containment.finished();

    const healthy = createWorkerCleanupContainment({
      drain: () => true,
      terminate: () => {
        exits++;
      },
      observability,
      timeoutMs: 10,
    });
    healthy.request();
    healthy.finished();
    await Bun.sleep(20);
    expect(exits).toBe(1);
  });

  test("a rejected cleanup drain still preserves final host containment", async () => {
    let exits = 0;
    const containment = createWorkerCleanupContainment({
      drain: () => {
        throw new Error("shutdown request failed");
      },
      terminate: () => {
        exits++;
      },
      observability: createObservability(testSettings(), { component: "worker-turn" }),
      timeoutMs: 10,
    });
    containment.request();
    await Bun.sleep(20);
    expect(exits).toBe(1);
    containment.finished();
  });

  test("a multi-queue worker starts and drains every Temporal poller as one service", async () => {
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    const firstRun = new Promise<void>((complete) => {
      finishFirst = complete;
    });
    const secondRun = new Promise<void>((complete) => {
      finishSecond = complete;
    });
    const started: string[] = [];
    const stopped: string[] = [];
    const worker = combineWorkerRunTargets([
      {
        run: () => {
          started.push("base");
          return firstRun;
        },
        shutdown: () => stopped.push("base"),
      },
      {
        run: () => {
          started.push("sandbox-lifecycle");
          return secondRun;
        },
        shutdown: () => stopped.push("sandbox-lifecycle"),
      },
    ]);

    const run = worker.run();
    expect(worker.run()).toBe(run);
    expect(started).toEqual(["base", "sandbox-lifecycle"]);
    worker.shutdown();
    expect(stopped).toEqual(["base", "sandbox-lifecycle"]);
    finishFirst();
    finishSecond();
    await run;
  });

  test("a failed poller drains every sibling and preserves its failure", async () => {
    let siblingShutdowns = 0;
    let finishSibling!: () => void;
    const siblingRun = new Promise<void>((complete) => {
      finishSibling = complete;
    });
    const worker = combineWorkerRunTargets([
      {
        run: async () => {
          throw new Error("poller failed");
        },
        shutdown: () => undefined,
      },
      {
        run: () => siblingRun,
        shutdown: () => {
          siblingShutdowns += 1;
          finishSibling();
        },
      },
    ]);

    await expect(worker.run()).rejects.toThrow("poller failed");
    expect(siblingShutdowns).toBe(1);
  });

  test("only the designated control role owns engine maintenance schedules", () => {
    expect(workerOwnsInternalSchedules("control")).toBe(true);
    expect(workerOwnsInternalSchedules("control", "none")).toBe(false);
    expect(workerOwnsInternalSchedules("turn")).toBe(false);
    expect(workerOwnsInternalSchedules("turn", "none")).toBe(false);
  });

  test("embedded worker construction rejects a bus without durable subscriber recovery", async () => {
    await expect(
      createOpenGeniWorkerService({
        role: "control",
        activityDependencies: {
          db: {} as Database,
          bus: { publish: async () => undefined },
        },
      } as never),
    ).rejects.toThrow("sessionEventDurableFanout v1");
  });

  test("embedded worker startup fails closed when database catalog mode has no singleton row", async () => {
    const getCatalog = spyOn(opengeniDb, "getDeploymentModelCatalog").mockResolvedValue(null);
    try {
      await expect(
        createOpenGeniWorkerService({
          role: "control",
          settings: testSettings({ modelCatalogSource: "database" }),
          activityDependencies: {
            db: {} as Database,
            bus: new MemoryEventBus(),
          },
        } as never),
      ).rejects.toThrow("singleton row is missing");
    } finally {
      getCatalog.mockRestore();
    }
  });

  test("worker readiness requires the durable subscriber-recovery capability", () => {
    expect(() => natsReadyCheck(new MemoryEventBus())()).not.toThrow();
    expect(() => natsReadyCheck({ isConnected: () => true } as never)()).toThrow(
      "sessionEventDurableFanout v1",
    );
  });

  test("worker readiness rides out a NATS restart but reports a lasting outage", () => {
    let disconnectedForMs = 0;
    const bus = Object.assign(new MemoryEventBus(), {
      isConnected: () => disconnectedForMs === 0,
      disconnectedForMs: () => disconnectedForMs,
    });
    const check = natsReadyCheck(bus);
    expect(() => check()).not.toThrow();
    // A node drain restarts the broker for about a minute. Readiness gates only
    // the worker PDBs and rollouts here, so it stays ready through that.
    disconnectedForMs = 65_000;
    expect(() => check()).not.toThrow();
    disconnectedForMs = NATS_READINESS_GRACE_MS + 1;
    expect(() => check()).toThrow("NATS has been disconnected for 120s");
    disconnectedForMs = Number.POSITIVE_INFINITY;
    expect(() => check()).toThrow("NATS is closed");
    // An embedding bus without the timer keeps the strict connected check.
    expect(() =>
      natsReadyCheck(Object.assign(new MemoryEventBus(), { isConnected: () => false }))(),
    ).toThrow("NATS is not connected");
  });

  test("turn workers reject the control-only workflow artifact override", async () => {
    await expect(
      createOpenGeniWorker({
        role: "turn",
        settings: testSettings(),
        workflowBundle: { code: "" },
      }),
    ).rejects.toThrow("workflowBundle is valid only for the control worker role");
  });

  test("construction failure closes the acquired connection and preserves the cause", async () => {
    let closes = 0;
    await expect(
      constructWithOwnedConnection(
        async () => ({ id: "connection" }),
        async () => {
          throw new Error("worker construction failed");
        },
        async () => {
          closes += 1;
        },
      ),
    ).rejects.toThrow("worker construction failed");
    expect(closes).toBe(1);
  });

  test("successful construction leaves the connection owned by the result lifecycle", async () => {
    let closes = 0;
    const result = await constructWithOwnedConnection(
      async () => ({ id: "connection" }),
      async (connection) => ({ connection, worker: "worker" }),
      async () => {
        closes += 1;
      },
    );

    expect(result).toEqual({ connection: { id: "connection" }, worker: "worker" });
    expect(closes).toBe(0);
  });

  test("run and drain are single-owner, idempotent lifecycle transitions", async () => {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-test" });
    let finishRun!: () => void;
    const running = new Promise<void>((settle) => {
      finishRun = settle;
    });
    let shutdowns = 0;
    let closes = 0;
    const lifecycle = createWorkerServiceLifecycle({
      role: "turn",
      observability,
      worker: {
        run: () => running,
        shutdown: () => {
          shutdowns += 1;
        },
      },
      closeOwnedResources: async () => {
        closes += 1;
      },
    });

    expect(lifecycle.state()).toBe("starting");
    const run = lifecycle.run();
    expect(lifecycle.run()).toBe(run);
    expect(lifecycle.state()).toBe("ready");
    lifecycle.drain("SIGTERM");
    lifecycle.drain("duplicate signal");
    expect(lifecycle.state()).toBe("draining");
    expect(shutdowns).toBe(1);

    finishRun();
    await run;
    expect(lifecycle.state()).toBe("stopped");
    expect(closes).toBe(1);
    await lifecycle.close();
    expect(shutdowns).toBe(1);
    expect(closes).toBe(1);
  });

  test("run failure is visible and still closes package-owned resources once", async () => {
    const settings = testSettings();
    let closes = 0;
    const lifecycle = createWorkerServiceLifecycle({
      role: "control",
      observability: createObservability(settings, { component: "worker-test" }),
      worker: {
        run: async () => {
          throw new Error("worker failed");
        },
        shutdown: () => undefined,
      },
      closeOwnedResources: async () => {
        closes += 1;
      },
    });

    await expect(lifecycle.run()).rejects.toThrow("worker failed");
    expect(lifecycle.state()).toBe("failed");
    expect(closes).toBe(1);
    await lifecycle.close();
    expect(closes).toBe(1);
  });

  test("a drain before run never starts polling and closes cleanly", async () => {
    const settings = testSettings();
    let runs = 0;
    let shutdowns = 0;
    let closes = 0;
    const lifecycle = createWorkerServiceLifecycle({
      role: "control",
      observability: createObservability(settings, { component: "worker-test" }),
      worker: {
        run: async () => {
          runs += 1;
        },
        shutdown: () => {
          shutdowns += 1;
        },
      },
      closeOwnedResources: async () => {
        closes += 1;
      },
    });

    lifecycle.drain("SIGTERM during startup");
    expect(lifecycle.state()).toBe("draining");
    await lifecycle.run();
    expect(lifecycle.state()).toBe("stopped");
    expect(runs).toBe(0);
    expect(shutdowns).toBe(1);
    expect(closes).toBe(1);
  });

  test("close without run drains and releases resources exactly once", async () => {
    const settings = testSettings();
    let shutdowns = 0;
    let closes = 0;
    const lifecycle = createWorkerServiceLifecycle({
      role: "turn",
      observability: createObservability(settings, { component: "worker-test" }),
      worker: {
        run: async () => undefined,
        shutdown: () => {
          shutdowns += 1;
        },
      },
      closeOwnedResources: async () => {
        closes += 1;
      },
    });

    await lifecycle.close();
    await lifecycle.close();
    expect(lifecycle.state()).toBe("stopped");
    expect(shutdowns).toBe(1);
    expect(closes).toBe(1);
    await expect(lifecycle.run()).rejects.toThrow("cannot run a worker service that is stopped");
  });

  test("worker lifecycle public logs omit arbitrary shutdown reasons and errors", async () => {
    const sentinel = "WORKER_LIFECYCLE_PUBLIC_SENTINEL_3a91c7";
    const settings = {
      ...testSettings(),
      observabilityStructuredLogs: true,
      observabilityMetricsEnabled: false,
    };
    const warnings: unknown[][] = [];
    const logs: unknown[][] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    let shutdownAttempts = 0;
    console.warn = (...args: unknown[]) => warnings.push(args);
    console.log = (...args: unknown[]) => logs.push(args);
    const lifecycle = createWorkerServiceLifecycle({
      role: "turn",
      observability: createObservability(settings, { component: "worker-test" }),
      worker: {
        run: async () => undefined,
        shutdown: () => {
          shutdownAttempts += 1;
          if (shutdownAttempts === 1) {
            throw Object.assign(new Error(sentinel), { name: sentinel, code: sentinel });
          }
        },
      },
      closeOwnedResources: async () => undefined,
    });

    try {
      expect(lifecycle.drain(sentinel)).toBe(false);
      expect(lifecycle.state()).toBe("starting");
      expect(lifecycle.drain(sentinel)).toBe(true);
      await lifecycle.close();
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }

    const rendered = JSON.stringify([...warnings, ...logs]);
    expect(rendered).toContain("worker_draining");
    expect(rendered).toContain("worker_shutdown_request_failed");
    expect(rendered).not.toContain(sentinel);
    expect(shutdownAttempts).toBe(2);
  });

  test("workspace source uses source workflows while installed dist requires its bundle", async () => {
    const source = resolveOpenGeniWorkflowDefinition();
    expect(source).toEqual({
      workflowsPath: resolvePath(import.meta.dir, "../src/workflows.ts"),
    });

    const root = await mkdtemp(join(tmpdir(), "opengeni-worker-bundle-"));
    temporaryRoots.push(root);
    const dist = join(root, "dist");
    await mkdir(dist);
    await Bun.write(join(dist, "workflow-bundle.js"), "globalThis.__TEMPORAL__ = true;");
    expect(resolveOpenGeniWorkflowDefinition(pathToFileURL(join(dist, "index.js")).href)).toEqual({
      workflowBundle: { codePath: join(dist, "workflow-bundle.js") },
    });

    await rm(join(dist, "workflow-bundle.js"));
    expect(() =>
      resolveOpenGeniWorkflowDefinition(pathToFileURL(join(dist, "index.js")).href),
    ).toThrow("Opengeni workflow bundle is missing");
  });

  test("worker database readiness enforces supplied posture and retains the embedded probe", async () => {
    let directExecutions = 0;
    let catalogQueries = 0;
    const managedAuthSessionSetTables = [
      "managed_auth_actor_mutation_leases",
      "managed_auth_browser_installations",
      "managed_auth_login_return_intents",
      "managed_auth_login_slots",
      "managed_auth_login_transaction_rate_limits",
      "managed_auth_login_transactions",
      "managed_auth_session_set_operations",
      "managed_auth_session_sets",
    ];
    const organizationRecoveryTables = [
      "organization_recovery_approvals",
      "organization_recovery_command_receipts",
      "organization_recovery_custodian_acceptances",
      "organization_recovery_custodians",
      "organization_recovery_events",
      "organization_recovery_notification_attempts",
      "organization_recovery_notification_outbox",
      "organization_recovery_operations",
      "organization_recovery_policies",
      "organization_recovery_policy_heads",
    ];
    const catalogResults: unknown[] = [
      [
        {
          current_user: "opengeni_app",
          session_user: "opengeni_app",
          database_owner: "opengeni_migrator",
          can_connect_database: true,
          can_create_in_database: false,
          row_security: "on",
          rolcanlogin: true,
          rolsuper: false,
          rolinherit: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolreplication: false,
          rolbypassrls: false,
          variable_set_cutover_present: true,
          codex_cutover_activation_present: true,
          receipt_reader_present: true,
        },
      ],
      // Migration 0751: no retired subscription object remains.
      [],
      // Migration 0712: the cutover receipt reader exists and every provider holds
      // its receipt.
      [{ provider: "claude" }, { provider: "codex" }, { provider: "xai" }],
      [],
      [
        { name: "opengeni_private", owner: "opengeni_migrator", usage: true, create: false },
        { name: "public", owner: "opengeni_migrator", usage: true, create: false },
      ],
      [],
      [],
      [
        ...[
          "api_keys",
          "auth_sessions",
          "agent_calls",
          "company_profile_activation_events",
          "company_profile_agent_automatic_activation_receipts",
          "company_profile_agent_confirmation_receipts",
          "company_profile_agent_proposal_receipts",
          "company_profile_heads",
          "company_profile_revisions",
          "connections",
          "external_identities",
          "external_identity_links",
          "workspace_inference_controls",
          "files",
          "knowledge_document_versions",
          "knowledge_providers",
          "knowledge_source_objects",
          "knowledge_sources",
          "knowledge_entries",
          "knowledge_entry_revisions",
          "knowledge_entry_decisions",
          "knowledge_entry_links",
          "knowledge_entry_operations",
          "knowledge_entry_search",
          "knowledge_index_jobs",
          "knowledge_entry_vectors",
          "knowledge_review_batches",
          "agent_learning_revisions",
          "agent_learning_snapshots",
          "agent_instruction_operations",
          "workspace_instruction_policy_revisions",
          "workspace_instruction_policy_heads",
          "workspace_instruction_policy_activation_events",
          "documents",
          "managed_accounts",
          "organization_company_profile_agent_policies",
          "organization_company_profile_agent_policy_events",
          "organization_invitation_binding_events",
          "organization_membership_invitations",
          "organization_membership_lifecycle_events",
          "organization_membership_operation_receipts",
          "organization_memberships",
          "organization_private_session_setting_events",
          "organization_private_session_settings",
          "organization_profile_events",
          "organization_shared_workspace_administration_capabilities",
          "organization_user_setup_intents",
          "organization_user_resource_authorities",
          "organization_user_resource_grants",
          "organization_user_retention_deletion_events",
          "organization_user_retention_deletions",
          "organization_user_retention_object_deletion_receipts",
          "organization_user_retention_object_obligations",
          "organization_user_retention_policies",
          "organization_workspace_lifecycle_events",
          "organization_workspace_operation_receipts",
          "preference_registry_preferences",
          "preference_registry_revisions",
          "preference_registry_events",
          "self_service_organization_setup_receipts",
          "session_attempt_model_context_snapshots",
          "session_attempt_tool_catalogs",
          "session_content_blobs",
          "session_goals",
          "session_human_input_requests",
          "session_tenancy_activations",
          "session_turn_attempts",
          "session_turns",
          "sessions",
          "subscription_capacity_waiters",
          "workspace_memberships",
          "workspaces",
        ].map((name) => ({
          name,
          private_schema: false,
          owner: "opengeni_migrator",
          rls_enabled: false,
          rls_forced: false,
          rls_active: false,
          policy_count: 0,
          artifact_outbox_dispatcher_policy: false,
          artifact_materializer_policy: false,
          can_select: false,
          can_insert: false,
          can_update: false,
          can_delete: false,
          can_truncate: false,
          can_references: false,
          can_trigger: false,
        })),
        ...[
          "additional_organization_creation_receipts",
          "canonical_human_identities",
          "canonical_human_identity_subjects",
          "canonical_human_login_bindings",
          "canonical_human_identity_operations",
          "mcp_operations",
          "external_link_turn_authorities",
          "host_mcp_turn_authorities",
          "scheduled_task_runs",
          ...managedAuthSessionSetTables,
          ...organizationRecoveryTables,
          "organization_user_setup_deliveries",
          "organization_user_setup_delivery_attempts",
          "session_tenancy_additional_organization_activation_evidence",
        ].map((name) => ({
          name,
          private_schema: false,
          owner: "opengeni_migrator",
          rls_enabled: true,
          rls_forced: true,
          rls_active: true,
          policy_count: 1,
          artifact_outbox_dispatcher_policy: false,
          artifact_materializer_policy: false,
          can_select: false,
          can_insert: false,
          can_update: false,
          can_delete: false,
          can_truncate: false,
          can_references: false,
          can_trigger: false,
        })),
        ...[
          ...["native_push_devices", "native_push_deliveries", "session_content_collections"].map(
            (name) => ({
              name,
              owner: "opengeni_migrator",
              rls_enabled: false,
              rls_forced: false,
              rls_active: false,
              policy_count: 0,
              can_select: false,
              can_insert: false,
              can_update: false,
              can_delete: false,
              can_truncate: false,
              can_references: false,
              can_trigger: false,
            }),
          ),
          {
            name: "modal_native_origin_read_capabilities",
            owner: "opengeni_migrator",
            rls_enabled: true,
            rls_forced: true,
            rls_active: true,
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
            can_truncate: false,
            can_references: false,
            can_trigger: false,
          },
          {
            name: "credit_promotion_policy_revisions",
            owner: "opengeni_migrator",
            can_select: true,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "subscription_plan_catalog_revisions",
            owner: "opengeni_migrator",
            can_select: true,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "personal_resource_delegation_capabilities",
            owner: "opengeni_migrator",
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "scheduled_personal_resource_capabilities",
            owner: "opengeni_migrator",
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "personal_document_authority_capabilities",
            owner: "opengeni_migrator",
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "document_migration_capabilities",
            owner: "opengeni_migrator",
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
          {
            name: "connection_tenancy_backfill_capabilities",
            owner: "opengeni_migrator",
            can_select: false,
            can_insert: false,
            can_update: false,
            can_delete: false,
          },
        ].map((row) => ({ ...row, private_schema: true })),
      ],
      [
        ...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES.map((name) => ({
          name,
          private_schema: false,
          owner: "opengeni_migrator",
          can_execute: true,
          public_execute: (
            RUNTIME_TARGET_SCHEMA_PUBLIC_POLICY_PREDICATE_ROUTINES as readonly string[]
          ).includes(name),
          security_definer: !(RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES as readonly string[]).includes(
            name,
          ),
        })),
        ...RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES.map((name) => ({
          name,
          private_schema: false,
          owner: "opengeni_migrator",
          can_execute: false,
          public_execute: false,
          security_definer: !(RUNTIME_TARGET_SCHEMA_INVOKER_ROUTINES as readonly string[]).includes(
            name,
          ),
        })),
        ...[
          {
            name: "workspace_rls_visible(uuid, uuid)",
            owner: "opengeni_migrator",
            can_execute: true,
          },
          {
            name: "personal_resource_delegation_capability_active(text)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
          },
          {
            name: "scheduled_personal_resource_capability_active(text)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
          },
          {
            name: "personal_document_authority_capability_active(text)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
          },
          {
            name: "document_migration_capability_active(text)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
          },
          {
            name: "connection_tenancy_backfill_capability_active(uuid)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
          },
          // Migration 0730: the Knowledge claim's read-only work check.
          {
            name: "knowledge_index_due_v1(text, integer)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            configuration: ["search_path=pg_catalog, pg_temp"],
          },
          // Migration 0988: the queued-turn hold summary, created without
          // runtime EXECUTE; 1274 granted it.
          {
            name: "summarize_queued_turns_by_hold()",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
          },
          // Migration 1239 grants all six routines withheld by 1107.
          ...[
            "native_push_device_v2(text)",
            "register_native_push_device_v2(text, text, text, text, text, text[], text)",
            "claim_native_push_deliveries_v2(uuid, integer, integer)",
            "agent_call_device_count_v1(text, boolean)",
            "agent_call_ringing_v1(text)",
            "ring_agent_call_v1(uuid, boolean)",
          ].map((name) => ({
            name,
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
          })),
          // Migration 1344: ends a settled call's ring on the other phones,
          // created without runtime EXECUTE until a later migration grants it.
          {
            name: "end_agent_call_rings_v1(uuid)",
            owner: "opengeni_migrator",
            can_execute: false,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          },
          // Migration 1917: one keyset page of an organization's shared
          // workspaces; 2149 grants it to the runtime.
          {
            name: "list_organization_workspace_page_v1(uuid, timestamp with time zone, uuid, uuid[], integer)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          },
          // Migration 1359: the session content collector and its inventory,
          // created without runtime EXECUTE; 1697 granted them.
          ...[
            "session_content_garbage_candidates_v1(integer)",
            "collect_session_content_garbage_v1(uuid, uuid, integer)",
          ].map((name) => ({
            name,
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          })),
          // Migration 1482: the deployment-wide Nango in-use check, created
          // without runtime EXECUTE; 1499 granted it.
          {
            name: "nango_connections_in_use_v1(text[])",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          },
          // Migration 1487: the live Nango connection owners listing, likewise.
          {
            name: "nango_live_connection_owners_v1(text, text, text, integer)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          },
          // Migration 1103: the subscription account-administrator grant,
          // created without runtime EXECUTE; 1149 granted it.
          {
            name: "grant_subscription_account_administrator(jsonb)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=pg_catalog, public, pg_temp"],
          },
          // Migration 1343 activates the external identity reader introduced
          // by 1172 after the previous release recognizes either grant state.
          {
            name: "read_external_identity_v1(uuid, text, text)",
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            trigger_callable: false,
            has_dependents: false,
            configuration: ["search_path=public, pg_catalog, pg_temp"],
          },
          ...[
            "authorize_subscription_ownerless_session_access(uuid, uuid, uuid, uuid)",
            "authorize_subscription_personal_placement_access(uuid, uuid, uuid, uuid, text, uuid, bigint, text, text)",
            "subscription_codex_refresh_write_allowed(uuid, uuid, uuid)",
            "resolve_subscription_codex_apps_designation(uuid, uuid)",
            "read_subscription_codex_apps_credential(uuid, uuid, uuid)",
            "begin_subscription_codex_apps_refresh(uuid, uuid, uuid)",
            "persist_subscription_codex_apps_refresh(uuid, uuid, uuid, bigint, text, timestamp with time zone, timestamp with time zone)",
            "fail_subscription_codex_apps_refresh(uuid, uuid, uuid, bigint, text)",
            "subscription_codex_reset_authority(uuid, uuid, uuid, text)",
            "subscription_codex_reset_credit_fence(uuid, uuid, uuid, text, text, uuid)",
            "subscription_codex_owner_capability_held(uuid, text[], text, uuid, boolean)",
            "subscription_codex_owner_membership_held(uuid, uuid)",
            ...opengeniDb.SUBSCRIPTION_CORE_NEUTRAL_PRIVATE_ROUTINES,
            ...opengeniDb.SUBSCRIPTION_CORE_PRECURSOR_PRIVATE_ROUTINES,
            ...opengeniDb.SUBSCRIPTION_AUTHORITY_COMPAT_PRIVATE_ROUTINES,
          ].map((name) => ({
            name,
            owner: "opengeni_migrator",
            can_execute: true,
            public_execute: false,
            security_definer: true,
            configuration: [
              name === "subscription_codex_refresh_write_allowed(uuid, uuid, uuid)" ||
              name === "subscription_core_refresh_write_allowed(text, uuid, uuid, uuid)"
                ? "search_path=pg_catalog, opengeni_private, pg_temp"
                : "search_path=pg_catalog, public, opengeni_private, pg_temp",
            ],
          })),
        ].map((row) => ({ ...row, private_schema: true })),
      ],
      [
        "grant_subscription_codex_owner_capability(text, uuid, uuid, text, uuid)",
        "drop_subscription_codex_owner_capabilities(uuid)",
        "derive_scheduled_revision_subscription_authority()",
        ...opengeniDb.SUBSCRIPTION_CORE_NEUTRAL_OWNER_ROUTINES,
        ...opengeniDb.SUBSCRIPTION_CORE_PRECURSOR_OWNER_ROUTINES,
        ...opengeniDb.SUBSCRIPTION_AUTHORITY_COMPAT_OWNER_ROUTINES,
        ...opengeniDb.SUBSCRIPTION_AUTHORITY_FENCE_OWNER_ROUTINES,
        ...opengeniDb.SUBSCRIPTION_ADMINISTRATION_OWNER_ROUTINES,
      ].map((name) => ({
        name,
        owner: "opengeni_migrator",
        execute: false,
        publicExecute: false,
        securityDefiner: true,
        configuration: ["search_path=pg_catalog, public, opengeni_private, pg_temp"],
      })),
      // Permission drift: nothing missing, nothing extra, no default privileges.
      [],
      [],
      [],
    ];
    type MockTransaction = {
      execute: (query: { queryChunks?: { value?: string[] }[] }) => Promise<unknown>;
      transaction: (callback: (tx: MockTransaction) => Promise<unknown>) => Promise<unknown>;
    };
    const db = {
      execute: async () => {
        directExecutions += 1;
        return [];
      },
      transaction: async (callback: (tx: MockTransaction) => Promise<unknown>) => {
        const tx: MockTransaction = {
          transaction: async (savepoint) => await savepoint(tx),
          execute: async (query: { queryChunks?: { value?: string[] }[] }) => {
            // Readiness fingerprints the catalogs before it reads them; a
            // fresh check per probe always reads them.
            const text = query.queryChunks?.map((chunk) => chunk.value?.join("") ?? "").join("");
            if (text?.includes("as fingerprint")) return [{ fingerprint: "catalogs" }];
            const result = catalogResults[catalogQueries];
            catalogQueries += 1;
            return result;
          },
        };
        return await callback(tx);
      },
    } as unknown as Database;

    const posture: RuntimeDatabasePostureOptions = {
      rlsStrategy: "force",
      expectedRole: "opengeni_app",
      targetSchema: "public",
      protectedTables: [
        "additional_organization_creation_receipts",
        "canonical_human_identities",
        "canonical_human_identity_subjects",
        "canonical_human_login_bindings",
        "canonical_human_identity_operations",
        "mcp_operations",
        "external_link_turn_authorities",
        "host_mcp_turn_authorities",
        "scheduled_task_runs",
        ...managedAuthSessionSetTables,
        ...organizationRecoveryTables,
        "organization_user_setup_deliveries",
        "organization_user_setup_delivery_attempts",
        "session_tenancy_additional_organization_activation_evidence",
      ],
      tablePrivileges: {},
      protectedNoDirectDmlTables: [
        "mcp_operations",
        "external_link_turn_authorities",
        "host_mcp_turn_authorities",
        "scheduled_task_runs",
        "additional_organization_creation_receipts",
        "canonical_human_identities",
        "canonical_human_identity_subjects",
        "canonical_human_login_bindings",
        "canonical_human_identity_operations",
        ...managedAuthSessionSetTables,
        ...organizationRecoveryTables,
        "organization_user_setup_deliveries",
        "organization_user_setup_delivery_attempts",
        "session_tenancy_additional_organization_activation_evidence",
      ],
    };
    await dbReadyCheck(db, posture)();
    expect(
      (catalogResults[8] as Array<{ name: string; private_schema: boolean }>)
        .filter((row) => !row.private_schema)
        .map((routine) => routine.name),
    ).toEqual([
      ...RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES,
      ...RUNTIME_TARGET_SCHEMA_FORBIDDEN_ROUTINES,
    ]);
    expect(catalogQueries).toBe(catalogResults.length);
    expect(directExecutions).toBe(0);

    await dbReadyCheck(db)();
    expect(directExecutions).toBe(1);

    // A revoked runtime EXECUTE grant on a declared private routine disables
    // only that feature: readiness reports it as degraded and stays ready,
    // while the strict release-gate evaluation still rejects it.
    const routines = catalogResults[8] as Array<{ name: string; can_execute: boolean }>;
    const revoked = routines.find((row) => row.name === "knowledge_index_due_v1(text, integer)")!;
    const identity = (catalogResults[0] as Array<{ rolbypassrls: boolean }>)[0]!;
    try {
      revoked.can_execute = false;
      const missing =
        "runtime role lacks EXECUTE on private routine knowledge_index_due_v1(text, integer)";
      // Its maintenance-work check also requires the grant; with the grant
      // present that finding goes away, so it is degraded as well.
      const maintenance =
        "maintenance work check knowledge_index_due_v1(text, integer) is missing or has unsafe posture";
      const degraded: (readonly string[])[] = [];
      catalogQueries = 0;
      await dbReadyCheck(db, posture, undefined, (findings) => degraded.push(findings))();
      expect(degraded).toEqual([[maintenance, missing]]);
      catalogQueries = 0;
      await expect(opengeniDb.assertRuntimeDatabasePosture(db, posture)).rejects.toThrow(missing);

      // Excess privilege stays fatal, even while the missing grant is degraded.
      identity.rolbypassrls = true;
      catalogQueries = 0;
      const error = await dbReadyCheck(db, posture, undefined, (findings) =>
        degraded.push(findings),
      )().catch((caught: unknown) => caught);
      // The readiness error names only the fatal findings.
      expect(error).toBeInstanceOf(opengeniDb.RuntimeDatabasePostureError);
      expect((error as opengeniDb.RuntimeDatabasePostureError).violations).toEqual([
        "runtime role has BYPASSRLS",
      ]);
      expect(degraded.at(-1)).toEqual([maintenance, missing]);
    } finally {
      identity.rolbypassrls = false;
      revoked.can_execute = true;
    }
  });

  test("embedded readiness enforces runtime receipts without a session-tenancy activation interlock", async () => {
    // Migration 0611 retired the activation startup interlock: the embedded
    // probe no longer queries session-tenancy activation at all.
    const embeddedDb = (
      variableSetCutoverPresent = true,
      retiredSubscriptionObjects: string[] = [],
      codexCutoverActivationPresent = true,
    ) => {
      const results: unknown[] = [
        [
          {
            current_user: "embedded_owner",
            session_user: "embedded_owner",
            database_owner: "embedded_owner",
            can_connect_database: true,
            can_create_in_database: true,
            row_security: "on",
            rolcanlogin: true,
            rolsuper: false,
            rolinherit: true,
            rolcreaterole: false,
            rolcreatedb: false,
            rolreplication: false,
            rolbypassrls: false,
            variable_set_cutover_present: variableSetCutoverPresent,
            codex_cutover_activation_present: codexCutoverActivationPresent,
            receipt_reader_present: true,
          },
        ],
        retiredSubscriptionObjects.map((object) => ({ object })),
        [{ provider: "claude" }, { provider: "codex" }, { provider: "xai" }],
      ];
      let index = 0;
      return {
        execute: async () => [],
        transaction: async (
          callback: (tx: { execute: () => Promise<unknown> }) => Promise<unknown>,
        ) =>
          callback({
            execute: async () => {
              const result = results[index];
              index += 1;
              return result;
            },
          }),
      } as unknown as Database;
    };
    const options = { rlsStrategy: "scoped" as const, targetSchema: "embedded" };

    await expect(dbReadyCheck(embeddedDb(), options)()).resolves.toBeUndefined();
    await expect(dbReadyCheck(embeddedDb(false), options)()).rejects.toThrow(
      /missing the 0352 session Variable Set attachment runtime receipt/,
    );
    // The embedded (scoped) topology also requires the drained retirement.
    await expect(
      dbReadyCheck(
        embeddedDb(true, [
          "routine embedded.resolve_claude_authority_pool(uuid, uuid, text, jsonb)",
        ]),
        options,
      )(),
    ).rejects.toThrow(
      /retired subscription routine embedded\.resolve_claude_authority_pool\(uuid, uuid, text, jsonb\) is present; apply the drained retirement migration 0751_subscription_core_legacy_retirement\.sql/,
    );
    await expect(dbReadyCheck(embeddedDb(true, [], false), options)()).rejects.toThrow(
      /missing the 0689 Codex subscription-core cutover receipt/,
    );
  });

  test("database readiness coalesces overlapping probe attempts", async () => {
    let executions = 0;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = {
      execute: async () => {
        executions += 1;
        if (executions === 1) await blocked;
        return [];
      },
    } as unknown as Database;
    const check = dbReadyCheck(db);

    const first = check();
    const second = check();
    expect(first).toBe(second);
    expect(executions).toBe(1);

    release();
    await Promise.all([first, second]);
    await check();
    expect(executions).toBe(2);
  });

  test("timed-out readiness requests reuse the pending catalog check", async () => {
    let executions = 0;
    let catalogChecks = 0;
    let release!: () => void;
    let started!: () => void;
    const catalogStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const catalogPending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const db = {
      execute: async () => {
        executions += 1;
        return [];
      },
    } as unknown as Database;
    const check = dbReadyCheck(db, undefined, async () => {
      catalogChecks += 1;
      if (catalogChecks === 1) {
        started();
        await catalogPending;
      }
    });
    const pending = check();
    await catalogStarted;
    const settings = testSettings();
    const fetch = createWorkerHttpHandler({
      settings,
      observability: createObservability(settings, { component: "worker-test" }),
      checks: { db: check, nats: () => undefined, temporal: () => undefined },
      timeoutMs: 5,
    });
    const responses = await Promise.all([
      fetch(new Request("http://localhost/readyz")),
      fetch(new Request("http://localhost/readyz")),
    ]);
    expect(responses.map((response) => response.status)).toEqual([503, 503]);
    expect(executions).toBe(1);
    expect(catalogChecks).toBe(1);
    release();
    await pending;
    expect((await fetch(new Request("http://localhost/readyz"))).status).toBe(200);
    expect(executions).toBe(2);
    expect(catalogChecks).toBe(2);
  });

  test("catalog failure resets database readiness for a later successful check", async () => {
    let catalogChecks = 0;
    const db = { execute: async () => [] } as unknown as Database;
    const check = dbReadyCheck(db, undefined, async () => {
      catalogChecks += 1;
      if (catalogChecks === 1) throw new Error("catalog unavailable");
    });
    await expect(check()).rejects.toThrow("catalog unavailable");
    await expect(check()).resolves.toBeUndefined();
    expect(catalogChecks).toBe(2);
  });

  test("readiness follows role lifecycle while health stays live during drain", async () => {
    const settings = testSettings();
    const observability = createObservability(settings, { component: "worker-test" });
    let state: WorkerLifecycleState = "starting";
    let checkCalls = 0;
    const check = () => {
      checkCalls += 1;
    };
    const checks: ReadinessChecks = { db: check, nats: check, temporal: check };
    const fetch = createWorkerHttpHandler({
      settings,
      observability,
      checks,
      lifecycle: { role: "control", state: () => state },
    });

    const startingHealth = await fetch(new Request("http://worker.test/healthz"));
    expect(startingHealth.status).toBe(200);
    expect(await startingHealth.json()).toEqual({
      service: "opengeni",
      environment: "test",
      deploymentRevision: "dev",
      ok: true,
      role: "control",
      state: "starting",
    });
    const startingReady = await fetch(new Request("http://worker.test/readyz"));
    expect(startingReady.status).toBe(503);
    expect(checkCalls).toBe(0);

    state = "ready";
    const ready = await fetch(new Request("http://worker.test/readyz"));
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ ok: true, state: "ready" });
    expect(checkCalls).toBe(3);

    state = "draining";
    expect((await fetch(new Request("http://worker.test/readyz"))).status).toBe(503);
    const drainingHealth = await fetch(new Request("http://worker.test/healthz"));
    expect(drainingHealth.status).toBe(200);
    expect(await drainingHealth.json()).toMatchObject({ ok: true, state: "draining" });

    state = "stopped";
    expect((await fetch(new Request("http://worker.test/healthz"))).status).toBe(503);
    const metrics = await fetch(new Request("http://worker.test/metrics"));
    expect(metrics.status).toBe(200);
    expect(metrics.headers.get("content-type")).toContain("text/plain");
  });

  test("health exposes incomplete GitHub App bot identity without failing liveness", async () => {
    const settings = {
      ...testSettings(),
      gitAuthorName: undefined,
      gitAuthorEmail: undefined,
      githubAppId: undefined,
      githubAppSlug: undefined,
      githubClientId: "configured-client",
    };
    const fetch = createWorkerHttpHandler({
      settings,
      observability: createObservability(settings, { component: "worker-test" }),
      checks: { db: () => undefined, nats: () => undefined, temporal: () => undefined },
      lifecycle: { role: "turn", state: () => "ready" },
    });

    const response = await fetch(new Request("http://worker.test/healthz"));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      warnings: ["github_app_bot_identity_unavailable"],
    });
  });

  test("a failed dependency keeps a ready-state worker out of service", async () => {
    const settings = testSettings();
    const fetch = createWorkerHttpHandler({
      settings,
      observability: createObservability(settings, { component: "worker-test" }),
      checks: {
        db: () => undefined,
        nats: () => {
          throw Object.assign(new Error("WORKER_READYZ_PUBLIC_SENTINEL_786d18"), {
            name: "WORKER_READYZ_PUBLIC_SENTINEL_786d18",
            code: "WORKER_READYZ_PUBLIC_SENTINEL_786d18",
          });
        },
        temporal: () => undefined,
      },
      lifecycle: { role: "turn", state: () => "ready" },
    });

    const response = await fetch(new Request("http://worker.test/readyz"));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: false,
      state: "ready",
      checks: { nats: { ok: false, error: "dependency_unavailable" } },
    });
    expect(JSON.stringify(body)).not.toContain("WORKER_READYZ_PUBLIC_SENTINEL_786d18");
  });
});
