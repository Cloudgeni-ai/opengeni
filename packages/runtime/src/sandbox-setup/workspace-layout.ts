import { renderManifestDescription } from "@openai/agents/sandbox";
import type { Settings } from "@opengeni/config";
import { type AgentRenderer, type ResourceRef, resourceMountPath } from "@opengeni/contracts";
import { connectedMachineGuidance } from "../agent-instructions/modules/machines";
import {
  GIT_BINDING_DISCOVERY_DIRECTIVE,
  gitBindingDiscoveryApplies,
  repositoryIdentitiesFor,
} from "../agent/persistent-instructions";
import type { GitCredentialBindingSeed } from "../git/credential-seeds";
import type { WorkspaceSkillSearchPath } from "../workspace-skills";
import { type WorkspacePlacement, buildManifest } from "./manifest";

/**
 * The filesystem layout of a turn's workspace as the model reads it: the
 * turn's manifest (`buildManifest`, same placement) rendered the way the SDK
 * renders its filesystem section. It is the only place the model learns the
 * workspace: the system prompt has none of it (`manifestInstructions: false`),
 * because the root changes when the session moves to another machine and
 * every cached request prefix would change with it. The worker delivers it as
 * a session history item (`ensureSessionWorkspaceFilesystem`). Null without a
 * sandbox.
 *
 * Files are left out: they are attached per turn and the turn's attachment
 * notice describes them, so the layout of a turn with a file is the layout of
 * a turn without one. (A file entry would also need the turn's pre-signed
 * download where storage cannot be mounted, which the layout has no use for.)
 */
