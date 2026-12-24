import type { SandboxSessionLike } from "@openai/agents/sandbox";
import { type ResourceRef, resourceMountPath } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  cleanupStagedGitCredentialSeeds,
  gitCredentialBindingSeedExportPrefix,
  stageGitHttpBrokerBindingSeeds,
} from "../git/broker-credential-delivery";
import {
  gitTokenSeedExportPrefix,
  runtimeGitHttpBrokerRouteDescriptors,
  unavailableRepositories,
} from "../git/credential-bindings";
import type { GitTokenSeeds } from "../git/credential-seeds";
import { personalGitHubGatewayDescriptor } from "../git/personal-github";
import { sandboxGitProvisioningCommand } from "../git/provisioning-guard";
import { gitSessionDirectoryExport } from "../sandbox";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "../sandbox-setup/lifecycle-hooks";
import {
  REPOSITORY_SETUP_ONE_SHOT_PAYLOAD_ROOT,
  REPOSITORY_SETUP_SELF_INSTALL_MAX_BYTES,
  RIG_SETUP_INLINE_COMMAND_MAX_BYTES,
  repositorySetupOneShotCommand,
  repositorySetupProgramLauncher,
  repositorySetupProgramMissing,
  repositorySetupProgramPath,
  stageRigSetupScript,
} from "../sandbox-setup/rig-setup";
import { shellQuote } from "../sandbox-setup/shell-quote";
import { sandboxCommandExitCode, sandboxCommandOutput } from "../sandbox/command-result";
import { repositoryCloneCommand } from "./clone-command";
import {
  type RecoveredRepositoryFolder,
  SKIPPED_OPTIONAL_REPOSITORY_PREFIX,
  recoveredRepositoriesPayload,
  recoveredRepositoryFolders,
  recoveredRepositoryFoldersNote,
  repositoryRecoveryNoticeToken,
} from "./recovered-folders";

const GH_GATEWAY_KIT_SEED_ENV = "OPENGENI_GH_GATEWAY_KIT_SEED";

/**
 * The optional repositories the clone script reported as skipped, as their
 * workspace-relative mount paths. Only this hook's own optional resources
 * count, so repository output can never add an entry.
 */
function skippedOptionalRepositoryPaths(
  output: string,
  resources: Extract<ResourceRef, { kind: "repository" }>[],
): string[] {
  const optionalPaths = new Set(
    resources
      .filter((resource) => resource.optional === true)
      .map((resource) => resourceMountPath(resource)),
  );
  if (optionalPaths.size === 0) return [];
  const skipped = new Set<string>();
  for (const line of output.split("\n")) {
    const start = line.indexOf(SKIPPED_OPTIONAL_REPOSITORY_PREFIX);
    if (start < 0) continue;
    const rest = line.slice(start + SKIPPED_OPTIONAL_REPOSITORY_PREFIX.length);
    for (const path of optionalPaths) {
      if (rest.startsWith(`${path} (`)) skipped.add(path);
    }
  }
  return [...skipped].sort();
}

/** Tells the model which repositories this turn has no Git access to, and why. */
function unavailableRepositoriesNote(
  unavailable: ReadonlyMap<Extract<ResourceRef, { kind: "repository" }>, string>,
): string {
  const byReason = new Map<string, string[]>();
  for (const [resource, reason] of unavailable) {
    const folders = byReason.get(reason) ?? [];
    folders.push(`/workspace/${resourceMountPath(resource)}`);
    byReason.set(reason, folders);
  }
  return [...byReason]
    .map(
      ([reason, folders]) =>
        `Not cloned or updated in this turn: ${folders.sort().join(", ")}. ${reason}`,
    )
    .join("\n");
}

