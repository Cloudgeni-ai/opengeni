import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import type { CodemodeTokenWriterSession } from "../git/credential-seeds";
import {
  installManagedCodemodeClient,
  loadManagedCodemodeClient,
} from "../sandbox/codemode-client";
import { expiredCodemodeTokenFileCleanupLines, shellCodemodePath } from "../sandbox/codemode-token";
import { withSandboxOperationPurpose } from "../sandbox/operation-purpose";
import {
  SANDBOX_CODEMODE_TOKEN_FILE,
  SANDBOX_PLATFORM_CREDENTIALS_DIR,
  ensurePlatformCredentialsDirectoryLines,
  legacyWorkspaceCodemodeTokenCleanupLines,
  legacyWorkspaceCredentialSweepLines,
  platformCredentialsBackend,
} from "../sandbox/platform-credentials";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleCommandRunner,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";
import { shellQuote } from "@opengeni/contracts/values";

export function codemodeTokenSeedCommand(
  options: {
    tokenFile?: string;
    legacyTokenFile?: string;
    /** Without `tokenFile`, a managed backend's default file is outside the
     *  workspace (sandbox/platform-credentials.ts). */
    sandboxBackend?: Settings["sandboxBackend"];
  } = {},
): string {
  return [
    "set +x",
    "set -eu",
    'export HOME="${HOME:-/workspace}"',
    // This command runs every turn: it also removes credential files an
    // earlier release left in the workspace, including Git ones when the
    // workspace has no repository to set up (sandbox/platform-credentials.ts).
    ...legacyWorkspaceCredentialSweepLines(),
    'if [ -n "${OPENGENI_CODEMODE_TOKEN_SEED:-}" ]; then',
    '  seed_umask="$(umask)"',
    "  umask 077",
    options.tokenFile
      ? `  token_file=${shellCodemodePath(options.tokenFile)}`
      : platformCredentialsBackend(options.sandboxBackend)
        ? `  token_file="\${OPENGENI_CODEMODE_TOKEN_FILE:-${SANDBOX_CODEMODE_TOKEN_FILE}}"`
        : '  token_file="${OPENGENI_CODEMODE_TOKEN_FILE:-$HOME/.opengeni/codemode-token}"',
    options.legacyTokenFile
      ? `  legacy_token_file=${shellCodemodePath(options.legacyTokenFile)}`
      : '  legacy_token_file=""',
    // The bearer lives outside the workspace (sandbox/platform-credentials.ts):
    // that directory must be this user's own, never a link.
    '  case "$token_file" in',
    `    ${shellCodemodePath(SANDBOX_PLATFORM_CREDENTIALS_DIR)}/*)`,
    ...ensurePlatformCredentialsDirectoryLines().map((line) => `      ${line}`),
    "      ;;",
    "  esac",
    ...legacyWorkspaceCodemodeTokenCleanupLines("token_file").map((line) => `  ${line}`),
    '  mkdir -p "$(dirname "$token_file")"',
    '  printf \'%s\' "$OPENGENI_CODEMODE_TOKEN_SEED" > "$token_file.tmp.$$"',
    '  mv -f "$token_file.tmp.$$" "$token_file"',
    '  if [ -n "$legacy_token_file" ] && [ "$legacy_token_file" != "$token_file" ]; then',
    '    rm -f -- "$legacy_token_file"',
    "  fi",
    // Each attempt writes only its own file; the expired files of earlier
    // attempts go once their bearers can no longer be used.
    ...(options.tokenFile ? expiredCodemodeTokenFileCleanupLines().map((line) => `  ${line}`) : []),
    '  umask "$seed_umask"',
    "fi",
  ].join("\n");
}

export async function runCodemodeTokenSeedHook(
  session: SandboxSessionLike,
  context: SandboxLifecycleHookContext,
): Promise<void> {
  if (!context.codemodeTokenSeed) {
    return;
  }
  const command = `set +x\nexport OPENGENI_CODEMODE_TOKEN_SEED=${shellQuote(context.codemodeTokenSeed)}\n${codemodeTokenSeedCommand(
    {
      ...(context.codemodeTokenFile ? { tokenFile: context.codemodeTokenFile } : {}),
      ...(context.codemodeTokenFile && context.environment.OPENGENI_CODEMODE_TOKEN_FILE
        ? { legacyTokenFile: context.environment.OPENGENI_CODEMODE_TOKEN_FILE }
        : {}),
      ...(context.sandboxBackend ? { sandboxBackend: context.sandboxBackend } : {}),
    },
  )}`;
  const result = await runSandboxLifecycleCommand(
    session,
    {
      cmd: command,
      workdir: "/workspace",
      ...(context.runAs ? { runAs: context.runAs } : {}),
      yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
      maxOutputTokens: 4_000,
    },
    context.commandRunner,
  );
  assertSandboxCommandSucceeded(result, "Codemode token seed hook");
}

export async function runManagedCodemodeClientHook(
  session: SandboxSessionLike,
  context: SandboxLifecycleHookContext,
): Promise<void> {
  const client = await loadManagedCodemodeClient();
  await withSandboxOperationPurpose("hook.codemode-client", () =>
    installManagedCodemodeClient(
      session,
      client,
      async (cmd) =>
        await runSandboxLifecycleCommand(
          session,
          {
            cmd,
            workdir: "/workspace",
            ...(context.runAs ? { runAs: context.runAs } : {}),
            yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
            maxOutputTokens: 1_000,
          },
          context.commandRunner,
        ),
      context.runAs,
      "/workspace",
      context.codemodeClientDownload,
    ),
  );
}

export async function refreshCodemodeTokenFile(
  session: CodemodeTokenWriterSession,
  token: string,
  options: {
    runAs?: string;
    commandRunner?: SandboxLifecycleCommandRunner;
    tokenFile?: string;
    legacyTokenFile?: string;
    sandboxBackend?: Settings["sandboxBackend"];
  } = {},
): Promise<void> {
  const command = `set +x\nexport OPENGENI_CODEMODE_TOKEN_SEED=${shellQuote(token)}\n${codemodeTokenSeedCommand(
    {
      ...(options.tokenFile ? { tokenFile: options.tokenFile } : {}),
      ...(options.legacyTokenFile ? { legacyTokenFile: options.legacyTokenFile } : {}),
      ...(options.sandboxBackend ? { sandboxBackend: options.sandboxBackend } : {}),
    },
  )}`;
  const result = await runSandboxLifecycleCommand(
    session,
    {
      cmd: command,
      workdir: "/workspace",
      ...(options.runAs ? { runAs: options.runAs } : {}),
      yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
      maxOutputTokens: 4_000,
    },
    options.commandRunner,
  );
  assertSandboxCommandSucceeded(result, "Codemode token refresh");
}
