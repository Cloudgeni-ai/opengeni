import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { RunCredentialsRequest } from "@opengeni/contracts";
import type { LeaseSnapshot } from "@opengeni/db";
import * as backgroundCommands from "@opengeni/db/session-background-commands";
import {
  ORCHESTRATOR_ACTIVATION_RECHECK_MS,
  OrchestratorWorkspaceStartsNotReadyError,
} from "@opengeni/orchestrator";
import {
  createSandboxClientForBackend,
  materializeBackgroundRunCredentials,
  materializeRunCredentials,
  normalizeRunCredentialsResolution,
  runCredentialRoot,
  withRunCredentialsSession,
  type NormalizedRunCredentialMaterial,
} from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import type {
  BackgroundCommandCredentialsState,
  BackgroundCommandCredentialsTarget,
} from "../src/background-command-credentials-contract";
import {
  BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS,
  renewBackgroundCommandCredentialsStep,
  withdrawBackgroundCommandCredentials,
  type BackgroundCommandCredentialDeps,
} from "../src/activities/background-command-credentials";
import {
  BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS,
  BACKGROUND_CREDENTIAL_START_RETRY_DELAYS_MS,
  BACKGROUND_CREDENTIAL_START_WATCHDOG_MARGIN_MS,
  handOffCloudIdentitiesToBackgroundCommands,
  type DeferredBackgroundCredentialRenewal,
} from "../src/activities/agent-turn/background-credential-handoff";
import * as quiescence from "../src/activities/agent-turn/quiescence";
import { TURN_QUIESCENCE_WATCHDOG_MS } from "../src/activities/agent-turn/quiescence";
import {
  finalizeTurnAttempt,
  type TurnFinalizationDeps,
} from "../src/activities/agent-turn/finalization";
import { createTurnContext } from "../src/activities/agent-turn/turn-context";
import {
  backgroundCloudIdentityMaterial,
  CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS,
  type BackgroundCloudIdentityMaterial,
  type SessionCloudIdentityResolver,
} from "../src/activities/run-credentials";
import type { CloudIdentityResolution } from "../src/activities/cloud-identity-resolver";

setDefaultTimeout(60_000);

const linuxDescribe = describe.skipIf(process.platform !== "linux");
const HOUR = 3_600_000;

function target(
  overrides: Partial<BackgroundCommandCredentialsTarget> = {},
): BackgroundCommandCredentialsTarget {
  return {
    accountId: "account-1",
    workspaceId: "workspace-1",
    sessionId: crypto.randomUUID(),
    turnId: "turn-1",
    attemptId: crypto.randomUUID(),
    executionGeneration: 4,
    sandboxGroupId: "group-1",
    leaseEpoch: 3,
    providerInstanceId: "box-a",
    providerBackend: "local",
    ...overrides,
  };
}

function lease(
  box: BackgroundCommandCredentialsTarget,
  overrides: Partial<LeaseSnapshot> = {},
): LeaseSnapshot {
  return {
    id: "lease-1",
    sandboxGroupId: box.sandboxGroupId,
    liveness: "warm",
    leaseEpoch: box.leaseEpoch,
    instanceId: box.providerInstanceId,
    backend: box.providerBackend,
    archiveCapture: null,
    rotationRequestedAt: null,
    ...overrides,
  } as unknown as LeaseSnapshot;
}

/** A cloud identity resolver like the workspace's, issuing numbered tokens. */
function cloud(
  name: "aws" | "azure" | "gcp",
  issue: (request: RunCredentialsRequest) => CloudIdentityResolution,
): SessionCloudIdentityResolver {
  return {
    cloud: name,
    providerDomain: `${name}.example`,
    label: name,
    binding: () => (name === "aws" ? null : `${name}-identity`),
    resolver: async (request) => issue(request),
  };
}

const echo = (request: RunCredentialsRequest) => ({
  accountId: request.accountId,
  workspaceId: request.workspaceId,
  sessionId: request.sessionId,
});

function azureResolution(
  request: RunCredentialsRequest,
  token: string,
  now = Date.now(),
): CloudIdentityResolution {
  return {
    status: "ok",
    ...echo(request),
    environment: { AZURE_CLIENT_ID: "client-a", AZURE_TENANT_ID: "tenant-a" },
    files: [{ path: "azure/federated-token.jwt", content: token, mode: "0400", renewable: true }],
    fileEnvironment: {
      AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt",
      ARM_OIDC_TOKEN_FILE_PATH: "azure/federated-token.jwt",
    },
    expiresAt: new Date(now + HOUR).toISOString(),
    renewAt: new Date(now + HOUR / 2).toISOString(),
  };
}

function awsResolution(request: RunCredentialsRequest, now = Date.now()): CloudIdentityResolution {
  return {
    status: "ok",
    ...echo(request),
    environment: { AWS_ACCESS_KEY_ID: "key", AWS_SECRET_ACCESS_KEY: "secret" },
    expiresAt: new Date(now + HOUR).toISOString(),
    renewAt: new Date(now + HOUR / 4).toISOString(),
  };
}

function harness(
  box: BackgroundCommandCredentialsTarget,
  overrides: Partial<BackgroundCommandCredentialDeps> = {},
) {
  const calls: string[] = [];
  const written: NormalizedRunCredentialMaterial[] = [];
  const writeOptions: unknown[] = [];
  const deps: BackgroundCommandCredentialDeps = {
    db: {} as never,
    settings: {} as Settings,
    hasRunningCommand: async () => true,
    readLease: async () => lease(box),
    // The lease as the fence sees it: the test's readLease at that moment.
    fence: async (_db, input, write) => ({
      status: "held",
      value: await write(
        await deps.readLease!({} as never, input.workspaceId, input.sandboxGroupId),
      ),
    }),
    resumeBox: async () => {
      calls.push("resume");
      return {} as never;
    },
    write: async (_session, material, options) => {
      calls.push("write");
      written.push(material);
      writeOptions.push(options);
      // The box carries every kept directory over, with 50 minutes left.
      options?.onKept?.(
        (options.keepLiveDirectories ?? []).map((directory) => ({
          directory,
          remainingSeconds: 3_000,
        })),
      );
      return "written";
    },
    clear: async () => {
      calls.push("clear");
    },
    resolvers: async () => {
      calls.push("resolve");
      return [
        cloud("aws", (request) => awsResolution(request)),
        cloud("azure", (request) => azureResolution(request, "renewed")),
      ];
    },
    loadSession: async () => ({ id: box.sessionId, sandboxGroupId: box.sandboxGroupId }) as never,
    loadTurn: async () =>
      ({ id: box.turnId, executionGeneration: box.executionGeneration }) as never,
    loadRootSessionId: async () => box.sessionId,
    ...overrides,
  };
  return { deps, calls, written, writeOptions };
}

function state(
  box: BackgroundCommandCredentialsTarget,
  overrides: Partial<BackgroundCommandCredentialsState> = {},
): BackgroundCommandCredentialsState {
  return {
    target: box,
    renewAt: new Date(Date.now() - 1_000).toISOString(),
    usableUntil: new Date(Date.now() + HOUR / 2).toISOString(),
    clouds: ["azure"],
    ...overrides,
  };
}

