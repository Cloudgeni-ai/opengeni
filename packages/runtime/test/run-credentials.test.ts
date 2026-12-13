import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { testSettings } from "@opengeni/testing/settings";
import type { RunCredentialsResolution } from "@opengeni/contracts";
import {
  RUN_CREDENTIAL_FILES_DIRECTORY,
  RunCredentialValidationError,
  clearRunCredentials,
  clearRunCredentialsForAttempt,
  materializeBackgroundRunCredentials,
  materializeRunCredentials,
  normalizeRunCredentialsResolution,
  renewableRunCredentialMaterial,
  runCredentialRoot,
  withRunCredentialsSession,
} from "../src/sandbox";
import {
  AZURE_CLI_ON_DEMAND_CACHE_DIRECTORIES,
  AZURE_CLI_ON_DEMAND_EXCLUDE_NEWER,
  AZURE_CLI_ON_DEMAND_VERSION,
} from "../src/sandbox/azure-cli-sign-in";
import {
  GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES,
  GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES,
  GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION,
  googleCloudCliWrapper,
} from "../src/sandbox/google-cloud-cli";
import { createSandboxClientForBackend } from "../src/index";

setDefaultTimeout(30_000);

const linuxDescribe = describe.skipIf(process.platform !== "linux");

const expected = {
  accountId: "account-a",
  workspaceId: "workspace-a",
  sessionId: "session-a",
};