export async function runRepositoryCloneHook(
  session: SandboxSessionLike,
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  context: SandboxLifecycleHookContext = { environment: {} },
  /** Test seam: the per-repository optional clone bound, in seconds. */
  options: {
    optionalCloneTimeoutSeconds?: number;
    /** Test seam: waits before each retry of a failed broker seed write. */
    brokerSeedRetryDelaysMs?: readonly number[];
  } = {},
): Promise<void> {
  const payload = {
    name: "repository-clone",
    repositoryCount: resources.length,
  };
  await context.onRuntimeEvent?.({
    type: "sandbox.operation.started",
    payload,
  });
  let stagedBrokerSeeds: Awaited<ReturnType<typeof stageGitHttpBrokerBindingSeeds>> = {
    editor: null,
    staged: [],
    ghGatewayKit: null,
  };
  let stagedCloneScript: string | null = null;
  // A successful program has moved every staged broker seed into its token file.
  let brokerSeedsConsumed = false;
  let recoveredFolders: RecoveredRepositoryFolder[] = [];
  try {
    // Direct provider tokens retain the established off-manifest per-exec seed.
    // Smart-Git broker bearers take a stricter path: stage opaque bytes through
    // the sandbox editor, then let a token-free command atomically move them into
    // the stable binding file. No broker bearer enters command text or argv.
    const gitTokenSeeds = {
      ...(context.gitTokenSeeds ?? {}),
      ...(context.gitTokenSeed ? { github: context.gitTokenSeed } : {}),
    } satisfies GitTokenSeeds;
    const gitCredentialBindings = context.gitCredentialBindings ?? [];
    stagedBrokerSeeds = await stageGitHttpBrokerBindingSeeds(
      session,
      gitCredentialBindings,
      context.runAs,
      {
        ghGatewayKit:
          personalGitHubGatewayDescriptor(
            runtimeGitHttpBrokerRouteDescriptors(resources, gitCredentialBindings),
          ) !== null,
        ...(options.brokerSeedRetryDelaysMs
          ? { retryDelaysMs: options.brokerSeedRetryDelaysMs }
          : {}),
      },
    );
    const unavailable = unavailableRepositories(resources, gitCredentialBindings);
    if (unavailable.size > 0) {
      console.warn("[sandbox] repositories without Your GitHub access were not cloned or updated", {
        unavailableCount: unavailable.size,
        repositoryCount: resources.length,
      });
      context.onSetupNotice?.(unavailableRepositoriesNote(unavailable));
    }
    // Per run, inline with the seeds, so the staged program stays reusable.
    const noticeToken = repositoryRecoveryNoticeToken();
    // With no broker seed to name, the program is reusable: only the kit's
    // random path changes per run, so it goes inline too.
    const kitSeedInline = stagedBrokerSeeds.staged.length === 0 && stagedBrokerSeeds.ghGatewayKit;
    const seedPrefix = [
      ...(kitSeedInline ? [`export ${GH_GATEWAY_KIT_SEED_ENV}=${shellQuote(kitSeedInline)}`] : []),
      gitTokenSeedExportPrefix(gitTokenSeeds),
      gitCredentialBindingSeedExportPrefix(gitCredentialBindings),
      `export OPENGENI_REPOSITORY_NOTICE_TOKEN=${noticeToken}`,
      // The chat's own credential directory; per run, so the program stays shared.
      ...(context.gitSessionKey ? [gitSessionDirectoryExport(context.gitSessionKey)] : []),
    ]
      .filter(Boolean)
      .join("\n");
    const cloneCommand = repositoryCloneCommand(
      resources,
      gitCredentialBindings,
      stagedBrokerSeeds.staged,
      {
        ...options,
        ghGatewayKitSeed: kitSeedInline
          ? { env: GH_GATEWAY_KIT_SEED_ENV }
          : stagedBrokerSeeds.ghGatewayKit,
      },
    );
    const runClone = (cmd: string) =>
      runSandboxLifecycleCommand(
        session,
        {
          cmd,
          workdir: "/workspace",
          ...(context.runAs ? { runAs: context.runAs } : {}),
          yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
          maxOutputTokens: 20_000,
        },
        context.commandRunner,
      );
    const inlineCommand = sandboxGitProvisioningCommand(
      seedPrefix ? `${seedPrefix}\n${cloneCommand}` : cloneCommand,
    );
    let result: unknown;
    if (Buffer.byteLength(inlineCommand, "utf8") <= RIG_SETUP_INLINE_COMMAND_MAX_BYTES) {
      result = await runClone(inlineCommand);
    } else {
      // SDK setup wraps run-as commands and cancellation expands them, so a
      // large clone program cannot ride inline. Stage the token-free program
      // once per box under its content hash (inside the persisted workspace
      // state, so restored boxes keep it) and pass only this turn's seeds
      // inline. A box that already has the verified program clones (or skips
      // present repositories) in ONE command instead of re-staging the whole
      // program through several round trips on every turn.
      const program = sandboxGitProvisioningCommand(cloneCommand);
      const programPath = repositorySetupProgramPath(program, context.runAs);
      const plainLauncher = repositorySetupProgramLauncher(program, programPath, seedPrefix);
      // A fresh box would otherwise pay probe, bootstrap, chunk and decode
      // round trips before cloning; carry the compressed program when it fits.
      const selfInstallingLauncher = repositorySetupProgramLauncher(
        program,
        programPath,
        seedPrefix,
        {
          gzipBase64: gzipSync(Buffer.from(program, "utf8")).toString("base64"),
        },
      );
      const launcher =
        Buffer.byteLength(selfInstallingLauncher, "utf8") <= REPOSITORY_SETUP_SELF_INSTALL_MAX_BYTES
          ? selfInstallingLauncher
          : plainLauncher;
      // Per-turn staging of the complete (seeded) program remains the fallback
      // when the seeds alone are too large to ride inline, or when the
      // persisted program cannot be installed and verified on this box.
      const stageForThisTurn = async () => {
        // One round trip when the compressed program fits: decode it into a
        // private temporary file, run it, and remove it in the same command.
        const oneShotPath = `${REPOSITORY_SETUP_ONE_SHOT_PAYLOAD_ROOT}/${randomUUID()}.sh`;
        const oneShot = repositorySetupOneShotCommand(inlineCommand, oneShotPath);
        if (oneShot) {
          // Until the command reports an exit, the box may still hold the file.
          stagedCloneScript = oneShotPath;
          const attempt = await runClone(oneShot);
          if (sandboxCommandExitCode(attempt) !== null) stagedCloneScript = null;
          if (!repositorySetupProgramMissing(attempt)) return attempt;
        }
        stagedCloneScript = await stageRigSetupScript(session, inlineCommand, context, {
          payloadRoot: REPOSITORY_SETUP_ONE_SHOT_PAYLOAD_ROOT,
          label: "Repository setup payload staging",
        });
        return await runClone(`exec /bin/sh ${shellQuote(stagedCloneScript)}`);
      };
      // A program that names this turn's random broker seed files is unique to
      // the turn and would never be reused, so it is not persisted.
      if (
        stagedBrokerSeeds.staged.length > 0 ||
        Buffer.byteLength(plainLauncher, "utf8") > RIG_SETUP_INLINE_COMMAND_MAX_BYTES
      ) {
        result = await stageForThisTurn();
      } else {
        result = await runClone(launcher);
        if (repositorySetupProgramMissing(result)) {
          const installed = await stageRigSetupScript(session, program, context, {
            payloadPath: programPath,
            label: "Repository setup payload staging",
          }).then(
            () => true,
            () => false,
          );
          result = installed ? await runClone(launcher) : null;
          if (!installed || repositorySetupProgramMissing(result)) {
            result = await stageForThisTurn();
          }
        }
      }
    }
    // A folder moved aside stays moved even when a later clone fails, so the
    // model hears where it is either way.
    recoveredFolders = recoveredRepositoryFolders(
      sandboxCommandOutput(result),
      resources,
      noticeToken,
    );
    if (recoveredFolders.length > 0) {
      console.warn("[sandbox] repository folders were moved aside before a fresh clone", {
        movedCount: recoveredFolders.length,
        repositoryCount: resources.length,
      });
      context.onSetupNotice?.(recoveredRepositoryFoldersNote(recoveredFolders));
    }
    assertSandboxCommandSucceeded(result, "Repository clone hook");
    brokerSeedsConsumed = true;
    const skippedOptionalRepositories = skippedOptionalRepositoryPaths(
      sandboxCommandOutput(result),
      resources,
    );
    if (skippedOptionalRepositories.length > 0) {
      console.warn("[sandbox] optional repository resources were not cloned", {
        skippedCount: skippedOptionalRepositories.length,
        repositoryCount: resources.length,
      });
    }
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.completed",
      payload: {
        ...payload,
        ...(skippedOptionalRepositories.length > 0 ? { skippedOptionalRepositories } : {}),
        ...recoveredRepositoriesPayload(recoveredFolders),
      },
    });
  } catch (error) {
    await context.onRuntimeEvent?.({
      type: "sandbox.operation.failed",
      payload: {
        ...payload,
        error: errorMessage(error),
        ...recoveredRepositoriesPayload(recoveredFolders),
      },
    });
    throw error;
  } finally {
    if (stagedCloneScript) {
      await runSandboxLifecycleCommand(
        session,
        {
          cmd: `rm -f ${shellQuote(stagedCloneScript)} ${shellQuote(`${stagedCloneScript}.b64`)}`,
          workdir: "/workspace",
          ...(context.runAs ? { runAs: context.runAs } : {}),
          yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
          maxOutputTokens: 1_000,
        },
        context.commandRunner,
      ).catch(() => undefined);
    }
    if (stagedBrokerSeeds.editor && !brokerSeedsConsumed) {
      await cleanupStagedGitCredentialSeeds(
        stagedBrokerSeeds.editor,
        stagedBrokerSeeds.staged,
        stagedBrokerSeeds.ghGatewayKit,
      );
    }
  }
}
