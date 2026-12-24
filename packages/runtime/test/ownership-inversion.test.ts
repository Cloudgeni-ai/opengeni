// P1.2 ownership inversion — the keystone regression, run creds-free against the
// in-tree unix_local backend (no provider creds, no OpenAI key — a ScriptedModel
// drives the agent). This exercises the REAL production runAgentStream owned
// branch (not a hand-rolled run() like spikes/sdk-keystone), proving:
//
//   (KEYSTONE) an injected NON-OWNED session SURVIVES a normal runAgentStream
//              finish un-reaped (session.closed === false, workspace intact);
//   (CONTROL)  an OWNED (sessionState-resumed) session IS reaped on the same
//              normal finish — so the "survived" result is a real distinction.
//
// Plus unit coverage for the two new leaf primitives:
//   - establishSandboxSessionFromEnvelope (cold create + warm resume-by-id)
//   - isProviderSandboxNotFoundError (the per-backend NotFound discriminator)
//   - createSandboxClientForBackend (explicit-backend builder)
//
// No DB, no Docker, no network. The lease-driven slice (acquire -> resume ->
// release) is the DB-backed apps/worker/test/sandbox-resume.integration.ts.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { collectSandboxEnvironment, type Settings, admitSandboxCreate } from "@opengeni/config";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { Runner } from "./support/agent-loop";
import { SandboxAgent } from "@openai/agents/sandbox";
import { ScriptedModel, functionCall, assistantMessage } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  buildManifest,
  buildOpenGeniAgent,
  runAgentStream,
  createSandboxClientForBackend,
  establishSandboxSessionFromEnvelope,
  isProviderSandboxGoneDuringRoutedOperation,
  isProviderSandboxNotFoundError,
  materializeRunCredentials,
  clearRunCredentials,
  codemodeTokenFileForAttempt,
  SandboxBackendNotServedError,
  SandboxCreateNotAdmittedError,
} from "../src/index";

const TEST_SANDBOX_CREATE_ADMISSION = {
  accountId: "test-account",
  workspaceId: "test-workspace",
  sandboxGroupId: "test-group",
  leaseId: "test-lease",
  leaseEpoch: 1,
  bounded: false,
};

// local backend, web search OFF (the hosted web_search tool would try the
// network), one canonical history store, one model call per turn cap is
// fine — the scripted model finishes in 2 calls (shell -> final message).
function localSettings() {
  return testSettings({ sandboxBackend: "local", webSearchEnabled: false });
}

type LiveLocalSession = {
  closed: boolean;
  state: { workspaceRootPath: string };
  close: () => Promise<void>;
  exec: (args: { cmd: string }) => Promise<{ stdout?: string }>;
  readFile: (args: { path: string }) => Promise<Uint8Array>;
};

const liveSessions: LiveLocalSession[] = [];
const temporaryDirectories: string[] = [];

/**
 * A sandbox environment naming a Codemode bearer file in a fresh temporary
 * directory. The local backend runs commands on this host, so the test never
 * lets the bearer default to a shared host path.
 */
function codemodeTokenEnvironment(settings: Settings): Record<string, string> {
  const directory = mkdtempSync(join(tmpdir(), "opengeni-codemode-token-"));
  temporaryDirectories.push(directory);
  return {
    ...collectSandboxEnvironment(settings),
    OPENGENI_CODEMODE_TOKEN_FILE: join(directory, "codemode-token"),
  };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  // Drop any still-open live session we created (we own them; the SDK never did).
  for (const s of liveSessions.splice(0)) {
    if (!s.closed) {
      await s.close().catch(() => undefined);
    }
  }
});