describe("background command cloud identity material", () => {
  test("keeps only the renewable Azure and GCP files, never the AWS keys", () => {
    const request = { ...echo({ ...target(), sessionId: "s" } as never) } as never;
    const scope = { accountId: "account-1", workspaceId: "workspace-1", sessionId: "s" };
    const at = Date.now();
    const material = backgroundCloudIdentityMaterial([
      {
        cloud: "aws",
        material: normalizeRunCredentialsResolution(awsResolution({ ...request, ...scope }), scope),
        renewAt: at + 1_000,
      },
      {
        cloud: "azure",
        material: normalizeRunCredentialsResolution(
          azureResolution({ ...request, ...scope }, "token"),
          scope,
        ),
        renewAt: at + 60_000,
      },
      { cloud: "gcp", material: null, renewAt: at + 30_000 },
    ]);
    expect(material?.clouds).toEqual(["azure"]);
    expect(material?.material.environment).toEqual({});
    expect(material?.material.files.map((file) => file.path)).toEqual([
      "azure/federated-token.jwt",
    ]);
    expect(Object.keys(material!.material.fileEnvironment).sort()).toEqual([
      "ARM_OIDC_TOKEN_FILE_PATH",
      "AZURE_FEDERATED_TOKEN_FILE",
    ]);
    // The failing GCP renewal's retry counts; the AWS schedule does not.
    expect(material?.renewAt?.getTime()).toBe(at + 30_000);
    expect(
      backgroundCloudIdentityMaterial([
        {
          cloud: "aws",
          material: normalizeRunCredentialsResolution(
            awsResolution({ ...request, ...scope }),
            scope,
          ),
          renewAt: at,
        },
      ]),
    ).toBeNull();
  });
});

