import type { Settings } from "@opengeni/config";
import {
  type GitCredentialProvider,
  type ResolvedAgentConfig,
  type ResourceRef,
  gitCredentialProviderForRepository,
  resourceMountPath,
} from "@opengeni/contracts";
import {
  type AgentPromptExperiments,
  type AgentPromptRepositoryIdentity,
  type AgentPromptResources,
  type AgentPromptToolAvailability,
  NEUTRAL_AGENT_IDENTITY,
  agentInstructionsLayerContent,
  agentSharesWorkspace,
  composeModularAgentInstructions,
  resolveAgentIdentity,
} from "../agent-instructions";
import type { GitCredentialBindingSeed } from "../git/credential-seeds";
import {
  type PersistentAgentInstructionInspection,
  type PersistentAgentInstructionLayerDraft,
  joinPersistentAgentInstructionLayers,
} from "../model-context-inspector";
import {
  OPENGENI_OPERATIONAL_INSTRUCTIONS,
  OPENGENI_OPERATIONAL_INSTRUCTIONS_WITHOUT_APPLY_PATCH_THEN,
} from "../operational-instructions";
import { formatSkillCatalog } from "../skill-catalog";
import { lazyToolTransportFor } from "../tools/lazy-transport-install";
import type { BuildAgentOptions } from "./build-options";
import { composeAgentInstructions } from "./session-instructions";
import { CODEMODE_PROGRAMMATIC_DIRECTIVE, CODE_SEARCH_DIRECTIVE } from "./turn-directives";

export function gitBindingDiscoveryApplies(
  bindings: GitCredentialBindingSeed[] | undefined,
  activeSandboxBackend?: Settings["sandboxBackend"],
): boolean {
  if (activeSandboxBackend === "selfhosted" || !bindings?.length) return false;
  const bindingsByProvider = new Map<GitCredentialProvider, Set<string>>();
  for (const binding of bindings) {
    const ids = bindingsByProvider.get(binding.provider) ?? new Set<string>();
    ids.add(binding.credentialBindingId);
    bindingsByProvider.set(binding.provider, ids);
  }
  return [...bindingsByProvider.values()].some((ids) => ids.size > 1);
}

/**
 * The tool view the modular composer reads. An attempt that cannot install the
 * search router (see `lazyToolTransportFor`) has no tool search, so the
 * composer leaves out its guidance even when the host did not say so.
 */
function modularToolAvailability(
  settings: Settings,
  options: BuildAgentOptions,
): { toolAvailability?: AgentPromptToolAvailability } {
  const view = options.agentPromptToolAvailability;
  if (lazyToolTransportFor(settings, options)) return view ? { toolAvailability: view } : {};
  return { toolAvailability: { ...(view ?? { unavailable: [] }), toolSearchAbsent: true } };
}

/**
 * The Skill index layer renders unless it is already in history. A configured
 * session leaves out an empty index: there is nothing to read.
 */
function skillCatalogLayerApplies(
  options: Pick<BuildAgentOptions, "skillCatalog" | "skillCatalogInHistory" | "agentConfig">,
): boolean {
  if (!options.skillCatalog || options.skillCatalogInHistory) return false;
  return !(options.agentConfig && options.skillCatalog.length === 0);
}

/**
 * The kind of compute the system prompt describes. While the turn has compute,
 * this is the session's home backend (`homeSandboxBackend`, else the
 * settings' backend) rather than the active machine, so moving a session
 * between a managed sandbox and a Connected Machine leaves the system prompt
 * byte-identical (earlier requests already sent it). The workspace filesystem
 * layout item describes the machine the session is on
 * (`workspaceFilesystemLayout`). Whether the turn has compute at all still
 * follows the turn.
 */
export function promptSandboxBackend(
  settings: Pick<Settings, "sandboxBackend">,
  activeSandboxBackend?: Settings["sandboxBackend"],
  homeSandboxBackend?: Settings["sandboxBackend"],
): Settings["sandboxBackend"] {
  const home = homeSandboxBackend ?? settings.sandboxBackend;
  const turn = activeSandboxBackend ?? settings.sandboxBackend;
  return turn === "none" || home === "none" ? turn : home;
}

