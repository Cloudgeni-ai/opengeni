import { gitSessionDirectoryExport } from "../sandbox";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleCommandRunner,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "../sandbox-setup/lifecycle-hooks";
import { platformGitCredentialSetupLines } from "../sandbox/platform-credentials";
import {
  cleanupStagedGitCredentialSeeds,
  gitCredentialBindingSeedExportPrefix,
  stageGitHttpBrokerBindingSeeds,
} from "./broker-credential-delivery";
import type {
  GitCredentialBindingSeed,
  GitCredentialTokenWriterSession,
  StagedGitCredentialBindingSeed,
} from "./credential-seeds";
import {
  sandboxGitProvisioningCommand,
  sandboxGitProvisioningGuardLines,
} from "./provisioning-guard";
import { gitCredentialTokenWriterCommandLines } from "./token-writer";

/** Tokens, the reasons written instead of them, and halves of an interrupted write. */
const REMOVE_CHAT_TOKENS_LINE =
  'rm -f -- "$OPENGENI_GIT_SESSION_DIR"/*-token "$OPENGENI_GIT_SESSION_DIR"/*-token-missing "$OPENGENI_GIT_SESSION_DIR"/*-token.tmp.*';

export function gitCredentialBindingTokenRefreshCommand(
  bindings: GitCredentialBindingSeed[],
  stagedSeeds: StagedGitCredentialBindingSeed[] = [],
  options: {
    /** The chat whose tokens these are (gitSessionKey); renews into its directory. */
    gitSessionKey?: string;
    /** First remove every token the chat's directory holds (needs `gitSessionKey`). */
    replaceChatTokens?: boolean;
  } = {},
): string {
  const seedPrefix = gitCredentialBindingSeedExportPrefix(bindings);
  const writes =
    seedPrefix !== "" || stagedSeeds.length > 0 || bindings.some((binding) => binding.unavailable);
  const replaces = options.replaceChatTokens === true && options.gitSessionKey !== undefined;
  if (!writes && !replaces) return "";
  return [
    "set +x",
    seedPrefix,
    "set -eu",
    ...sandboxGitProvisioningGuardLines(),
    'export HOME="${HOME:-/workspace}"',
    ...platformGitCredentialSetupLines(),
    ...(options.gitSessionKey ? [gitSessionDirectoryExport(options.gitSessionKey)] : []),
    ...(replaces ? [REMOVE_CHAT_TOKENS_LINE] : []),
    ...(writes ? gitCredentialTokenWriterCommandLines(bindings, stagedSeeds) : []),
  ].join("\n");
}

export async function refreshGitCredentialBindingTokenFiles(
  session: GitCredentialTokenWriterSession,
  bindings: GitCredentialBindingSeed[],
  options: {
    runAs?: string;
    commandRunner?: SandboxLifecycleCommandRunner;
    /** The chat whose tokens these are (gitSessionKey). */
    gitSessionKey?: string;
    /** First remove every token the chat's directory holds (needs `gitSessionKey`). */
    replaceChatTokens?: boolean;
  } = {},
): Promise<void> {
  const { editor, staged } = await stageGitHttpBrokerBindingSeeds(session, bindings, options.runAs);
  try {
    const command = gitCredentialBindingTokenRefreshCommand(bindings, staged, {
      ...(options.gitSessionKey ? { gitSessionKey: options.gitSessionKey } : {}),
      ...(options.replaceChatTokens ? { replaceChatTokens: true } : {}),
    });
    if (!command) return;
    const args = {
      cmd: sandboxGitProvisioningCommand(command),
      workdir: "/workspace",
      ...(options.runAs ? { runAs: options.runAs } : {}),
      yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
      maxOutputTokens: 4_000,
    };
    assertSandboxCommandSucceeded(
      await runSandboxLifecycleCommand(session, args, options.commandRunner),
      "Git credential binding refresh",
    );
  } finally {
    if (editor) await cleanupStagedGitCredentialSeeds(editor, staged);
  }
}