describe("P1.2 ownership inversion — runAgentStream owned branch (unix_local, creds-free)", () => {
  test("KEYSTONE: an injected NON-OWNED session survives a normal runAgentStream finish un-reaped", async () => {
    const settings = localSettings();
    const client = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (m?: unknown) => Promise<LiveLocalSession>;
    };
    expect(client.backendId).toBe("unix_local");

    // The externally-owned live box (the lease owns it in production; here WE own
    // it). We inject THIS exact handle non-owned — the SDK must never reap it.
    const liveSession = await client.create({});
    liveSessions.push(liveSession);
    const root = liveSession.state.workspaceRootPath;
    expect(liveSession.closed).toBe(false);
    expect(existsSync(root)).toBe(true);

    const model = new ScriptedModel([
      {
        output: [
          functionCall("exec_command", { cmd: "echo KEYSTONE_P12 > /workspace/marker.txt" }),
        ],
      },
      { output: [assistantMessage("done")] },
    ]);
    const agent = buildOpenGeniAgent(settings, [], { model });

    const result = await runAgentStream(agent, "write the marker", settings, {
      ownedSandbox: {
        client,
        session: liveSession,
        // cold session: no prior sessionState. The owned branch threads the live
        // session straight through; the SDK registers it NON-OWNED.
      },
    });
    // Drain the stream so the run reaches its normal finish (end-of-run cleanup
    // is where an OWNED session would be reaped — see the control below).
    for await (const _ of result.toStream()) {
      void _;
    }
    await result.completed;

    // ── KEYSTONE ASSERTIONS ──
    expect(liveSession.closed).toBe(false); // never closed
    expect(existsSync(root)).toBe(true); // close() would rm -rf it
    const marker = await liveSession.readFile({ path: "/workspace/marker.txt" }).then(
      (b) => Buffer.from(b).toString().trim(),
      () => "<missing>",
    );
    expect(marker).toBe("KEYSTONE_P12"); // the tool hit OUR box
  });

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("host run credentials are seeded before the first agent command and remain off-manifest", async () => {
    const settings = localSettings();
    const client = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (m?: unknown) => Promise<LiveLocalSession>;
    };
    const liveSession = await client.create({});
    liveSessions.push(liveSession);
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const model = new ScriptedModel([
      {
        output: [
          functionCall("exec_command", {
            cmd: `printf '%s' "$HOST_CLOUD_TOKEN" > /workspace/credential-proof.txt`,
          }),
        ],
      },
      { output: [assistantMessage("done")] },
    ]);
    const agent = buildOpenGeniAgent(settings, [], { model });

    const result = await runAgentStream(agent, "use the connected account", settings, {
      ownedSandbox: { client, session: liveSession },
      runCredentialSessionId: sessionId,
      onRunCredentialSessionReady: async (session) => {
        await materializeRunCredentials(
          session,
          {
            environment: { HOST_CLOUD_TOKEN: "host-secret-value" },
            files: [],
            fileEnvironment: {},
            expiresAt: null,
            authNeeded: [],
          },
          { sessionId, attemptId, executionGeneration: 1 },
        );
      },
    });
    for await (const _ of result.toStream()) void _;
    await result.completed;

    const proof = await liveSession.readFile({ path: "/workspace/credential-proof.txt" });
    expect(Buffer.from(proof).toString()).toBe("host-secret-value");
    expect(JSON.stringify((liveSession as any).state.manifest)).not.toContain("host-secret-value");
    await clearRunCredentials(liveSession, sessionId);
  });

  test("owned setup registers Codemode renewal only after the initial token file is seeded", async () => {
    const settings = testSettings({
      sandboxBackend: "local",
      webSearchEnabled: false,
      delegationSecret: "codemode-secret",
    });
    const client = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (manifest?: unknown) => Promise<LiveLocalSession>;
    };
    const liveSession = await client.create({});
    liveSessions.push(liveSession);
    const codemodeSessionId = crypto.randomUUID();
    const sandboxEnvironment = codemodeTokenEnvironment(settings);
    const tokenFile = codemodeTokenFileForAttempt(
      sandboxEnvironment.OPENGENI_CODEMODE_TOKEN_FILE!,
      {
        sessionId: codemodeSessionId,
        attemptId: "attempt-fixture",
      },
    );
    const agent = buildOpenGeniAgent(settings, [], {
      model: new ScriptedModel([{ output: [assistantMessage("done")] }]),
      codemodeTokenSeed: "ogd_initial_owned",
      codemodeTokenSessionId: codemodeSessionId,
      codemodeTokenAttemptId: "attempt-fixture",
    });
    let observedToken: string | null = null;

    const result = await runAgentStream(agent, "answer", settings, {
      ownedSandbox: { client, session: liveSession },
      sandboxEnvironment,
      onCodemodeTokenSessionReady: async () => {
        observedToken = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : null;
      },
    });
    for await (const _ of result.toStream()) void _;
    await result.completed;

    expect(observedToken).toBe("ogd_initial_owned");
  });

  // oxfmt-ignore
  test.skipIf(process.platform !== "linux")("legacy SDK-owned creation seeds host run credentials before the first command", async () => {
    const settings = localSettings();
    const rawClient = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (manifest?: unknown) => Promise<LiveLocalSession>;
    };
    let liveSession: LiveLocalSession | null = null;
    let credentialProof: string | null = null;
    let manifestSnapshot = "";
    const retainingClient = {
      backendId: rawClient.backendId,
      create: async (manifest?: unknown) => {
        const created = await rawClient.create(manifest);
        liveSession = created;
        liveSessions.push(created);
        manifestSnapshot = JSON.stringify((created as any).state.manifest);
        return new Proxy(created, {
          get(target, property, receiver) {
            if (property === "exec" || property === "execCommand") {
              const command = Reflect.get(target, property, target) as (
                args: unknown,
              ) => Promise<unknown>;
              return async (args: unknown) => {
                const result = await command.call(target, args);
                credentialProof = await target
                  .readFile({ path: "/workspace/credential-proof.txt" })
                  .then((content) => Buffer.from(content).toString())
                  .catch(() => credentialProof);
                return result;
              };
            }
            const value = Reflect.get(target, property, receiver) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      },
    };
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    let setupCalls = 0;
    const model = new ScriptedModel([
      {
        output: [
          functionCall("exec_command", {
            cmd: `printf '%s' "$HOST_CLOUD_TOKEN" > /workspace/credential-proof.txt`,
          }),
        ],
      },
      { output: [assistantMessage("done")] },
    ]);
    const agent = buildOpenGeniAgent(settings, [], { model });

    const result = await runAgentStream(agent, "use the connected account", settings, {
      sandboxClient: retainingClient as never,
      runCredentialSessionId: sessionId,
      onRunCredentialSessionReady: async (session) => {
        setupCalls += 1;
        await materializeRunCredentials(
          session,
          {
            environment: { HOST_CLOUD_TOKEN: "legacy-host-secret" },
            files: [],
            fileEnvironment: {},
            expiresAt: null,
            authNeeded: [],
          },
          { sessionId, attemptId, executionGeneration: 1 },
        );
      },
    });
    for await (const _ of result.toStream()) void _;
    await result.completed;

    expect(setupCalls).toBe(1);
    expect(liveSession).not.toBeNull();
    expect(credentialProof).toBe("legacy-host-secret");
    expect(manifestSnapshot).not.toContain("legacy-host-secret");
    expect(liveSession!.closed).toBe(true);
  });

  test("legacy SDK-owned creation registers Codemode renewal after seeding", async () => {
    const settings = testSettings({
      sandboxBackend: "local",
      webSearchEnabled: false,
      delegationSecret: "codemode-secret",
    });
    const rawClient = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (manifest?: unknown) => Promise<LiveLocalSession>;
    };
    const codemodeSessionId = crypto.randomUUID();
    const sandboxEnvironment = codemodeTokenEnvironment(settings);
    const tokenFile = codemodeTokenFileForAttempt(
      sandboxEnvironment.OPENGENI_CODEMODE_TOKEN_FILE!,
      {
        sessionId: codemodeSessionId,
        attemptId: "attempt-fixture",
      },
    );
    const agent = buildOpenGeniAgent(settings, [], {
      model: new ScriptedModel([{ output: [assistantMessage("done")] }]),
      codemodeTokenSeed: "ogd_initial_legacy",
      codemodeTokenSessionId: codemodeSessionId,
      codemodeTokenAttemptId: "attempt-fixture",
    });
    let observedToken: string | null = null;

    const result = await runAgentStream(agent, "answer", settings, {
      sandboxClient: rawClient,
      sandboxEnvironment,
      onCodemodeTokenSessionReady: async () => {
        observedToken = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8") : null;
      },
    });
    for await (const _ of result.toStream()) void _;
    await result.completed;

    expect(observedToken).toBe("ogd_initial_legacy");
  });

  test("CONTROL: an OWNED (sessionState-resumed) session IS reaped on a normal finish", async () => {
    // The reap distinction at the SDK level: a session resumed from sessionState
    // (priority-3) is marked OWNED and torn down on a normal finish — unlike the
    // non-owned injected session above. We use a minimal SandboxAgent with NO
    // runAs (so the unix_local manifest carries no users) + the bare agent loop,
    // mirroring spikes/sdk-keystone but inside the runtime package.
    const settings = localSettings();
    const client = createSandboxClientForBackend("local", settings) as unknown as {
      backendId: string;
      create: (m?: unknown) => Promise<LiveLocalSession>;
      serializeSessionState: (state: unknown) => Promise<Record<string, unknown>>;
    };
    const seed = await client.create({});
    const ownedRoot = seed.state.workspaceRootPath;
    await seed.exec({ cmd: "echo OWNED > /workspace/owned.txt" });
    const ownedState = await client.serializeSessionState(
      (seed as unknown as { state: unknown }).state,
    );
    expect(existsSync(ownedRoot)).toBe(true);

    const model = new ScriptedModel([{ output: [assistantMessage("owned done")] }]);
    const agent = new SandboxAgent({
      name: "keystone-control",
      instructions: "control agent",
      model,
    });

    // sandbox: { client, sessionState } -> the SDK resumes a NEW session from the
    // state (reusing the SAME workspace root) and marks it OWNED, so a normal
    // finish reaps it (close() -> rm -rf the workspace root).
    await new Runner().run(agent, "owned turn", {
      sandbox: { client: client as never, sessionState: ownedState as never },
    });

    expect(existsSync(ownedRoot)).toBe(false); // the OWNED resumed session was reaped
  });
});

