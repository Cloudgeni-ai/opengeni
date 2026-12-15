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
  findWorkspaceGitHubRepositoryBranch,
  githubRepositoryResourceRef,
  listWorkspaceGitHubRepositories,
} from "./github-access";

/** At most this many names of the workspace's owners are looked up per message. */
const MESSAGE_NAMED_REPOSITORY_LOOKUP_LIMIT = 20;

/** A `/tree/` link's branch is looked for among this many of its leading parts. */
const TREE_LINK_BRANCH_SEGMENTS = 10;

/**
 * The branch a `/tree/<rest>` link names. A branch may hold `/`, so `rest`
 * can be a branch followed by a folder: the longest prefix that is one of the
 * repository's branches wins, each prefix checked by name. Null means its
 * branch couldn't be found (none of the prefixes is a branch, GitHub failed,
 * or the send stopped waiting). Only called for a link that names a ref, so
 * any branch name, including one called `default`, is looked up as given.
 */
async function treeLinkRef(
  deps: ApiRouteDeps,
  repository: GitHubRepository,
  tree: string,
  signal: AbortSignal | undefined,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const segments = tree.split("/").slice(0, TREE_LINK_BRANCH_SEGMENTS);
  const candidates = segments.map((_, index) => segments.slice(0, index + 1).join("/"));
  // The signal also stops the lookup's GitHub requests, so none keeps running
  // after the send stops waiting.
  const lookup = findWorkspaceGitHubRepositoryBranch(deps, repository, candidates, signal).catch(
    () => null,
  );
  return signal
    ? await Promise.race([
        lookup,
        new Promise<null>((resolve) =>
          signal.addEventListener("abort", () => resolve(null), { once: true }),
        ),
      ])
    : await lookup;
}

/**
 * The repositories a message names that the workspace GitHub App offers the
 * sender now, as the repository picker attaches them: the same catalog and
 * `github:use` permission, on the default branch or the branch a `/tree/`
 * link names, best effort (`optional`). A link whose branch can't be found
 * attaches nothing rather than another branch. Archived repositories, ones the chat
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
  return async ({ grant, workspaceId, references, attached, signal }) => {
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
    const candidates = references
      .filter((reference) => owners.has(reference.owner.toLowerCase()))
      .slice(0, MESSAGE_NAMED_REPOSITORY_LOOKUP_LIMIT);
    if (candidates.length === 0) return [];
    const catalog = await services.listCatalog(deps, workspaceId);
    if (catalog.length === 0) return [];
    return await selectMessageNamedRepositories(deps, catalog, candidates, attached, signal);
  };
}

/**
 * The repositories to attach, in message order. The `/tree/` branch lookups
 * run at once, so a message naming several branches waits for the slowest
 * one, not their sum; `signal` (the send's timeout) stops waiting for them.
 */
export async function selectMessageNamedRepositories(
  deps: ApiRouteDeps,
  catalog: readonly GitHubRepository[],
  references: readonly GitHubRepositoryReference[],
  attached: readonly ResourceRef[],
  signal?: AbortSignal,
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
  const selected: Array<{
    resource: RepositoryResourceRef;
    repository: GitHubRepository;
    tree: string | null;
  }> = [];
  for (const reference of references) {
    const repository = byName.get(reference.key);
    if (!repository || repository.archived === true) continue;
    let resource: RepositoryResourceRef;
    try {
      resource = { ...githubRepositoryResourceRef(repository), optional: true };
    } catch {
      continue;
    }
    if (
      resourcesIncludeRepository(
        [...attached, ...selected.map((entry) => entry.resource)],
        resource.uri,
      )
    ) {
      continue;
    }
    const mountKey = resourceMountPathCollisionKey(resourceMountPath(resource));
    if (mountKeys.has(mountKey)) continue;
    mountKeys.add(mountKey);
    selected.push({ resource, repository, tree: reference.tree });
  }
  const resolved = await Promise.all(
    selected.map(async ({ resource, repository, tree }) => {
      // No `/tree/` ref: the repository's default branch, as the picker attaches it.
      if (!tree) return resource;
      const ref = await treeLinkRef(deps, repository, tree, signal);
      return ref === null ? null : { ...resource, ref };
    }),
  );
  return resolved.filter((resource): resource is RepositoryResourceRef => resource !== null);
}
