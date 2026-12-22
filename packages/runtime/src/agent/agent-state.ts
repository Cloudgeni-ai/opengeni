import type { Settings } from "@opengeni/config";
import type { ResourceRef } from "@opengeni/contracts";
import type { GitCredentialBindingSeed, GitTokenSeeds } from "../git/credential-seeds";
import type { InputWaitYield } from "../input-wait-yield";
import type { PersistentAgentInstructionInspection } from "../model-context-inspector";
import type { RepositorySkillsContextState } from "../repository-skills-context";
import type { EffectiveSkillSelection, RuntimeSkillIndexEntry } from "../runtime-skills";
import type { SandboxFileDownload } from "../sandbox-setup/file-downloads";
import type { RigSetupDescriptor, SandboxLifecycleHook } from "../sandbox-setup/lifecycle-hooks";
import type { ManagedCodemodeClientDownload } from "../sandbox/codemode-client";
import type { CodemodeTokenOwner } from "../sandbox/codemode-token";

export const agentSkillSelections = new WeakMap<object, readonly EffectiveSkillSelection[]>();

const emptySkillSelections: readonly EffectiveSkillSelection[] = Object.freeze([]);

export const agentRuntimeSkillIndex = new WeakMap<object, readonly RuntimeSkillIndexEntry[]>();

const emptyRuntimeSkillIndex: readonly RuntimeSkillIndexEntry[] = Object.freeze([]);

export const agentInstructionInspection = new WeakMap<
  object,
  PersistentAgentInstructionInspection
>();

const emptyInstructionInspection: PersistentAgentInstructionInspection = Object.freeze({
  layers: Object.freeze([]),
  composed: "",
});

/**
 * Read-only, secret-free skill provenance for an already-built agent. This is
 * intentionally separate from the model instructions and sandbox manifest so
 * effective configuration inspection cannot accidentally expose credentials or
 * turn skill activation into an authorization change.
 */
export function effectiveSkillSelectionsForAgent(
  agent: object,
): readonly EffectiveSkillSelection[] {
  return agentSkillSelections.get(agent) ?? emptySkillSelections;
}

/** Sandbox-independent Skill index admitted for this agent. */
export function runtimeSkillIndexForAgent(agent: object): readonly RuntimeSkillIndexEntry[] {
  return agentRuntimeSkillIndex.get(agent) ?? emptyRuntimeSkillIndex;
}

export function persistentAgentInstructionInspectionFor(
  agent: object,
): PersistentAgentInstructionInspection {
  return agentInstructionInspection.get(agent) ?? emptyInstructionInspection;
}

export const agentInputWaitYields = new WeakMap<object, InputWaitYield>();

export const agentFileDownloads = new WeakMap<object, SandboxFileDownload[]>();

export const agentRepositoryCloneHooks = new WeakMap<object, SandboxLifecycleHook[]>();

// What the agent's repository-clone hook was built from, so a repository
// attached during the turn joins it (addTurnAttachedRepository).
export const agentCloneInputs = new WeakMap<
  object,
  {
    settings: Settings;
    resources: ResourceRef[];
    activeSandboxBackend: Settings["sandboxBackend"] | undefined;
  }
>();

export const agentArtifactRuntimeHooks = new WeakMap<object, SandboxLifecycleHook[]>();

// TOKEN-BROKER (B1): the per-turn provider git token seeds, stashed alongside
// the agent's repository-clone hooks (a parallel map keyed by the agent). Kept
// OFF the manifest/defaultManifest so rotating values never ride the SDK's
// provided-session env; runStream reads them to build the clone hook context.
// Absent when no brokered repo is attached / on the selfhosted path.
export const agentGitTokenSeeds = new WeakMap<object, GitTokenSeeds>();

export const agentGitCredentialBindings = new WeakMap<object, GitCredentialBindingSeed[]>();

export const agentCodemodeTokenSeed = new WeakMap<object, string>();

export const agentCodemodeTokenOwner = new WeakMap<object, CodemodeTokenOwner>();

export const agentGitSessionKey = new WeakMap<object, string>();

export const agentCodemodeClientDownload = new WeakMap<object, ManagedCodemodeClientDownload>();

// A missing title is requested in the turn's operational notice (see
// prepareRunInput). It must not change Agent.instructions: that would change
// the system prompt between turns and between requests of one turn.
export const agentsNeedingGenesisTitleDirective = new WeakSet<object>();

// The repository Skill index each agent's runs published (see
// repositorySkillsContextInputFilter).
export const agentRepositorySkillsContext = new WeakMap<object, RepositorySkillsContextState>();

// Per-turn model modality used by the literal pre-provider input filter. The
// durable session history remains canonical; only the request clone is shaped.
export const agentSupportsImageInput = new WeakMap<object, boolean>();

export const agentInputFileMediaTypes = new WeakMap<object, readonly string[]>();

// The EFFECTIVE backend the turn resolved for this agent (undefined -> the home
// backend). Read by runStream's owned branch to keep platform box-setup hooks off
// connected machines (a user's real computer).
export const agentActiveSandboxBackend = new WeakMap<object, Settings["sandboxBackend"]>();

// M3: the rig-setup descriptor + resolved rig credential hooks for this agent's
// turn (kept off the manifest like the clone hooks). Read by runStream to build
// the rig-setup hook and to union the rig credential hooks with the deployment
// preparation-profile hooks. Absent for a rig-less turn.
export const agentRigSetup = new WeakMap<object, RigSetupDescriptor>();

export const agentRigCredentialHooks = new WeakMap<object, SandboxLifecycleHook[]>();

export function sandboxFileDownloadsForAgent(agent: unknown): SandboxFileDownload[] {
  return typeof agent === "object" && agent !== null
    ? [...(agentFileDownloads.get(agent) ?? [])]
    : [];
}