export function agentPromptResourcesFor(
  settings: Settings,
  resources: readonly ResourceRef[],
  options: Pick<
    BuildAgentOptions,
    | "activeSandboxBackend"
    | "homeSandboxBackend"
    | "gitCredentialBindings"
    | "gitTokenSeed"
    | "gitTokenSeeds"
    | "workspaceEnvironment"
    | "rig"
    | "secrets"
    | "unattended"
    | "personalGitHubLogin"
    | "skillCatalog"
  >,
): AgentPromptResources {
  const backend = promptSandboxBackend(
    settings,
    options.activeSandboxBackend,
    options.homeSandboxBackend,
  );
  const connectedMachine = backend === "selfhosted";
  const managedSandbox = backend !== "none" && !connectedMachine;
  const gitTokenSeeds = Object.values(options.gitTokenSeeds ?? {}).filter(Boolean);
  // A Connected Machine has no platform mounts: Git there acts as the person
  // for each Your GitHub repository's https remote, and only those are listed.
  const repositoryIdentities = managedSandbox
    ? repositoryIdentitiesFor(resources, options.personalGitHubLogin)
    : connectedMachine
      ? repositoryIdentitiesFor(resources, options.personalGitHubLogin, { byRemote: true })
      : [];
  return {
    managedSandbox,
    connectedMachine,
    // A Connected Machine never receives platform clones.
    repositories: managedSandbox && resources.some((resource) => resource.kind === "repository"),
    gitCredentials:
      managedSandbox &&
      (Boolean(options.gitTokenSeed) ||
        gitTokenSeeds.length > 0 ||
        (options.gitCredentialBindings?.length ?? 0) > 0),
    ...(options.workspaceEnvironment ? { workspaceEnvironment: options.workspaceEnvironment } : {}),
    ...(options.rig ? { rig: options.rig } : {}),
    ...(options.secrets?.referencesEnabled ? { secretReferences: true } : {}),
    ...(options.unattended ? { unattended: true } : {}),
    ...(settings.githubPersonalOauthEnabled ? { personalGitHub: true } : {}),
    // The worker attaches finished commands to later tool results whenever a
    // sandbox is active (see installCommandCompletionDelivery).
    ...(backend !== "none" ? { commandCompletionDelivery: true } : {}),
    ...(repositoryIdentities.length > 0 ? { repositoryIdentities } : {}),
    // A host-supplied index that lists no Skill: nothing to read this turn.
    ...(options.skillCatalog?.length === 0 ? { skillsReadable: false } : {}),
  };
}

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})$/u;

/**
 * Which GitHub identity each mounted GitHub repository acts as: the person's
 * own account (a personal GitHub resource) or the workspace Opengeni app (an
 * installation-scoped resource). Other repositories are not listed, and an
 * App-only session lists none, so its prompt stays byte-identical.
 *
 * `byRemote` (a Connected Machine) lists only the person's repositories, by
 * their https remote rather than a mount path: the machine keeps its own Git
 * credentials for everything else.
 */
export function repositoryIdentitiesFor(
  resources: readonly ResourceRef[],
  personalGitHubLogin?: string,
  options: { byRemote?: boolean } = {},
): AgentPromptRepositoryIdentity[] {
  const login =
    personalGitHubLogin && GITHUB_LOGIN.test(personalGitHubLogin) ? personalGitHubLogin : undefined;
  const identities = resources.flatMap((resource): AgentPromptRepositoryIdentity[] => {
    if (resource.kind !== "repository") return [];
    const identity =
      resource.connectionType === "github_personal"
        ? "personal"
        : gitCredentialProviderForRepository(resource) === "github" &&
            (resource.githubInstallationId ?? resource.installationId)
          ? "app"
          : null;
    if (!identity) return [];
    if (options.byRemote) {
      return identity === "personal"
        ? [{ path: resource.uri.replace(/\.git$/u, ""), identity, ...(login ? { login } : {}) }]
        : [];
    }
    let path: string;
    try {
      path = resourceMountPath(resource);
    } catch {
      // Prompt text only: a repository without a mount path is left out here
      // and fails, if at all, where it is materialized.
      return [];
    }
    return identity === "personal"
      ? [{ path, identity, ...(login ? { login } : {}) }]
      : [{ path, identity }];
  });
  return identities.some((entry) => entry.identity === "personal") ? identities : [];
}

/** Deployment prompt experiments; absent when every experiment is off. */
export function agentPromptExperimentsFor(settings: Settings): {
  experiments?: AgentPromptExperiments;
} {
  const experiments: AgentPromptExperiments = {
    ...(settings.experimentApplyPatchThen ? { applyPatchThenGuidance: true } : {}),
  };
  return Object.keys(experiments).length > 0 ? { experiments } : {};
}

/**
 * The legacy operational contract. Its file-editing paragraph suggests the
 * apply_patch `then` argument; with that argument off (the same setting the
 * modular `sandbox` module reads) the sentence is left out.
 */
function legacyOperationalInstructions(settings: Settings): string {
  return agentPromptExperimentsFor(settings).experiments?.applyPatchThenGuidance === true
    ? OPENGENI_OPERATIONAL_INSTRUCTIONS
    : OPENGENI_OPERATIONAL_INSTRUCTIONS_WITHOUT_APPLY_PATCH_THEN;
}

