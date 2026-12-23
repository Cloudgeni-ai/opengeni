import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import type { NormalizedRuntimeEvent } from "../run-events";
import type { ManagedCodemodeClientDownload } from "../sandbox/codemode-client";
import {
  sandboxCommandExitCode,
  sandboxCommandOutput,
  sandboxCommandStillRunning,
} from "../sandbox/command-result";
import { SandboxLifecycleCommandExitError } from "../sandbox/lifecycle-command-error";
import { withSandboxOperationPurpose } from "../sandbox/operation-purpose";
import {
  type OwnedBoxRepairReport,
  ownedBoxRepairCommand,
  ownedBoxRepairHost,
  parseOwnedBoxRepairOutput,
} from "../sandbox/owned-box-repair";
import {
  type TurnSandboxCommandArgs,
  TurnSandboxCommandCancelledError,
  type TurnSandboxCommandSession,
} from "../sandbox/turn-tool-cancellation/types";

export const SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS = 120_000;

export type SandboxLifecycleHookPhase = "beforeAgentStart";

export type SandboxLifecycleCommandRunner = (
  session: TurnSandboxCommandSession,
  args: TurnSandboxCommandArgs,
) => Promise<unknown>;

export type SandboxLifecycleHookContext = {
  environment: Record<string, string>;
  /** Host-only startup observation; never projected into model context. */
  measureSetup?: (
    phase: "client_readiness" | "credential_seed" | "credential_hooks" | "artifact_runtime",
    work: () => Promise<void>,
  ) => Promise<void>;
  onRuntimeEvent?: (event: NormalizedRuntimeEvent) => Promise<void> | void;
  runAs?: string;
  // TOKEN-BROKER (B1): back-compat GitHub alias for gitTokenSeeds.github.
  gitTokenSeed?: string;
  // Provider tokens to seed into box token FILES before repository clone/setup
  // runs. Direct tokens retain the off-manifest setup prefix; smart-Git broker
  // bearers use the private editor/file ingress and never enter command text.
  gitTokenSeeds?: GitTokenSeeds;
  gitCredentialBindings?: GitCredentialBindingSeed[];
  /**
   * The chat these credentials belong to (sandbox/git-session.ts gitSessionKey).
   * Its Git credential files go to its own directory, so chats sharing the box
   * keep their own.
   */
  gitSessionKey?: string;
  codemodeTokenSeed?: string;
  codemodeTokenFile?: string;
  /** The backend the commands run on; where a Codemode bearer goes when no
   *  `codemodeTokenFile` names one. */
  sandboxBackend?: Settings["sandboxBackend"];
  codemodeClientDownload?: ManagedCodemodeClientDownload;
  // M3: the rig setup descriptor for the rig-setup hook (the script + marker
  // version id + the rig's own timeout). Present only on a rig-bound turn.
  rigSetup?: RigSetupDescriptor;
  /**
   * Wraps the one command that runs the rig's setup script, the only setup
   * step that runs the person's own commands. Its read-only marker probe and
   * the staging of a large script run outside it, so a caller can tell a
   * setup that never started the script (safe to run again) from one whose
   * script may have run.
   */
  runRigSetupScript?: <T>(run: () => Promise<T>) => Promise<T>;
  commandRunner?: SandboxLifecycleCommandRunner;
  /**
   * Model-facing text a hook needs the agent to read, such as where a
   * repository folder was moved aside. Delivered with the turn's input when
   * setup runs before the model, otherwise with the next tool result.
   */
  onSetupNotice?: (notice: string) => void;
};

/**
 * Check a compute box's clock and resolver against the worker and repair what
 * is broken (see sandbox/owned-box-repair). Best effort: a failed check never
 * fails setup, but a Steer/Pause cancellation still stops it.
 */
export async function repairOwnedComputeBox(
  session: SandboxSessionLike,
  environment: Record<string, string>,
  commandRunner?: SandboxLifecycleCommandRunner,
): Promise<OwnedBoxRepairReport | null> {
  let result: unknown;
  try {
    result = await withSandboxOperationPurpose("box_repair", () =>
      runSandboxLifecycleCommand(
        session,
        {
          cmd: ownedBoxRepairCommand({
            workerEpochSeconds: Date.now() / 1000,
            host: ownedBoxRepairHost(environment),
          }),
          workdir: "/workspace",
          yieldTimeMs: 30_000,
          maxOutputTokens: 1_000,
        },
        commandRunner,
      ),
    );
  } catch (error) {
    if (error instanceof TurnSandboxCommandCancelledError) throw error;
    console.warn("[sandbox] workspace machine clock and DNS check failed", {
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    });
    return null;
  }
  const report = parseOwnedBoxRepairOutput(sandboxCommandOutput(result));
  if (report.clock || report.dns) {
    console.warn("[sandbox] workspace machine clock or DNS was broken before the turn", report);
  }
  return report;
}

export async function runSandboxLifecycleCommand(
  session: SandboxSessionLike,
  args: TurnSandboxCommandArgs,
  commandRunner?: SandboxLifecycleCommandRunner,
): Promise<unknown> {
  if (commandRunner) {
    return await commandRunner(session as TurnSandboxCommandSession, args);
  }
  if (session.exec) return await session.exec(args);
  if (session.execCommand) return await session.execCommand(args);
  throw new Error("Sandbox session does not support command execution");
}

// M3: everything the rig-setup hook needs to run the frozen rig version's setup
// script exactly once per box. `versionId` retains the legacy idempotence marker
// while `contentHash` lets a verified provider image prove setup for the future
// promoted version before its UUID exists. `timeoutMs` is the rig-specific
// budget (settings.rigSetupTimeoutMs), NOT the 120s lifecycle default.
export type RigSetupDescriptor = {
  rigId: string;
  versionId: string;
  rigName: string;
  script: string;
  timeoutMs: number;
  contentHash?: string;
  /** Exact provider image selected only after the existing content, source,
   * provider-binding, and independent cold-boot checks all pass. */
  verifiedProviderImageId?: string;
};

export type SandboxLifecycleHook = {
  id: string;
  phase: SandboxLifecycleHookPhase;
  shouldRun?: (context: SandboxLifecycleHookContext) => boolean;
  /** The hook neither depends on nor affects any other hook, so it may run
   * concurrently with them. Hooks without this flag keep their relative order. */
  independent?: boolean;
  run: (session: SandboxSessionLike, context: SandboxLifecycleHookContext) => Promise<void>;
};

export function assertSandboxCommandSucceeded(result: unknown, operation: string): void {
  const output = sandboxCommandOutput(result);
  if (sandboxCommandStillRunning(result)) {
    throw new Error(
      `${operation} did not finish before the lifecycle command timeout${output ? `:\n${output}` : ""}`,
    );
  }
  const exitCode = sandboxCommandExitCode(result);
  if (exitCode !== null && exitCode !== 0) {
    throw new SandboxLifecycleCommandExitError(
      `${operation} failed with exit code ${exitCode}${output ? `:\n${output}` : ""}`,
      exitCode,
      output,
    );
  }
  if (exitCode === null) {
    throw new Error(output || `${operation} did not return a command exit code`);
  }
}
