import type { Agent } from "@openai/agents";
import type { Manifest, SandboxSessionLike } from "@openai/agents/sandbox";
import { type Settings, sandboxLifecycleHookIds } from "@opengeni/config";
import { createHash } from "node:crypto";
import {
  agentActiveSandboxBackend,
  agentCodemodeClientDownload,
  sandboxFileDownloadsForAgent,
} from "../agent/agent-state";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import type { PreparedAgentInput } from "../runs/run-input";
import {
  appendPreparedInputNote,
  appendSandboxFileDownloadFailureNote,
  sandboxSetupNoticeSink,
} from "../runs/turn-notices";
import { withGitSessionSession } from "../sandbox";
import {
  type SoftSetupFailure,
  softFailingSetupHooks,
  softSetupFailureNotice,
} from "../sandbox-setup-soft-failure";
import type { ManagedCodemodeClientDownload } from "../sandbox/codemode-client";
import { ownedBoxRepairNote } from "../sandbox/owned-box-repair";
import {
  codemodeTokenFileForAgent,
  codemodeTokenSeedForAgent,
  gitCredentialBindingsForAgent,
  gitSessionKeyForAgent,
  gitTokenSeedsForAgent,
  rigCredentialHooksForAgent,
  rigSetupDescriptorForAgent,
  sandboxArtifactRuntimeHooksForAgent,
  sandboxBackendForAgent,
  sandboxCodemodeTokenHooksForAgent,
  sandboxRepositoryCloneHooksForAgent,
  sandboxRigSetupHooksForAgent,
  unionCredentialHooks,
} from "./agent-hooks";
import { runBeforeAgentStartHooks, sandboxLifecycleHooksForIds } from "./before-agent-start";
import type { TurnToolCancellationFence } from "../sandbox/turn-tool-cancellation/types";
import { materializeSandboxFileDownloads } from "./file-downloads";
import {
  type SandboxLifecycleCommandRunner,
  type SandboxLifecycleHookContext,
  repairOwnedComputeBox,
} from "./lifecycle-hooks";
import { pinProvidedSessionManifestEnvironment } from "./manifest-refresh";

/**
 * The one-truth owned-path platform setup: the manifest-env pin (align the turn's
 * manifest to the live box's baked env + report drift, NEVER die on it) plus the
 * beforeAgentStart hooks (repository clone with B1 token/askpass seed, codemode
 * token seed, azure-cli-login) and signed-URL file materialization — all executed
 * DIRECTLY against the pinned, UN-proxied established box (the SDK never calls
 * client.create/resume for a provided session, so these decorations would never
 * fire on their own).
 *
 * Extracted verbatim from `runStream`'s owned branch so both the EAGER path
 * (runStream, before the run starts) and the LAZY path (the worker's first-op
 * provisioner, after the box is established) run the IDENTICAL setup. A pure
 * refactor for the eager path: same order, same gates, same idempotency
 * (clone skips a materialized tree, token seed overwrites — the desired per-turn
 * refresh, az login is idempotent). The connected-machine (selfhosted) branch
 * runs no platform setup against the user's real machine.
 *
 * `gitTokenSeedsOverride` lets the lazy provisioner pass its own freshly-minted
 * run-scoped provider tokens (minted at establish time, not turn start);
 * unset ⇒ read the seeds off the agent exactly as the eager path does.
 */
