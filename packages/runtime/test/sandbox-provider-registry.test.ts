import { describe, expect, test } from "bun:test";
import { access } from "node:fs/promises";
import {
  BROWSER_CONTROL_PORT,
  CAPABILITY_DESCRIPTORS,
  DESKTOP_STREAM_PORT,
  SandboxBackend,
  type SandboxBackend as SandboxBackendType,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import {
  PROVIDER_REGISTRY,
  SandboxConfigError,
  SandboxExactResumeInstanceUnavailableError,
  assertDescriptorRegistryInvariants,
  assertProviderRegistryInvariants,
  createSandboxClient,
  negotiateCapabilities,
  prepareProviderForTeardownAfterCapture,
  providerSupportsImmutableImageBuild,
  providerWorkspaceCapturePolicy,
  renewSandboxProviderExpiration,
  sandboxBackendForSdkBackendId,
  sdkBackendIdForSandboxBackend,
  selectBackend,
} from "../src/sandbox";
import {
  dockerContinuityResumeStateForImage,
  dockerInspectProvesMissing,
} from "../src/sandbox/providers/docker";
import {
  OPENSANDBOX_DIRECT_RESOURCE_LIMITS,
  OPENSANDBOX_DIRECT_RESOURCE_REQUESTS,
} from "../src/sandbox/providers/opensandbox";
import { BlaxelSandboxSession } from "@openai/agents-extensions/sandbox/blaxel";
import { CloudflareSandboxSession } from "@openai/agents-extensions/sandbox/cloudflare";
import { DaytonaSandboxSession } from "@openai/agents-extensions/sandbox/daytona";
import { E2BSandboxSession } from "@openai/agents-extensions/sandbox/e2b";
import { ModalSandboxSession } from "@openai/agents-extensions/sandbox/modal";
import { RunloopSandboxSession } from "@openai/agents-extensions/sandbox/runloop";
import { VercelSandboxSession } from "@openai/agents-extensions/sandbox/vercel";
import { DockerSandboxSession, UnixLocalSandboxSession } from "@openai/agents/sandbox/local";
import { ComputeSandboxSession } from "../src/sandbox/compute/session";
import { BoxdSandboxSession } from "../src/sandbox/providers/boxd-adapter";
import { OpenSandboxSession } from "../src/sandbox/providers/opensandbox-adapter";
import { SelfhostedSession } from "../src/sandbox/selfhosted/session";

// Per-provider credential stubs so build() can run without real creds. Only the
// fields validateCredentials requires per backend are present.
const CREDS: Record<SandboxBackendType, Record<string, unknown>> = {
  docker: {},
  local: {},
  none: {},
  modal: { modalTokenId: "id", modalTokenSecret: "secret" },
  daytona: { daytonaApiKey: "k" },
  runloop: { runloopApiKey: "k" },
  e2b: { e2bApiKey: "k" },
  blaxel: { blaxelApiKey: "k" },
  boxd: { boxdApiKey: "k" },
  cloudflare: { cloudflareWorkerUrl: "https://w.example.com" },
  vercel: { vercelToken: "t", vercelProjectId: "p" },
  // selfhosted needs no per-box creds (the user's own machine over the agent's
  // enrollment) — validateCredentials is a no-op.
  selfhosted: {},
  opensandbox: {
    openSandboxBaseUrl: "https://opensandbox.example.test",
    openSandboxApiKey: "k",
    openSandboxImage:
      "registry.example.com/opengeni@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
  // compute needs the control service, its agent gateway and the relay its agents use.
  compute: {
    computeApiUrl: "https://compute.example.test",
    computeApiKey: "k",
    computeLinkUrl: "wss://opengeni.example.test/v1/compute/agent-link",
    publicBaseUrl: "https://opengeni.example.test",
    selfhostedRelayUrl: "wss://relay.example.test",
    selfhostedRelayTokenSecret: "relay-token-secret",
    selfhostedNatsUrl: "nats://nats.example.test:4222",
  },
};

describe("provider registry — descriptor invariants + backendId assertion", () => {
  test("descriptor table self-test passes", () => {
    expect(() => assertDescriptorRegistryInvariants()).not.toThrow();
  });

  test("every registered provider's SDK client.backendId === descriptor.backendId", () => {
    // The deferred-from-P0.1 assertion: it constructs the real SDK clients.
    expect(() => assertProviderRegistryInvariants()).not.toThrow();
  });

  test("registry covers every backend, each self-consistent", () => {
    expect(Object.keys(PROVIDER_REGISTRY).sort()).toEqual([...SandboxBackend.options].sort());
    for (const backend of SandboxBackend.options) {
      const reg = PROVIDER_REGISTRY[backend];
      expect(reg.backend).toBe(backend);
      expect(reg.descriptor.backend).toBe(backend);
      // backendId == enum key for all but local (SDK reports "unix_local").
      expect(reg.descriptor.backendId).toBe(backend === "local" ? "unix_local" : backend);
    }
  });

  test("immutable provider image builds are explicit and unsupported by default", () => {
    // Modal builds snapshot images; compute captures team templates.
    const builders = new Set(["modal", "compute"]);
    for (const backend of SandboxBackend.options) {
      expect(providerSupportsImmutableImageBuild(backend)).toBe(builders.has(backend));
    }
  });

  test("renewal metrics classify one exact OpenSandbox throttle without changing failure semantics", async () => {
    const original = PROVIDER_REGISTRY.opensandbox.renewExpiration;
    const renewals: Array<{ backend: string; outcome: "completed" | "failed" }> = [];
    const throttles: Array<{ backend: string; operation: "create" | "renew" }> = [];
    try {
      PROVIDER_REGISTRY.opensandbox.renewExpiration = async () => {
        throw { statusCode: 429 };
      };
      await expect(
        renewSandboxProviderExpiration({
          backend: "opensandbox",
          settings: testSettings(CREDS.opensandbox),
          instanceId: "sandbox-1",
          metrics: {
            onSandboxTtlRenewal: (input) => renewals.push(input),
            onSandboxProviderApiThrottle: (input) => throttles.push(input),
          },
        }),
      ).rejects.toMatchObject({ statusCode: 429 });
    } finally {
      PROVIDER_REGISTRY.opensandbox.renewExpiration = original;
    }

    expect(renewals).toEqual([{ backend: "opensandbox", outcome: "failed" }]);
    expect(throttles).toEqual([{ backend: "opensandbox", operation: "renew" }]);
  });

  test("product and SDK backend identities round-trip through one canonical mapping", () => {
    for (const backend of SandboxBackend.options) {
      const sdkBackendId = sdkBackendIdForSandboxBackend(backend);
      expect(sdkBackendId).toBe(CAPABILITY_DESCRIPTORS[backend].backendId);
      expect(sandboxBackendForSdkBackendId(sdkBackendId)).toBe(backend);
      expect(sandboxBackendForSdkBackendId(backend)).toBe(backend);
    }
    expect(sdkBackendIdForSandboxBackend("local")).toBe("unix_local");
    expect(sandboxBackendForSdkBackendId("unix_local")).toBe("local");
    expect(sandboxBackendForSdkBackendId("unknown-provider")).toBeNull();
    expect(sandboxBackendForSdkBackendId("toString")).toBeNull();
  });

  test("every provider declares exact crash-safe workspace capture semantics", () => {
    expect(
      providerWorkspaceCapturePolicy("modal", {
        sessionState: { providerState: { workspacePersistence: "snapshot_filesystem" } },
      }),
    ).toEqual({ takeover: "same_request", strategy: "configured", liveInstance: "preserved" });
    expect(
      providerWorkspaceCapturePolicy("modal", {
        state: { workspacePersistence: "snapshot_directory" },
      }),
    ).toEqual({ takeover: "same_request", strategy: "configured", liveInstance: "preserved" });
    expect(providerWorkspaceCapturePolicy("runloop", {})).toEqual({
      takeover: "parallel_read",
      strategy: "portable_tar",
      liveInstance: "preserved",
    });
    for (const backend of ["e2b", "vercel"] as const) {
      expect(
        providerWorkspaceCapturePolicy(backend, {
          sessionState: { providerState: { workspacePersistence: "snapshot" } },
        }),
      ).toEqual({
        takeover: "parallel_read",
        strategy: "portable_tar",
        liveInstance: "preserved",
      });
    }
    for (const backend of [
      "docker",
      "local",
      "modal",
      "daytona",
      "e2b",
      "blaxel",
      "cloudflare",
      "vercel",
    ] as const) {
      expect(providerWorkspaceCapturePolicy(backend, {})).toEqual({
        takeover: "parallel_read",
        strategy: "configured",
        liveInstance: "preserved",
      });
    }
    expect(providerWorkspaceCapturePolicy("none", {})).toBeNull();
    expect(providerWorkspaceCapturePolicy("selfhosted", {})).toBeNull();
    for (const backend of ["opensandbox", "boxd"] as const) {
      expect(providerWorkspaceCapturePolicy(backend, {})).toEqual({
        takeover: "parallel_read",
        strategy: "portable_tar",
        liveInstance: "preserved",
      });
    }
    expect(providerWorkspaceCapturePolicy("unknown", {})).toBeNull();
  });

  test("Vercel teardown suppresses only its redundant post-publication snapshot", () => {
    const snapshotSession = { state: { workspacePersistence: "snapshot", sandboxId: "box" } };
    prepareProviderForTeardownAfterCapture("vercel", snapshotSession);
    expect(snapshotSession.state).toEqual({ workspacePersistence: "tar", sandboxId: "box" });

    const tarSession = { state: { workspacePersistence: "tar", sandboxId: "box" } };
    prepareProviderForTeardownAfterCapture("vercel", tarSession);
    expect(tarSession.state).toEqual({ workspacePersistence: "tar", sandboxId: "box" });
  });

  test("each provider's declared write_stdin support is what its live session answers", () => {
    // A lazy turn binds its tools with the declared value; a turn whose box was
    // resolved first binds with the live session's answer. They must agree or
    // the tool list differs between turns. Conditional SDK answers are read
    // with a configured session's fields.
    const live = (
      session: { prototype: { supportsPty(): boolean } },
      fields: Record<string, unknown> = {},
    ) => session.prototype.supportsPty.call(fields);
    const answers: Record<SandboxBackendType, boolean> = {
      docker: live(DockerSandboxSession),
      local: live(UnixLocalSandboxSession),
      modal: live(ModalSandboxSession),
      cloudflare: live(CloudflareSandboxSession),
      runloop: live(RunloopSandboxSession),
      vercel: live(VercelSandboxSession),
      e2b: live(E2BSandboxSession, { sandbox: { pty: { create: () => undefined } } }),
      blaxel: live(BlaxelSandboxSession, { state: { sandboxUrl: "https://box" }, apiKey: "key" }),
      daytona: live(DaytonaSandboxSession, {
        sandbox: { process: { createPty: () => undefined } },
      }),
      opensandbox: live(OpenSandboxSession),
      boxd: live(BoxdSandboxSession),
      selfhosted: live(SelfhostedSession),
      compute: live(ComputeSandboxSession),
      none: false,
    };
    for (const backend of SandboxBackend.options) {
      expect({ backend, supportsPty: PROVIDER_REGISTRY[backend].sessionSupportsPty }).toEqual({
        backend,
        supportsPty: answers[backend],
      });
    }
    // The person's terminal is a separate capability: these backends give the
    // person a PTY but run agent commands without stdin.
    for (const backend of ["compute", "selfhosted", "opensandbox"] as const) {
      expect(CAPABILITY_DESCRIPTORS[backend].capabilities.Terminal.pty).toBe(true);
      expect(PROVIDER_REGISTRY[backend].sessionSupportsPty).toBe(false);
    }
  });
});

describe("Docker continuity image selection", () => {
  test("a cold replacement uses the configured image without mutating persisted state", () => {
    const persisted = { containerId: "old-box", image: "sandbox:old", workspaceRootOwned: true };
    const resumed = dockerContinuityResumeStateForImage(persisted, " sandbox:new ");
    expect(resumed).toEqual({
      containerId: "old-box",
      image: "sandbox:new",
      workspaceRootOwned: true,
    });
    expect(persisted.image).toBe("sandbox:old");
  });

  test("an unset configured image preserves the provider state", () => {
    const persisted = { image: "sandbox:old" };
    expect(dockerContinuityResumeStateForImage(persisted, undefined)).toBe(persisted);
    expect(dockerContinuityResumeStateForImage(persisted, "   ")).toBe(persisted);
  });
});

describe("createSandboxClient — per-backend matrix construction", () => {
  for (const backend of SandboxBackend.options) {
    test(`constructs ${backend}`, () => {
      const settings = testSettings({ sandboxBackend: backend, ...CREDS[backend] });
      const client = createSandboxClient(settings);
      if (backend === "none") {
        expect(client).toBeUndefined();
        return;
      }
      expect(client).toBeDefined();
      // The SDK client reports the descriptor's backendId (== the enum key for
      // every backend except local, whose SDK client.backendId is "unix_local").
      expect((client as { backendId?: unknown }).backendId).toBe(
        CAPABILITY_DESCRIPTORS[backend].backendId,
      );
      expect(typeof (client as { resumeExact?: unknown }).resumeExact).toBe("function");
    });
  }

  test("modal builds with real-ish stub creds and threads tokens", () => {
    const settings = testSettings({
      sandboxBackend: "modal",
      modalTokenId: "tok-id",
      modalTokenSecret: "tok-secret",
      modalAppName: "my-app",
      modalSandboxCpu: 1,
      modalSandboxMemoryMiB: 2048,
    });
    const client = createSandboxClient(settings) as {
      backendId: string;
      options?: Record<string, unknown>;
    };
    expect(client.backendId).toBe("modal");
    expect(client.options?.appName).toBe("my-app");
    expect(client.options?.tokenId).toBe("tok-id");
    expect(client.options?.tokenSecret).toBe("tok-secret");
    expect(client.options?.cpu).toBe(1);
    expect(client.options?.memoryMiB).toBe(2048);
    // modalTimeoutSeconds default (3600s) → ms.
    expect(client.options?.timeoutMs).toBe(3_600_000);
    // Bounded create waits come from OPENGENI_SANDBOX_WARMING_TIMEOUT_MS.
    expect(client.options?.sandboxCreateTimeoutS).toBe(600);
    // The Agents extension otherwise stamps a hardcoded sleep command; let
    // Modal's own timeout own lifetime instead.
    expect(client.options?.useSleepCmd).toBe(true);
    // sandbox-file-persistence: idleTimeoutMs is ALWAYS pinned; with no explicit
    // OPENGENI_MODAL_IDLE_TIMEOUT_SECONDS it DEFAULTS to the hard lifetime so
    // Modal's short server-default idle-reap can never kill an idle box before the
    // Opengeni reaper snapshots /workspace.
    expect(client.options?.idleTimeoutMs).toBe(3_600_000);
    // No region is pinned unless configured: Modal keeps its own placement.
    expect(client.options?.regions).toBeUndefined();
  });

  test("every modal box carries CPU and memory ceilings by its organization's resource class", () => {
    const base = {
      sandboxBackend: "modal" as const,
      modalTokenId: "tok-id",
      modalTokenSecret: "tok-secret",
    };
    const standard = createSandboxClient(testSettings(base)) as {
      options?: Record<string, unknown>;
    };
    expect(standard.options).toMatchObject({
      cpu: 0.125,
      cpuLimit: 16,
      memoryMiB: 128,
      memoryLimitMiB: 32_768,
    });
    expect(standard.options?.outboundCidrAllowlist).toBeUndefined();
    const unpaid = createSandboxClient(
      testSettings({
        ...base,
        sandboxResourceClass: "unpaid",
        modalUnpaidOutboundDomainAllowlist: "github.com",
      }),
    ) as { options?: Record<string, unknown> };
    expect(unpaid.options).toMatchObject({
      cpuLimit: 2,
      memoryLimitMiB: 4096,
      outboundCidrAllowlist: [],
      outboundDomainAllowlist: ["github.com"],
    });
    // A missing ceiling never builds a client that could create a box.
    expect(() => createSandboxClient(testSettings({ ...base, modalSandboxCpuLimit: 0 }))).toThrow(
      "ceilings must be set",
    );
  });

  test("modal threads configured region placement into physical create options", () => {
    const client = createSandboxClient(
      testSettings({
        sandboxBackend: "modal",
        modalTokenId: "tok-id",
        modalTokenSecret: "tok-secret",
        modalRegions: ["eu"],
      }),
    ) as { options?: Record<string, unknown> };
    expect(client.options?.regions).toEqual(["eu"]);
  });

  test("docker threads an explicit shared workspace base directory", () => {
    const client = createSandboxClient(
      testSettings({
        sandboxBackend: "docker",
        dockerWorkspaceBaseDir: "/var/lib/opengeni/docker-workspaces",
      }),
    ) as { options?: Record<string, unknown> };
    expect(client.options?.workspaceBaseDir).toBe("/var/lib/opengeni/docker-workspaces");
    expect(client.options?.snapshot).toMatchObject({ type: "noop" });
  });

  test("local disables SDK-local snapshots in favor of the durable archive ledger", () => {
    const client = createSandboxClient(testSettings({ sandboxBackend: "local" })) as {
      options?: Record<string, unknown>;
    };
    expect(client.options?.snapshot).toMatchObject({ type: "noop" });
  });

  test("docker network decoration preserves the non-replacing exact-resume path", () => {
    const client = createSandboxClient(
      testSettings({
        sandboxBackend: "docker",
        dockerNetwork: "opengeni-test-network",
      }),
    ) as { resumeExact?: unknown };

    expect(typeof client.resumeExact).toBe("function");
  });

  test("docker exact resume recognizes only exact missing-container diagnostics", () => {
    const containerId = "fba61104cc50168d";

    expect(
      dockerInspectProvesMissing(
        { stderr: `Error response from daemon: No such container: ${containerId}\n` },
        containerId,
      ),
    ).toBe(true);
    expect(
      dockerInspectProvesMissing(
        { stderr: `Error: No such container: ${containerId}` },
        containerId,
      ),
    ).toBe(true);
    expect(
      dockerInspectProvesMissing(
        { stderr: `Error response from daemon: No such container: another-container` },
        containerId,
      ),
    ).toBe(false);
    expect(
      dockerInspectProvesMissing(
        { stderr: `permission denied while inspecting ${containerId}` },
        containerId,
      ),
    ).toBe(false);
  });

  test("local exact resume never restores or creates a replacement workspace", async () => {
    const client = createSandboxClient(testSettings({ sandboxBackend: "local" })) as {
      create: () => Promise<{
        state: { workspaceRootPath: string };
        exec: (input: { cmd: string }) => Promise<{ exitCode: number; stdout: string }>;
        delete: () => Promise<void>;
      }>;
      serializeSessionState: (state: unknown) => Promise<Record<string, unknown>>;
      deserializeSessionState: (state: Record<string, unknown>) => Promise<unknown>;
      resumeExact: (state: unknown) => Promise<{ state: unknown }>;
    };
    const created = await client.create();
    const state = created.state;
    try {
      expect(
        await created.exec({ cmd: "printf 'local-exact-proof' > /workspace/exact.txt" }),
      ).toMatchObject({ exitCode: 0 });
      const serialized = await client.serializeSessionState(state);
      expect(serialized).toMatchObject({
        workspaceRootPath: state.workspaceRootPath,
        snapshotSpec: { type: "noop" },
        snapshot: null,
      });
      const deserialized = await client.deserializeSessionState(serialized);
      const resumed = (await client.resumeExact(deserialized)) as {
        state: unknown;
        exec: (input: { cmd: string }) => Promise<{ exitCode: number; stdout: string }>;
      };
      expect(resumed.state).toBe(deserialized);
      expect(await resumed.exec({ cmd: "cat /workspace/exact.txt" })).toMatchObject({
        exitCode: 0,
        stdout: "local-exact-proof",
      });

      await created.delete();
      await expect(client.resumeExact(deserialized)).rejects.toBeInstanceOf(
        SandboxExactResumeInstanceUnavailableError,
      );
      await expect(access(state.workspaceRootPath)).rejects.toBeDefined();
    } finally {
      // The owned session's delete is idempotent for an already-removed path and
      // keeps failures from leaking a temporary local workspace.
      await created.delete().catch(() => undefined);
    }
  });

  test("docker rejects a relative workspace base directory", () => {
    expect(() =>
      createSandboxClient(
        testSettings({
          sandboxBackend: "docker",
          dockerWorkspaceBaseDir: "relative/workspaces",
        }),
      ),
    ).toThrow(SandboxConfigError);
  });

  test("modal hard lifetime and create timeout derive from configured settings", () => {
    const settings = testSettings({
      sandboxBackend: "modal",
      modalTokenId: "tok-id",
      modalTokenSecret: "tok-secret",
      modalAppName: "my-app",
      modalTimeoutSeconds: 7200,
      sandboxWarmingTimeoutMs: 123_000,
    });
    const client = createSandboxClient(settings) as { options?: Record<string, unknown> };
    expect(client.options?.timeoutMs).toBe(7_200_000);
    expect(client.options?.idleTimeoutMs).toBe(7_200_000);
    expect(client.options?.sandboxCreateTimeoutS).toBe(123);
    expect(client.options?.useSleepCmd).toBe(true);
  });

  test("modal idleTimeoutMs honours an explicit override (still pinned, not the SDK default)", () => {
    const settings = testSettings({
      sandboxBackend: "modal",
      modalTokenId: "tok-id",
      modalTokenSecret: "tok-secret",
      modalAppName: "my-app",
      modalIdleTimeoutSeconds: 1200,
    });
    const client = createSandboxClient(settings) as { options?: Record<string, unknown> };
    expect(client.options?.idleTimeoutMs).toBe(1_200_000);
  });

  test("modal both-or-neither token validation fails fast (typed error)", () => {
    const settings = testSettings({ sandboxBackend: "modal", modalTokenId: "only-id" });
    expect(() => createSandboxClient(settings)).toThrow(SandboxConfigError);
  });

  test("each credentialed backend fails fast without its required creds", () => {
    for (const backend of [
      "daytona",
      "runloop",
      "e2b",
      "blaxel",
      "cloudflare",
      "vercel",
      "compute",
      "boxd",
    ] as const) {
      const settings = testSettings({ sandboxBackend: backend });
      expect(() => createSandboxClient(settings)).toThrow(SandboxConfigError);
    }
  });

  test("provider option units differ — not a Modal mirror", () => {
    // runloop keep-alive lives under timeouts.keepAliveTimeoutMs (ms), NOT a
    // top-level idleTimeoutMs like modal.
    const runloop = createSandboxClient(
      testSettings({
        sandboxBackend: "runloop",
        runloopApiKey: "k",
        runloopKeepAliveSeconds: 60,
        sandboxSnapshotTimeoutMs: 12_345,
      }),
    ) as {
      options?: { timeouts?: { keepAliveTimeoutMs?: number; snapshotTimeoutMs?: number } };
    };
    expect(runloop.options?.timeouts?.keepAliveTimeoutMs).toBe(60_000);
    expect(runloop.options?.timeouts?.snapshotTimeoutMs).toBe(12_345);

    // Blaxel's workspace archive is a remote tar operation with its own exact
    // millisecond timeout; it must not outlive the capture claim by default.
    const blaxel = createSandboxClient(
      testSettings({
        sandboxBackend: "blaxel",
        blaxelApiKey: "k",
        sandboxSnapshotTimeoutMs: 23_456,
      }),
    ) as { options?: { timeouts?: { workspaceTarTimeoutMs?: number } } };
    expect(blaxel.options?.timeouts?.workspaceTarTimeoutMs).toBe(23_456);

    // e2b `timeout` is in SECONDS (SDK ×1000 internally), not ms.
    const e2b = createSandboxClient(
      testSettings({ sandboxBackend: "e2b", e2bApiKey: "k", e2bTimeoutSeconds: 120 }),
    ) as { options?: { timeout?: number } };
    expect(e2b.options?.timeout).toBe(120);

    // The key, domain and addresses reach the adapter explicitly, for every
    // create and resume against E2B's cloud or an E2B-compatible API.
    const e2bCompatible = createSandboxClient(
      testSettings({
        sandboxBackend: "e2b",
        e2bApiKey: "k",
        e2bDomain: "sandboxes.example.com",
        e2bApiUrl: "https://api.sandboxes.example.com",
      }),
    ) as { options?: { connection?: Record<string, unknown> } };
    expect(e2bCompatible.options?.connection).toEqual({
      apiKey: "k",
      domain: "sandboxes.example.com",
      apiUrl: "https://api.sandboxes.example.com",
    });

    const cloudflare = createSandboxClient(
      testSettings({
        sandboxBackend: "cloudflare",
        cloudflareWorkerUrl: "https://worker.example.com",
        sandboxSnapshotTimeoutMs: 34_567,
      }),
    ) as { options?: { timeouts?: { requestTimeoutMs?: number } } };
    expect(cloudflare.options?.timeouts?.requestTimeoutMs).toBe(34_567);
  });
});

describe("createSandboxClient — 6080 desktop-port merge", () => {
  // Pre-declare backends: desktop-capable + NOT on-demand → 6080 must be merged.
  const PREDECLARE = ["modal", "runloop", "e2b"] as const;
  for (const backend of PREDECLARE) {
    test(`merges 6080 for ${backend} when desktop enabled`, () => {
      const client = createSandboxClient(
        testSettings({ sandboxBackend: backend, ...CREDS[backend], sandboxDesktopEnabled: true }),
      ) as { options?: { exposedPorts?: number[] } };
      expect(client.options?.exposedPorts).toContain(DESKTOP_STREAM_PORT);
    });

    test(`does NOT merge 6080 for ${backend} when desktop disabled`, () => {
      const client = createSandboxClient(
        testSettings({ sandboxBackend: backend, ...CREDS[backend], sandboxDesktopEnabled: false }),
      ) as { options?: { exposedPorts?: number[] } };
      expect(client.options?.exposedPorts ?? []).not.toContain(DESKTOP_STREAM_PORT);
    });
  }

  test("blaxel is on-demand → no pre-declared 6080 even with desktop enabled", () => {
    // blaxel options carry no exposedPorts list at all (resolved on demand).
    const client = createSandboxClient(
      testSettings({ sandboxBackend: "blaxel", blaxelApiKey: "k", sandboxDesktopEnabled: true }),
    ) as { options?: { exposedPorts?: number[] } };
    expect(client.options?.exposedPorts).toBeUndefined();
  });

  test("headless backends (cloudflare/vercel) never get 6080 — not desktop-capable", () => {
    for (const backend of ["cloudflare", "vercel"] as const) {
      const client = createSandboxClient(
        testSettings({ sandboxBackend: backend, ...CREDS[backend], sandboxDesktopEnabled: true }),
      ) as { options?: { exposedPorts?: number[] } };
      expect(client.options?.exposedPorts ?? []).not.toContain(DESKTOP_STREAM_PORT);
    }
  });
});

describe("createSandboxClient — browser controller port merge", () => {
  for (const backend of ["modal", "runloop", "e2b"] as const) {
    test(`pre-declares 7682 for ${backend}`, () => {
      const client = createSandboxClient(
        testSettings({ sandboxBackend: backend, ...CREDS[backend] }),
      ) as { options?: { exposedPorts?: number[] } };
      expect(client.options?.exposedPorts).toContain(BROWSER_CONTROL_PORT);
    });
  }

  test("leaves the on-demand Blaxel port list absent", () => {
    const client = createSandboxClient(
      testSettings({ sandboxBackend: "blaxel", blaxelApiKey: "k" }),
    ) as { options?: { exposedPorts?: number[] } };
    expect(client.options?.exposedPorts).toBeUndefined();
  });

  test("OpenSandbox stays on-demand and does not pre-declare 6080 or 7682", () => {
    const client = createSandboxClient(
      testSettings({
        sandboxBackend: "opensandbox",
        ...CREDS.opensandbox,
        sandboxDesktopEnabled: true,
      }),
    ) as {
      options?: {
        exposedPorts?: number[];
        resourceLimits?: Record<string, string>;
        resourceRequests?: Record<string, string>;
      };
    };
    expect(client.options?.exposedPorts ?? []).not.toContain(DESKTOP_STREAM_PORT);
    expect(client.options?.exposedPorts ?? []).not.toContain(BROWSER_CONTROL_PORT);
    expect(client.options?.resourceLimits).toEqual(OPENSANDBOX_DIRECT_RESOURCE_LIMITS);
    expect(client.options?.resourceRequests).toEqual(OPENSANDBOX_DIRECT_RESOURCE_REQUESTS);
  });
});

describe("negotiateCapabilities — coherent doc, degrades as a value", () => {
  const base = {
    sessionId: "00000000-0000-0000-0000-000000000001",
    os: "linux" as const,
    liveness: "warm" as const,
    leaseEpoch: 3,
    desktopEnabled: true,
    now: new Date("2026-06-20T00:00:00.000Z"),
  };

  test("every (backend) yields a fully-populated SessionCapabilities (no absent cells)", () => {
    for (const backend of SandboxBackend.options) {
      const caps = negotiateCapabilities({ ...base, backend });
      // Each capability block exists and carries availability + reason fields.
      expect(caps.FileSystem).toBeDefined();
      expect(caps.Terminal).toBeDefined();
      expect(caps.Git).toBeDefined();
      expect(caps.DesktopStream).toBeDefined();
      expect(caps.Recording).toBeDefined();
      expect(caps.ComputerUse).toEqual({
        available: false,
        readOnly: true,
        reason: "disabled_by_policy",
      });
      // reason is null-or-string, never undefined/absent.
      expect(caps.FileSystem.reason === null || typeof caps.FileSystem.reason === "string").toBe(
        true,
      );
      expect(
        caps.DesktopStream.reason === null || typeof caps.DesktopStream.reason === "string",
      ).toBe(true);
      expect(caps.leaseEpoch).toBe(3);
    }
  });

  test("modal warm+desktop: desktop available with vnc-ws + ack required", () => {
    const caps = negotiateCapabilities({ ...base, backend: "modal" });
    expect(caps.DesktopStream.transport).toBe("vnc-ws");
    expect(caps.DesktopStream.client).toBe("novnc");
    expect(caps.DesktopStream.reason).toBeNull();
    expect(caps.DesktopStream.unredacted).toBe(true);
    expect(caps.DesktopStream.requiresAcknowledgment).toBe(true);
    expect(caps.Recording.available).toBe(true);
    expect(caps.Recording.modes).toEqual(["manual", "on-verify"]);
    expect(caps.Terminal.transport).toBe("pty-ws"); // modal has real pty
  });

  test("opensandbox warm+desktop: ttyd pty-ws + vnc-ws, tar-only persistence", () => {
    const caps = negotiateCapabilities({ ...base, backend: "opensandbox" });
    expect(caps.DesktopStream.transport).toBe("vnc-ws");
    expect(caps.DesktopStream.client).toBe("novnc");
    expect(caps.DesktopStream.reason).toBeNull();
    expect(caps.Recording.available).toBe(true);
    expect(caps.Recording.modes).toEqual(["manual", "on-verify"]);
    expect(caps.Terminal.transport).toBe("pty-ws");
    expect(caps.Git.available).toBe(true);
  });

  test("headless backend → desktop unavailable with tier_headless reason", () => {
    const caps = negotiateCapabilities({ ...base, backend: "vercel" });
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.DesktopStream.reason).toBe("tier_headless");
    expect(caps.Recording.available).toBe(false);
    expect(caps.Recording.reason).toBe("tier_headless");
    // But FS/Terminal/Git stay available on headless.
    expect(caps.FileSystem.available).toBe(true);
    expect(caps.Terminal.transport).toBe("sse-events"); // vercel: no pty
  });

  test("desktop disabled by policy → reason disabled_by_policy on a desktop backend", () => {
    const caps = negotiateCapabilities({ ...base, backend: "modal", desktopEnabled: false });
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.DesktopStream.reason).toBe("disabled_by_policy");
    expect(caps.Recording.reason).toBe("disabled_by_policy");
  });

  test("cold lease → desktop reason lease_cold on a desktop backend", () => {
    const caps = negotiateCapabilities({ ...base, backend: "modal", liveness: "cold" });
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.DesktopStream.reason).toBe("lease_cold");
  });

  test.each(["warming", "draining"] as const)(
    "%s lease without a minted stream remains non-live",
    (liveness) => {
      const caps = negotiateCapabilities({ ...base, backend: "modal", liveness });
      expect(caps.DesktopStream.transport).toBeNull();
      expect(caps.DesktopStream.reason).toBe("lease_cold");
      expect(caps.Terminal.transport).toBe("sse-events");
      expect(caps.Terminal.reason).toBe("lease_cold");
      expect(caps.Terminal.url).toBeNull();
    },
  );

  // ── A successfully-minted relay/Modal stream url is ITSELF proof of liveness ──
  // A selfhosted-active session has NO warm Modal GROUP lease, so ctx.liveness is
  // "cold" — but the stream cells are minted against the selfhosted RELAY (the box
  // actually served the port). A present minted url must therefore be HONOURED;
  // lease_cold only fires when nothing was minted.
  test("cold lease + minted terminalStream (selfhosted relay pty-ws) → honoured, NOT lease_cold", () => {
    const minted = {
      url: "wss://relay.preview.app.opengeni.ai/stream?ws=W&agent=A&port=7681&channel=C",
      token: "ogs_terminaltoken",
      expiresAt: "2026-06-20T01:00:00.000Z",
    };
    const caps = negotiateCapabilities({
      ...base,
      backend: "modal",
      liveness: "cold",
      terminalStream: minted,
    });
    expect(caps.Terminal.transport).toBe("pty-ws");
    expect(caps.Terminal.url).toBe(minted.url);
    expect(caps.Terminal.token).toBe(minted.token);
    expect(caps.Terminal.expiresAt).toBe(minted.expiresAt);
    expect(caps.Terminal.reason).toBeNull();
  });

  test("cold lease + minted+acked desktopStream (selfhosted relay framebuffer) → honoured, NOT lease_cold", () => {
    const minted = {
      url: "wss://relay.preview.app.opengeni.ai/stream?ws=W&agent=A&port=6080&channel=C",
      token: "ogs_desktoptoken",
      expiresAt: "2026-06-20T01:00:00.000Z",
      resolution: [1280, 800] as [number, number],
    };
    const caps = negotiateCapabilities({
      ...base,
      backend: "modal",
      liveness: "cold",
      desktopEnabled: true,
      streamTokenSecretAvailable: true,
      desktopAcknowledged: true,
      desktopStream: minted,
    });
    expect(caps.DesktopStream.transport).not.toBeNull();
    expect(caps.DesktopStream.reason).toBeNull();
    expect(caps.DesktopStream.url).toBe(minted.url);
    expect(caps.DesktopStream.token).toBe(minted.token);
    expect(caps.DesktopStream.resolution).toEqual(minted.resolution);
  });

  test("REGRESSION: cold lease + NO minted stream → still lease_cold (terminal degrades to sse-events)", () => {
    const caps = negotiateCapabilities({ ...base, backend: "modal", liveness: "cold" });
    // Desktop (regression of the unchanged path above).
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.DesktopStream.reason).toBe("lease_cold");
    expect(caps.DesktopStream.url).toBeNull();
    // Terminal also degrades to the read-only firehose when nothing was minted.
    expect(caps.Terminal.transport).toBe("sse-events");
    expect(caps.Terminal.reason).toBe("lease_cold");
    expect(caps.Terminal.url).toBeNull();
  });

  test("missing stream-token authority disables every credentialed live plane", () => {
    const caps = negotiateCapabilities({
      ...base,
      backend: "modal",
      liveness: "warm",
      streamTokenSecretAvailable: false,
    });
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.DesktopStream.reason).toBe("disabled_by_policy");
    expect(caps.DesktopStream.url).toBeNull();
    expect(caps.DesktopStream.token).toBeNull();
    expect(caps.Terminal.transport).toBe("sse-events");
    expect(caps.Terminal.reason).toBe("disabled_by_policy");
    expect(caps.Terminal.url).toBeNull();
    expect(caps.Terminal.token).toBeNull();
  });

  // The ack gate is NOT weakened by honouring a cold-but-minted desktop: a minted
  // url with NO acknowledgment is still withheld (the un-redacted-pixel consent
  // gate). The cell stays available (liveness honoured) but the live url is dropped.
  test("cold lease + minted desktopStream but NOT acknowledged → ack gate still drops the url", () => {
    const minted = {
      url: "wss://relay.preview.app.opengeni.ai/stream?ws=W&agent=A&port=6080&channel=C",
      token: "ogs_desktoptoken",
      expiresAt: "2026-06-20T01:00:00.000Z",
      resolution: [1280, 800] as [number, number],
    };
    const caps = negotiateCapabilities({
      ...base,
      backend: "modal",
      liveness: "cold",
      desktopEnabled: true,
      streamTokenSecretAvailable: true,
      desktopAcknowledged: false,
      desktopStream: minted,
    });
    expect(caps.DesktopStream.transport).not.toBeNull();
    expect(caps.DesktopStream.reason).toBeNull();
    expect(caps.DesktopStream.url).toBeNull();
    expect(caps.DesktopStream.acknowledged).toBe(false);
  });

  test("unsupported OS knocks out every capability with os_unsupported", () => {
    const caps = negotiateCapabilities({ ...base, backend: "modal", os: "windows" });
    expect(caps.FileSystem.available).toBe(false);
    expect(caps.FileSystem.reason).toBe("os_unsupported");
    expect(caps.Terminal.reason).toBe("os_unsupported");
    expect(caps.Git.reason).toBe("os_unsupported");
    expect(caps.DesktopStream.reason).toBe("os_unsupported");
    expect(caps.Recording.reason).toBe("os_unsupported");
  });

  test("none backend → all capabilities unavailable, document still complete", () => {
    const caps = negotiateCapabilities({ ...base, backend: "none" });
    expect(caps.FileSystem.available).toBe(false);
    expect(caps.Terminal.transport).toBeNull();
    expect(caps.Git.available).toBe(false);
    expect(caps.DesktopStream.transport).toBeNull();
    expect(caps.Recording.available).toBe(false);
  });

  test("FileSystem.root matches the descriptor workspaceRoot", () => {
    expect(negotiateCapabilities({ ...base, backend: "e2b" }).FileSystem.root).toBe("/home/user");
    expect(negotiateCapabilities({ ...base, backend: "vercel" }).FileSystem.root).toBe(
      "/vercel/sandbox",
    );
  });

  test("selectBackend returns the descriptor for the backend", () => {
    expect(selectBackend("modal")).toBe(CAPABILITY_DESCRIPTORS.modal);
  });
});
