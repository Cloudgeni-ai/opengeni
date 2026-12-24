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

export function gitCredentialBindingTokenRefreshCommand(
  bindings: GitCredentialBindingSeed[],
  stagedSeeds: StagedGitCredentialBindingSeed[] = [],
  options: {
    /** The chat whose tokens these are (gitSessionKey); renews into its directory. */
    gitSessionKey?: string;
  } = {},
): string {
  const seedPrefix = gitCredentialBindingSeedExportPrefix(bindings);
  if (!seedPrefix && stagedSeeds.length === 0 && !bindings.some((binding) => binding.unavailable)) {
    return "";
  }
  return [
    "set +x",
    seedPrefix,
    "set -eu",
    ...sandboxGitProvisioningGuardLines(),
    'export HOME="${HOME:-/workspace}"',
    ...platformGitCredentialSetupLines(),
    ...(options.gitSessionKey ? [gitSessionDirectoryExport(options.gitSessionKey)] : []),
    ...gitCredentialTokenWriterCommandLines(bindings, stagedSeeds),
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
  } = {},
): Promise<void> {
  const { editor, staged } = await stageGitHttpBrokerBindingSeeds(session, bindings, options.runAs);
  try {
    const command = gitCredentialBindingTokenRefreshCommand(bindings, staged, {
      ...(options.gitSessionKey ? { gitSessionKey: options.gitSessionKey } : {}),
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