export async function runOwnedSandboxSetup(
  agent: Agent<any, any>,
  session: SandboxSessionLike,
  ownerSetupSession: SandboxSessionLike,
  opts: {
    settings: Settings;
    environment: Record<string, string>;
    preparedInput?: PreparedAgentInput;
    fileDownloadsMaterialized?: boolean;
    /** Setup steps the worker ran first that already failed softly (run
     * credential files), reported in the same notice as the hooks'. */
    priorSoftSetupFailures?: readonly SoftSetupFailure[];
    /** Lazy setup runs after SDK preparation has already observed the logical manifest. */
    recordLazyManifest?: boolean;
    onRuntimeEvent?: SandboxLifecycleHookContext["onRuntimeEvent"];
    gitTokenSeedsOverride?: GitTokenSeeds;
    gitTokenSeedOverride?: string;
    gitCredentialBindingsOverride?: GitCredentialBindingSeed[];
    codemodeTokenSeedOverride?: string;
    codemodeClientDownloadOverride?: ManagedCodemodeClientDownload;
    commandRunner?: SandboxLifecycleCommandRunner;
    runCancellable?: TurnToolCancellationFence["runCancellable"] | undefined;
    measureSetup?: SandboxLifecycleHookContext["measureSetup"];
    /** Durable host coordinator for immutable rig setup on one exact managed
     * sandbox. Turn-private hooks always run after this callback returns. */
    coordinateSharedRigSetup?: (input: {
      specHash: string;
      timeoutMs: number;
      execute: () => Promise<void>;
    }) => Promise<"executed" | "reused">;
    /** Wraps the one command that runs the rig's setup script (see
     * `SandboxLifecycleHookContext.runRigSetupScript`). */
    runRigSetupScript?: SandboxLifecycleHookContext["runRigSetupScript"];
  },
): Promise<void> {
  const { settings, environment } = opts;
  // Every setup command (rig setup included) runs in this chat's own Git
  // credential directory, never the one of the chat that set up last.
  const setupChatGitSessionKey = gitSessionKeyForAgent(agent);
  const setupSession = setupChatGitSessionKey
    ? withGitSessionSession(ownerSetupSession, setupChatGitSessionKey)
    : ownerSetupSession;
  // ENV PIN (provided sessions): adopt the live box's own env so the agent's
  // manifest describes this box; constants only since W1, so there is nothing
  // to report.
  await pinProvidedSessionManifestEnvironment(agent, session, {
    ...(opts.onRuntimeEvent ? { onRuntimeEvent: opts.onRuntimeEvent } : {}),
  });
  const fileDownloads = sandboxFileDownloadsForAgent(agent);
  // TOKEN-BROKER (B1): per-turn provider token seeds, forwarded OFF-MANIFEST so
  // the repository-clone hook writes provider token files before the clone. The
  // lazy provisioner overrides them with its own establish-time mint.
  const ownedGitTokenSeeds = {
    ...(gitTokenSeedsForAgent(agent) ?? {}),
    ...(opts.gitTokenSeedOverride ? { github: opts.gitTokenSeedOverride } : {}),
    ...(opts.gitTokenSeedsOverride ?? {}),
  } satisfies GitTokenSeeds;
  const ownedGitCredentialBindings =
    opts.gitCredentialBindingsOverride ?? gitCredentialBindingsForAgent(agent);
  const ownedCodemodeTokenSeed = opts.codemodeTokenSeedOverride ?? codemodeTokenSeedForAgent(agent);
  const ownedCodemodeClientDownload =
    opts.codemodeClientDownloadOverride ?? agentCodemodeClientDownload.get(agent);
  const ownedCodemodeTokenFile = codemodeTokenFileForAgent(
    agent,
    environment,
    sandboxBackendForAgent(agent, settings),
  );
  const ownedRigSetup = rigSetupDescriptorForAgent(agent);
  const ownedRigSetupHooks = sandboxRigSetupHooksForAgent(agent);
  const ownedTurnPrivateHooks = [
    ...sandboxArtifactRuntimeHooksForAgent(agent),
    ...unionCredentialHooks(
      sandboxLifecycleHooksForIds(sandboxLifecycleHookIds(settings)),
      rigCredentialHooksForAgent(agent),
    ),
    // Every owned caller registers token renewal after this setup returns.
    ...sandboxCodemodeTokenHooksForAgent(agent, { seedIndependent: true }),
    ...sandboxRepositoryCloneHooksForAgent(agent),
  ];
  const ownedHookContext: SandboxLifecycleHookContext = {
    environment,
    ...(opts.measureSetup ? { measureSetup: opts.measureSetup } : {}),
    ...(opts.onRuntimeEvent ? { onRuntimeEvent: opts.onRuntimeEvent } : {}),
    ...(Object.keys(ownedGitTokenSeeds).length > 0 ? { gitTokenSeeds: ownedGitTokenSeeds } : {}),
    ...(ownedGitCredentialBindings ? { gitCredentialBindings: ownedGitCredentialBindings } : {}),
    ...(gitSessionKeyForAgent(agent) ? { gitSessionKey: gitSessionKeyForAgent(agent)! } : {}),
    ...(ownedCodemodeTokenSeed ? { codemodeTokenSeed: ownedCodemodeTokenSeed } : {}),
    ...(ownedCodemodeTokenFile ? { codemodeTokenFile: ownedCodemodeTokenFile } : {}),
    sandboxBackend: sandboxBackendForAgent(agent, settings),
    ...(ownedCodemodeClientDownload ? { codemodeClientDownload: ownedCodemodeClientDownload } : {}),
    ...(ownedRigSetup ? { rigSetup: ownedRigSetup } : {}),
    ...(opts.runRigSetupScript ? { runRigSetupScript: opts.runRigSetupScript } : {}),
    ...(opts.commandRunner ? { commandRunner: opts.commandRunner } : {}),
    onSetupNotice: sandboxSetupNoticeSink(agent, opts.preparedInput),
  };
  // OWNED-PATH HOOKS: run the beforeAgentStart hooks directly against the provided
  // box, once per turn, BEFORE the run starts (repository-clone hook seeds the B1
  // askpass + token file; azure-cli-login on lease-owned boxes). Re-running on a
  // warm box is safe by construction (clone skips a materialized tree, token seed
  // overwrites the file, az login is idempotent). EXCEPT on a connected machine
  // (effective backend "selfhosted"): the box is the user's REAL computer — the
  // platform must not run setup against it (clone hooks are already empty there;
  // this keeps az login off it too).
  // Setup steps that failed softly this turn, including the worker's own
  // earlier steps (run credential files), reported in one notice below.
  const softFailures: SoftSetupFailure[] = [...(opts.priorSoftSetupFailures ?? [])];
  if (agentActiveSandboxBackend.get(agent) !== "selfhosted") {
    // WORKSPACE MACHINE SELF-REPAIR: a compute box is Opengeni's own machine, so a
    // clock or resolver the agent broke is repaired before anything below needs
    // the network (rig setup, clones, the Codemode client). Never on any other
    // backend, and above all never on a connected machine.
    if ((agentActiveSandboxBackend.get(agent) ?? settings.sandboxBackend) === "compute") {
      const repair = await repairOwnedComputeBox(setupSession, environment, opts.commandRunner);
      const note = repair ? ownedBoxRepairNote(repair) : null;
      if (note && opts.preparedInput) appendPreparedInputNote(opts.preparedInput, note);
    }
    if (ownedRigSetupHooks.length > 0 && ownedRigSetup) {
      const execute = async (): Promise<void> => {
        await runBeforeAgentStartHooks(setupSession, ownedRigSetupHooks, ownedHookContext);
      };
      if (opts.coordinateSharedRigSetup) {
        const sourceHash =
          ownedRigSetup.contentHash ??
          `sha256:${createHash("sha256").update(ownedRigSetup.script, "utf8").digest("hex")}`;
        const specHash = `sha256:${createHash("sha256")
          .update(`${ownedRigSetup.versionId}\0${sourceHash}`, "utf8")
          .digest("hex")}`;
        const outcome = await opts.coordinateSharedRigSetup({
          specHash,
          timeoutMs: ownedRigSetup.timeoutMs,
          execute,
        });
        if (outcome === "reused") {
          const payload = {
            rigId: ownedRigSetup.rigId,
            versionId: ownedRigSetup.versionId,
            rigName: ownedRigSetup.rigName,
          };
          await opts.onRuntimeEvent?.({ type: "rig.setup.started", payload });
          await opts.onRuntimeEvent?.({ type: "rig.setup.skipped", payload });
        }
      } else {
        await execute();
      }
    }
    // A hook failure the box itself caused (a full /workspace, a blocked
    // path) must not fail every later turn before the model can fix it: the
    // turn starts and the model is told what failed (sandbox-setup-soft-failure.ts).
    await runBeforeAgentStartHooks(
      setupSession,
      softFailingSetupHooks(ownedTurnPrivateHooks, softFailures, (failure) => {
        console.warn(
          JSON.stringify({
            level: "warn",
            message: "platform setup step failed softly; the turn continues with a notice",
            event: "sandbox.setup.soft_failure",
            hookId: failure.hookId,
            cause: failure.cause.kind,
            ...(failure.cause.kind === "command_failed"
              ? { exitCode: failure.cause.exitCode }
              : {}),
          }),
        );
      }),
      ownedHookContext,
    );
  }
  const softFailureNotice = softSetupFailureNotice(softFailures);
  if (softFailureNotice) sandboxSetupNoticeSink(agent, opts.preparedInput)(softFailureNotice);
  // FILE RESOURCES are user-selected turn inputs, not platform machine setup.
  // Deliver them on every backend, including connected machines. The command is
  // workspace-relative, integrity-verified, read-only, and atomic; repository,
  // rig, credential, and Azure setup remain excluded above on selfhosted.
  if (fileDownloads.length > 0 && !opts.fileDownloadsMaterialized) {
    const materialized = await materializeSandboxFileDownloads(setupSession, fileDownloads, {
      sandboxBackend: agentActiveSandboxBackend.get(agent),
      ...(opts.onRuntimeEvent ? { onRuntimeEvent: opts.onRuntimeEvent } : {}),
      ...(opts.commandRunner ? { commandRunner: opts.commandRunner } : {}),
      runCancellable: opts.runCancellable,
    });
    if (opts.preparedInput) {
      appendSandboxFileDownloadFailureNote(opts.preparedInput, materialized.failures);
    }
  }
  if (opts.recordLazyManifest) {
    const manifest = (agent as { defaultManifest?: Manifest }).defaultManifest;
    if (manifest) {
      const { recordLazyMaterializedDirectories } = await import("../lazy-manifest");
      await recordLazyMaterializedDirectories(session, manifest);
    }
  }
}