function appendDeploymentAgentInstructions(content: string, settings: Settings): string {
  const instructions = settings.deploymentAgentInstructions?.trim();
  return instructions ? `${content}\n\n# Deployment environment\n\n${instructions}` : content;
}

function inspectModularAgentInstructions(
  settings: Settings,
  config: ResolvedAgentConfig,
  options: BuildAgentOptions,
): PersistentAgentInstructionInspection {
  const resources = options.agentPromptResources ?? agentPromptResourcesFor(settings, [], options);
  const identity = resolveAgentIdentity({
    sessionIdentity: config.identity,
    workspaceIdentity: options.workspaceAgentIdentity ?? options.instructionsTemplate,
    deploymentTemplate: settings.agentInstructionsTemplate,
    ...(agentSharesWorkspace(config.capabilities, resources)
      ? {}
      : { defaultIdentity: NEUTRAL_AGENT_IDENTITY }),
  });
  const composed = composeModularAgentInstructions({
    // An unattended session gets no human-input tool, so no clause offers it.
    capabilities: resources.unattended
      ? { ...config.capabilities, humanInput: false }
      : config.capabilities,
    renderer: config.renderer,
    identity: appendDeploymentAgentInstructions(identity, settings),
    resources,
    ...modularToolAvailability(settings, options),
    ...agentPromptExperimentsFor(settings),
    ...(codemodeIsAvailable(options) ? { codemode: CODEMODE_PROGRAMMATIC_DIRECTIVE } : {}),
    ...(options.codeSearchAvailable ? { codeSearch: CODE_SEARCH_DIRECTIVE } : {}),
    ...(options.agentInstructions ? { agentInstructions: options.agentInstructions } : {}),
    ...(gitBindingDiscoveryApplies(
      options.gitCredentialBindings,
      promptSandboxBackend(settings, options.activeSandboxBackend, options.homeSandboxBackend),
    )
      ? { gitBindings: GIT_BINDING_DISCOVERY_DIRECTIVE }
      : {}),
    ...(skillCatalogLayerApplies(options)
      ? { skillCatalog: formatSkillCatalog(options.skillCatalog!) }
      : {}),
    workspaceGovernance: options.workspaceGovernance,
    workspaceMemory: options.workspaceMemory,
    sessionInstructions: options.sessionInstructions,
  });
  return composed;
}

