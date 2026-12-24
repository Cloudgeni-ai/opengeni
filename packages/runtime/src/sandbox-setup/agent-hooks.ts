import type { Agent } from "@openai/agents";
import type { Settings } from "@opengeni/config";
import { dirname, isAbsolute, join } from "node:path";
import {
  agentActiveSandboxBackend,
  agentArtifactRuntimeHooks,
  agentCodemodeTokenOwner,
  agentCodemodeTokenSeed,
  agentGitCredentialBindings,
  agentGitSessionKey,
  agentGitTokenSeeds,
  agentRepositoryCloneHooks,
  agentRigCredentialHooks,
  agentRigSetup,
} from "../agent/agent-state";
import { ARTIFACT_TOOL_ENTRY_ENV } from "../agent/artifact-runtime";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import type { RunAgentStreamOptions } from "../runs/run-options";
import { codemodeTokenFileFromEnvironment, gitSessionKey } from "../sandbox";
import type { CodemodeTokenOwner } from "../sandbox/codemode-token";
import { runCodemodeTokenSeedHook, runManagedCodemodeClientHook } from "./codemode-token";
import {
  type RigSetupDescriptor,
  SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
  type SandboxLifecycleHook,
  assertSandboxCommandSucceeded,
  runSandboxLifecycleCommand,
} from "./lifecycle-hooks";
import { runRigSetupHook } from "./rig-setup";
import { managedShellToolsBackend, runManagedShellToolsHook } from "./shell-tools";
import { shellQuote } from "@opengeni/contracts/values";

export function sandboxRepositoryCloneHooksForAgent(
  agent: Agent<any, any>,
): SandboxLifecycleHook[] {
  return agentRepositoryCloneHooks.get(agent) ?? [];
}

export function sandboxArtifactRuntimeHooksForAgent(
  agent: Agent<any, any>,
): SandboxLifecycleHook[] {
  return agentArtifactRuntimeHooks.get(agent) ?? [];
}

export function sandboxArtifactRuntimeDoctorHooks(
  environment: Readonly<Record<string, string>>,
): SandboxLifecycleHook[] {
  const facade = environment[ARTIFACT_TOOL_ENTRY_ENV];
  if (!facade || !isAbsolute(facade)) return [];
  const runtimeCli = join(dirname(facade), "opengeni-artifact-runtime.mjs");
  return [
    {
      id: "artifact-runtime-doctor",
      phase: "beforeAgentStart",
      independent: true,
      run: async (session, context) => {
        const result = await runSandboxLifecycleCommand(
          session,
          {
            cmd: `${shellQuote(runtimeCli)} doctor --json`,
            workdir: "/workspace",
            ...(context.runAs ? { runAs: context.runAs } : {}),
            yieldTimeMs: SANDBOX_LIFECYCLE_COMMAND_TIMEOUT_MS,
            maxOutputTokens: 2_000,
          },
          context.commandRunner,
        );
        assertSandboxCommandSucceeded(result, "Artifact runtime doctor");
      },
    },
  ];
}

// TOKEN-BROKER (B1): the per-turn git token seed stashed for this agent (undefined
// when no repo is attached / on the selfhosted path). Read into the clone hook
// context at runStream so the token is seeded off-manifest.
export function gitTokenSeedsForAgent(agent: Agent<any, any>): GitTokenSeeds | undefined {
  return agentGitTokenSeeds.get(agent);
}

export function gitCredentialBindingsForAgent(
  agent: Agent<any, any>,
): GitCredentialBindingSeed[] | undefined {
  return agentGitCredentialBindings.get(agent);
}

export function codemodeTokenSeedForAgent(agent: Agent<any, any>): string | undefined {
  return agentCodemodeTokenSeed.get(agent);
}

export function gitSessionKeyForAgent(agent: Agent<any, any>): string | undefined {
  return agentGitSessionKey.get(agent);
}

/**
 * Names the chat an agent runs for on a managed sandbox. Each chat sharing a
 * box keeps its Git credential files (broker pass, routes, helper, gh
 * selection) in its own directory, and every command of this chat, including
 * setup, selects that directory (sandbox/git-session.ts). Read when the agent
 * runs, so bind it after building and before running. Connected Machines get
 * their Git credentials per exec instead; don't bind those.
 */
export function bindAgentGitCredentialSession(agent: Agent<any, any>, sessionId: string): void {
  agentGitSessionKey.set(agent, gitSessionKey(sessionId));
}

function codemodeTokenOwnerForAgent(agent: Agent<any, any>): CodemodeTokenOwner | undefined {
  return agentCodemodeTokenOwner.get(agent);
}