describe("P1.2 establishSandboxSessionFromEnvelope (unix_local)", () => {
  test("a create without its lease admission is refused before any provider call", async () => {
    const settings = localSettings();
    let clientBuilt = false;
    const refused = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: "sess-unadmitted",
      recovery: "create-or-restore",
      backendOverride: "local",
      clientFactory: () => {
        clientBuilt = true;
        return undefined;
      },
    } as never).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxCreateNotAdmittedError);
    expect(clientBuilt).toBe(false);
  });

  test("a null envelope cold-creates a live session (the cold-session path)", async () => {
    const settings = localSettings();
    const established = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: "sess-cold",
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    });
    expect(established.backendId).toBe("unix_local");
    expect(established.session).toBeDefined();
    // close it (we own it) so the workspace dir is cleaned.
    await (established.session as { close: () => Promise<void> }).close().catch(() => undefined);
  });

  test("backendOverride selects the client backend independent of settings.sandboxBackend", async () => {
    // settings says 'none', but the override selects 'local' (resume-by-id is
    // fenced to the box's ORIGINAL backend, not the process default). A host
    // backend is built only as the configured default, so the override is
    // honoured and refused for 'local' itself, rather than falling back to
    // the 'none' default's missing client.
    const settings = testSettings({ sandboxBackend: "none", webSearchEnabled: false });
    const refused = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: "sess-override",
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
    }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SandboxBackendNotServedError);
    expect((refused as SandboxBackendNotServedError).backend).toBe("local");
  });

  test("the box is created with the SAME manifest environment the agent declares (no provided-session env delta)", async () => {
    // Ownership regression (the turn-killer). The box is injected NON-OWNED and the
    // SDK then applies the AGENT's declared manifest to it as a provided-session
    // delta; applyManifestToProvidedSession throws on ANY environment delta. So
    // the box's manifest environment MUST equal the agent's declared environment.
    // The agent declares buildManifest(...).environment === sandboxEnvironment;
    // here we prove establishSandboxSessionFromEnvelope, given that same env via
    // opts.environment, creates a box whose manifest carries exactly that env.
    const settings = localSettings();
    // The minimal real-world delta the live failure surfaced even with NO
    // workspace env: stable git identity + HOME (plus an arbitrary extra var).
    const sandboxEnvironment: Record<string, string> = {
      GIT_AUTHOR_NAME: "Opengeni Bot",
      GIT_AUTHOR_EMAIL: "bot@opengeni.dev",
      HOME: "/workspace",
      MY_VAR: "value-123",
    };

    // The agent's declared manifest (what the SDK compares the box against).
    const agentManifest = buildManifest(settings, [], sandboxEnvironment);
    const agentEnv = Object.fromEntries(
      Object.entries(agentManifest.environment).map(([k, v]) => [
        k,
        (v as { value?: string }).value,
      ]),
    );

    const established = await establishSandboxSessionFromEnvelope(settings, null, {
      sessionId: "sess-env",
      recovery: "create-or-restore",
      admission: admitSandboxCreate(TEST_SANDBOX_CREATE_ADMISSION),
      backendOverride: "local",
      environment: sandboxEnvironment,
    });
    try {
      const boxManifest = (
        established.session as {
          state: { manifest: { environment: Record<string, { value?: string }> } };
        }
      ).state.manifest;
      const boxEnv = Object.fromEntries(
        Object.entries(boxManifest.environment).map(([k, v]) => [k, v.value]),
      );
      // Every variable the agent declares is present on the box manifest with the
      // identical value -> serializeManifestEnvironment(box) has no delta vs the
      // agent's, so validateNoEnvironmentDelta passes.
      for (const [key, value] of Object.entries(agentEnv)) {
        expect(boxEnv[key]).toBe(value);
      }
      // And the box declares the same manifest root the agent does (the root-delta
      // guard also fires on a mismatch).
      expect((boxManifest as unknown as { root: string }).root).toBe(
        (agentManifest as unknown as { root: string }).root,
      );
    } finally {
      await (established.session as { close: () => Promise<void> }).close().catch(() => undefined);
    }
  });
});