function resolution(
  overrides: Partial<Extract<RunCredentialsResolution, { status: "ok" }>> = {},
): Extract<RunCredentialsResolution, { status: "ok" }> {
  return {
    status: "ok",
    ...expected,
    environment: {
      AWS_ACCESS_KEY_ID: "access",
      AWS_SECRET_ACCESS_KEY: "secret",
    },
    files: [{ path: "kubernetes/config", content: "cluster: first\n", mode: "0400" }],
    fileEnvironment: { KUBECONFIG: "kubernetes/config" },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

describe("run credential response validation", () => {
  test("accepts an explicit per-attempt host opt-out without material", () => {
    expect(
      normalizeRunCredentialsResolution({ status: "not_applicable", ...expected }, expected),
    ).toBeNull();
  });

  test("accepts provider-neutral environment, files, file references, and partial auth notices", () => {
    const normalized = normalizeRunCredentialsResolution(
      resolution({
        authNeeded: [
          {
            reason: "missing_connection",
            providerDomain: "example.invalid",
            authorizationUrl: "https://example.invalid/connect",
          },
        ],
      }),
      expected,
    );

    expect(normalized.environment.AWS_ACCESS_KEY_ID).toBe("access");
    expect(normalized.files).toEqual([
      { path: "kubernetes/config", content: "cluster: first\n", mode: "0400" },
    ]);
    expect(normalized.fileEnvironment).toEqual({
      KUBECONFIG: "kubernetes/config",
    });
    expect(normalized.authNeeded).toHaveLength(1);
    expect(normalized.expiresAt).toBeInstanceOf(Date);
  });

  test("turns an all-auth-needed response into an explicit empty generation", () => {
    const normalized = normalizeRunCredentialsResolution(
      {
        status: "auth_needed",
        ...expected,
        authNeeded: [{ reason: "expired", providerDomain: "example.invalid" }],
      },
      expected,
    );
    expect(normalized.environment).toEqual({});
    expect(normalized.files).toEqual([]);
    expect(normalized.expiresAt).toBeNull();
  });

  test("fails closed on scope mismatch, unsafe paths, collisions, and stale expiry", () => {
    expect(() =>
      normalizeRunCredentialsResolution(resolution({ workspaceId: "workspace-b" }), expected),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({ files: [{ path: "../escape", content: "secret" }] }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({
          files: [
            { path: "Cloud/config", content: "a" },
            { path: "cloud/config", content: "b" },
          ],
          fileEnvironment: {},
        }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({ expiresAt: new Date(Date.now() - 1_000).toISOString() }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
  });

  test("fails closed on untrusted file modes and malformed auth notices", () => {
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({
          files: [{ path: "cloud/config", content: "secret", mode: "0777" as never }],
        }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({ authNeeded: [{ reason: "unknown" as never }] }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({
          authNeeded: [{ reason: "missing_connection", scopes: [" "] }],
        }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({ authNeeded: [{ reason: "expired", providerDomain: "" }] }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
  });

  test("turns malformed host response shapes into typed validation failures", () => {
    expect(() => normalizeRunCredentialsResolution(null as never, expected)).toThrow(
      RunCredentialValidationError,
    );
    expect(() =>
      normalizeRunCredentialsResolution(
        resolution({ environment: { TOKEN: 42 as never } }),
        expected,
      ),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(resolution({ files: {} as never }), expected),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(resolution({ authNeeded: {} as never }), expected),
    ).toThrow(RunCredentialValidationError);
    expect(() =>
      normalizeRunCredentialsResolution(resolution({ expiresAt: 42 as never }), expected),
    ).toThrow(RunCredentialValidationError);
  });

  test("rechecks file modes before the exported materializer executes a command", async () => {
    let commands = 0;
    await expect(
      materializeRunCredentials(
        {} as never,
        {
          environment: {},
          files: [{ path: "cloud/config", content: "secret", mode: "0777" as never }],
          fileEnvironment: {},
          expiresAt: null,
          authNeeded: [],
        },
        {
          sessionId: "session-a",
          attemptId: "attempt-a",
          executionGeneration: 1,
          commandRunner: async () => {
            commands += 1;
            return "__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__";
          },
        },
      ),
    ).rejects.toBeInstanceOf(RunCredentialValidationError);
    expect(commands).toBe(0);
  });

  test("emits functional base64 probes, byte verification, and a flock-free lock fallback", async () => {
    const commands: string[] = [];
    await materializeRunCredentials(
      {} as never,
      normalizeRunCredentialsResolution(resolution(), expected),
      {
        sessionId: "session-a",
        attemptId: "attempt-a",
        executionGeneration: 1,
        commandRunner: async (_session, args) => {
          commands.push(args.cmd);
          return "__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__";
        },
      },
    );
    const script = commands.join("\n");
    // Environment, one file, verification and activation share one round trip.
    expect(commands).toHaveLength(1);
    expect(commands.every((command) => command.startsWith("set +x\n"))).toBe(true);
    expect(
      commands.every((command) =>
        command.includes("bash --noprofile --norc -c 'set +x\nset -eu\n"),
      ),
    ).toBe(true);
    expect(script).toContain("printf %s QQ== | base64 -d");
    expect(script).toContain("base64 -D");
    expect(script).toContain("openssl base64 -d -A");
    expect(script).toContain("wc -c");
    expect(script).toContain("command -v flock");
    expect(script).toContain("_opengeni_pointer_lock_dir");
    expect(script).toContain('mkdir "$_opengeni_pointer_lock_dir"');
    // BSD chmod stops parsing options at the mode: "--" after it becomes a
    // filename. Keep options before the mode on both Linux and macOS.
    expect(script).toContain("chmod -- 0700 ");
    expect(script).toContain("chmod -- 0600 ");
    expect(script).not.toMatch(/chmod (?:0[0-7]{3}|'0[0-7]{3}') --/);
  });

  test("packs a multi-file generation into a bounded number of round trips", async () => {
    const commands: string[] = [];
    const files = Array.from({ length: 8 }, (_, index) => ({
      path: `repositories/${index}/credentials`,
      content: `https://x-access-token:${"t".repeat(40)}@github.com\n`,
      mode: "0400" as const,
    }));
    await materializeRunCredentials(
      {} as never,
      normalizeRunCredentialsResolution(
        resolution({
          environment: { GITHUB_TOKEN: "t".repeat(40), GH_TOKEN: "t".repeat(40) },
          files,
          fileEnvironment: {},
        }),
        expected,
      ),
      {
        sessionId: "session-a",
        attemptId: "attempt-a",
        executionGeneration: 1,
        commandRunner: async (_session, args) => {
          commands.push(args.cmd);
          return "__OPENGENI_RUN_CREDENTIAL_COMMAND_OK__";
        },
      },
    );
    // Previously five commands per file plus six fixed ones (46 here).
    expect(commands.length).toBeLessThanOrEqual(3);
    expect(commands.at(-1)).toContain("_opengeni_credential_version_name");
  });
});

type LiveLocalSession = {
  state: { manifest?: { entries?: Record<string, unknown> } };
  exec: (args: { cmd: string }) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;
  execCommand?: (args: { cmd: string }) => Promise<string>;
  close: () => Promise<void>;
};

const liveSessions: LiveLocalSession[] = [];

async function makeBox(): Promise<LiveLocalSession> {
  const settings = testSettings({
    sandboxBackend: "local",
    webSearchEnabled: false,
  });
  const client = createSandboxClientForBackend("local", settings) as unknown as {
    create: (manifest?: unknown) => Promise<LiveLocalSession>;
  };
  const session = await client.create({});
  liveSessions.push(session);
  return session;
}

afterEach(async () => {
  for (const session of liveSessions.splice(0)) {
    await session.close().catch(() => undefined);
  }
});

linuxDescribe("run credential sandbox lifecycle — real local box", () => {
  test("rejects a decoder that exits successfully without writing all bytes", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const silentlyCorruptingDecoder = async (
      commandSession: { exec?: (args: { cmd: string }) => Promise<unknown> },
      args: { cmd: string },
    ): Promise<unknown> => {
      if (!commandSession.exec) throw new Error("test session has no exec transport");
      return await commandSession.exec({
        ...args,
        cmd: args.cmd
          .replaceAll("printf %s QQ== | base64 -d >/dev/null 2>&1", "false")
          .replaceAll("printf %s QQ== | base64 -D >/dev/null 2>&1", "false")
          .replaceAll("command -v openssl", "true")
          .replaceAll("openssl base64 -d -A", "true"),
      });
    };
    await expect(
      materializeRunCredentials(
        session as never,
        normalizeRunCredentialsResolution(resolution(), expected),
        {
          sessionId,
          attemptId: crypto.randomUUID(),
          executionGeneration: 1,
          commandRunner: silentlyCorruptingDecoder as never,
        },
      ),
    ).rejects.toThrow("run credential materialization command failed");
    await clearRunCredentials(session as never, sessionId);
  });

  test("the portable lock and OpenSSL decoder activate and clear material", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const shimDirectory = `/tmp/opengeni-openssl-shim-${sessionId}`;
    const shim = await session.exec({
      cmd: [
        `mkdir -p ${shimDirectory}`,
        `cat > ${shimDirectory}/openssl <<'SH'`,
        "#!/bin/bash",
        '[ "$1" = base64 ] && [ "$2" = -d ] && [ "$3" = -A ] || exit 65',
        "exec base64 -d",
        "SH",
        `chmod 0700 ${shimDirectory}/openssl`,
      ].join("\n"),
    });
    expect(shim.exitCode).toBe(0);
    const withoutFlockOrNativeBase64 = async (
      commandSession: { exec?: (args: { cmd: string }) => Promise<unknown> },
      args: { cmd: string },
    ): Promise<unknown> => {
      if (!commandSession.exec) throw new Error("test session has no exec transport");
      return await commandSession.exec({
        ...args,
        cmd: args.cmd
          .replace("env -u BASH_ENV", `env -u BASH_ENV PATH=${shimDirectory}:$PATH`)
          .replaceAll("command -v flock", "false")
          .replaceAll("printf %s QQ== | base64 -d >/dev/null 2>&1", "false")
          .replaceAll("printf %s QQ== | base64 -D >/dev/null 2>&1", "false"),
      });
    };
    const largeCredentialFile = "0123456789abcdef".repeat(2_000);
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(
        resolution({
          files: [{ path: "kubernetes/config", content: largeCredentialFile }],
        }),
        expected,
      ),
      {
        sessionId,
        attemptId,
        executionGeneration: 1,
        commandRunner: withoutFlockOrNativeBase64 as never,
      },
    );
    const wrapped = withRunCredentialsSession(session, sessionId);
    expect((await wrapped.exec({ cmd: `printf '%s' "$AWS_ACCESS_KEY_ID"` })).stdout).toBe("access");
    expect((await wrapped.exec({ cmd: `cat "$KUBECONFIG"` })).stdout).toBe(largeCredentialFile);
    await clearRunCredentials(session as never, sessionId, withoutFlockOrNativeBase64 as never);
    expect((await wrapped.exec({ cmd: `printf '%s' "\${AWS_ACCESS_KEY_ID-unset}"` })).stdout).toBe(
      "unset",
    );
  });

  test("atomically activates renewal, keeps material off-manifest, and clears it", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const first = normalizeRunCredentialsResolution(resolution(), expected);
    await materializeRunCredentials(session as never, first, {
      sessionId,
      attemptId,
      executionGeneration: 4,
    });

    const wrapped = withRunCredentialsSession(session, sessionId);
    const firstRead = await wrapped.exec({
      cmd: `printf '%s|%s|' "$AWS_ACCESS_KEY_ID" "$KUBECONFIG"; cat "$KUBECONFIG"`,
    });
    // Ordinary files stay pinned to the generation whose environment names them.
    expect(firstRead.stdout).toContain(`access|${runCredentialRoot(sessionId)}/versions/`);
    expect(firstRead.stdout).toEndWith("cluster: first\n");
    expect(JSON.stringify(session.state.manifest?.entries ?? {})).not.toContain("run-credentials");

    const renewed = normalizeRunCredentialsResolution(
      resolution({
        environment: { AWS_ACCESS_KEY_ID: "renewed" },
        files: [{ path: "kubernetes/config", content: "cluster: renewed\n" }],
      }),
      expected,
    );
    await materializeRunCredentials(session as never, renewed, {
      sessionId,
      attemptId,
      executionGeneration: 4,
    });
    const renewedRead = await wrapped.exec({
      cmd: `printf '%s|' "$AWS_ACCESS_KEY_ID"; cat "$KUBECONFIG"`,
    });
    expect(renewedRead.stdout).toBe("renewed|cluster: renewed\n");

    await clearRunCredentials(session as never, sessionId);
    const cleared = await wrapped.exec({
      cmd: `printf '%s|%s' "\${AWS_ACCESS_KEY_ID-unset}" "\${KUBECONFIG-unset}"`,
    });
    expect(cleared.stdout).toBe("unset|unset");
  });

  test("renewable files keep their path and name each other; other files keep their bytes", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    // A provider's shell snippet that expands the variable itself, later.
    const opaque = `export X="${RUN_CREDENTIAL_FILES_DIRECTORY}/x"\n`;
    const generation = (token: string) =>
      normalizeRunCredentialsResolution(
        resolution({
          environment: {},
          files: [
            { path: "gcp/subject-token.jwt", content: token, mode: "0400", renewable: true },
            {
              path: "gcp/credentials.json",
              content: `{"credential_source":{"file":"${RUN_CREDENTIAL_FILES_DIRECTORY}/gcp/subject-token.jwt"}}\n`,
              mode: "0400",
              renewable: true,
            },
            { path: "shell/profile", content: opaque },
          ],
          fileEnvironment: {
            GOOGLE_APPLICATION_CREDENTIALS: "gcp/credentials.json",
            PROFILE_FILE: "shell/profile",
          },
        }),
        expected,
      );
    const options = { sessionId, attemptId, executionGeneration: 1 };
    await materializeRunCredentials(session as never, generation("first"), options);
    const wrapped = withRunCredentialsSession(session, sessionId);
    const readNamedFile = `cat "$(sed -E 's/.*"file":"([^"]+)".*/\\1/' "$GOOGLE_APPLICATION_CREDENTIALS")"`;
    expect((await wrapped.exec({ cmd: readNamedFile })).stdout).toBe("first");
    const named = (await wrapped.exec({ cmd: `cat "$GOOGLE_APPLICATION_CREDENTIALS"` })).stdout;
    expect(named).toContain(`${runCredentialRoot(sessionId)}/live/files/gcp/subject-token.jwt`);
    expect((await wrapped.exec({ cmd: `cat "$PROFILE_FILE"` })).stdout).toBe(opaque);
    // A long-running process keeps the renewable path it started with.
    const startedWith = (
      await wrapped.exec({ cmd: `printf '%s' "$GOOGLE_APPLICATION_CREDENTIALS"` })
    ).stdout;
    expect(startedWith).toContain("/live/files/");
    // Three renewals, so the first generation is pruned; the path still reads.
    for (const round of ["second", "third", "fourth"]) {
      await materializeRunCredentials(session as never, generation(round), {
        ...options,
        pruneSupersededGenerations: true,
      });
    }
    expect((await wrapped.exec({ cmd: readNamedFile })).stdout).toBe("fourth");
    const readStarted = `cat "$(sed -E 's/.*"file":"([^"]+)".*/\\1/' ${startedWith})"`;
    expect((await session.exec({ cmd: readStarted })).stdout).toBe("fourth");
  });

  test("an empty auth-needed generation removes material from an earlier generation", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(resolution(), expected),
      { sessionId, attemptId, executionGeneration: 1 },
    );
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(
        {
          status: "auth_needed",
          ...expected,
          authNeeded: [{ reason: "expired" }],
        },
        expected,
      ),
      {
        sessionId,
        attemptId,
        executionGeneration: 1,
        prunePreviousGenerations: true,
      },
    );
    const wrapped = withRunCredentialsSession(session, sessionId);
    const result = await wrapped.exec({
      cmd: `printf '%s' "\${AWS_ACCESS_KEY_ID-unset}"`,
    });
    expect(result.stdout).toBe("unset");
    const versionCount = await session.exec({
      cmd: `find ${runCredentialRoot(sessionId)}/versions -mindepth 1 -maxdepth 1 -type d | wc -l`,
    });
    expect(versionCount.stdout.trim()).toBe("1");
    await clearRunCredentials(session as never, sessionId);
  });

  test("renewal retains only the active and immediately previous immutable generations", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    for (const token of ["first", "second", "third", "fourth"]) {
      await materializeRunCredentials(
        session as never,
        normalizeRunCredentialsResolution(
          resolution({
            environment: { TOKEN: token },
            files: [],
            fileEnvironment: {},
          }),
          expected,
        ),
        {
          sessionId,
          attemptId,
          executionGeneration: 1,
          pruneSupersededGenerations: true,
        },
      );
    }
    const versionCount = await session.exec({
      cmd: `find ${runCredentialRoot(sessionId)}/versions -mindepth 1 -maxdepth 1 -type d | wc -l`,
    });
    expect(versionCount.stdout.trim()).toBe("2");
    const wrapped = withRunCredentialsSession(session, sessionId);
    const current = await wrapped.exec({ cmd: `printf '%s' "$TOKEN"` });
    expect(current.stdout).toBe("fourth");
    await clearRunCredentials(session as never, sessionId);
  });

  test("attempt cleanup cannot erase an already-active successor generation", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const firstAttempt = crypto.randomUUID();
    const successorAttempt = crypto.randomUUID();
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(
        resolution({ environment: { TOKEN: "first-secret" } }),
        expected,
      ),
      { sessionId, attemptId: firstAttempt, executionGeneration: 1 },
    );
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(
        resolution({ environment: { TOKEN: "successor-secret" } }),
        expected,
      ),
      {
        sessionId,
        attemptId: successorAttempt,
        executionGeneration: 2,
      },
    );
    const versionCountBeforeCleanup = await session.exec({
      cmd: `find ${runCredentialRoot(sessionId)}/versions -mindepth 1 -maxdepth 1 -type d | wc -l`,
    });
    expect(versionCountBeforeCleanup.stdout.trim()).toBe("2");
    await clearRunCredentialsForAttempt(session as never, {
      sessionId,
      attemptId: firstAttempt,
      executionGeneration: 1,
    });
    const versionCountAfterCleanup = await session.exec({
      cmd: `find ${runCredentialRoot(sessionId)}/versions -mindepth 1 -maxdepth 1 -type d | wc -l`,
    });
    expect(versionCountAfterCleanup.stdout.trim()).toBe("1");
    const wrapped = withRunCredentialsSession(session, sessionId);
    const result = await wrapped.exec({ cmd: `printf '%s' "$TOKEN"` });
    expect(result.stdout).toBe("successor-secret");
    await clearRunCredentialsForAttempt(session as never, {
      sessionId,
      attemptId: successorAttempt,
      executionGeneration: 2,
    });
  });

  // A stand-in for the real az, later on PATH as an installed CLI is, behind
  // a wrapper like the box's Git CLI wrapper that runs the first other az.
  // The CLI directory the wrapper gives one identity.
  const azureProfile = (root: string, client = "client-a", subscription = "subscription-a") =>
    `${root}/azure-cli/profiles/${createHash("sha256").update(`tenant-a ${client} ${subscription}`).digest("hex")}`;

  async function installFakeAz(session: LiveLocalSession, sessionId: string) {
    const fakeDirectory = `/tmp/opengeni-fake-az-${sessionId}`;
    const chainDirectory = `${fakeDirectory}/chain`;
    const log = `${fakeDirectory}/log`;
    const installed = await session.exec({
      cmd: [
        `mkdir -p ${chainDirectory}`,
        `cat > ${chainDirectory}/az <<'SH'`,
        "#!/bin/sh",
        'self="$(readlink -f "$0")"',
        "IFS=:",
        'for dir in $PATH; do [ -x "$dir/az" ] && [ "$(readlink -f "$dir/az")" != "$self" ] && exec "$dir/az" "$@"; done',
        "exit 127",
        "SH",
        `chmod 0755 ${chainDirectory}/az`,
        `cat > ${fakeDirectory}/az <<'SH'`,
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${log}`,
        'case "$1" in',
        "  login)",
        '    for arg in "$@"; do case "$arg" in --help) exit 0 ;; @*) token=$(cat "${arg#@}") ;; esac; done',
        '    [ "${token:-}" != bad ] || { echo "AADSTS700213: No matching federated identity record found" >&2; exit 1; }',
        '    printf %s "${token:-}" > "$AZURE_CONFIG_DIR/msal_token_cache.json"',
        '    printf %s "$*" > "$AZURE_CONFIG_DIR/azureProfile.json"',
        "    ;;",
        "  account)",
        '    case "$2" in',
        '      show) printf "signed-in:%s" "$(cat "$AZURE_CONFIG_DIR/msal_token_cache.json" 2>/dev/null)" ;;',
        '      clear) rm -f "$AZURE_CONFIG_DIR/msal_token_cache.json" "$AZURE_CONFIG_DIR/azureProfile.json" ;;',
        '      set) [ "$4" != missing ] || { echo "Subscription missing not found" >&2; exit 1; } ;;',
        "    esac",
        "    ;;",
        "esac",
        "SH",
        `chmod 0755 ${fakeDirectory}/az`,
      ].join("\n"),
    });
    expect(installed.exitCode).toBe(0);
    const azure = (token: string, overrides: Record<string, string> = {}) =>
      normalizeRunCredentialsResolution(
        resolution({
          environment: {
            AZURE_TENANT_ID: "tenant-a",
            AZURE_CLIENT_ID: "client-a",
            AZURE_SUBSCRIPTION_ID: "subscription-a",
            ...overrides,
          },
          files: [
            {
              path: "azure/federated-token.jwt",
              content: token,
              mode: "0400",
              renewable: true,
            },
          ],
          fileEnvironment: {
            AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt",
          },
        }),
        expected,
      );
    const wrapped = withRunCredentialsSession(session, sessionId);
    // The wrapper's directory stays first, ahead of any az the box ships.
    const az = async (args: string) =>
      await wrapped.exec({
        cmd: `PATH="\${PATH%%:*}:${chainDirectory}:${fakeDirectory}:$PATH"; timeout 20 az ${args}`,
      });
    const calls = async () =>
      (await session.exec({ cmd: `cat ${log} 2>/dev/null || :` })).stdout.split("\n");
    // Automatic sign-ins: the only logins that read the token file.
    const signIns = async () =>
      (await calls()).filter((line) => line.startsWith("login ") && line.includes(" @"));
    return { fakeDirectory, log, azure, wrapped, az, calls, signIns };
  }

  test("an Azure federated token file signs the Azure CLI in, again after renewal, outside the workspace", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, log, azure, wrapped, az, calls, signIns } = await installFakeAz(
      session,
      sessionId,
    );
    const options = { sessionId, attemptId, executionGeneration: 1 };
    const renew = async (material: ReturnType<typeof azure>) =>
      await materializeRunCredentials(session as never, material, {
        ...options,
        pruneSupersededGenerations: true,
      });

    await materializeRunCredentials(session as never, azure("token-one"), options);
    const configDirectory = (await wrapped.exec({ cmd: `printf %s "$AZURE_CONFIG_DIR"` })).stdout;
    expect(configDirectory).toBe(`${root}/azure-cli`);
    expect((await az("account show")).stdout).toBe("signed-in:token-one");
    expect(await signIns()).toEqual([
      `login --service-principal --username client-a --tenant tenant-a --federated-token @${root}/live/files/azure/federated-token.jwt --allow-no-subscriptions --output none --only-show-errors`,
    ]);
    // The token itself never reaches a command line.
    expect((await session.exec({ cmd: `cat ${log}` })).stdout).not.toContain("token-one");
    expect(await calls()).toContain("account set --subscription subscription-a --only-show-errors");
    expect((await session.exec({ cmd: `stat -c %a ${configDirectory}` })).stdout.trim()).toBe(
      "700",
    );

    // Signed in once: later commands reuse it.
    // Azure DevOps and local commands never wait for a sign-in.
    await renew(azure("token-devops"));
    expect((await az("repos list")).exitCode).toBe(0);
    expect(await signIns()).toHaveLength(1);
    await renew(azure("token-one"));
    expect((await az("account show")).stdout).toBe("signed-in:token-one");
    expect((await az("version")).exitCode).toBe(0);
    expect(await signIns()).toHaveLength(1);

    // A renewed token signs in again, so az outlives the first token.
    await renew(azure("token-two"));
    expect((await az("account show")).stdout).toBe("signed-in:token-two");
    expect(await signIns()).toHaveLength(2);

    // Help keeps automatic sign-in on, and a CLI that lost its sign-in
    // (az account clear) signs in again.
    expect((await az("login --help")).exitCode).toBe(0);
    await az("account clear");
    expect((await az("account show")).stdout).toBe("signed-in:token-two");
    expect(await signIns()).toHaveLength(3);

    // A trust the cloud refuses does not block the command: it runs, with the
    // cloud's reason, and the same token is not tried again.
    await renew(azure("bad"));
    const refused = await az("group list");
    expect(refused.exitCode).toBe(0);
    expect(refused.stderr).toContain("could not sign the Azure CLI in");
    expect(refused.stderr).toContain("AADSTS700213");
    expect(await calls()).toContain("group list");
    expect((await az("group show")).stderr).toContain("AADSTS700213");
    expect(await signIns()).toHaveLength(4);
    // A minute later it is tried again: a role assignment may have taken effect.
    await session.exec({
      cmd: `touch -d '2 minutes ago' ${azureProfile(root)}/.opengeni-sign-in-failed`,
    });
    expect((await az("group show")).stderr).toContain("AADSTS700213");
    expect(await signIns()).toHaveLength(5);

    // So does a subscription the identity cannot use.
    await renew(azure("token-three", { AZURE_SUBSCRIPTION_ID: "missing" }));
    const noSubscription = await az("group list");
    expect(noSubscription.exitCode).toBe(0);
    expect(noSubscription.stderr).toContain("cannot use subscription missing");
    // Signed out, never left on another subscription.
    expect((await az("account show")).stdout).toBe("signed-in:");
    expect(await signIns()).toHaveLength(6);

    // An agent's own sign-in as the workspace identity keeps it on, and
    // forgets the failure: the next command signs in again from the file.
    await renew(azure("token-four"));
    expect((await az("account show")).stdout).toBe("signed-in:token-four");
    await session.exec({
      cmd: `printf 'stale\\nOpengeni could not sign the Azure CLI in\\n' > ${azureProfile(root)}/.opengeni-sign-in-failed`,
    });
    expect(
      (await az("login --service-principal --username client-a --tenant tenant-a")).exitCode,
    ).toBe(0);
    expect(
      (
        await session.exec({
          cmd: `test -e ${azureProfile(root)}/.opengeni-sign-in-failed; echo $?`,
        })
      ).stdout.trim(),
    ).toBe("1");
    const afterOwnLogin = await az("account show");
    expect(afterOwnLogin.stdout).toBe("signed-in:token-four");
    expect(afterOwnLogin.stderr).toBe("");
    expect(await signIns()).toHaveLength(8);

    // A new identity never reads the previous one's sign-in, even when its
    // own sign-in is refused: each has its own CLI directory.
    await renew(azure("bad", { AZURE_CLIENT_ID: "client-b" }));
    expect((await az("account show")).stdout).toBe("signed-in:");
    expect(await signIns()).toHaveLength(9);
    await renew(azure("token-five", { AZURE_CLIENT_ID: "client-b" }));
    expect((await az("account show")).stdout).toBe("signed-in:token-five");
    expect((await signIns()).at(-1)).toBe(
      `login --service-principal --username client-b --tenant tenant-a --federated-token @${root}/live/files/azure/federated-token.jwt --allow-no-subscriptions --output none --only-show-errors`,
    );
    // The sign-in was made apart and moved in: nothing is left beside it.
    expect(
      (
        await session.exec({
          cmd: `test -e ${azureProfile(root, "client-b")}/.opengeni-staging; echo $?`,
        })
      ).stdout.trim(),
    ).toBe("1");
    // The previous identity's sign-in stays until the credentials go (a
    // command may still be using it), however long it has been idle.
    await session.exec({ cmd: `touch -d '20 minutes ago' ${azureProfile(root)}` });
    await az("account show");
    expect(
      (await session.exec({ cmd: `test -e ${azureProfile(root)}; echo $?` })).stdout.trim(),
    ).toBe("0");

    // A person's own sign-in as someone else turns it off.
    await az("login --identity");
    await renew(azure("token-six", { AZURE_CLIENT_ID: "client-b" }));
    await az("group list");
    expect(await signIns()).toHaveLength(10);

    // The sign-in goes with the attempt's credentials, and all of it on clear.
    await clearRunCredentialsForAttempt(session as never, options);
    expect((await session.exec({ cmd: `test -e ${configDirectory}; echo $?` })).stdout.trim()).toBe(
      "1",
    );
    await clearRunCredentials(session as never, sessionId);
    expect((await session.exec({ cmd: `test -e ${root}/bin; echo $?` })).stdout.trim()).toBe("1");
    await session.exec({ cmd: `rm -rf ${fakeDirectory}` });
  });

  test("an az command runs without waiting past the deadline for another's sign-in", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure, wrapped, calls } = await installFakeAz(session, sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, azure("token-one"), options);
    // A sign-in in flight holds the lock past the deadline.
    await session.exec({
      cmd: `mkdir -p ${azureProfile(root)} && (flock ${azureProfile(root)}/.opengeni-sign-in.lock sleep 6 >/dev/null 2>&1 &) && sleep 0.3`,
    });
    const waited = await wrapped.exec({
      cmd: `OPENGENI_AZURE_CLI_SIGN_IN_SECONDS=2; export OPENGENI_AZURE_CLI_SIGN_IN_SECONDS; PATH="\${PATH%%:*}:${fakeDirectory}:$PATH"; timeout 20 az group list`,
    });
    expect(waited.exitCode).toBe(0);
    expect(waited.stderr).toContain("still signing the Azure CLI in");
    expect(await calls()).toContain("group list");
    expect((await calls()).some((line) => line.startsWith("login "))).toBe(false);
    await session.exec({ cmd: `sleep 5; rm -rf ${fakeDirectory}` });
  });

  test("credentials without the Azure identity remove the Azure CLI's sign-in", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure, az } = await installFakeAz(session, sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, azure("token-one"), options);
    expect((await az("account show")).stdout).toBe("signed-in:token-one");
    expect(
      (
        await session.exec({ cmd: `test -e ${azureProfile(root)}/azureProfile.json; echo $?` })
      ).stdout.trim(),
    ).toBe("0");

    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(resolution(), expected),
      { ...options, pruneSupersededGenerations: true },
    );
    const remaining = await session.exec({
      cmd: `test -e ${root}/azure-cli; echo $?; test -e ${root}/bin; echo $?`,
    });
    expect(remaining.stdout.trim().split("\n")).toEqual(["1", "1"]);
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${fakeDirectory}` });
  });

  // Needs root to mount; CI runners without it skip.
  test.skipIf(process.getuid?.() !== 0)(
    "on a box that mounts /tmp noexec, the az wrapper runs from HOME",
    async () => {
      const session = await makeBox();
      const sessionId = crypto.randomUUID();
      const root = runCredentialRoot(sessionId);
      const { fakeDirectory, azure, az, signIns } = await installFakeAz(session, sessionId);
      const mounted = await session.exec({
        cmd: `mkdir -p ${root} && mount -t tmpfs -o noexec,mode=0700 tmpfs ${root}`,
      });
      if (mounted.exitCode !== 0) return;
      try {
        const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
        await materializeRunCredentials(session as never, azure("token-one"), options);
        expect((await az("account show")).stdout).toBe("signed-in:token-one");
        expect(await signIns()).toHaveLength(1);
        const home = await session.exec({
          cmd: `test -x "\${HOME:-/workspace}/.opengeni/run-credential-bin/${sessionId}/az"; echo $?; test -e ${root}/bin/az; echo $?`,
        });
        expect(home.stdout.trim().split("\n")).toEqual(["0", "1"]);
        await clearRunCredentials(session as never, sessionId);
        const cleared = await session.exec({
          cmd: `test -e "\${HOME:-/workspace}/.opengeni/run-credential-bin/${sessionId}"; echo $?`,
        });
        expect(cleared.stdout.trim()).toBe("1");
      } finally {
        await session.exec({ cmd: `umount ${root}; rm -rf ${root} ${fakeDirectory}` });
      }
    },
  );

  // A box whose image has no Azure CLI: a PATH of the commands the wrappers
  // use, none of them az, behind the box's own CLI wrapper, which runs the
  // next az on PATH, and a stand-in for uv whose "installed" Python runs the
  // fake az for `-m azure.cli`.
  async function withoutAzureCli(session: LiveLocalSession, sessionId: string, fakeAz: string) {
    const directory = `/tmp/opengeni-no-az-${sessionId}`;
    const tools = `${directory}/tools`;
    const forward = `${directory}/forward`;
    const cache = `${directory}/cache`;
    const log = `${directory}/uv.log`;
    const commands =
      "sh cat chmod cksum cp cut date dirname env find flock grep head id ls mkdir mktemp mv readlink rm sha256sum sleep stat tail timeout touch tr wc";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${tools} ${forward} ${directory}/bin`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        // As the box's CLI wrapper ends (CLI_WRAPPER_EXEC_REAL_TOOL_LINES).
        `cat > ${forward}/az <<'SH'`,
        "#!/bin/sh",
        'tool="${0##*/}"',
        'self_real="$(readlink -f "$0")"',
        "IFS=:",
        'for dir in $PATH; do [ -x "$dir/$tool" ] && [ "$(readlink -f "$dir/$tool")" != "$self_real" ] && exec "$dir/$tool" "$@"; done',
        "printf '%s\\n' \"$tool: real command not found on PATH\" >&2",
        "exit 127",
        "SH",
        `chmod 0755 ${forward}/az`,
        `cat > ${tools}/uv <<'SH'`,
        "#!/bin/sh",
        `printf '%s\\n' "$*" >> ${log}`,
        // The uv settings it got from the environment, per subcommand.
        `env | grep '^UV_' > ${log}.env-"$1" || :`,
        'for last in "$@"; do :; done',
        'case "$1" in',
        "  venv)",
        '    mkdir -p "$last/bin"',
        `    printf '%s\\n' '#!/bin/sh' '[ -e "$(dirname -- "$0")/../installed" ] || exit 1' 'shift 4' 'exec ${fakeAz} "$@"' > "$last/bin/python"`,
        '    chmod 0755 "$last/bin/python"',
        "    ;;",
        "  pip)",
        '    sleep "${FAKE_UV_SECONDS:-0}"',
        '    [ -z "${FAKE_UV_FAILURE:-}" ] || { echo "$FAKE_UV_FAILURE" >&2; exit 1; }',
        '    while [ "$1" != --python ]; do shift; done',
        '    touch "$(dirname -- "$2")/../installed"',
        "    ;;",
        "esac",
        "SH",
        `chmod 0755 ${tools}/uv`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const clean = `${directory}/bin`;
    // The run credentials' az wrapper stays first, then the box's CLI
    // wrapper, then uv and the box's own commands, none of them az.
    const command = (args: string, prefix = "") =>
      `export OPENGENI_AZURE_CLI_CACHE=${cache}; ${prefix ? `${prefix}; ` : ""}test_timeout="$(command -v timeout)"; PATH="\${PATH%%:*}:${forward}:${tools}:${clean}"; "$test_timeout" 30 az ${args}`;
    const az = async (chat: string, args: string, prefix = "") =>
      await withRunCredentialsSession(session, chat).exec({ cmd: command(args, prefix) });
    const uvCalls = async () =>
      (await session.exec({ cmd: `cat ${log} 2>/dev/null || :` })).stdout
        .split("\n")
        .filter(Boolean);
    return { directory, cache, command, az, uvCalls };
  }

  test("a box without the Azure CLI installs it on first use, once, outside the workspace, for later chats too", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure, calls, signIns } = await installFakeAz(session, sessionId);
    const { directory, cache, az, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    // Nothing is installed before a command runs az, nor without the identity.
    expect(await uvCalls()).toEqual([]);
    const noIdentity = await az(sessionId, "version", "unset AZURE_FEDERATED_TOKEN_FILE");
    expect(noIdentity.exitCode).toBe(127);
    expect(noIdentity.stderr).toBe("az: real command not found on PATH\n");
    expect(await uvCalls()).toEqual([]);

    const first = await az(sessionId, "version");
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toContain(
      `installing azure-cli ${AZURE_CLI_ON_DEMAND_VERSION} from PyPI, once for this box (up to 180 seconds)`,
    );
    const installs = await uvCalls();
    expect(installs).toHaveLength(2);
    expect(installs[0]).toStartWith(
      `venv --no-config --no-managed-python --quiet --python python3 ${cache}/.stage-`,
    );
    expect(installs[1]).toStartWith("pip install --no-config --quiet --no-cache --python ");
    expect(installs[1]).toEndWith(
      ` --index-url https://pypi.org/simple --exclude-newer ${AZURE_CLI_ON_DEMAND_EXCLUDE_NEWER} azure-cli==${AZURE_CLI_ON_DEMAND_VERSION}`,
    );
    // Checked once before it is moved in, then the command itself.
    expect(await calls()).toEqual(["version --output none --only-show-errors", "version", ""]);

    // The installed CLI signs in from the token file like any other, and
    // later commands reuse it without installing again.
    const signedIn = await az(sessionId, "account show");
    expect(signedIn.stdout).toBe("signed-in:token-one");
    expect(signedIn.stderr).toBe("");
    expect(await signIns()).toHaveLength(1);
    expect(await uvCalls()).toHaveLength(2);
    const installed = await session.exec({
      cmd: `stat -c %a ${cache}; test -x ${cache}/${AZURE_CLI_ON_DEMAND_VERSION}/bin/az; echo $?; ls -A ${cache} | grep -c stage || :`,
    });
    expect(installed.stdout.trim().split("\n")).toEqual(["700", "0", "0"]);
    expect((await session.exec({ cmd: `cat ${directory}/uv.log` })).stdout).not.toContain(
      "token-one",
    );

    // It is per box, not per chat: it outlives the chat's credentials.
    await clearRunCredentials(session as never, sessionId);
    const nextChat = crypto.randomUUID();
    await materializeRunCredentials(session as never, azure("token-two"), {
      sessionId: nextChat,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const later = await az(nextChat, "account show");
    expect(later.stdout).toBe("signed-in:token-two");
    expect(later.stderr).toBe("");
    expect(await uvCalls()).toHaveLength(2);
    // Boxes keep it outside the workspace, so archives and snapshots never
    // carry it.
    expect(AZURE_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("/workspace");
    expect(AZURE_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("HOME");
    await clearRunCredentials(session as never, nextChat);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("the project an az command runs in can't change where the Azure CLI installs from, or with which Python", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const { directory, az, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    // A project that installs only from its own mirror and with uv-managed
    // Python, by config and by environment.
    const project = `${directory}/project`;
    await session.exec({
      cmd: `mkdir -p ${project} && printf '[pip]\\nno-index = true\\n' > ${project}/uv.toml`,
    });
    const ran = await az(
      sessionId,
      "version",
      `cd ${project}; export UV_NO_INDEX=1 UV_OFFLINE=1 UV_INDEX_URL=https://mirror.invalid/simple UV_CONFIG_FILE=${project}/uv.toml UV_CONSTRAINT=${project}/c.txt UV_MANAGED_PYTHON=1 UV_PYTHON=3.99`,
    );
    expect(ran.exitCode).toBe(0);
    const installs = await uvCalls();
    expect(installs).toHaveLength(2);
    for (const call of installs) expect(call).toContain(" --no-config ");
    expect(installs[0]).toContain(" --no-managed-python --quiet --python python3 ");
    // Only what the install sets: no Python downloads, and the download
    // trusts the box's own certificate store.
    const venvSeen = await session.exec({ cmd: `cat ${directory}/uv.log.env-venv` });
    expect(venvSeen.stdout.split("\n").filter(Boolean)).toEqual(["UV_PYTHON_DOWNLOADS=never"]);
    const pipSeen = await session.exec({ cmd: `cat ${directory}/uv.log.env-pip` });
    expect(pipSeen.stdout.split("\n").filter(Boolean).sort()).toEqual([
      "UV_NATIVE_TLS=true",
      "UV_PYTHON_DOWNLOADS=never",
      "UV_SYSTEM_CERTS=true",
    ]);
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("an Azure CLI install that fails or stalls ends the command with the reason, then waits a minute to retry", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure, calls } = await installFakeAz(session, sessionId);
    const { directory, cache, az, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const failed = await az(
      sessionId,
      "group list",
      "export FAKE_UV_FAILURE='network unreachable'",
    );
    expect(failed.exitCode).toBe(127);
    expect(failed.stderr).toContain(
      "az: Opengeni could not install the Azure CLI: network unreachable\nInstall it with: python3 -m pip install azure-cli\n",
    );
    expect(await uvCalls()).toHaveLength(2);
    // Within the minute it repeats why instead of trying again.
    const repeated = await az(sessionId, "group list");
    expect(repeated.exitCode).toBe(127);
    expect(repeated.stderr).toContain("network unreachable");
    expect(await uvCalls()).toHaveLength(2);

    // After it, it tries again; an install that stalls gives up at the deadline.
    const aged = `touch -d '2 minutes ago' ${cache}/.install-failed-${AZURE_CLI_ON_DEMAND_VERSION}`;
    await session.exec({ cmd: aged });
    const started = Date.now();
    const stalled = await az(
      sessionId,
      "group list",
      "export FAKE_UV_SECONDS=20 OPENGENI_AZURE_CLI_INSTALL_SECONDS=2",
    );
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(stalled.exitCode).toBe(127);
    expect(stalled.stderr).toContain("(up to 2 seconds)");
    expect(stalled.stderr).toContain(
      "az: Opengeni could not install the Azure CLI: it did not finish within 2 seconds.",
    );
    expect(await uvCalls()).toHaveLength(4);
    // Nothing partial is left to run, and the command never ran.
    const left = await session.exec({ cmd: `ls -A ${cache}` });
    expect(left.stdout.trim().split("\n").sort()).toEqual([
      `.install-failed-${AZURE_CLI_ON_DEMAND_VERSION}`,
      ".install.lock",
    ]);
    expect(await calls()).not.toContain("group list");

    await session.exec({ cmd: aged });
    const recovered = await az(sessionId, "group list");
    expect(recovered.exitCode).toBe(0);
    expect(await calls()).toContain("group list");
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `sleep 1; rm -rf ${directory} ${fakeDirectory}` });
  });

  test("on a box without timeout, a first az command says why instead of installing unbounded", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure, calls } = await installFakeAz(session, sessionId);
    const { directory, az, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await session.exec({ cmd: `rm -f ${directory}/bin/timeout` });
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const refused = await az(sessionId, "group list");
    expect(refused.exitCode).toBe(127);
    expect(refused.stderr).toContain(
      "az: The Azure CLI is not installed, and Opengeni needs the timeout command (coreutils) to install it.\nInstall it with: python3 -m pip install azure-cli\n",
    );
    expect(await uvCalls()).toHaveLength(0);
    expect(await calls()).not.toContain("group list");
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("an az install step that ends on TERM takes the child it left ignoring TERM with it", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const { directory, az } = await withoutAzureCli(session, sessionId, `${fakeDirectory}/az`);
    // uv ends on TERM; the child it started ignores TERM and keeps its output open.
    await session.exec({
      cmd: [
        `cat > ${directory}/tools/uv <<'SH'`,
        "#!/bin/sh",
        `(trap "" TERM; exec sleep 30) & echo $! > ${directory}/child`,
        'trap "exit 1" TERM',
        "sleep 30 & wait",
        "SH",
        `chmod 0755 ${directory}/tools/uv`,
      ].join("\n"),
    });
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const started = Date.now();
    const stalled = await az(
      sessionId,
      "group list",
      "export OPENGENI_AZURE_CLI_INSTALL_SECONDS=2",
    );
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(stalled.exitCode).toBe(127);
    expect(stalled.stderr).toContain(
      "az: Opengeni could not install the Azure CLI: it did not finish within 2 seconds.",
    );
    const child = await session.exec({
      cmd: `kill -0 "$(cat ${directory}/child)" 2>/dev/null && echo running || echo gone`,
    });
    expect(child.stdout.trim()).toBe("gone");
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("two first az commands at once install the Azure CLI once", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const { directory, command, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const both = await withRunCredentialsSession(session, sessionId).exec({
      cmd: [
        `(${command("version", "export FAKE_UV_SECONDS=2")}) >/dev/null 2>&1 & first=$!`,
        `(${command("account show", "export FAKE_UV_SECONDS=2")}) 2>/dev/null & second=$!`,
        'wait "$first"; first=$?',
        'wait "$second"; printf "|%s|%s" "$first" "$?"',
      ].join("\n"),
    });
    expect(both.stdout).toBe("signed-in:token-one|0|0");
    expect((await uvCalls()).filter((line) => line.startsWith("pip "))).toHaveLength(1);
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("two first az commands at once share a failed install instead of trying twice", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const { directory, command, uvCalls } = await withoutAzureCli(
      session,
      sessionId,
      `${fakeDirectory}/az`,
    );
    await materializeRunCredentials(session as never, azure("token-one"), {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    });
    const failing = "export FAKE_UV_SECONDS=2 FAKE_UV_FAILURE='network unreachable'";
    const both = await withRunCredentialsSession(session, sessionId).exec({
      cmd: [
        `(${command("version", failing)}) 2>${directory}/first.err & first=$!`,
        `sleep 0.3; (${command("account show", failing)}) 2>${directory}/second.err & second=$!`,
        'wait "$first"; first=$?',
        'wait "$second"; printf "%s|%s|" "$first" "$?"',
        `grep -c 'network unreachable' ${directory}/first.err ${directory}/second.err | cut -d: -f2 | tr '\\n' '|'`,
        `grep -c 'is installing azure-cli' ${directory}/first.err ${directory}/second.err | cut -d: -f2 | tr '\\n' '|'`,
      ].join("\n"),
    });
    expect(both.stdout).toBe("127|127|1|1|1|0|");
    expect((await uvCalls()).filter((line) => line.startsWith("pip "))).toHaveLength(1);
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("a background command keeps reading renewed identity files after its turn, until they are withdrawn", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const scratch = `/tmp/opengeni-background-credentials-${sessionId}`;
    const generation = (token: string) =>
      normalizeRunCredentialsResolution(
        resolution({
          environment: { AZURE_CLIENT_ID: "client-a", PROVIDER_TOKEN: `provider-${token}` },
          files: [
            { path: "azure/federated-token.jwt", content: token, mode: "0400", renewable: true },
            { path: "kubernetes/config", content: "cluster: first\n", mode: "0400" },
          ],
          fileEnvironment: {
            AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt",
            KUBECONFIG: "kubernetes/config",
          },
        }),
        expected,
      );
    const options = { sessionId, attemptId, executionGeneration: 1 };
    await materializeRunCredentials(session as never, generation("turn-token"), {
      ...options,
      pruneOtherAttempts: true,
    });
    const wrapped = withRunCredentialsSession(session, sessionId);
    // A command the turn left running in the background: it reads the token
    // file its environment names, as a cloud SDK does on every refresh.
    const started = await wrapped.exec({
      cmd: [
        `mkdir -p ${scratch}`,
        `setsid sh -c 'while :; do cat "$AZURE_FEDERATED_TOKEN_FILE" > ${scratch}/seen.next 2>/dev/null || printf missing > ${scratch}/seen.next; mv -f ${scratch}/seen.next ${scratch}/seen; sleep 0.1; done' >/dev/null 2>&1 < /dev/null &`,
        `echo $! > ${scratch}/pid`,
      ].join("\n"),
    });
    expect(started.exitCode ?? 0).toBe(0);
    const seen = async (want: string) => {
      const deadline = Date.now() + 10_000;
      let last = "";
      while (Date.now() < deadline) {
        last = (await session.exec({ cmd: `cat ${scratch}/seen 2>/dev/null || :` })).stdout;
        if (last === want) return last;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return last;
    };
    try {
      expect(await seen("turn-token")).toBe("turn-token");

      // The turn ends: only the renewable identity files stay, for the
      // background command; new commands start without credentials.
      const narrowed = renewableRunCredentialMaterial(generation("handoff-token"));
      expect(narrowed).toMatchObject({
        environment: {},
        fileEnvironment: { AZURE_FEDERATED_TOKEN_FILE: "azure/federated-token.jwt" },
        authNeeded: [],
      });
      expect(narrowed!.files.map((file) => file.path)).toEqual(["azure/federated-token.jwt"]);
      expect(await materializeBackgroundRunCredentials(session as never, narrowed!, options)).toBe(
        "written",
      );
      expect(await seen("handoff-token")).toBe("handoff-token");
      const fresh = await wrapped.exec({
        cmd: `printf '%s|%s' "\${PROVIDER_TOKEN-unset}" "\${AZURE_FEDERATED_TOKEN_FILE-unset}"`,
      });
      expect(fresh.stdout).toBe("unset|unset");
      const layout = await session.exec({
        cmd: `test -e ${root}/current; echo $?; find ${root}/versions -mindepth 1 -maxdepth 1 | wc -l; find ${root}/live/files -type f | sort`,
      });
      expect(layout.stdout.trim().split("\n")).toEqual([
        "1",
        "1",
        `${root}/live/files/azure/federated-token.jwt`,
      ]);

      // Renewal after the turn.
      expect(
        await materializeBackgroundRunCredentials(
          session as never,
          renewableRunCredentialMaterial(generation("renewed-token"))!,
          options,
        ),
      ).toBe("written");
      expect(await seen("renewed-token")).toBe("renewed-token");

      // Withdrawal once no background command needs it.
      await clearRunCredentialsForAttempt(session as never, options);
      expect(await seen("missing")).toBe("missing");
      const cleared = await session.exec({
        cmd: `test -e ${root}/live; echo $?; find ${root}/versions -mindepth 1 -maxdepth 1 | wc -l`,
      });
      expect(cleared.stdout.trim().split("\n")).toEqual(["1", "0"]);
      // Nothing to renew any more: a later renewal never brings it back.
      expect(
        await materializeBackgroundRunCredentials(
          session as never,
          renewableRunCredentialMaterial(generation("late-token"))!,
          options,
        ),
      ).toBe("superseded");
      expect(await seen("missing")).toBe("missing");
    } finally {
      await session.exec({ cmd: `kill $(cat ${scratch}/pid) 2>/dev/null; rm -rf ${scratch}` });
      await clearRunCredentials(session as never, sessionId);
    }
  });

  test("a successor attempt's generation always wins over a background renewal", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const first = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    const successor = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 2 };
    const generation = (token: string) =>
      normalizeRunCredentialsResolution(
        resolution({
          environment: { TOKEN: token },
          files: [{ path: "gcp/subject-token.jwt", content: token, mode: "0400", renewable: true }],
          fileEnvironment: { GOOGLE_TOKEN_FILE: "gcp/subject-token.jwt" },
        }),
        expected,
      );
    const readLive = async () =>
      (await session.exec({ cmd: `cat ${root}/live/files/gcp/subject-token.jwt` })).stdout;
    await materializeRunCredentials(session as never, generation("first-turn"), first);
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(generation("first-background"))!,
        first,
      ),
    ).toBe("written");
    expect(await readLive()).toBe("first-background");

    // The next turn provisions its own generation.
    await materializeRunCredentials(session as never, generation("successor-turn"), {
      ...successor,
      pruneOtherAttempts: true,
    });
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(generation("stale-background"))!,
        first,
      ),
    ).toBe("superseded");
    expect(await readLive()).toBe("successor-turn");
    const wrapped = withRunCredentialsSession(session, sessionId);
    expect((await wrapped.exec({ cmd: `printf '%s' "$TOKEN"` })).stdout).toBe("successor-turn");
    // The superseded write left no staging folder or generation behind.
    const versions = await session.exec({
      cmd: `ls -A ${root}/versions | grep -c ${first.attemptId} || :`,
    });
    expect(versions.stdout.trim()).toBe("0");
    // The first attempt's withdrawal leaves the successor alone.
    await clearRunCredentialsForAttempt(session as never, first);
    expect(await readLive()).toBe("successor-turn");
    expect((await wrapped.exec({ cmd: `printf '%s' "$TOKEN"` })).stdout).toBe("successor-turn");
    await clearRunCredentials(session as never, sessionId);
  });

  test("a background write with a box deadline is ended by the box itself", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    const material = renewableRunCredentialMaterial(
      normalizeRunCredentialsResolution(
        resolution({
          files: [
            { path: "gcp/g-1/subject-token.jwt", content: "t", mode: "0400", renewable: true },
          ],
          fileEnvironment: {},
        }),
        expected,
      ),
    )!;
    await materializeRunCredentials(session as never, material, options);
    const probe = await session.exec({ cmd: "command -v flock && command -v timeout || :" });
    if (!probe.stdout.includes("timeout") || !probe.stdout.includes("flock")) return;
    // Another writer holds the pointer lock far longer than the deadline.
    await session.exec({
      cmd: `setsid flock ${root}/.pointer.lock sleep 20 >/dev/null 2>&1 < /dev/null & sleep 0.3`,
    });
    const started = Date.now();
    await expect(
      materializeBackgroundRunCredentials(session as never, material, {
        ...options,
        boxDeadlineSeconds: 2,
      }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(15_000);
    const left = await session.exec({
      cmd: `pgrep -f '[_]opengeni_credential_root=.${root}' || :`,
    });
    expect(left.stdout.trim()).toBe("");
    await session.exec({ cmd: `pkill -f '[f]lock ${root}/.pointer.lock' || :; rm -rf ${root}` });
  });

  test("kept directories and box deadlines are validated", async () => {
    const session = { exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }) };
    const options = {
      sessionId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    };
    const material = normalizeRunCredentialsResolution(resolution(), expected);
    for (const directory of ["../gcp", "/etc", "gcp/../x", ""]) {
      await expect(
        materializeBackgroundRunCredentials(session as never, material, {
          ...options,
          keepLiveDirectories: [directory],
          keepLiveMinRemainingSeconds: 60,
        }),
      ).rejects.toThrow("kept directory is invalid");
    }
    for (const keepLiveMinRemainingSeconds of [undefined, 0, 1.5]) {
      await expect(
        materializeRunCredentials(session as never, material, {
          ...options,
          keepLiveDirectories: ["gcp/identity"],
          ...(keepLiveMinRemainingSeconds === undefined ? {} : { keepLiveMinRemainingSeconds }),
        }),
      ).rejects.toThrow("keepLiveMinRemainingSeconds");
    }
    await expect(
      materializeBackgroundRunCredentials(session as never, material, {
        ...options,
        boxDeadlineSeconds: 0,
      }),
    ).rejects.toThrow("boxDeadlineSeconds");
  });

  test("a background generation keeps the Azure CLI signed in and its withdrawal signs it out", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, azure("token-one"), options);
    await session.exec({
      cmd: `mkdir -p ${root}/azure-cli/profiles && touch ${root}/azure-cli/signed-in`,
    });
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(azure("token-two"))!,
        options,
      ),
    ).toBe("written");
    const kept = await session.exec({
      cmd: `test -e ${root}/azure-cli/signed-in; echo $?; test -x ${root}/bin/az; echo $?`,
    });
    expect(kept.stdout.trim().split("\n")).toEqual(["0", "0"]);
    await clearRunCredentialsForAttempt(session as never, options);
    const removed = await session.exec({ cmd: `test -e ${root}/azure-cli; echo $?` });
    expect(removed.stdout.trim()).toBe("1");
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${fakeDirectory}` });
  });

  test("a background generation that recovers Azure puts az back where the turn installed it", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, azure("token-one"), options);
    // A background command started in the turn keeps the turn's environment.
    const savedEnvironment = `${fakeDirectory}/turn-env`;
    await session.exec({
      cmd: `cp ${root}/versions/$(cat ${root}/current)/env ${savedEnvironment}`,
    });
    const retained = async (args: string) =>
      await session.exec({
        // The wrapper's directory first, then the fake az ahead of any the
        // host ships.
        cmd: `. ${savedEnvironment}; PATH="\${PATH%%:*}:${fakeDirectory}:$PATH"; timeout 20 az ${args}`,
      });
    expect((await retained("account show")).stdout).toBe("signed-in:token-one");
    const wrapper = async () =>
      (await session.exec({ cmd: `test -x ${root}/bin/az; echo $?` })).stdout.trim();
    // A renewal that failed past its cutoff: Azure's files and az go.
    const empty = normalizeRunCredentialsResolution(resolution(), expected);
    expect(await materializeBackgroundRunCredentials(session as never, empty, options)).toBe(
      "written",
    );
    expect(await wrapper()).toBe("1");
    // It recovers without a new turn: az is back at the same path, so the
    // command signs in with the new token.
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(azure("token-two"))!,
        options,
      ),
    ).toBe("written");
    expect(await wrapper()).toBe("0");
    expect((await retained("account show")).stdout).toBe("signed-in:token-two");
    expect((await session.exec({ cmd: `ls -A ${root}/versions/*/` })).stdout).not.toContain(
      "az-wrapper",
    );
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${fakeDirectory}` });
  });

  test("kept Azure files keep the Azure CLI's wrapper and sign-in while another cloud's files go", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure, az } = await installFakeAz(session, sessionId);
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    const withGcp = azure("token-one");
    const expiresAt = (seconds: number) => String(Math.floor(Date.now() / 1_000) + seconds);
    await materializeRunCredentials(
      session as never,
      {
        ...withGcp,
        files: [
          ...withGcp.files,
          { path: "azure/expires-at", content: expiresAt(3_600), mode: "0400", renewable: true },
          { path: "gcp/identity/subject-token.jwt", content: "gcp", mode: "0400", renewable: true },
        ],
      },
      options,
    );
    expect((await az("account show")).stdout).toBe("signed-in:token-one");
    const empty = normalizeRunCredentialsResolution(resolution(), expected);
    const keep = { keepLiveDirectories: ["azure"], keepLiveMinRemainingSeconds: 360 };
    const survives = async () =>
      (
        await session.exec({
          cmd: [
            `cat ${root}/live/files/azure/federated-token.jwt; echo`,
            `test -x ${root}/bin/az; echo $?`,
            `test -e ${azureProfile(root)}/azureProfile.json; echo $?`,
            `test -e ${root}/live/files/gcp; echo $?`,
          ].join("\n"),
        })
      ).stdout
        .trim()
        .split("\n");
    // After the turn: GCP's identity went and Azure's renewal failed.
    const background: Array<{ directory: string; remainingSeconds: number }>[] = [];
    expect(
      await materializeBackgroundRunCredentials(session as never, empty, {
        ...options,
        ...keep,
        onKept: (kept) => background.push(kept),
      }),
    ).toBe("written");
    expect(background[0]!.map((kept) => kept.directory)).toEqual(["azure"]);
    expect(await survives()).toEqual(["token-one", "0", "0", "1"]);
    // A successor attempt whose exchange failed does the same.
    const successor: Array<{ directory: string; remainingSeconds: number }>[] = [];
    await materializeRunCredentials(session as never, empty, {
      sessionId,
      attemptId: crypto.randomUUID(),
      executionGeneration: 2,
      pruneOtherAttempts: true,
      prunePreviousGenerations: true,
      ...keep,
      onKept: (kept) => successor.push(kept),
    });
    expect(successor[0]!.map((kept) => kept.directory)).toEqual(["azure"]);
    expect(successor[0]![0]!.remainingSeconds).toBeGreaterThan(3_500);
    expect(await survives()).toEqual(["token-one", "0", "0", "1"]);
    // Too little time left, or no usable expiry: nothing is carried over.
    for (const expiry of [expiresAt(300), "soon", null]) {
      await materializeRunCredentials(
        session as never,
        {
          ...withGcp,
          files: [
            ...withGcp.files,
            ...(expiry === null
              ? []
              : [
                  {
                    path: "azure/expires-at",
                    content: expiry,
                    mode: "0400" as const,
                    renewable: true,
                  },
                ]),
          ],
        },
        {
          sessionId,
          attemptId: crypto.randomUUID(),
          executionGeneration: 3,
          pruneOtherAttempts: true,
        },
      );
      const none: Array<{ directory: string; remainingSeconds: number }>[] = [];
      await materializeRunCredentials(session as never, empty, {
        sessionId,
        attemptId: crypto.randomUUID(),
        executionGeneration: 4,
        pruneOtherAttempts: true,
        prunePreviousGenerations: true,
        ...keep,
        onKept: (kept) => none.push(kept),
      });
      expect(none).toEqual([[]]);
      const gone = await session.exec({
        cmd: `test -e ${root}/live/files/azure; echo $?`,
      });
      expect(gone.stdout.trim()).toBe("1");
    }
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${fakeDirectory}` });
  });

  test("material without an Azure federated token leaves az and PATH alone", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    await materializeRunCredentials(
      session as never,
      normalizeRunCredentialsResolution(resolution(), expected),
      { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 },
    );
    const wrapped = withRunCredentialsSession(session, sessionId);
    const result = await wrapped.exec({
      cmd: `printf '%s|%s' "$PATH" "\${AZURE_CONFIG_DIR-unset}"`,
    });
    expect(result.stdout).not.toContain(runCredentialRoot(sessionId));
    expect(result.stdout).toEndWith("|unset");
    await clearRunCredentials(session as never, sessionId);
  });

  test("a GCP identity puts gcloud first on PATH, which runs the box's gcloud or the one installed for the box, and goes with GCP", async () => {
    const session = await makeBox();
    const sessionId = crypto.randomUUID();
    const root = runCredentialRoot(sessionId);
    const { fakeDirectory, azure } = await installFakeAz(session, sessionId);
    const directory = `/tmp/opengeni-no-gcloud-${sessionId}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find flock grep id mkdir mv readlink rm rmdir sha256sum sleep timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/real ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        `printf '%s\\n' '#!/bin/sh' 'printf "box:%s" "$*"' > ${directory}/real/gcloud`,
        `printf '%s\\n' '#!/bin/sh' 'printf "installed:%s:%s" "$*" "$CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE"' > ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin/gcloud`,
        `chmod 0755 ${directory}/real/gcloud ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}/bin/gcloud`,
        `chmod 0700 ${cache}`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const withAzure = azure("token-one");
    const both = {
      ...withAzure,
      files: [
        ...withAzure.files,
        {
          path: "gcp/identity/credentials.json",
          content: "{}\n",
          mode: "0400" as const,
          renewable: true,
        },
      ],
      fileEnvironment: {
        ...withAzure.fileEnvironment,
        CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE: "gcp/identity/credentials.json",
      },
    };
    const options = { sessionId, attemptId: crypto.randomUUID(), executionGeneration: 1 };
    await materializeRunCredentials(session as never, both, options);
    const gcloud = async (args: string, path: string, prefix = "") =>
      await withRunCredentialsSession(session, sessionId).exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache}; ${prefix ? `${prefix}; ` : ""}PATH="\${PATH%%:*}:${path}${directory}/bin"; timeout 20 gcloud ${args}`,
      });
    // The box's own gcloud runs as it is.
    expect((await gcloud("version", `${directory}/real:`)).stdout).toBe("box:version");
    // Without one, the box's installed copy runs, with the identity.
    const installed = await gcloud("projects list", "");
    expect(installed.stdout).toBe(
      `installed:projects list:${root}/live/files/gcp/identity/credentials.json`,
    );
    // Neither installed nor the identity: nothing is installed.
    await session.exec({ cmd: `rm -rf ${cache}/${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}` });
    const none = await gcloud("version", "", "unset CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE");
    expect(none.exitCode).toBe(127);
    expect(none.stderr).toBe("gcloud: real command not found on PATH\n");
    expect((await session.exec({ cmd: `ls -A ${cache}` })).stdout).toBe("");

    // GCP goes: so does gcloud, and az stays.
    await materializeRunCredentials(session as never, azure("token-two"), {
      ...options,
      pruneSupersededGenerations: true,
    });
    const left = await session.exec({
      cmd: `test -e ${root}/bin/gcloud; echo $?; test -x ${root}/bin/az; echo $?`,
    });
    expect(left.stdout.trim().split("\n")).toEqual(["1", "0"]);
    // A background generation that recovers GCP puts gcloud back.
    expect(
      await materializeBackgroundRunCredentials(
        session as never,
        renewableRunCredentialMaterial(both)!,
        options,
      ),
    ).toBe("written");
    expect((await session.exec({ cmd: `test -x ${root}/bin/gcloud; echo $?` })).stdout.trim()).toBe(
      "0",
    );
    await clearRunCredentials(session as never, sessionId);
    await session.exec({ cmd: `rm -rf ${directory} ${fakeDirectory}` });
  });

  test("a gcloud install that fails ends the command with the reason, then waits a minute to retry", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-fail-${crypto.randomUUID()}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find grep id mkdir mv readlink rm sha256sum sleep tail timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/wrapper`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        // A download that is not the pinned archive.
        `printf '%s\\n' '#!/bin/sh' 'while [ "$1" != -o ]; do shift; done' 'echo tampered > "$2"' > ${directory}/bin/curl`,
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const wrapper = `${directory}/wrapper/gcloud`;
    await session.exec({
      cmd: `cat > ${wrapper} <<'SH'\n${googleCloudCliWrapper()}SH\nchmod 0700 ${wrapper}`,
    });
    const run = async () =>
      await session.exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache} CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; PATH="${directory}/wrapper:${directory}/bin"; gcloud version`,
      });
    const first = await run();
    expect(first.exitCode).toBe(127);
    expect(first.stderr).toContain(
      `installing gcloud ${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION} from Google, once for this box`,
    );
    expect(first.stderr).toContain("the download does not match its pinned SHA-256.");
    const again = await run();
    expect(again.exitCode).toBe(127);
    expect(again.stderr).not.toContain("installing gcloud");
    expect(again.stderr).toContain("the download does not match its pinned SHA-256.");
    expect(
      (
        await session.exec({
          cmd: `ls -A ${cache} | grep -c -e stage -e '^${GOOGLE_CLOUD_CLI_ON_DEMAND_VERSION}$' || :`,
        })
      ).stdout.trim(),
    ).toBe("0");
    expect(GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("/workspace");
    expect(GOOGLE_CLOUD_CLI_ON_DEMAND_CACHE_DIRECTORIES).not.toContain("HOME");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("first gcloud commands that run together download once and share its failure", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-race-${crypto.randomUUID()}`;
    const cache = `${directory}/cache`;
    const commands =
      "sh cat chmod cut date dirname env find flock grep id mkdir mv readlink rm sha256sum sleep tail timeout uname";
    const prepared = await session.exec({
      cmd: [
        `mkdir -p ${directory}/bin ${directory}/wrapper`,
        `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
        // A slow download that is not the pinned archive, counting its runs.
        `printf '%s\\n' '#!/bin/sh' 'echo run >> ${directory}/downloads' 'sleep 2' 'while [ "$1" != -o ]; do shift; done' 'echo tampered > "$2"' > ${directory}/bin/curl`,
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    expect(prepared.exitCode).toBe(0);
    const wrapper = `${directory}/wrapper/gcloud`;
    await session.exec({
      cmd: `cat > ${wrapper} <<'SH'\n${googleCloudCliWrapper()}SH\nchmod 0700 ${wrapper}`,
    });
    const run = async (index: number) =>
      await session.exec({
        cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${cache} CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; PATH="${directory}/wrapper:${directory}/bin"; sleep 0.${index}; gcloud version`,
      });
    const results = await Promise.all([run(0), run(2), run(4)]);
    for (const result of results) {
      expect(result.exitCode).toBe(127);
      expect(result.stderr).toContain("the download does not match its pinned SHA-256.");
    }
    expect(results.filter((result) => result.stderr.includes("installing gcloud"))).toHaveLength(1);
    expect((await session.exec({ cmd: `wc -l < ${directory}/downloads` })).stdout.trim()).toBe("1");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("gcloud installed on first use runs on the box's python3 even under a path with a space", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-python-${crypto.randomUUID()}`;
    const python = `${directory}/Python 3/bin/python3`;
    const run = await withLocalGcloudArchive(session, directory, python);
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBe(`python:${python}`);
    const again = await run();
    expect(again.exitCode).toBe(0);
    expect(again.stderr).toBe("");
    expect(again.stdout).toBe(`python:${python}`);
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a slow python3 check counts toward the gcloud install deadline", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-slow-python-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      "sleep 4",
    );
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    // On a box without timeout it says why instead of installing unbounded.
    await session.exec({ cmd: `rm -rf ${directory}/cache; rm -f ${directory}/bin/timeout` });
    const bare = await run();
    expect(bare.exitCode).toBe(127);
    expect(bare.stderr).toBe(
      "gcloud: The Google Cloud CLI is not installed, and Opengeni needs the timeout command (coreutils) to install it.\nInstall it from https://cloud.google.com/sdk/docs/install\n",
    );
    await session.exec({ cmd: `sleep 3; rm -rf ${directory}` });
  });

  test("gcloud's install deadline ends a python3 that ignores TERM, and what it started", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-term-python-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      `trap "" TERM; sleep 30 & echo $! > ${directory}/child; wait`,
    );
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    // The process it started went with it.
    const child = await session.exec({
      cmd: `kill -0 "$(cat ${directory}/child)" 2>/dev/null && echo running || echo gone`,
    });
    expect(child.stdout.trim()).toBe("gone");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a gcloud download that ends on TERM takes the child it left ignoring TERM with it", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-term-child-${crypto.randomUUID()}`;
    const run = await withLocalGcloudArchive(session, directory, `${directory}/python/python3`);
    // curl ends on TERM; the child it started ignores TERM and keeps its output open.
    await session.exec({
      cmd: [
        `cat > ${directory}/bin/curl <<'SH'`,
        "#!/bin/sh",
        `(trap "" TERM; exec sleep 30) & echo $! > ${directory}/child`,
        'trap "exit 1" TERM',
        "sleep 30 & wait",
        "SH",
        `chmod 0755 ${directory}/bin/curl`,
      ].join("\n"),
    });
    const started = Date.now();
    const result = await run("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(result.exitCode).toBe(127);
    expect(result.stderr).toContain(
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.",
    );
    const child = await session.exec({
      cmd: `kill -0 "$(cat ${directory}/child)" 2>/dev/null && echo running || echo gone`,
    });
    expect(child.stdout.trim()).toBe("gone");
    await session.exec({ cmd: `rm -rf ${directory}` });
  });

  test("a gcloud unpack or first run that takes the rest of the budget says it timed out", async () => {
    const session = await makeBox();
    const directory = `/tmp/opengeni-gcloud-slow-steps-${crypto.randomUUID()}`;
    const timedOut =
      "gcloud: Opengeni could not install the Google Cloud CLI: it did not finish within 2 seconds.\nInstall it from https://cloud.google.com/sdk/docs/install\n";
    // A slow first run of the unpacked CLI.
    const slowRun = await withLocalGcloudArchive(
      session,
      directory,
      `${directory}/python/python3`,
      ":",
      "sleep 4",
    );
    const ran = await slowRun("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(ran.exitCode).toBe(127);
    expect(ran.stderr).toContain(timedOut);
    expect(ran.stderr).not.toMatch(/could not be unpacked|does not run/);
    // A slow unpack.
    await session.exec({
      cmd: [
        `rm -rf ${directory}/cache`,
        `real_tar="$(readlink -f ${directory}/bin/tar)" && rm -f ${directory}/bin/tar`,
        `printf '%s\\n' '#!/bin/sh' 'sleep 4' "exec $real_tar \\"\\$@\\"" > ${directory}/bin/tar`,
        `chmod 0755 ${directory}/bin/tar`,
      ].join("\n"),
    });
    const unpacked = await slowRun("export OPENGENI_GOOGLE_CLOUD_CLI_INSTALL_SECONDS=2");
    expect(unpacked.exitCode).toBe(127);
    expect(unpacked.stderr).toContain(timedOut);
    expect(unpacked.stderr).not.toMatch(/could not be unpacked|does not run/);
    await session.exec({ cmd: `rm -rf ${directory}` });
  });
});

/**
 * A gcloud wrapper whose pinned archive is a local stand-in for the CLI that
 * prints the Python it was given, with only `python` as python3 on PATH.
 */