export function inspectPersistentAgentInstructions(
  settings: Settings,
  options: BuildAgentOptions,
): PersistentAgentInstructionInspection {
  if (options.agentConfig) {
    return inspectModularAgentInstructions(settings, options.agentConfig, options);
  }
  const personaTemplate = options.instructionsTemplate ?? settings.agentInstructionsTemplate;
  const operationalInstructions = legacyOperationalInstructions(settings);
  const personaAndCore = appendDeploymentAgentInstructions(
    composeAgentInstructions(
      personaTemplate,
      options.workspaceEnvironment,
      options.rig,
      options.unattended ? { unattended: true } : undefined,
    ),
    settings,
  );
  const sharedPersona =
    personaTemplate === settings.agentInstructionsTemplate &&
    !options.workspaceEnvironment &&
    !options.rig &&
    !options.unattended;
  const layers: PersistentAgentInstructionLayerDraft[] = [
    {
      id: "operational_contract",
      title: "Operational contract",
      content: operationalInstructions,
    },
    { id: "persona_and_core", title: "Persona and CORE", content: personaAndCore },
  ];
  const agentLayer = agentInstructionsLayerContent(options.agentInstructions);
  // The agent layer is a Markdown section: it and the layer after it start on
  // their own paragraph. Chats without one keep the historical joins.
  let paragraphBreakNext = false;
  const add = (layer: PersistentAgentInstructionLayerDraft) => {
    layers.push(paragraphBreakNext ? { ...layer, joinBefore: "\n\n" } : layer);
    paragraphBreakNext = layer.id === "agent_instructions";
  };
  const push = (
    id: PersistentAgentInstructionLayerDraft["id"],
    title: string,
    content?: string,
  ) => {
    const trimmed = content?.trim();
    if (!trimmed) return;
    add({ id, title, content: trimmed });
  };
  const pushAgentInstructions = () => {
    if (agentLayer)
      add({
        id: "agent_instructions",
        title: "Agent instructions",
        content: agentLayer,
        joinBefore: "\n\n",
      });
  };
  if (!options.workspaceGovernance?.trim()) {
    if (codemodeIsAvailable(options)) {
      add({
        id: "codemode",
        title: "Codemode",
        content: CODEMODE_PROGRAMMATIC_DIRECTIVE,
      });
    }
    if (options.codeSearchAvailable) {
      add({ id: "code_search", title: "Code search", content: CODE_SEARCH_DIRECTIVE });
    }
    pushAgentInstructions();
    if (
      gitBindingDiscoveryApplies(
        options.gitCredentialBindings,
        promptSandboxBackend(settings, options.activeSandboxBackend, options.homeSandboxBackend),
      )
    ) {
      add({
        id: "git_bindings",
        title: "Git credential bindings",
        content: GIT_BINDING_DISCOVERY_DIRECTIVE,
      });
    }
    push("workspace_memory", "Workspace memory", options.workspaceMemory);
    if (skillCatalogLayerApplies(options))
      push("skill_catalog", "Skills", formatSkillCatalog(options.skillCatalog!));
    push("session_instructions", "Session instructions", options.sessionInstructions);
  } else {
    // Directives follow the session text on this path, so the agent layer
    // sits right after the persona to stay ahead of session instructions.
    pushAgentInstructions();
    push("workspace_governance", "Workspace governance", options.workspaceGovernance);
    if (skillCatalogLayerApplies(options))
      push("skill_catalog", "Skills", formatSkillCatalog(options.skillCatalog!));
    push("session_instructions", "Session instructions", options.sessionInstructions);
    if (codemodeIsAvailable(options)) {
      add({
        id: "codemode",
        title: "Codemode",
        content: CODEMODE_PROGRAMMATIC_DIRECTIVE,
      });
    }
    if (options.codeSearchAvailable) {
      add({ id: "code_search", title: "Code search", content: CODE_SEARCH_DIRECTIVE });
    }
    if (
      gitBindingDiscoveryApplies(
        options.gitCredentialBindings,
        promptSandboxBackend(settings, options.activeSandboxBackend, options.homeSandboxBackend),
      )
    ) {
      add({
        id: "git_bindings",
        title: "Git credential bindings",
        content: GIT_BINDING_DISCOVERY_DIRECTIVE,
      });
    }
    push("workspace_memory", "Workspace memory", options.workspaceMemory);
  }
  // The deployment persona with no workspace environment or sandbox
  // environment is shared by every interactive session; a workspace
  // persona is not. An agent chat extends it through the agent's
  // instructions, which every chat of that agent shares.
  let stable = sharedPersona
    ? `${operationalInstructions}\n\n${personaAndCore}`
    : operationalInstructions;
  if (sharedPersona && agentLayer) {
    const through = layers.findIndex((layer) => layer.id === "agent_instructions");
    const directives = layers.slice(2, through);
    if (
      through > 1 &&
      directives.every((layer) => layer.id === "codemode" || layer.id === "code_search")
    )
      stable = joinPersistentAgentInstructionLayers(layers.slice(0, through + 1));
  }
  return { layers, composed: joinPersistentAgentInstructionLayers(layers), stablePrefix: stable };
}

function codemodeIsAvailable(options: BuildAgentOptions): boolean {
  return options.codemodeAvailable ?? Boolean(options.codemodeTokenSeed);
}

export const GIT_BINDING_DISCOVERY_DIRECTIVE =
  "This managed sandbox has multiple credential bindings for at least one Git provider. Native Git selects credentials from the repository remote. For gh, glab, or az, run inside the intended attached repository so its origin selects the binding; when running elsewhere, inspect $HOME/.opengeni/git-bindings.json and set OPENGENI_GIT_BINDING to the listed credentialBindingId. The inventory contains identifiers and repository routes, never credential values. A binding marked git_http_broker is Git-only, so use the configured provider MCP tools for provider API operations on it.";

/**
 * Make multi-account provider-CLI selection discoverable to the model.
 *
 * Binding ids are opaque routing identifiers, not credentials. The detailed,
 * secret-free repository mapping is materialized in the sandbox by the Git
 * setup hook so prompts stay compact.
 */
export function appendGitCredentialBindingInstructions(
  composed: string,
  bindings: GitCredentialBindingSeed[] | undefined,
  activeSandboxBackend?: Settings["sandboxBackend"],
): string {
  if (activeSandboxBackend === "selfhosted" || !bindings?.length) {
    return composed;
  }
  const bindingsByProvider = new Map<GitCredentialProvider, Set<string>>();
  for (const binding of bindings) {
    const ids = bindingsByProvider.get(binding.provider) ?? new Set<string>();
    ids.add(binding.credentialBindingId);
    bindingsByProvider.set(binding.provider, ids);
  }
  return [...bindingsByProvider.values()].some((ids) => ids.size > 1)
    ? `${composed} ${GIT_BINDING_DISCOVERY_DIRECTIVE}`
    : composed;
}