describe("background command credential renewal step", () => {
  test("withdraws on the exact box once no background command runs, and stops", async () => {
    const box = target();
    const { deps, calls } = harness(box, { hasRunningCommand: async () => false });
    expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toEqual({
      action: "stop",
      reason: "no_running_background_command",
    });
    expect(calls).toEqual(["resume", "clear"]);
  });

  test("never touches a box the session no longer owns", async () => {
    const box = target();
    for (const changed of [
      { leaseEpoch: 4 },
      { instanceId: "box-b" },
      { liveness: "draining" as const },
    ]) {
      const { deps, calls } = harness(box, {
        hasRunningCommand: async () => false,
        readLease: async () => lease(box, changed),
      });
      expect((await renewBackgroundCommandCredentialsStep(deps, state(box))).action).toBe("stop");
      expect(calls).toEqual([]);
      const running = harness(box, { readLease: async () => lease(box, changed) });
      expect(await renewBackgroundCommandCredentialsStep(running.deps, state(box))).toEqual({
        action: "stop",
        reason: "box_changed",
      });
      expect(running.calls).toEqual(["resolve"]);
    }
  });

  test("between renewals it only checks the commands and identities, at a bounded cadence", async () => {
    const box = target();
    const { deps, calls } = harness(box);
    const later = state(box, { renewAt: new Date(Date.now() + HOUR).toISOString() });
    const step = await renewBackgroundCommandCredentialsStep(deps, later);
    expect(step).toEqual({
      action: "continue",
      state: later,
      sleepMs: BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS,
    });
    expect(calls).toEqual(["resolve"]);
    // An unreadable read between renewals changes nothing.
    const unreadable = harness(box, {
      resolvers: async () => {
        throw new Error("statement timeout");
      },
    });
    expect(await renewBackgroundCommandCredentialsStep(unreadable.deps, later)).toEqual({
      action: "continue",
      state: later,
      sleepMs: BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS,
    });
    expect(unreadable.calls).toEqual([]);
  });

  test("an identity switched away from between renewals is withdrawn at that check", async () => {
    const box = target();
    // Paused, removed, edited or no longer selected: the resolvers give none.
    const { deps, calls } = harness(box, { resolvers: async () => [] });
    const later = state(box, {
      renewAt: new Date(Date.now() + HOUR).toISOString(),
      identities: { azure: "azure-a" },
    });
    expect(await renewBackgroundCommandCredentialsStep(deps, later)).toEqual({
      action: "stop",
      reason: "identities_removed",
    });
    expect(calls).toEqual(["resume", "clear"]);
    // One of two clouds gone: the other is rewritten alone at once.
    const partly = harness(box, {
      resolvers: async () => [cloud("gcp", (request) => azureResolution(request, "gcp-token"))],
    });
    const step = await renewBackgroundCommandCredentialsStep(
      partly.deps,
      state(box, { renewAt: later.renewAt, clouds: ["azure", "gcp"] }),
    );
    expect(partly.calls).toEqual(["resume", "write"]);
    expect(step).toMatchObject({ action: "continue", state: { clouds: ["gcp"] } });
  });

  test("renews only the Azure and GCP files with the session's resolvers", async () => {
    const box = target();
    const { deps, calls, written } = harness(box);
    const step = await renewBackgroundCommandCredentialsStep(deps, state(box));
    expect(calls).toEqual(["resolve", "resume", "write"]);
    expect(written).toHaveLength(1);
    expect(written[0]!.environment).toEqual({});
    expect(written[0]!.files.map((file) => [file.path, file.content])).toEqual([
      ["azure/federated-token.jwt", "renewed"],
    ]);
    expect(step.action).toBe("continue");
    if (step.action !== "continue") return;
    expect(step.state.clouds).toEqual(["azure"]);
    expect(Date.parse(step.state.renewAt)).toBeGreaterThan(Date.now() + HOUR / 2 - 60_000);
    expect(step.sleepMs).toBe(BACKGROUND_CREDENTIAL_CHECK_INTERVAL_MS);
  });

  test("removal waits while the box is captured, then happens once it settles", async () => {
    const box = target();
    let busy = true;
    const { deps, calls } = harness(box, {
      hasRunningCommand: async () => false,
      readLease: async () =>
        lease(box, busy ? ({ archiveCapture: { id: "capture-1" } } as never) : {}),
    });
    expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toMatchObject({
      action: "continue",
      sleepMs: 30_000,
    });
    expect(calls).toEqual([]);
    busy = false;
    expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toEqual({
      action: "stop",
      reason: "no_running_background_command",
    });
    expect(calls).toEqual(["resume", "clear"]);
  });

  // A renewal that never started (its start refused until the giving-up
  // turn's process routed the workspace): the files go while a command runs.
  test("a renewal that never started removes the files on the exact box, waiting once for a capture", async () => {
    const box = target();
    let busy = true;
    const waits: number[] = [];
    const { deps, calls } = harness(box, {
      readLease: async () =>
        lease(box, busy ? ({ archiveCapture: { id: "capture-1" } } as never) : {}),
      sleep: async (ms) => {
        waits.push(ms);
        busy = false;
      },
    });
    await withdrawBackgroundCommandCredentials(deps, state(box));
    expect(waits).toEqual([30_000]);
    expect(calls).toEqual(["resume", "clear"]);

    // Still busy after that wait: nothing removed, and the caller hears of it.
    const stuck = harness(box, {
      readLease: async () => lease(box, { archiveCapture: { id: "capture-1" } } as never),
      sleep: async () => undefined,
    });
    await expect(withdrawBackgroundCommandCredentials(stuck.deps, state(box))).rejects.toThrow(
      "stayed busy",
    );
    expect(stuck.calls).toEqual([]);

    // A box the session no longer owns is left alone.
    const moved = harness(box, { readLease: async () => lease(box, { leaseEpoch: 9 }) });
    await withdrawBackgroundCommandCredentials(moved.deps, state(box));
    expect(moved.calls).toEqual([]);
  });

  test("a capture that starts while the identities renew defers the write", async () => {
    const box = target();
    let reads = 0;
    const { deps, calls } = harness(box, {
      readLease: async () => {
        reads += 1;
        return lease(box, reads > 1 ? ({ rotationRequestedAt: new Date() } as never) : {});
      },
    });
    const step = await renewBackgroundCommandCredentialsStep(deps, state(box));
    expect(step).toMatchObject({ action: "continue", sleepMs: 30_000 });
    // Seen under the held lease: the box was resumed, nothing was written.
    expect(calls).toEqual(["resolve", "resume"]);
  });

  test("a capture claimed before a removal holds the lease defers the removal", async () => {
    const box = target();
    let reads = 0;
    const { deps, calls } = harness(box, {
      hasRunningCommand: async () => false,
      readLease: async () => {
        reads += 1;
        return lease(box, reads > 1 ? ({ archiveCapture: { id: "capture-1" } } as never) : {});
      },
    });
    expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toMatchObject({
      action: "continue",
      sleepMs: 30_000,
    });
    expect(calls).toEqual(["resume"]);
  });

  test("a lease another writer holds defers both writes and removals", async () => {
    const box = target();
    for (const running of [true, false]) {
      const { deps, calls } = harness(box, {
        hasRunningCommand: async () => running,
        fence: async () => ({ status: "locked" }),
      });
      expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toMatchObject({
        action: "continue",
        sleepMs: 30_000,
      });
      expect(calls).not.toContain("write");
      expect(calls).not.toContain("clear");
    }
  });

  test("waits while the box is captured or rotated", async () => {
    const box = target();
    const { deps, calls } = harness(box, {
      readLease: async () => lease(box, { rotationRequestedAt: new Date() } as never),
    });
    const step = await renewBackgroundCommandCredentialsStep(deps, state(box));
    expect(step).toMatchObject({ action: "continue", sleepMs: 30_000 });
    expect(calls).toEqual(["resolve"]);
  });

  test("a removed or disabled identity is withdrawn", async () => {
    const box = target();
    const none = harness(box, { resolvers: async () => [] });
    expect(await renewBackgroundCommandCredentialsStep(none.deps, state(box))).toEqual({
      action: "stop",
      reason: "identities_removed",
    });
    expect(none.calls).toEqual(["resume", "clear"]);
    const disabled = harness(box, {
      resolvers: async () => [
        cloud("azure", (request) => ({ status: "not_applicable", ...echo(request) })),
      ],
    });
    expect(await renewBackgroundCommandCredentialsStep(disabled.deps, state(box))).toEqual({
      action: "stop",
      reason: "identities_removed",
    });
    expect(disabled.calls).toEqual(["resume", "clear"]);
  });

  test("renews exactly the identities the turn handed over, and keeps them bound", async () => {
    const box = target();
    const asked: unknown[] = [];
    const { deps } = harness(box, {
      resolvers: async (...args: unknown[]) => {
        asked.push(args[4]);
        return [cloud("azure", (request) => azureResolution(request, "renewed"))];
      },
    });
    const step = await renewBackgroundCommandCredentialsStep(
      deps,
      state(box, { identities: { azure: "azure-a" } }),
    );
    expect(asked).toEqual([{ azure: "azure-a" }]);
    expect(step).toMatchObject({ action: "continue", state: { identities: { azure: "azure-a" } } });

    // State from before identities were recorded binds to this renewal's.
    const legacy = harness(box);
    const bound = await renewBackgroundCommandCredentialsStep(legacy.deps, state(box));
    expect(bound).toMatchObject({
      action: "continue",
      state: { identities: { azure: "azure-identity" } },
    });
  });

  test("an unreadable identity list is not removal: the files stay and the read is retried", async () => {
    const box = target();
    const { deps, calls } = harness(box, {
      resolvers: async () => {
        throw new Error("statement timeout");
      },
    });
    const at = Date.now();
    const step = await renewBackgroundCommandCredentialsStep(
      deps,
      state(box, { identities: { azure: "azure-a" } }),
    );
    expect(calls).not.toContain("clear");
    expect(calls).not.toContain("write");
    expect(step).toMatchObject({ action: "continue", state: { identities: { azure: "azure-a" } } });
    if (step.action === "continue") {
      expect(Date.parse(step.state.renewAt)).toBeGreaterThan(at);
      expect(Date.parse(step.state.renewAt)).toBeLessThan(at + 5 * 60_000);
    }
  });

  test("a failed renewal keeps usable files and retries; once unusable it withdraws them", async () => {
    const box = target();
    const retryAt = Date.now() + 30_000;
    const failing = () =>
      cloud("azure", (request) => ({
        status: "auth_needed",
        ...echo(request),
        authNeeded: [{ reason: "refresh_failed", message: "no answer" }],
        renewAt: new Date(retryAt).toISOString(),
      }));
    const kept = harness(box, { resolvers: async () => [failing()] });
    const step = await renewBackgroundCommandCredentialsStep(kept.deps, state(box));
    expect(kept.calls).not.toContain("write");
    expect(step).toMatchObject({ action: "continue" });
    if (step.action === "continue") expect(Date.parse(step.state.renewAt)).toBe(retryAt);

    const expired = harness(box, { resolvers: async () => [failing()] });
    const withdrawn = await renewBackgroundCommandCredentialsStep(
      expired.deps,
      state(box, { usableUntil: new Date(Date.now() - 1_000).toISOString() }),
    );
    expect(expired.written).toHaveLength(1);
    expect(expired.written[0]!.files).toEqual([]);
    // An empty generation keeps renewing, so recovered access comes back.
    expect(withdrawn).toMatchObject({ action: "continue", state: { clouds: [] } });
  });

  test("a removed cloud's files go while the other cloud's usable files stay through a failed renewal", async () => {
    const box = target();
    const retryAt = Date.now() + 30_000;
    const usableUntil = new Date(Date.now() + HOUR / 2).toISOString();
    const { deps, written, writeOptions } = harness(box, {
      // Azure was paused; GCP's renewal fails for now.
      resolvers: async () => [
        cloud("gcp", (request) => ({
          status: "auth_needed",
          ...echo(request),
          authNeeded: [{ reason: "refresh_failed", message: "no answer" }],
          renewAt: new Date(retryAt).toISOString(),
        })),
      ],
    });
    const step = await renewBackgroundCommandCredentialsStep(
      deps,
      state(box, {
        clouds: ["azure", "gcp"],
        usableUntil,
        identities: { azure: "azure-identity", gcp: "gcp-identity" },
      }),
    );
    expect(written).toHaveLength(1);
    expect(written[0]!.files).toEqual([]);
    expect(writeOptions[0]).toMatchObject({
      keepLiveDirectories: ["gcp/gcp-identity"],
      keepLiveMinRemainingSeconds: 60,
      boxDeadlineSeconds: 60,
    });
    expect(step).toMatchObject({
      action: "continue",
      state: { clouds: ["gcp"], usableUntil, renewAt: new Date(retryAt).toISOString() },
    });

    // Files the box found too close to expiry are not carried over.
    const old = harness(box, {
      resolvers: deps.resolvers!,
      write: async (_session, _material, options) => {
        options?.onKept?.([]);
        return "written";
      },
    });
    const dropped = await renewBackgroundCommandCredentialsStep(
      old.deps,
      state(box, {
        clouds: ["azure", "gcp"],
        usableUntil,
        identities: { azure: "azure-identity", gcp: "gcp-identity" },
      }),
    );
    expect(dropped).toMatchObject({ action: "continue", state: { clouds: [], usableUntil: null } });
  });

  test("one cloud reaching its own cutoff never drops the other cloud's usable files", async () => {
    const box = target();
    const at = Date.now();
    const failing = (name: "azure" | "gcp", binding: string) => ({
      ...cloud(name, (request) => ({
        status: "auth_needed",
        ...echo(request),
        authNeeded: [{ reason: "refresh_failed", message: "no answer" }],
        renewAt: new Date(at + 30_000).toISOString(),
      })),
      binding: () => binding,
    });
    const gcpUntil = new Date(at + 42 * 60_000).toISOString();
    const { deps, written, writeOptions } = harness(box, {
      resolvers: async () => [failing("azure", "a-1"), failing("gcp", "g-1")],
    });
    const step = await renewBackgroundCommandCredentialsStep(
      deps,
      state(box, {
        clouds: ["azure", "gcp"],
        usableUntil: new Date(at - 1_000).toISOString(),
        cloudsUsableUntil: { azure: new Date(at - 1_000).toISOString(), gcp: gcpUntil },
        identities: { azure: "a-1", gcp: "g-1" },
      }),
    );
    // Azure's files go; GCP's stay until their own cutoff.
    expect(written).toHaveLength(1);
    expect(written[0]!.files).toEqual([]);
    expect(writeOptions[0]).toMatchObject({ keepLiveDirectories: ["gcp/g-1"] });
    expect(step).toMatchObject({
      action: "continue",
      state: {
        clouds: ["gcp"],
        usableUntil: gcpUntil,
        cloudsUsableUntil: { gcp: gcpUntil },
        renewAt: new Date(at + 30_000).toISOString(),
      },
    });

    // While both are within their cutoffs, nothing is written.
    const both = harness(box, {
      resolvers: async () => [failing("azure", "a-1"), failing("gcp", "g-1")],
    });
    const azureUntil = new Date(at + 5 * 60_000).toISOString();
    const waited = await renewBackgroundCommandCredentialsStep(
      both.deps,
      state(box, {
        clouds: ["azure", "gcp"],
        usableUntil: azureUntil,
        cloudsUsableUntil: { azure: azureUntil, gcp: gcpUntil },
        identities: { azure: "a-1", gcp: "g-1" },
      }),
    );
    expect(both.written).toHaveLength(0);
    expect(waited).toMatchObject({
      action: "continue",
      state: { renewAt: new Date(at + 30_000).toISOString() },
    });
  });

  test("an unknown write outcome keeps the lease until the box has ended the command", async () => {
    const box = target();
    const order: string[] = [];
    const { deps } = harness(box, {
      fence: async (_db, _input, write) => {
        try {
          return { status: "held", value: await write(lease(box)) };
        } finally {
          order.push("released");
        }
      },
      write: async () => {
        order.push("write");
        throw new Error("connection lost");
      },
      sleep: async (ms) => {
        order.push(`waited ${ms}`);
      },
    });
    await expect(renewBackgroundCommandCredentialsStep(deps, state(box))).rejects.toThrow(
      "connection lost",
    );
    expect(order).toEqual(["write", "waited 60000", "released"]);
  });

  test("a successor attempt's credentials end the renewal", async () => {
    const box = target();
    const { deps } = harness(box, { write: async () => "superseded" });
    expect(await renewBackgroundCommandCredentialsStep(deps, state(box))).toEqual({
      action: "stop",
      reason: "superseded",
    });
  });
});