describe("P1.2 isProviderSandboxNotFoundError (per-backend NotFound discriminator)", () => {
  test("404 status -> NotFound (licenses cold-restore)", () => {
    expect(isProviderSandboxNotFoundError("modal", { status: 404 })).toBe(true);
    expect(isProviderSandboxNotFoundError("e2b", { statusCode: 404 })).toBe(true);
  });

  test("generic numeric gRPC status 5 is not provider NotFound evidence", () => {
    expect(isProviderSandboxNotFoundError("modal", { code: 5 })).toBe(false);
    expect(isProviderSandboxNotFoundError("modal", { status: 5 })).toBe(false);
    expect(isProviderSandboxNotFoundError("modal", { statusCode: 5 })).toBe(false);
  });

  test("only typed codes and Modal's exact terminal grammar are NotFound", () => {
    expect(
      isProviderSandboxNotFoundError(
        "modal",
        new Error("Modal sandbox sb-123 not found (has been terminated)"),
      ),
    ).toBe(true);
    expect(isProviderSandboxNotFoundError("modal", new Error("Sandbox sb-123 not found"))).toBe(
      false,
    );
    expect(
      isProviderSandboxNotFoundError("e2b", new Error("the sandbox is no longer running")),
    ).toBe(false);
    expect(
      isProviderSandboxNotFoundError("daytona", { code: "SANDBOX_NOT_FOUND", message: "gone" }),
    ).toBe(true);
  });

  test("Cloudflare's exact stopped-sandbox grammar is terminal, generic path failures are not", () => {
    expect(
      isProviderSandboxNotFoundError(
        "cloudflare",
        new Error("Cloudflare sandbox cf-box.1 is no longer running."),
      ),
    ).toBe(true);
    expect(
      isProviderSandboxNotFoundError(
        "cloudflare",
        new Error("Cloudflare sandbox route /workspace/file is no longer running."),
      ),
    ).toBe(false);
    expect(
      isProviderSandboxNotFoundError("cloudflare", new Error("sandbox is no longer running")),
    ).toBe(false);
  });

  test("unix_local's exact missing-workspace proof is NotFound for both backend ID shapes", () => {
    const missingWorkspace = new Error(
      "UnixLocal sandbox workspace is unavailable and no local snapshot could be restored.",
    );
    expect(isProviderSandboxNotFoundError("local", missingWorkspace)).toBe(true);
    expect(isProviderSandboxNotFoundError("unix_local", missingWorkspace)).toBe(true);
    expect(
      isProviderSandboxNotFoundError(
        "unix_local",
        new Error("UnixLocal sandbox workspace is temporarily unavailable."),
      ),
    ).toBe(false);
    expect(
      isProviderSandboxNotFoundError(
        "docker",
        new Error(
          "UnixLocal sandbox workspace is unavailable and no local snapshot could be restored.",
        ),
      ),
    ).toBe(false);
  });

  test("Docker's exact missing-container/workspace proof is terminal only on resume", () => {
    const missingResources = new Error(
      "Docker sandbox resources are unavailable and no local snapshot could be restored.",
    );
    expect(isProviderSandboxNotFoundError("docker", missingResources)).toBe(true);
    expect(isProviderSandboxGoneDuringRoutedOperation("docker", missingResources)).toBe(false);
    expect(
      isProviderSandboxNotFoundError(
        "docker",
        new Error("Docker sandbox resources are temporarily unavailable."),
      ),
    ).toBe(false);
    expect(isProviderSandboxNotFoundError("local", missingResources)).toBe(false);
  });

  test("transient typed evidence dominates nested NotFound prose", () => {
    expect(
      isProviderSandboxNotFoundError("modal", {
        code: "UNAVAILABLE",
        status: 14,
        cause: { code: "NOT_FOUND", message: "Modal sandbox sb-old not found" },
      }),
    ).toBe(false);
    expect(
      isProviderSandboxNotFoundError("modal", {
        code: "ENOTFOUND",
        message: "Name resolution failed: sandbox not found",
      }),
    ).toBe(false);
  });

  test("a resume-conflict / still-running / generic error is NOT NotFound (never recreate -> never double-spawn)", () => {
    expect(isProviderSandboxNotFoundError("modal", new Error("sandbox already running"))).toBe(
      false,
    );
    expect(isProviderSandboxNotFoundError("modal", new Error("sandbox is still running"))).toBe(
      false,
    );
    expect(isProviderSandboxNotFoundError("modal", new Error("503 service unavailable"))).toBe(
      false,
    );
    expect(isProviderSandboxNotFoundError("modal", new Error("network timeout"))).toBe(false);
    expect(isProviderSandboxNotFoundError("modal", { status: 500 })).toBe(false);
    expect(isProviderSandboxNotFoundError("modal", null)).toBe(false);
    expect(isProviderSandboxNotFoundError("modal", undefined)).toBe(false);
  });
});