/** The backend an agent's commands run on: the turn's active one, else the deployment's. */
export function sandboxBackendForAgent(
  agent: Agent<any, any>,
  settings: Settings,
): Settings["sandboxBackend"] {
  return agentActiveSandboxBackend.get(agent) ?? settings.sandboxBackend;
}

export function codemodeTokenFileForAgent(
  agent: Agent<any, any>,
  environment: Readonly<Record<string, string>>,
  sandboxBackend: Settings["sandboxBackend"],
): string | undefined {
  if (!codemodeTokenSeedForAgent(agent)) return undefined;
  const owner = codemodeTokenOwnerForAgent(agent);
  if (!owner) {
    throw new Error("Codemode token seed is missing its session and attempt identity");
  }
  return codemodeTokenFileFromEnvironment(environment, owner, sandboxBackend);
}

/**
 * The token seed is ordered only so that a renewal-registration hook declared
 * after it (legacy SDK-owned setup) observes a seeded session. Owned setup
 * attaches renewal after every hook has finished, so there the seed is one
 * independent round trip that overlaps credential and repository setup.
 */
export function sandboxCodemodeTokenHooksForAgent(
  agent: Agent<any, any>,
  options: { seedIndependent?: boolean } = {},
): SandboxLifecycleHook[] {
  return codemodeTokenSeedForAgent(agent)
    ? [
        ...(agentActiveSandboxBackend.get(agent) !== "selfhosted"
          ? [
              {
                id: "codemode-client",
                phase: "beforeAgentStart" as const,
                independent: true,
                run: runManagedCodemodeClientHook,
              },
            ]
          : []),
        ...(managedShellToolsBackend(agentActiveSandboxBackend.get(agent))
          ? [
              {
                id: "shell-tools",
                phase: "beforeAgentStart" as const,
                independent: true,
                run: runManagedShellToolsHook,
              },
            ]
          : []),
        {
          id: "codemode-token",
          phase: "beforeAgentStart",
          ...(options.seedIndependent ? { independent: true } : {}),
          run: runCodemodeTokenSeedHook,
        },
      ]
    : [];
}

// M3: the rig-setup hook for this agent (present only on a rig-bound turn whose
// frozen version carries a non-empty setup script). It runs FIRST among the
// owned beforeAgentStart hooks so any tooling it installs is available to the
// repository-clone / credential hooks that follow. The descriptor is threaded
// through the hook context (rigSetupHookContext) so runRigSetupHook reads it.
export function sandboxRigSetupHooksForAgent(agent: Agent<any, any>): SandboxLifecycleHook[] {
  return agentRigSetup.get(agent)
    ? [
        {
          id: "rig-setup",
          phase: "beforeAgentStart",
          run: runRigSetupHook,
        },
      ]
    : [];
}

export function rigSetupDescriptorForAgent(agent: Agent<any, any>): RigSetupDescriptor | undefined {
  return agentRigSetup.get(agent);
}

// M3: the rig version's credential hooks (already resolved + validated at build
// time). Unioned with the deployment preparation-profile hooks by the caller.
export function rigCredentialHooksForAgent(agent: Agent<any, any>): SandboxLifecycleHook[] {
  return agentRigCredentialHooks.get(agent) ?? [];
}

// M3: union the deployment preparation-profile hooks with the rig version's
// credential hooks, deduped by id (a hook named by BOTH the deployment profile
// and the rig runs once). Deployment hooks keep their leading position.
export function unionCredentialHooks(
  deploymentHooks: SandboxLifecycleHook[],
  rigHooks: SandboxLifecycleHook[],
): SandboxLifecycleHook[] {
  if (rigHooks.length === 0) {
    return deploymentHooks;
  }
  const seen = new Set(deploymentHooks.map((hook) => hook.id));
  return [...deploymentHooks, ...rigHooks.filter((hook) => !seen.has(hook.id))];
}

export function gitCredentialSessionRegistrationHooks(
  callback: RunAgentStreamOptions["onGitCredentialSessionReady"],
): SandboxLifecycleHook[] {
  return callback
    ? [
        {
          id: "git-credential-renewal-registration",
          phase: "beforeAgentStart",
          run: async (session) => {
            await callback(session);
          },
        },
      ]
    : [];
}

export function codemodeTokenSessionRegistrationHooks(
  callback: RunAgentStreamOptions["onCodemodeTokenSessionReady"],
): SandboxLifecycleHook[] {
  return callback
    ? [
        {
          id: "codemode-token-renewal-registration",
          phase: "beforeAgentStart",
          run: async (session) => {
            await callback(session);
          },
        },
      ]
    : [];
}