describe("turn end handoff", () => {
  const background: BackgroundCloudIdentityMaterial = {
    material: {
      environment: {},
      files: [{ path: "azure/federated-token.jwt", content: "t", mode: "0400", renewable: true }],
      fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt" },
      expiresAt: new Date(Date.now() + HOUR),
      authNeeded: [],
    },
    clouds: ["azure"],
    identities: { azure: "azure-identity" },
    renewAt: new Date(Date.now() + HOUR / 2),
  };
  const handoffTarget = (box = target()) => {
    const { providerBackend: _backend, ...rest } = box;
    return { ...rest, sdkBackendId: "local" };
  };

  test("never keeps the files on a box whose snapshots save the whole machine", async () => {
    let writes = 0;
    for (const workspacePersistence of ["snapshot_filesystem", "snapshot"]) {
      expect(
        await handOffCloudIdentitiesToBackgroundCommands({
          db: {} as never,
          start: async () => "started" as const,
          background: () => background,
          target: { ...handoffTarget(), sessionState: { workspacePersistence } },
          write: async () => {
            writes += 1;
            return "written" as const;
          },
          hasRunningCommand: async () => true,
        }),
      ).toBe(false);
    }
    expect(writes).toBe(0);
  });

  test("does nothing at all without cloud identity files or a running background command", async () => {
    let lookups = 0;
    let writes = 0;
    const base = {
      db: {} as never,
      start: async () => "started" as const,
      target: handoffTarget(),
      write: async () => {
        writes += 1;
        return "written" as const;
      },
      hasRunningCommand: async () => {
        lookups += 1;
        return false;
      },
    };
    expect(await handOffCloudIdentitiesToBackgroundCommands({ ...base, background: null })).toBe(
      false,
    );
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({ ...base, background: () => null }),
    ).toBe(false);
    expect(lookups).toBe(0);
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({ ...base, background: () => background }),
    ).toBe(false);
    expect(lookups).toBe(1);
    expect(writes).toBe(0);
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({
        ...base,
        target: { ...handoffTarget(), sdkBackendId: "selfhosted" },
        background: () => background,
      }),
    ).toBe(false);
    expect(lookups).toBe(1);
  });

  test("falls back to removal when superseded or when the renewal cannot start", async () => {
    const base = {
      db: {} as never,
      target: handoffTarget(),
      background: () => background,
      hasRunningCommand: async () => true,
    };
    let started = 0;
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({
        ...base,
        start: async () => {
          started += 1;
          return "started";
        },
        write: async () => "superseded",
      }),
    ).toBe(false);
    expect(started).toBe(0);
    const failures: string[] = [];
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({
        ...base,
        start: async () => {
          throw new Error("temporal down");
        },
        write: async () => "written",
        onFailure: (stage) => failures.push(stage),
      }),
    ).toBe(false);
    expect(failures).toEqual(["start"]);
  });

  /** A handoff whose refused start is deferred; `withdrawn` records removals. */
  async function deferredHandoff(
    input: Partial<Parameters<typeof handOffCloudIdentitiesToBackgroundCommands>[0]> & {
      start: Parameters<typeof handOffCloudIdentitiesToBackgroundCommands>[0]["start"];
    },
  ) {
    let finish: DeferredBackgroundCredentialRenewal | null = null;
    const withdrawn: BackgroundCommandCredentialsState[] = [];
    const handed = await handOffCloudIdentitiesToBackgroundCommands({
      db: {} as never,
      target: handoffTarget(),
      background: () => background,
      hasRunningCommand: async () => true,
      write: async () => "written" as const,
      deferRefusedStart: (rest) => {
        finish = rest;
      },
      withdraw: async (handedOver) => void withdrawn.push(handedOver),
      ...input,
    });
    return { handed, finish: finish as DeferredBackgroundCredentialRenewal | null, withdrawn };
  }
  const notReady = () => new OrchestratorWorkspaceStartsNotReadyError("start", "workspace-1");

  // Review (PR #8574 round 9): a start refused while the workspace's starts
  // were not routed yet (an engine starting in this process) was dropped.
  // Round 12 (r4914518914): the files are kept and the start is finished
  // after the quiescence receipt, never before it.
  test("a renewal start refused until the workspace's starts are routed is kept and retried later, bounded", async () => {
    const waits: number[] = [];
    let attempts = 0;
    const deferred = await deferredHandoff({
      start: async () => {
        attempts += 1;
        if (attempts <= 2) throw notReady();
        return "started";
      },
      startRetryDelaysMs: [10, 20],
      sleep: async (ms) => void waits.push(ms),
    });
    // Handed over at once, without any wait: one refused start, files kept.
    expect(deferred.handed).toBe(true);
    expect(attempts).toBe(1);
    expect(waits).toEqual([]);
    expect(await deferred.finish!()).toBe("started");
    expect(attempts).toBe(3);
    expect(waits).toEqual([10, 20]);
    expect(deferred.withdrawn).toHaveLength(0);

    // Still refused after every wait: the files are removed, as for any failed start.
    const failures: string[] = [];
    let gaveUp = 0;
    attempts = 0;
    const refused = await deferredHandoff({
      start: async () => {
        attempts += 1;
        throw notReady();
      },
      startRetryDelaysMs: [10, 20],
      sleep: async () => undefined,
      onFailure: (stage) => failures.push(stage),
    });
    expect(refused.handed).toBe(true);
    expect(await refused.finish!({ onGiveUp: () => void (gaveUp += 1) })).toBe("withdrawn");
    expect(attempts).toBe(3);
    expect(failures).toEqual(["start"]);
    expect(gaveUp).toBe(1);
    expect(refused.withdrawn).toHaveLength(1);
    expect(refused.withdrawn[0]!.clouds).toEqual(["azure"]);

    // Another error during the retries ends them at once.
    attempts = 0;
    const broken = await deferredHandoff({
      start: async () => {
        attempts += 1;
        if (attempts === 1) throw notReady();
        throw new Error("temporal down");
      },
      startRetryDelaysMs: [10, 20],
      sleep: async () => undefined,
    });
    expect(await broken.finish!()).toBe("withdrawn");
    expect(attempts).toBe(2);
    expect(broken.withdrawn).toHaveLength(1);

    // Without a later finish, a refused start fails like any other.
    const plain: string[] = [];
    expect(
      await handOffCloudIdentitiesToBackgroundCommands({
        db: {} as never,
        target: handoffTarget(),
        background: () => background,
        hasRunningCommand: async () => true,
        write: async () => "written" as const,
        start: async () => {
          throw notReady();
        },
        onFailure: (stage) => plain.push(stage),
      }),
    ).toBe(false);
    expect(plain).toEqual(["start"]);
  });

  // Review (PR #8574 rounds 10 and 11, r4908617389): the retries must last
  // through failed activation checks, until the starts are routed here.
  test("a refused renewal start is retried through failed activation checks, within its stage's watchdog", async () => {
    const delays = BACKGROUND_CREDENTIAL_START_RETRY_DELAYS_MS;
    const total = delays.reduce((sum, ms) => sum + ms, 0);
    expect(total).toBe(BACKGROUND_CREDENTIAL_START_RETRY_BUDGET_MS);
    expect(total).toBeGreaterThanOrEqual(4 * ORCHESTRATOR_ACTIVATION_RECHECK_MS);
    expect(total + BACKGROUND_CREDENTIAL_START_WATCHDOG_MARGIN_MS).toBe(
      TURN_QUIESCENCE_WATCHDOG_MS,
    );
    expect(Math.max(...delays)).toBeLessThanOrEqual(5_000);
    // The engine fails to start at the first two checks and opens at the third.
    const routedAtMs = 3 * ORCHESTRATOR_ACTIVATION_RECHECK_MS + 15_000;
    let elapsed = 0;
    const routed = await deferredHandoff({
      start: async () => {
        if (elapsed < routedAtMs) throw notReady();
        return "started";
      },
      sleep: async (ms) => void (elapsed += ms),
    });
    expect(await routed.finish!()).toBe("started");
    expect(elapsed).toBeGreaterThanOrEqual(routedAtMs);
    expect(elapsed).toBeLessThan(routedAtMs + 5_000);

    // Refused past the bound: removed, as for any failed start.
    elapsed = 0;
    let attempts = 0;
    const never = await deferredHandoff({
      start: async () => {
        attempts += 1;
        throw notReady();
      },
      sleep: async (ms) => void (elapsed += ms),
    });
    expect(await never.finish!()).toBe("withdrawn");
    expect(elapsed).toBe(total);
    expect(attempts).toBe(delays.length + 1);
    expect(never.withdrawn).toHaveLength(1);
  });
});