describe("routed-operation sandbox disappearance discriminator", () => {
  test("generic 404 and NOT_FOUND subresource errors do not retire the provider sandbox", () => {
    expect(isProviderSandboxGoneDuringRoutedOperation("modal", { status: 404 })).toBe(false);
    expect(
      isProviderSandboxGoneDuringRoutedOperation("modal", {
        code: "NOT_FOUND",
        status: 404,
        message: "/workspace/missing.txt not found",
      }),
    ).toBe(false);
    expect(
      isProviderSandboxGoneDuringRoutedOperation("modal", {
        code: "RESOURCE_NOT_FOUND",
        message: "exposed port not found",
      }),
    ).toBe(false);
  });

  test("sandbox-scoped typed evidence and Modal terminal grammar retire the exact sandbox", () => {
    expect(
      isProviderSandboxGoneDuringRoutedOperation("daytona", {
        code: "SANDBOX_NOT_FOUND",
        message: "sandbox is gone",
      }),
    ).toBe(true);
    expect(
      isProviderSandboxGoneDuringRoutedOperation(
        "modal",
        new Error("Modal sandbox sb-123 not found (has been terminated)"),
      ),
    ).toBe(true);
    expect(
      isProviderSandboxGoneDuringRoutedOperation(
        "modal",
        new Error("Modal sandbox sb-123 is no longer running."),
      ),
    ).toBe(true);
    expect(
      isProviderSandboxGoneDuringRoutedOperation("e2b", {
        statusCode: 404,
        error: { code: "SANDBOX_NOT_FOUND", message: "sandbox is gone" },
      }),
    ).toBe(true);
  });

  test("transient transport evidence dominates nested sandbox disappearance", () => {
    expect(
      isProviderSandboxGoneDuringRoutedOperation("modal", {
        code: "UNAVAILABLE",
        status: 14,
        cause: { code: "SANDBOX_NOT_FOUND" },
      }),
    ).toBe(false);
  });
});

