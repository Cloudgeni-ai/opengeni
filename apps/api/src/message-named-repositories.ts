import {
  resourceMountPath,
  resourceMountPathCollisionKey,
  resourcesIncludeRepository,
  type GitHubRepository,
  type GitHubRepositoryReference,
  type RepositoryResourceRef,
  type ResourceRef,
} from "@opengeni/contracts";
import {
  hasPermission,
  type ApiRouteDeps,
  type MessageNamedRepositoryResolver,
} from "@opengeni/core";
import { listGitHubInstallationAccessForWorkspace } from "@opengeni/db";
import {
  githubRepositoryResourceRef,
  listWorkspaceGitHubRepositories,
  listWorkspaceGitHubRepositoryBranchNames,
} from "./github-access";

/**
 * The branch a `/tree/<rest>` link names. A branch may hold `/`, so `rest`
 * can be a branch followed by a folder: the longest prefix that is one of the
 * repository's branches wins. Null means the default branch.
 */
async function treeLinkRef(
  deps: ApiRouteDeps,
  repository: GitHubRepository,
  tree: string | null,
): Promise<string | null> {
  if (!tree) return null;
  if (!tree.includes("/")) return tree;
  const branches = await listWorkspaceGitHubRepositoryBranchNames(deps, repository).catch(
    () => null,
  );
  if (!branches) return null;
  const segments = tree.split("/");
  for (let length = segments.length; length > 0; length -= 1) {
    const candidate = segments.slice(0, length).join("/");
    if (branches.has(candidate)) return candidate;
  }
  return null;
}

/**
 * The repositories a message names that the workspace GitHub App offers the
 * sender now, as the repository picker attaches them: the same catalog and
 * `github:use` permission, on the default branch or the branch a `/tree/`
 * link names, best effort (`optional`). Archived repositories, ones the chat
 * already has, and ones whose folder another repository of the chat already
 * uses are skipped.
 *
 * Your GitHub (the person's own connection) is not used here: attaching it
 * asks the person to acknowledge what a shared chat can see, which a message
 * cannot do, so those repositories stay a picker choice.
 */
export function createMessageNamedRepositoryResolver(
  routeDeps: () => ApiRouteDeps,
  services: {
    listInstallationAccess: typeof listGitHubInstallationAccessForWorkspace;
    listCatalog: typeof listWorkspaceGitHubRepositories;
  } = {
    listInstallationAccess: listGitHubInstallationAccessForWorkspace,
    listCatalog: listWorkspaceGitHubRepositories,
  },
): MessageNamedRepositoryResolver {
  return async ({ grant, workspaceId, references, attached }) => {
    if (!hasPermission(grant.permissions, "github:use")) return [];
    const deps = routeDeps();
    // An installation's repositories all belong to its account, so a name
    // whose owner no bound installation has ("and/or", "src/app") needs no
    // GitHub call: the message is sent without one.
    const owners = new Set(
      (await services.listInstallationAccess(deps.db, workspaceId)).flatMap((installation) =>
        installation.accountLogin ? [installation.accountLogin.toLowerCase()] : [],
      ),
    );
    const candidates = references.filter((reference) => owners.has(reference.owner.toLowerCase()));
    if (candidates.length === 0) return [];
    const catalog = await services.listCatalog(deps, workspaceId);
    if (catalog.length === 0) return [];
    return await selectMessageNamedRepositories(deps, catalog, candidates, attached);
  };
}

export async function selectMessageNamedRepositories(
  deps: ApiRouteDeps,
  catalog: readonly GitHubRepository[],
  references: readonly GitHubRepositoryReference[],
  attached: readonly ResourceRef[],
): Promise<RepositoryResourceRef[]> {
  const byName = new Map<string, GitHubRepository>();
  for (const repository of [...catalog].sort(
    (left, right) => left.installationId - right.installationId || left.id - right.id,
  )) {
    const key = repository.fullName.toLowerCase();
    if (!byName.has(key)) byName.set(key, repository);
  }
  const mountKeys = new Set(
    attached.map((resource) => resourceMountPathCollisionKey(resourceMountPath(resource))),
  );
  const resources: RepositoryResourceRef[] = [];
  for (const reference of references) {
    const repository = byName.get(reference.key);
    if (!repository || repository.archived === true) continue;
    let resource: RepositoryResourceRef;
    try {
      resource = { ...githubRepositoryResourceRef(repository), optional: true };
    } catch {
      continue;
    }
    if (resourcesIncludeRepository([...attached, ...resources], resource.uri)) continue;
    const mountKey = resourceMountPathCollisionKey(resourceMountPath(resource));
    if (mountKeys.has(mountKey)) continue;
    const ref = await treeLinkRef(deps, repository, reference.tree);
    mountKeys.add(mountKey);
    resources.push(ref ? { ...resource, ref } : resource);
  }
  return resources;
}