type LocalBox = {
  exec: (args: { cmd: string }) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;
  close: () => Promise<void>;
};
const boxes: LocalBox[] = [];
afterEach(async () => {
  for (const box of boxes.splice(0)) await box.close().catch(() => undefined);
});

async function makeBox(): Promise<LocalBox> {
  const client = createSandboxClientForBackend(
    "local",
    testSettings({ sandboxBackend: "local", webSearchEnabled: false }),
  ) as unknown as { create: (manifest?: unknown) => Promise<LocalBox> };
  const box = await client.create({});
  boxes.push(box);
  return box;
}

linuxDescribe("background command credentials end to end — real local box", () => {
  test("a background command started in the turn reads its token after the turn and after a renewal, until it ends", async () => {
    const box = await makeBox();
    const identity = target();
    const { sessionId, attemptId, executionGeneration } = identity;
    const root = runCredentialRoot(sessionId);
    const scratch = `/tmp/opengeni-background-turn-${sessionId}`;
    const scope = { accountId: identity.accountId, workspaceId: identity.workspaceId, sessionId };
    const request = { ...scope } as RunCredentialsRequest;
    // The turn's generation: AWS keys, an Azure identity and a provider file.
    const turnMaterial = normalizeRunCredentialsResolution(
      {
        ...azureResolution(request, "turn-token"),
        environment: { AWS_ACCESS_KEY_ID: "key", AZURE_CLIENT_ID: "client-a" },
        files: [
          ...azureResolution(request, "turn-token").files!,
          { path: "provider/config", content: "provider", mode: "0400" },
        ],
        fileEnvironment: {
          AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt",
          PROVIDER_CONFIG: "provider/config",
        },
      },
      scope,
    );
    await materializeRunCredentials(box as never, turnMaterial, {
      sessionId,
      attemptId,
      executionGeneration,
      pruneOtherAttempts: true,
    });
    const wrapped = withRunCredentialsSession(box, sessionId);
    await wrapped.exec({
      cmd: [
        `mkdir -p ${scratch}`,
        `setsid sh -c 'while :; do cat "$AZURE_FEDERATED_TOKEN_FILE" > ${scratch}/seen.next 2>/dev/null || printf missing > ${scratch}/seen.next; mv -f ${scratch}/seen.next ${scratch}/seen; sleep 0.1; done' >/dev/null 2>&1 < /dev/null &`,
        `echo $! > ${scratch}/pid`,
      ].join("\n"),
    });
    const seen = async (expected: string) => {
      const deadline = Date.now() + 10_000;
      let last = "";
      while (Date.now() < deadline) {
        last = (await box.exec({ cmd: `cat ${scratch}/seen 2>/dev/null || :` })).stdout;
        if (last === expected) return last;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return last;
    };
    try {
      expect(await seen("turn-token")).toBe("turn-token");

      // Turn end, through the real finalizer.
      let commandRunning = true;
      const running = spyOn(
        backgroundCommands,
        "sessionHasRunningBackgroundCommandOnBox",
      ).mockImplementation(async () => commandRunning);
      const started: BackgroundCommandCredentialsState[] = [];
      try {
        const settings = { workspaceCaptureEnabled: false } as Settings;
        const context = createTurnContext({ settings, cancellationRequestedAt: null });
        context.control.activityStatus = "idle";
        context.control.turnMetricOutcome = "completed";
        context.attempt.turnId = identity.turnId;
        context.attempt.executionGeneration = executionGeneration;
        context.sandboxState.sandboxGroupId = identity.sandboxGroupId;
        context.sandboxState.resolvedSandbox = {
          established: {
            session: box,
            instanceId: identity.providerInstanceId,
            backendId: "local",
          },
          leaseEpoch: identity.leaseEpoch,
          release: async () => undefined,
        } as never;
        context.renewals.runCredentialSession = box as never;
        context.renewals.backgroundCloudIdentities = () =>
          backgroundCloudIdentityMaterial([
            {
              cloud: "azure",
              material: normalizeRunCredentialsResolution(
                azureResolution(request, "handoff-token"),
                scope,
              ),
              renewAt: Date.now() + HOUR / 2,
            },
          ]);
        const mutations: string[] = [];
        await finalizeTurnAttempt({
          ...context,
          db: {},
          input: { ...scope, attemptId },
          settings,
          activityStarted: performance.now(),
          activitySpan: { end() {} },
          sandboxResumeController: new AbortController(),
          activityContext: { heartbeat() {} },
          observability: {
            incrementCounter() {},
            incrementGauge() {},
            setGauge() {},
            observeHistogram() {},
            error() {},
            warn() {},
            info() {},
            recordWorkerActivity() {},
          },
          leases: {
            codex: { held: false, stopHeartbeat() {} },
            xai: { held: false, stopHeartbeat() {} },
          },
          machineOpObserver: { drainEvents: () => [] },
          stopLeaseHeartbeat() {},
          turnCompletionMemoryCollector: { schedule() {} },
          noteCancellationRequested() {},
          runWorkspaceMutationForSandbox: async (
            _sandbox: unknown,
            operation: string,
            mutation: () => Promise<unknown>,
          ) => {
            mutations.push(operation);
            return await mutation();
          },
          requireResolvedSandboxForMutation: () => context.sandboxState.resolvedSandbox,
          startBackgroundCommandCredentialRenewal: async (
            handoff: BackgroundCommandCredentialsState,
          ) => {
            started.push(handoff);
            return "started";
          },
        } as unknown as TurnFinalizationDeps);
        expect(mutations).toContain("runCredentialBackgroundHandoff");
        expect(mutations).not.toContain("runCredentialAttemptClear");
      } finally {
        running.mockRestore();
      }
      expect(started).toHaveLength(1);
      expect(started[0]!.target).toEqual(identity);
      expect(started[0]!.clouds).toEqual(["azure"]);
      // The background command reads the handed-over token; new commands
      // start without any credentials, and the provider file is gone.
      expect(await seen("handoff-token")).toBe("handoff-token");
      const fresh = await wrapped.exec({
        cmd: `printf '%s|%s' "\${AWS_ACCESS_KEY_ID-unset}" "\${AZURE_FEDERATED_TOKEN_FILE-unset}"`,
      });
      expect(fresh.stdout).toBe("unset|unset");
      const files = await box.exec({ cmd: `find ${root} -type f -path '*/files/*' | sort` });
      expect(files.stdout.trim().split("\n")).toHaveLength(1);
      expect(files.stdout).toContain("azure/federated-token.jwt");

      // A renewal after the turn, with the session's resolvers.
      const deps: BackgroundCommandCredentialDeps = {
        db: {} as never,
        settings: {} as Settings,
        hasRunningCommand: async () => commandRunning,
        readLease: async () => lease(identity),
        fence: async (_db, _input, write) => ({
          status: "held",
          value: await write(lease(identity)),
        }),
        resumeBox: async () => box as never,
        resolvers: async () => [
          cloud("aws", (input) => awsResolution(input)),
          cloud("azure", (input) => azureResolution(input, "renewed-token")),
        ],
        loadSession: async () =>
          ({ id: sessionId, sandboxGroupId: identity.sandboxGroupId }) as never,
        loadTurn: async () => ({ id: identity.turnId, executionGeneration }) as never,
        loadRootSessionId: async () => sessionId,
      };
      const due = { ...started[0]!, renewAt: new Date(Date.now() - 1).toISOString() };
      const renewed = await renewBackgroundCommandCredentialsStep(deps, due);
      expect(renewed.action).toBe("continue");
      expect(await seen("renewed-token")).toBe("renewed-token");

      // The command ends: the files are withdrawn.
      commandRunning = false;
      expect(
        await renewBackgroundCommandCredentialsStep(
          deps,
          (renewed as { state: BackgroundCommandCredentialsState }).state,
        ),
      ).toEqual({ action: "stop", reason: "no_running_background_command" });
      expect(await seen("missing")).toBe("missing");
      const cleared = await box.exec({
        cmd: `test -e ${root}/live; echo $?; ls -A ${root}/versions | wc -l`,
      });
      expect(cleared.stdout.trim().split("\n")).toEqual(["1", "0"]);
    } finally {
      await box.exec({ cmd: `kill $(cat ${scratch}/pid) 2>/dev/null; rm -rf ${scratch} ${root}` });
    }
  });

  test("a later turn with another identity never hands an older command its files; the same identity keeps them fresh", async () => {
    const box = await makeBox();
    const identity = target();
    const { sessionId, executionGeneration } = identity;
    const root = runCredentialRoot(sessionId);
    const scratch = `/tmp/opengeni-background-switch-${sessionId}`;
    const scope = { accountId: identity.accountId, workspaceId: identity.workspaceId, sessionId };
    const request = { ...scope } as RunCredentialsRequest;
    const azureOf = (identityId: string, token: string) => {
      const path = `azure/${identityId}/federated-token.jwt`;
      return normalizeRunCredentialsResolution(
        {
          ...azureResolution(request, token),
          files: [{ path, content: token, mode: "0400", renewable: true }],
          fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: path },
        },
        scope,
      );
    };
    const turn = (attemptId: string, material: NormalizedRunCredentialMaterial) =>
      materializeRunCredentials(box as never, material, {
        sessionId,
        attemptId,
        executionGeneration,
        pruneOtherAttempts: true,
      });
    await turn(crypto.randomUUID(), azureOf("identity-a", "a-token"));
    const wrapped = withRunCredentialsSession(box, sessionId);
    await wrapped.exec({
      cmd: [
        `mkdir -p ${scratch}`,
        `setsid sh -c 'while :; do cat "$AZURE_FEDERATED_TOKEN_FILE" > ${scratch}/seen.next 2>/dev/null || printf missing > ${scratch}/seen.next; mv -f ${scratch}/seen.next ${scratch}/seen; sleep 0.1; done' >/dev/null 2>&1 < /dev/null &`,
        `echo $! > ${scratch}/pid`,
      ].join("\n"),
    });
    const seen = async (expected: string) => {
      const deadline = Date.now() + 10_000;
      let last = "";
      while (Date.now() < deadline) {
        last = (await box.exec({ cmd: `cat ${scratch}/seen 2>/dev/null || :` })).stdout;
        if (last === expected) return last;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return last;
    };
    try {
      expect(await seen("a-token")).toBe("a-token");
      // The next turn with the same identity keeps the older command's file fresh.
      await turn(crypto.randomUUID(), azureOf("identity-a", "a-renewed"));
      expect(await seen("a-renewed")).toBe("a-renewed");
      // A turn with another identity withdraws it from the older command,
      // never handing it the other identity's file.
      await turn(crypto.randomUUID(), azureOf("identity-b", "b-token"));
      expect(await seen("missing")).toBe("missing");
      const files = await box.exec({ cmd: `find ${root} -type f -path '*/files/*' | sort` });
      expect(files.stdout).toContain("azure/identity-b/federated-token.jwt");
      expect(files.stdout).not.toContain("identity-a");
    } finally {
      await box.exec({ cmd: `kill $(cat ${scratch}/pid) 2>/dev/null; rm -rf ${scratch} ${root}` });
    }
  });

  test("a later turn whose exchange fails keeps the same identity's unexpired files for an older command, through its own turn end", async () => {
    const box = await makeBox();
    const identity = target();
    const { sessionId, executionGeneration } = identity;
    const root = runCredentialRoot(sessionId);
    const scratch = `/tmp/opengeni-background-kept-${sessionId}`;
    const scope = { accountId: identity.accountId, workspaceId: identity.workspaceId, sessionId };
    const request = { ...scope } as RunCredentialsRequest;
    const path = "azure/identity-a/federated-token.jwt";
    // A turn's Azure files, with when the token expires next to them.
    const turnWrites = async (attemptId: string, generation: number, expiresInSeconds: number) =>
      await materializeRunCredentials(
        box as never,
        normalizeRunCredentialsResolution(
          {
            ...azureResolution(request, "a-token"),
            files: [
              { path, content: "a-token", mode: "0400", renewable: true },
              {
                path: "azure/identity-a/expires-at",
                content: String(Math.floor(Date.now() / 1_000) + expiresInSeconds),
                mode: "0400",
                renewable: true,
              },
            ],
            fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: path },
          },
          scope,
        ),
        { sessionId, attemptId, executionGeneration: generation, pruneOtherAttempts: true },
      );
    await turnWrites(crypto.randomUUID(), executionGeneration, 3_600);
    const wrapped = withRunCredentialsSession(box, sessionId);
    await wrapped.exec({
      cmd: [
        `mkdir -p ${scratch}`,
        `setsid sh -c 'while :; do cat "$AZURE_FEDERATED_TOKEN_FILE" > ${scratch}/seen.next 2>/dev/null || printf missing > ${scratch}/seen.next; mv -f ${scratch}/seen.next ${scratch}/seen; sleep 0.1; done' >/dev/null 2>&1 < /dev/null &`,
        `echo $! > ${scratch}/pid`,
      ].join("\n"),
    });
    const seen = async (expected: string) => {
      const deadline = Date.now() + 10_000;
      let last = "";
      while (Date.now() < deadline) {
        last = (await box.exec({ cmd: `cat ${scratch}/seen 2>/dev/null || :` })).stdout;
        if (last === expected) return last;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return last;
    };
    // The successor's first exchange for the same identity fails.
    const failed = normalizeRunCredentialsResolution(
      {
        status: "auth_needed",
        ...echo(request),
        authNeeded: [{ reason: "refresh_failed", message: "exchange failed" }],
        renewAt: new Date(Date.now() + 30_000).toISOString(),
      },
      scope,
    );
    const background = backgroundCloudIdentityMaterial([
      {
        cloud: "azure",
        binding: "identity-a",
        failed: true,
        material: failed,
        renewAt: Date.now() + 30_000,
      },
    ]);
    expect(background?.kept).toEqual([
      { cloud: "azure", binding: "identity-a", directory: "azure/identity-a" },
    ]);
    const successor = crypto.randomUUID();
    const keep = {
      keepLiveDirectories: ["azure/identity-a"],
      keepLiveMinRemainingSeconds: CLOUD_IDENTITY_KEEP_MIN_REMAINING_SECONDS,
    };
    try {
      expect(await seen("a-token")).toBe("a-token");
      const reported: Array<{ directory: string; remainingSeconds: number }>[] = [];
      await materializeRunCredentials(box as never, failed, {
        sessionId,
        attemptId: successor,
        executionGeneration: executionGeneration + 1,
        pruneOtherAttempts: true,
        prunePreviousGenerations: true,
        ...keep,
        onKept: (kept) => reported.push(kept),
      });
      expect(reported).toHaveLength(1);
      expect(reported[0]!.map((kept) => kept.directory)).toEqual(["azure/identity-a"]);
      expect(reported[0]![0]!.remainingSeconds).toBeGreaterThan(3_500);
      expect(reported[0]![0]!.remainingSeconds).toBeLessThanOrEqual(3_600);
      expect(await seen("a-token")).toBe("a-token");

      // The successor's turn ends while the command runs: the handoff
      // carries the files over again and renews for that identity.
      const started: BackgroundCommandCredentialsState[] = [];
      const box2 = {
        ...identity,
        attemptId: successor,
        executionGeneration: executionGeneration + 1,
      };
      const { providerBackend: _backend, ...handoffBox } = box2;
      expect(
        await handOffCloudIdentitiesToBackgroundCommands({
          db: {} as never,
          start: async (handoff) => {
            started.push(handoff);
            return "started" as const;
          },
          background: () => background,
          target: { ...handoffBox, sdkBackendId: "local" },
          write: async (material, options) =>
            await materializeBackgroundRunCredentials(box as never, material, {
              sessionId,
              attemptId: successor,
              executionGeneration: executionGeneration + 1,
              ...keep,
              onKept: options.onKept,
              boxDeadlineSeconds: options.boxDeadlineSeconds,
            }),
          hasRunningCommand: async () => true,
        }),
      ).toBe(true);
      expect(started).toHaveLength(1);
      expect(started[0]).toMatchObject({ clouds: ["azure"], identities: { azure: "identity-a" } });
      // Usable until the token's own expiry less the keep margin.
      const until = Date.parse(started[0]!.usableUntil!);
      expect(until).toBeGreaterThan(Date.now() + 3_400_000);
      expect(until).toBeLessThanOrEqual(Date.now() + 3_540_000);
      expect(started[0]!.cloudsUsableUntil).toEqual({ azure: started[0]!.usableUntil! });
      expect(Date.parse(started[0]!.renewAt)).toBeLessThanOrEqual(until);
      expect(await seen("a-token")).toBe("a-token");

      // A later turn rewrites the same token close to its expiry (a cached
      // token kept through failed renewals): the rewrite keeps that expiry,
      // so a successor whose exchange fails never carries it over.
      await turnWrites(crypto.randomUUID(), executionGeneration + 2, 65);
      expect(await seen("a-token")).toBe("a-token");
      const tooOld: Array<{ directory: string; remainingSeconds: number }>[] = [];
      await materializeRunCredentials(box as never, failed, {
        sessionId,
        attemptId: crypto.randomUUID(),
        executionGeneration: executionGeneration + 3,
        pruneOtherAttempts: true,
        prunePreviousGenerations: true,
        ...keep,
        onKept: (kept) => tooOld.push(kept),
      });
      expect(tooOld).toEqual([[]]);
      expect(await seen("missing")).toBe("missing");
    } finally {
      await box.exec({ cmd: `kill $(cat ${scratch}/pid) 2>/dev/null; rm -rf ${scratch} ${root}` });
    }
  });

  test("withdrawing one cloud keeps the other cloud's files on the box", async () => {
    const box = await makeBox();
    const identity = target();
    const { sessionId, attemptId, executionGeneration } = identity;
    const root = runCredentialRoot(sessionId);
    const scope = { accountId: identity.accountId, workspaceId: identity.workspaceId, sessionId };
    const file = (path: string, content: string) => ({
      path,
      content,
      mode: "0400" as const,
      renewable: true,
    });
    await materializeRunCredentials(
      box as never,
      normalizeRunCredentialsResolution(
        {
          status: "ok",
          ...scope,
          environment: {},
          files: [
            file("azure/a-1/federated-token.jwt", "azure-token"),
            file("gcp/g-1/subject-token.jwt", "gcp-token"),
            // GCP's token has four minutes left.
            file("gcp/g-1/expires-at", String(Math.floor((Date.now() + 4 * 60_000) / 1_000))),
          ],
          fileEnvironment: {},
          expiresAt: new Date(Date.now() + HOUR).toISOString(),
        },
        scope,
      ),
      { sessionId, attemptId, executionGeneration, pruneOtherAttempts: true },
    );
    try {
      const deps: BackgroundCommandCredentialDeps = {
        db: {} as never,
        settings: {} as Settings,
        hasRunningCommand: async () => true,
        readLease: async () => lease(identity),
        fence: async (_db, _input, write) => ({
          status: "held",
          value: await write(lease(identity)),
        }),
        resumeBox: async () => box as never,
        resolvers: async () => [
          {
            ...cloud("gcp", (request) => ({
              status: "auth_needed",
              ...echo(request),
              authNeeded: [{ reason: "refresh_failed", message: "no answer" }],
              renewAt: new Date(Date.now() + 30_000).toISOString(),
            })),
            binding: () => "g-1",
          },
        ],
        loadSession: async () =>
          ({ id: sessionId, sandboxGroupId: identity.sandboxGroupId }) as never,
        loadTurn: async () => ({ id: identity.turnId, executionGeneration }) as never,
        loadRootSessionId: async () => sessionId,
      };
      const step = await renewBackgroundCommandCredentialsStep(
        deps,
        state(identity, {
          clouds: ["azure", "gcp"],
          usableUntil: new Date(Date.now() - 1_000).toISOString(),
          cloudsUsableUntil: {
            azure: new Date(Date.now() - 1_000).toISOString(),
            gcp: new Date(Date.now() + 3 * 60_000).toISOString(),
          },
          identities: { azure: "a-1", gcp: "g-1" },
        }),
      );
      // Azure reached its cutoff; GCP's files stay until theirs, and the
      // renewal checks again by then.
      expect(step).toMatchObject({ action: "continue", state: { clouds: ["gcp"] } });
      if (step.action === "continue") {
        expect(Date.parse(step.state.renewAt)).toBeLessThanOrEqual(Date.now() + 3 * 60_000);
      }
      const live = await box.exec({
        cmd: `cat ${root}/live/files/gcp/g-1/subject-token.jwt; ls ${root}/live/files`,
      });
      expect(live.stdout).toContain("gcp-token");
      expect(live.stdout).not.toContain("azure");
    } finally {
      await box.exec({ cmd: `rm -rf ${root}` });
    }
  });

  // Ends a turn through the real finalizer on `session`, whose attempt wrote
  // an Azure identity; true when the renewal for background commands started.
  async function finalizeAzureTurn(
    session: LocalBox,
    running: boolean,
    options: { acknowledgeQuiescence?: boolean; start?: () => Promise<"started"> } = {},
  ) {
    const identity = target();
    const { sessionId, attemptId, executionGeneration } = identity;
    const root = runCredentialRoot(sessionId);
    const scope = { accountId: identity.accountId, workspaceId: identity.workspaceId, sessionId };
    const request = { ...scope } as RunCredentialsRequest;
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(azureResolution(request, "turn-token"), scope),
      { sessionId, attemptId, executionGeneration },
    );
    const lookup = spyOn(
      backgroundCommands,
      "sessionHasRunningBackgroundCommandOnBox",
    ).mockImplementation(async () => running);
    const started: unknown[] = [];
    try {
      const settings = { workspaceCaptureEnabled: false } as Settings;
      const context = createTurnContext({ settings, cancellationRequestedAt: null });
      context.control.activityStatus = "idle";
      context.control.acknowledgeQuiescence = options.acknowledgeQuiescence ?? false;
      context.attempt.turnId = identity.turnId;
      context.attempt.executionGeneration = executionGeneration;
      context.sandboxState.sandboxGroupId = identity.sandboxGroupId;
      context.sandboxState.resolvedSandbox = {
        established: {
          session,
          instanceId: identity.providerInstanceId,
          backendId: "local",
        },
        leaseEpoch: identity.leaseEpoch,
        release: async () => undefined,
      } as never;
      context.renewals.runCredentialSession = session as never;
      context.renewals.backgroundCloudIdentities = () =>
        backgroundCloudIdentityMaterial([
          {
            cloud: "azure",
            material: normalizeRunCredentialsResolution(
              azureResolution(request, "handoff-token"),
              scope,
            ),
            renewAt: null,
          },
        ]);
      await finalizeTurnAttempt({
        ...context,
        db: {},
        input: { ...scope, attemptId },
        settings,
        activityStarted: performance.now(),
        activitySpan: { end() {} },
        sandboxResumeController: new AbortController(),
        activityContext: { heartbeat() {} },
        observability: {
          incrementCounter() {},
          incrementGauge() {},
          setGauge() {},
          observeHistogram() {},
          error() {},
          warn() {},
          info() {},
          recordWorkerActivity() {},
        },
        leases: {
          codex: { held: false, stopHeartbeat() {} },
          xai: { held: false, stopHeartbeat() {} },
        },
        machineOpObserver: { drainEvents: () => [] },
        stopLeaseHeartbeat() {},
        turnCompletionMemoryCollector: { schedule() {} },
        noteCancellationRequested() {},
        runWorkspaceMutationForSandbox: async (
          _sandbox: unknown,
          _operation: string,
          mutation: () => Promise<unknown>,
        ) => await mutation(),
        requireResolvedSandboxForMutation: () => context.sandboxState.resolvedSandbox,
        startBackgroundCommandCredentialRenewal: async () => {
          const outcome = options.start ? await options.start() : "started";
          started.push(true);
          return outcome;
        },
      } as unknown as TurnFinalizationDeps);
    } finally {
      lookup.mockRestore();
    }
    const cleared = await session.exec({
      cmd: `test -e ${root}/live; echo $?; test -e ${root}/current; echo $?; ls -A ${root}/versions | wc -l`,
    });
    await session.exec({ cmd: `rm -rf ${root}` });
    return { started: started.length > 0, cleared: cleared.stdout.trim().split("\n") };
  }

  test("without a running background command the turn removes its credentials, as before", async () => {
    expect(await finalizeAzureTurn(await makeBox(), false)).toEqual({
      started: false,
      cleared: ["1", "1", "0"],
    });
  });

  // Review (PR #8574 round 12, r4914518914): the wait for a refused renewal
  // start held a Pause/Steer quiescence receipt, so the replacement turn
  // could not be admitted until routing opened.
  test("a pause during a refused renewal start gets its receipt first; the renewal starts once routing opens", async () => {
    const events: string[] = [];
    const receipt = spyOn(quiescence, "persistOrSignalSessionAttemptQuiescence").mockImplementation(
      async () => {
        events.push("receipt");
        return "receipt";
      },
    );
    let starts = 0;
    try {
      const result = await finalizeAzureTurn(await makeBox(), true, {
        acknowledgeQuiescence: true,
        start: async () => {
          starts += 1;
          if (starts <= 2) {
            events.push("refused");
            throw new OrchestratorWorkspaceStartsNotReadyError("start", "workspace-1");
          }
          events.push("started");
          return "started";
        },
      });
      // The receipt right after the first refusal; the start succeeds later.
      expect(events).toEqual(["refused", "receipt", "refused", "started"]);
      expect(result.started).toBe(true);
      // The files stayed on the box for the background command.
      expect(result.cleared[2]).not.toBe("0");
    } finally {
      receipt.mockRestore();
    }
  });

  test("on a box without `timeout` the turn removes its credentials instead of handing them over", async () => {
    const box = await makeBox();
    // The box's commands, minus `timeout`.
    const bin = `/tmp/opengeni-no-timeout-${crypto.randomUUID()}`;
    const linked = await box.exec({
      cmd: [
        `mkdir -p ${bin}`,
        "for f in /usr/local/sbin/* /usr/local/bin/* /usr/sbin/* /usr/bin/* /sbin/* /bin/*; do",
        '  n="${f##*/}"',
        `  [ "$n" = timeout ] || [ -e "${bin}/$n" ] || ln -s "$f" "${bin}/$n"`,
        "done",
        `test ! -e ${bin}/timeout && test -e ${bin}/rm`,
      ].join("\n"),
    });
    expect(linked.exitCode ?? 0).toBe(0);
    const withoutTimeout: LocalBox = {
      exec: async (args) => await box.exec({ ...args, cmd: `PATH=${bin}\n${args.cmd}` }),
      close: async () => undefined,
    };
    try {
      expect(await finalizeAzureTurn(withoutTimeout, true)).toEqual({
        started: false,
        cleared: ["1", "1", "0"],
      });
    } finally {
      await box.exec({ cmd: `rm -rf ${bin}` });
    }
  });
});
