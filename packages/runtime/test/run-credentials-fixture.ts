// Shared by the run-credential tests that drive a real local box.
import { expect } from "bun:test";
import { testSettings } from "@opengeni/testing/settings";
import type { RunCredentialsResolution } from "@opengeni/contracts";
import { normalizeRunCredentialsResolution, withRunCredentialsSession } from "../src/sandbox";
import { createSandboxClientForBackend } from "../src/index";

export const expected = {
  accountId: "account-a",
  workspaceId: "workspace-a",
  sessionId: "session-a",
};

export function resolution(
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

export type LiveLocalSession = {
  state: { manifest?: { entries?: Record<string, unknown> } };
  exec: (args: { cmd: string }) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;
  execCommand?: (args: { cmd: string }) => Promise<string>;
  close: () => Promise<void>;
};

const liveSessions: LiveLocalSession[] = [];

export async function makeBox(): Promise<LiveLocalSession> {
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

export async function closeLiveBoxes(): Promise<void> {
  for (const session of liveSessions.splice(0)) {
    await session.close().catch(() => undefined);
  }
}

// A stand-in for the real az, later on PATH as an installed CLI is, behind
// a wrapper like the box's Git CLI wrapper that runs the first other az.
export async function installFakeAz(session: LiveLocalSession, sessionId: string) {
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