describe("owned-path beforeAgentStart hooks — the provided-session blind spot", () => {
  // The SDK NEVER calls client.create/resume when runOptions.sandbox carries a live
  // `session` (SandboxRuntimeManager.prepareAgent uses sandboxConfig.session as-is),
  // so the create/resume decoration alone can never run lifecycle hooks on the
  // lease-owned box. runAgentStream's owned branch must therefore run them DIRECTLY
  // against the provided session — this is what executes the repository-clone hook
  // (which also seeds the B1 askpass + token file) on production turns. Regression:
  // hooks silently stopped running when sandbox ownership was enabled, which left
  // boxes with an empty repo mount dir and no git auth at all.
  test("repository-clone hook (with B1 token seed) runs against the provided session before the turn", async () => {
    const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
    const repoResource = {
      kind: "repository" as const,
      uri: "https://github.com/example/repo.git",
      ref: "main",
      mountPath: "repos/example/repo",
      // installation+repository ids make repositoryUsesSandboxClone() true on the
      // local backend, mirroring the GitHub-App resources production sessions carry.
      githubInstallationId: 1,
      githubRepositoryId: 2,
    };
    const environment = { HOME: "/workspace", GIT_ASKPASS: "/workspace/.opengeni/askpass" };
    const model = new ScriptedModel([{ output: [assistantMessage("done, no tools")] }]);
    const agent = buildOpenGeniAgent(settings, [repoResource], {
      model,
      sandboxEnvironment: environment,
      gitTokenSeed: "seed-token-e2e",
    });

    // Stub live box: records execs; its manifest mirrors the agent's default manifest
    // so applyManifestToProvidedSession sees no delta to apply.
    const execCalls: Array<{ cmd: string }> = [];
    // A fresh box has no staged setup program until a staging command installs it.
    const installedPrograms = new Set<string>();
    const runStub = (cmd: string) => {
      for (const match of cmd.matchAll(/mv -f '[^']+' '([^']+)'/gu))
        installedPrograms.add(match[1]!);
      const launched = cmd.match(/opengeni_setup_program='([^']+)'/u);
      if (launched && !installedPrograms.has(launched[1]!)) {
        return { exitCode: 86, stdout: "__OPENGENI_SETUP_PROGRAM_MISSING__\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const providedSession = {
      state: { manifest: buildManifest(settings, [repoResource], environment) },
      exec: async (args: { cmd: string }) => {
        execCalls.push(args);
        return runStub(args.cmd);
      },
      // The SDK's filesystem/shell/skills capabilities require these at prepare
      // time even when the scripted turn never touches a tool.
      createEditor: () => ({}),
      execCommand: async (args: { cmd: string }) => {
        execCalls.push(args);
        return runStub(args.cmd);
      },
      listDir: async () => [],
      readFile: async () => "",
      pathExists: async () => false,
      materializeEntry: async () => undefined,
    };
    const stubClient = {
      backendId: "unix_local",
      serializeSessionState: async () => ({}),
    };

    const result = await runAgentStream(agent, "just answer", settings, {
      ownedSandbox: {
        client: stubClient as never,
        session: providedSession as never,
      },
    });
    for await (const _ of result.toStream()) {
      void _;
    }
    await result.completed;

    // The token-free clone program is transferred to the PROVIDED box once under
    // its content hash; this turn's token seed rides only the inline launcher.
    // Inspect the decoded program, not its transport.
    const chunks = execCalls.flatMap(({ cmd }) => {
      const match = cmd.match(/printf '%s' '([A-Za-z0-9+/=]+)' >> /u);
      return match ? [match[1]!] : [];
    });
    expect(chunks.length).toBeGreaterThan(0);
    const cloneProgram = Buffer.from(chunks.join(""), "base64").toString("utf8");
    const launches = execCalls.filter((c) => c.cmd.includes("opengeni_setup_program="));
    // Missing on the fresh box, then installed and run.
    expect(launches.length).toBe(2);
    expect(launches[0]!.cmd).toBe(launches[1]!.cmd);
    expect(launches[0]!.cmd).toContain("/workspace/.opengeni/setup-programs-");
    expect(launches[0]!.cmd).toContain("seed-token-e2e");
    expect(execCalls.some((c) => c.cmd.includes("/tmp/opengeni/repository-setup-payloads/"))).toBe(
      false,
    );
    expect(cloneProgram).toContain("clone_repository");
    expect(cloneProgram).toContain("OPENGENI_GIT_TOKEN_SEED");
    expect(cloneProgram).not.toContain("seed-token-e2e");
    expect(cloneProgram).toContain("repos/example/repo");
  });

  test("connected machine (effective backend selfhosted): NO platform setup exec touches the user's box", async () => {
    // A connected machine is the user's real computer. The clone hooks are already
    // excluded at construction for selfhosted; the direct owned-path hook run must
    // skip the built-in hooks (az login) there too — even when the session carries
    // an azure-credentialed workspace Environment.
    const settings = testSettings({ sandboxBackend: "local", webSearchEnabled: false });
    const environment = {
      HOME: "/workspace",
      ARM_CLIENT_ID: "cid",
      ARM_CLIENT_SECRET: "secret",
      ARM_TENANT_ID: "tid",
    };
    const model = new ScriptedModel([{ output: [assistantMessage("done, no tools")] }]);
    const workspaceRoot = "/srv/project";
    const agent = buildOpenGeniAgent(settings, [], {
      model,
      sandboxEnvironment: environment,
      activeSandboxBackend: "selfhosted",
      sandboxWorkspaceRoot: workspaceRoot,
    });

    const execCalls: Array<{ cmd: string }> = [];
    const providedSession = {
      state: {
        manifest: buildManifest(settings, [], environment, [], {
          activeSandboxBackend: "selfhosted",
          sandboxWorkspaceRoot: workspaceRoot,
        }),
      },
      exec: async (args: { cmd: string }) => {
        execCalls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      createEditor: () => ({}),
      execCommand: async (args: { cmd: string }) => {
        execCalls.push(args);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      pathExists: async () => false,
      materializeEntry: async () => undefined,
    };

    const result = await runAgentStream(agent, "just answer", settings, {
      ownedSandbox: {
        client: { backendId: "unix_local", serializeSessionState: async () => ({}) } as never,
        session: providedSession as never,
      },
    });
    for await (const _ of result.toStream()) {
      void _;
    }
    await result.completed;

    expect(execCalls.length).toBe(0);
  });
});
