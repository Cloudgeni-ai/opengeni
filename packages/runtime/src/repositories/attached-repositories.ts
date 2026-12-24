import type { Agent } from "@openai/agents";
import type { SandboxSessionLike } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import { type ResourceRef, resourcesIncludeRepository } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import {
  agentActiveSandboxBackend,
  agentCloneInputs,
  agentGitCredentialBindings,
  agentGitTokenSeeds,
  agentRepositoryCloneHooks,
} from "../agent/agent-state";
import type { BuildAgentOptions } from "../agent/build-options";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import {
  repositoryRemovalCommand,
  repositoryRemovalPlan,
  repositoryRemovalPlanIsEmpty,
} from "../repository-removal";
import { withGitSessionSession } from "../sandbox";
import {
  gitCredentialBindingsForAgent,
  gitSessionKeyForAgent,
  gitTokenSeedsForAgent,
  sandboxBackendForAgent,
  sandboxRepositoryCloneHooksForAgent,
} from "../sandbox-setup/agent-hooks";
import { runBeforeAgentStartHooks } from "../sandbox-setup/before-agent-start";
import {
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleCommandRunner,
  type SandboxLifecycleHook,
  type SandboxLifecycleHookContext,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "../sandbox-setup/lifecycle-hooks";
import { runRepositoryCloneHook } from "./clone-hook";
import { repositoryUsesSandboxClone } from "./git-connection";

/**
 * Removes the folders and unused credential bindings of repositories removed
 * from the session, before this turn's clone setup rewrites the remaining
 * bindings. Never runs on a Connected Machine: the platform does not delete
 * files on a person's own computer. A failure is reported, not fatal: Git and
 * GitHub access for a removed repository is already refused server-side.
 */
export function sandboxRepositoryRemovalHooks(
  resources: readonly ResourceRef[],
  removal: BuildAgentOptions["repositoryRemoval"],
  activeSandboxBackend: Settings["sandboxBackend"],
): SandboxLifecycleHook[] {
  if (activeSandboxBackend === "selfhosted" || !removal || removal.removed.length === 0) return [];
  const plan = repositoryRemovalPlan(removal.removed, [...resources, ...removal.retained], {
    revokeDedicatedGitHubAppTokens: removal.revokeDedicatedGitHubAppTokens === true,
  });
  const markCleaned = async () => {
    try {
      await removal.onCleaned?.();
    } catch {
      // The next turn runs the idempotent cleanup again.
      console.warn("[sandbox] could not record removed repository cleanup");
    }
  };
  if (repositoryRemovalPlanIsEmpty(plan)) {
    // Nothing of these repositories is left that this session may remove.
    return removal.onCleaned
      ? [{ id: "repository-removal", phase: "beforeAgentStart", run: markCleaned }]
      : [];
  }
  return [
    {
      id: "repository-removal",
      phase: "beforeAgentStart",
      run: async (session, context) => {
        const payload = { name: "repository-removal", folderCount: plan.folders.length };
        await context.onRuntimeEvent?.({ type: "sandbox.operation.started", payload });
        try {
          const result = await runSandboxLifecycleCommand(
            session,
            {
              cmd: repositoryRemovalCommand(plan),
              workdir: "/workspace",
              ...(context.runAs ? { runAs: context.runAs } : {}),
              yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
              maxOutputTokens: 2_000,
            },
            context.commandRunner,
          );
          assertSandboxCommandSucceeded(result, "Repository removal hook");
          await context.onRuntimeEvent?.({ type: "sandbox.operation.completed", payload });
        } catch (error) {
          // Not fatal: Git and GitHub access for a removed repository is
          // already refused server-side, and the next turn retries.
          console.warn("[sandbox] removed repository cleanup failed", {
            folderCount: plan.folders.length,
          });
          await context.onRuntimeEvent?.({
            type: "sandbox.operation.failed",
            payload: { ...payload, error: errorMessage(error) },
          });
          return;
        }
        await markCleaned();
      },
    },
  ];
}

export function sandboxRepositoryCloneHooks(
  settings: Settings,
  resources: ResourceRef[],
  activeSandboxBackend: Settings["sandboxBackend"] = settings.sandboxBackend,
): SandboxLifecycleHook[] {
  const repositories = resources.filter(
    (resource): resource is Extract<ResourceRef, { kind: "repository" }> =>
      resource.kind === "repository" &&
      repositoryUsesSandboxClone(settings, resource, activeSandboxBackend),
  );
  if (repositories.length === 0) {
    return [];
  }
  return [
    {
      id: "repository-clone",
      phase: "beforeAgentStart",
      run: async (session, context) => {
        await runRepositoryCloneHook(session, repositories, context);
      },
    },
  ];
}

/**
 * What addTurnAttachedRepository would do, changing nothing: `absent` (it
 * would add it), `present` or `unsupported`.
 */
export function turnAttachedRepositoryStatus(
  agent: Agent<any, any>,
  resource: Extract<ResourceRef, { kind: "repository" }>,
): "absent" | "present" | "unsupported" {
  const inputs = agentCloneInputs.get(agent);
  if (!inputs) return "unsupported";
  const backend = inputs.activeSandboxBackend ?? inputs.settings.sandboxBackend;
  if (!repositoryUsesSandboxClone(inputs.settings, resource, backend)) return "unsupported";
  return resourcesIncludeRepository(inputs.resources, resource.uri) ? "present" : "absent";
}

/**
 * Add a repository attached to the chat during this turn to the agent's
 * repository-clone hook, so every later setup of the attempt clones it with
 * the turn's own repositories (one credential helper covers them all). The
 * agent's instructions and tools stay as they are. `present`: the turn
 * already clones it. `unsupported`: the platform doesn't clone it into this
 * agent's sandbox (a Connected Machine, or an agent without a sandbox).
 */
export function addTurnAttachedRepository(
  agent: Agent<any, any>,
  resource: Extract<ResourceRef, { kind: "repository" }>,
): "added" | "present" | "unsupported" {
  const status = turnAttachedRepositoryStatus(agent, resource);
  if (status !== "absent") return status;
  const inputs = agentCloneInputs.get(agent)!;
  inputs.resources = [...inputs.resources, resource];
  agentRepositoryCloneHooks.set(agent, [
    ...(agentRepositoryCloneHooks.get(agent) ?? []).filter(
      (hook) => hook.id !== "repository-clone",
    ),
    ...sandboxRepositoryCloneHooks(inputs.settings, inputs.resources, inputs.activeSandboxBackend),
  ]);
  return "added";
}

/**
 * Replace the Git credentials the agent's later setups write (newly minted to
 * cover a repository attached during the turn).
 */
export function replaceAgentGitCredentials(
  agent: Agent<any, any>,
  credentials: { gitTokens: GitTokenSeeds; bindings: GitCredentialBindingSeed[] },
): void {
  if (Object.keys(credentials.gitTokens).length > 0) {
    agentGitTokenSeeds.set(agent, { ...credentials.gitTokens });
  } else {
    agentGitTokenSeeds.delete(agent);
  }
  if (credentials.bindings.length > 0) {
    agentGitCredentialBindings.set(agent, credentials.bindings);
  } else {
    agentGitCredentialBindings.delete(agent);
  }
}

/**
 * Run only the agent's repository-clone hook now, in the chat's own Git
 * credential directory: repositories already in the sandbox are skipped, new
 * ones are cloned, and the chat's credential helper is written for all of
 * them. Used after a repository is attached mid-turn; does nothing on a
 * Connected Machine. Returns the mount paths of optional repositories the
 * clone skipped (unreachable, or a folder already in the way).
 */
export async function runAgentRepositoryClone(
  agent: Agent<any, any>,
  session: SandboxSessionLike,
  opts: {
    environment: Record<string, string>;
    onRuntimeEvent?: SandboxLifecycleHookContext["onRuntimeEvent"];
    commandRunner?: SandboxLifecycleCommandRunner;
  },
): Promise<{ skippedMountPaths: string[] }> {
  const skippedMountPaths: string[] = [];
  const inputs = agentCloneInputs.get(agent);
  if (!inputs || agentActiveSandboxBackend.get(agent) === "selfhosted") {
    return { skippedMountPaths };
  }
  const hooks = sandboxRepositoryCloneHooksForAgent(agent).filter(
    (hook) => hook.id === "repository-clone",
  );
  if (hooks.length === 0) return { skippedMountPaths };
  const chatGitSessionKey = gitSessionKeyForAgent(agent);
  const setupSession = chatGitSessionKey
    ? withGitSessionSession(session, chatGitSessionKey)
    : session;
  const gitTokenSeeds = gitTokenSeedsForAgent(agent) ?? {};
  const gitCredentialBindings = gitCredentialBindingsForAgent(agent);
  await runBeforeAgentStartHooks(setupSession, hooks, {
    environment: opts.environment,
    onRuntimeEvent: async (event) => {
      const skipped = (event.payload as { skippedOptionalRepositories?: unknown })
        .skippedOptionalRepositories;
      if (event.type === "sandbox.operation.completed" && Array.isArray(skipped)) {
        skippedMountPaths.push(...skipped.filter((path) => typeof path === "string"));
      }
      await opts.onRuntimeEvent?.(event);
    },
    ...(Object.keys(gitTokenSeeds).length > 0 ? { gitTokenSeeds } : {}),
    ...(gitCredentialBindings ? { gitCredentialBindings } : {}),
    ...(chatGitSessionKey ? { gitSessionKey: chatGitSessionKey } : {}),
    sandboxBackend: sandboxBackendForAgent(agent, inputs.settings),
    ...(opts.commandRunner ? { commandRunner: opts.commandRunner } : {}),
  });
  return { skippedMountPaths };
}