export function workspaceFilesystemLayout(
  settings: Settings,
  resources: ResourceRef[],
  options: WorkspacePlacement & {
    /** The configured agent's renderer; omitted for a plain chat. */
    renderer?: AgentRenderer;
    /** The session's own backend, as the system prompt describes it (`promptSandboxBackend`). */
    homeSandboxBackend?: Settings["sandboxBackend"];
    /** The Git credential bindings installed in the turn's managed sandbox. */
    gitCredentialBindings?: GitCredentialBindingSeed[];
    /**
     * The Connected Machine's agent runs gh through the person's GitHub
     * gateway (`github_gateway_proxy`), so gh there acts as the person for the
     * chat's Your GitHub repositories.
     */
    connectedMachineGitHubGateway?: boolean;
  } = {},
): string | null {
  if (settings.sandboxBackend === "none") return null;
  const manifest = buildManifest(
    settings,
    resources.filter((resource) => resource.kind !== "file"),
    {},
    [],
    options,
  );
  const layout = renderManifestDescription(manifest, { depth: 3 }).text;
  // A chat created on a Connected Machine keeps that system prompt after it
  // moves to a managed sandbox; it learns what the managed sandbox means here,
  // including how to pick among several Git credential bindings, which the
  // system prompt of a managed-sandbox chat would have said.
  const activeBackend = options.activeSandboxBackend ?? settings.sandboxBackend;
  if (
    options.homeSandboxBackend === "selfhosted" &&
    activeBackend !== "selfhosted" &&
    activeBackend !== "none"
  )
    return [
      layout,
      gitBindingDiscoveryApplies(options.gitCredentialBindings, activeBackend)
        ? `${MANAGED_SANDBOX_NOT_CONNECTED_MACHINE_GUIDANCE} ${GIT_BINDING_DISCOVERY_DIRECTIVE}`
        : MANAGED_SANDBOX_NOT_CONNECTED_MACHINE_GUIDANCE,
    ].join("\n\n");
  // The system prompt describes the deployment's own kind of compute
  // (promptSandboxBackend). A session that moved onto a Connected Machine
  // learns what that means here, with the layout that changes with the move.
  if (
    options.activeSandboxBackend !== "selfhosted" ||
    settings.sandboxBackend === "selfhosted" ||
    options.homeSandboxBackend === "selfhosted"
  ) {
    // A chat whose system prompt describes the machine learns here, with the
    // machine it is on, whether gh acts as the person.
    const gh =
      options.activeSandboxBackend === "selfhosted"
        ? connectedMachinePersonalGitHubCliGuidance(
            resources,
            options.connectedMachineGitHubGateway === true,
          )
        : null;
    return gh ? `${layout}\n\n${gh}` : layout;
  }
  return [
    layout,
    connectedMachineGuidance(options.renderer),
    CONNECTED_MACHINE_NOT_MANAGED_GUIDANCE,
    connectedMachinePersonalGitGuidance(resources, options.connectedMachineGitHubGateway === true),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** What the managed-sandbox guidance in the system prompt does not cover on a Connected Machine. */
const CONNECTED_MACHINE_NOT_MANAGED_GUIDANCE =
  "Guidance about managed sandboxes does not apply on this machine: repository resources are not mounted under repos/, no brokered Git credentials or credential bindings are installed, and git, gh and other provider CLIs use whatever this machine is already signed in to.";

/**
 * The exception to the guidance above for the chat's Your GitHub repositories:
 * each command the chat runs on the machine carries the person's Git broker
 * credentials for their https remotes. Null without such repositories.
 */
function connectedMachinePersonalGitGuidance(
  resources: readonly ResourceRef[],
  githubGateway: boolean,
): string | null {
  const remotes = personalRemotes(resources);
  if (remotes.length === 0) return null;
  return `Exception: git over these https remotes (or their .git spelling) acts as the person through Your GitHub: ${remotes.join(", ")}. So that commits to them appear under the person's name, pass their identity on each git command that makes commits (commit, merge, rebase, cherry-pick): \`git -c user.name="$OPENGENI_PERSONAL_GIT_NAME" -c user.email="$OPENGENI_PERSONAL_GIT_EMAIL" commit ...\` (in PowerShell, \`$env:OPENGENI_PERSONAL_GIT_NAME\` and \`$env:OPENGENI_PERSONAL_GIT_EMAIL\`). Don't write it to a clone's config, which other worktrees of that clone share. Before pushing one, check that \`git remote get-url --push --all <remote>\` for the remote you push to shows only \`/v1/git/personal/\` routes; any other URL (an SSH remote or the machine's own rewrite) pushes with the machine's identity. ${
    githubGateway
      ? GH_ACTS_AS_THE_PERSON_GUIDANCE
      : "gh and raw GitHub API calls on this machine still use its own login, so for pull requests, reviews and other GitHub API work on these repositories use the github_personal__* tools."
  }`;
}

/** gh on a machine whose agent runs it through the person's GitHub gateway. */
const GH_ACTS_AS_THE_PERSON_GUIDANCE =
  "gh on this machine acts as the person through Your GitHub, for every repository; raw GitHub API calls don't. In clones of the chat's Your GitHub repositories, pass `--repo <owner>/<repo>` to gh and push with git before `gh pr create --head <branch>`.";

/** What gh acts as on this machine, for a chat whose system prompt describes Connected Machines. */
function connectedMachinePersonalGitHubCliGuidance(
  resources: readonly ResourceRef[],
  githubGateway: boolean,
): string | null {
  if (personalRemotes(resources).length === 0) return null;
  return githubGateway
    ? GH_ACTS_AS_THE_PERSON_GUIDANCE
    : "gh and raw GitHub API calls on this machine use its own login, not the person's.";
}

function personalRemotes(resources: readonly ResourceRef[]): string[] {
  return repositoryIdentitiesFor(resources, undefined, { byRemote: true }).map(
    (repository) => `\`${repository.path}\``,
  );
}

/** What a chat whose system prompt describes a Connected Machine needs to know in a managed sandbox. */
const MANAGED_SANDBOX_NOT_CONNECTED_MACHINE_GUIDANCE =
  "This chat runs in a managed sandbox, not on a Connected Machine, so guidance about Connected Machines does not apply here. In a `sandbox:` link use a path inside the workspace root above; never link to `/tmp` or another file outside it, and copy such a file into the workspace first. Repository resources are mounted under repos/<host>/<owner>/<repo>, and provider CLIs such as gh may be pre-authenticated through brokered Git credentials, so try them before asking for credentials.";

export function repositoryWorkspaceSkillPathsOption(resources: readonly ResourceRef[]): {
  workspaceSkillPaths?: readonly WorkspaceSkillSearchPath[];
} {
  const repositories = resources.filter(
    (resource): resource is Extract<ResourceRef, { kind: "repository" }> =>
      resource.kind === "repository",
  );
  if (repositories.length === 0) return {};

  const paths = new Map<string, WorkspaceSkillSearchPath>();
  const add = (path: string, source: string): void => {
    if (!paths.has(path)) paths.set(path, { path, source });
  };
  // A Connected Machine starts in its truthful host-native root, which may
  // itself be the selected repository. Managed sandboxes normally use the
  // repository mount paths below. Checking both keeps the rule portable.
  add(".agents/skills", "workspace .agents/skills");
  add(".claude/skills", "workspace .claude/skills");
  for (const repository of repositories) {
    const mountPath = resourceMountPath(repository);
    add(`${mountPath}/.agents/skills`, `${mountPath}/.agents/skills`);
    add(`${mountPath}/.claude/skills`, `${mountPath}/.claude/skills`);
  }
  return { workspaceSkillPaths: [...paths.values()] };
}