async function withLocalGcloudArchive(
  session: LiveLocalSession,
  directory: string,
  python: string,
  pythonPrelude = ":",
  gcloudPrelude = ":",
): Promise<(prefix?: string) => Promise<{ exitCode: number; stdout: string; stderr: string }>> {
  const pythonDirectory = python.slice(0, python.lastIndexOf("/"));
  const commands =
    "sh cat chmod cut date dirname env find flock grep gzip id mkdir mktemp mv readlink rm sed sha256sum sleep tail tar timeout uname";
  const prepared = await session.exec({
    cmd: [
      `real_python="$(command -v python3)" || exit 1`,
      `mkdir -p ${directory}/bin ${directory}/wrapper "${pythonDirectory}" ${directory}/archive/google-cloud-sdk/bin`,
      `for name in ${commands}; do found="$(command -v "$name")" && ln -s "$found" ${directory}/bin/"$name" || exit 1; done`,
      `printf '%s\\n' '#!/bin/sh' '${pythonPrelude}' "exec \\"$real_python\\" \\"\\$@\\"" > "${python}"`,
      `printf '%s\\n' '#!/bin/sh' '${gcloudPrelude}' 'printf "python:%s" "$CLOUDSDK_PYTHON"' > ${directory}/archive/google-cloud-sdk/bin/gcloud`,
      `chmod 0755 "${python}" ${directory}/archive/google-cloud-sdk/bin/gcloud`,
      `tar -czf ${directory}/gcloud.tar.gz -C ${directory}/archive google-cloud-sdk`,
      `printf '%s\\n' '#!/bin/sh' 'while [ "$1" != -o ]; do shift; done' 'cat ${directory}/gcloud.tar.gz > "$2"' > ${directory}/bin/curl`,
      `chmod 0755 ${directory}/bin/curl`,
      `sha256sum ${directory}/gcloud.tar.gz | cut -d ' ' -f 1`,
    ].join("\n"),
  });
  expect(prepared.exitCode).toBe(0);
  const sha = prepared.stdout.trim();
  // The test archive stands in for the pinned one.
  const script = googleCloudCliWrapper()
    .replace(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.x86_64, sha)
    .replace(GOOGLE_CLOUD_CLI_ON_DEMAND_ARCHIVES.arm, sha);
  const wrapper = `${directory}/wrapper/gcloud`;
  await session.exec({ cmd: `cat > ${wrapper} <<'SH'\n${script}SH\nchmod 0700 ${wrapper}` });
  return async (prefix = ":") =>
    await session.exec({
      cmd: `export OPENGENI_GOOGLE_CLOUD_CLI_CACHE=${directory}/cache CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE=/dev/null; unset CLOUDSDK_PYTHON; ${prefix}; PATH="${directory}/wrapper:${pythonDirectory}:${directory}/bin"; gcloud version`,
    });
}
