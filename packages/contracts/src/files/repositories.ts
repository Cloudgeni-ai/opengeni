import { z } from "zod";
import * as primitives from "../primitives";
import {
  GitCredentialBindingId,
  GitCredentialProvider,
  GitProviderRepositoryId,
  GitRepositoryAccess,
} from "../connections/git-credentials";
import { defineSchema } from "../define-schema";
import {
  defaultRepositoryMountPath,
  gitRemoteUriAliases,
  repositoryMembershipKey,
  resourceMountPathCollisionKey,
} from "../repository-paths";

export const RepositoryResourceRef = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.literal("repository"),
    uri: primitives.nonEmptyString,
    ref: primitives.nonEmptyString,
    /**
     * Optional immutable Git object fence. Repository materialization must fail
     * when the checked-out HEAD is not this exact commit. Event-driven sessions
     * use it to prevent a mutable PR branch from changing underneath a review.
     */
    expectedCommitSha: primitives.string.regex(/^[0-9a-f]{40}$/).optional(),
    mountPath: z.string().min(1).optional(),
    subpath: z.string().min(1).optional(),
    provider: GitCredentialProvider.optional(),
    connectionType: z.literal("github_personal").optional(),
    credentialBindingId: GitCredentialBindingId.optional(),
    access: GitRepositoryAccess.optional(),
    repositoryId: GitProviderRepositoryId.optional(),
    installationId: GitProviderRepositoryId.optional(),
    projectId: GitProviderRepositoryId.optional(),
    connectionId: z.string().min(1).optional(),
    githubInstallationId: z.number().int().positive().optional(),
    githubRepositoryId: z.number().int().positive().optional(),
    /**
     * Best-effort materialization. When true, a failed clone of this repository
     * logs a warning and the session continues without it instead of failing
     * sandbox setup. Opengeni sets it on repositories it attaches on the
     * person's behalf (a Slack task's repositories from the person's new-chat
     * form); a repository a caller names explicitly stays strict unless the
     * caller opts in. Only `true` is stored.
     */
    optional: primitives.optionalBoolean,
  }),
);

export type RepositoryResourceRef = z.infer<typeof RepositoryResourceRef>;

function positiveGitProviderInteger(value: unknown): number | null {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value) && Number(value) > 0) {
    return Number(value);
  }
  return null;
}

/**
 * Resolve whether a repository participates in platform-brokered Git auth.
 * Provider-less public repositories return null; legacy GitHub aliases infer
 * GitHub only when both positive installation and repository ids are present.
 */
export function gitCredentialProviderForRepository(
  resource: RepositoryResourceRef,
): GitCredentialProvider | null {
  if (resource.provider) return resource.provider;
  if (
    positiveGitProviderInteger(resource.githubInstallationId) &&
    positiveGitProviderInteger(resource.githubRepositoryId)
  ) {
    return "github";
  }
  return null;
}

/**
 * Derive the one canonical runtime/broker identity for a repository credential.
 * Every consumer must use this helper so mint grouping, token filenames, and
 * credential-helper routing cannot diverge on legacy provider ids.
 */
export function gitCredentialBindingIdForRepository(
  resource: RepositoryResourceRef,
  provider: GitCredentialProvider | null = gitCredentialProviderForRepository(resource),
): GitCredentialBindingId | null {
  if (!provider) return null;
  const installationId =
    provider === "github"
      ? positiveGitProviderInteger(resource.githubInstallationId ?? resource.installationId)
      : null;
  return (
    resource.credentialBindingId ??
    resource.connectionId ??
    (installationId ? `github-installation:${installationId}` : provider)
  );
}

/**
 * A repository a person (or an API caller) removed from a session. The record
 * lasts until a person attaches the repository again: until then an agent
 * cannot re-attach it (through a message, a child session or a goal
 * continuation), queued turns and older resource snapshots leave it out, and
 * child sessions created later inherit the record. `sandboxCleanupPending`
 * is true until a managed-sandbox turn has removed the repository folder and
 * credential binding from the sandbox.
 */
export const SessionRemovedRepository = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      /** Identifies this removal; cleanup settles exactly this entry. */
      id: primitives.uuid,
      resource: RepositoryResourceRef,
      removedAt: primitives.string,
      sandboxCleanupPending: z.boolean(),
    })
    .strict(),
);

export type SessionRemovedRepository = z.infer<typeof SessionRemovedRepository>;

/**
 * Most removal records one session keeps, one per repository. Past the bound
 * the oldest records whose cleanup already ran are dropped first; an agent
 * could then attach a repository whose record was dropped.
 */
export const SESSION_REMOVED_REPOSITORIES_MAX = 500;

/** Stored removal records, skipping unreadable entries (an unreadable value is empty). */
export function parseSessionRemovedRepositories(value: unknown): SessionRemovedRepository[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const parsed = SessionRemovedRepository.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** The removal record for the repository at `uri`, if it was removed. */
export function findSessionRemovedRepository(
  removed: readonly SessionRemovedRepository[],
  uri: string,
): SessionRemovedRepository | undefined {
  const key = repositoryMembershipKey(uri);
  if (key === null) return undefined;
  return removed.find((entry) => repositoryMembershipKey(entry.resource.uri) === key);
}

/** The fields that carry a repository's GitHub id, in either connection's shape. */
export type GitHubRepositoryIdentity = {
  provider?: string | undefined;
  githubRepositoryId?: unknown;
  repositoryId?: unknown;
};

/**
 * A repository's stable GitHub id, whichever connection attached it: the
 * GitHub App's `githubRepositoryId`, or Your GitHub's `repositoryId` (provider
 * "github"). GitHub numbers repositories once for both, so the two compare.
 * Null for other providers and for repositories named only by URL.
 */
export function githubRepositoryIdOf(resource: GitHubRepositoryIdentity): number | null {
  const appId = positiveGitProviderInteger(resource.githubRepositoryId);
  if (appId !== null) return appId;
  return resource.provider === "github" ? positiveGitProviderInteger(resource.repositoryId) : null;
}

type AutomationRepositoryShape = {
  runMode?: string | null | undefined;
  /** Its own reusable chat, once made. */
  reusableSessionId?: string | null | undefined;
  schedule?: { type: string } | null | undefined;
  agentConfig: {
    resources?:
      | readonly { kind: string; mountPath?: string | null | undefined }[]
      | null
      | undefined;
  };
  events?:
    | {
        triggers?: readonly {
          sourceId: string;
          sourceKind?: string | undefined;
          conditions?: readonly { field: string; op: string; value?: unknown }[] | undefined;
        }[];
      }
    | null
    | undefined;
};

/**
 * Whether an automation's runs have a repository without its agent's. Runs
 * that continue a chat (an existing chat, or its own reusable chat once made)
 * have only what that chat holds: `chatHasRepository` says whether it holds
 * one; left out, it counts (the server decides). Runs that make a chat have
 * the automation's own saved repository (from before agents had
 * repositories), or, when it starts only on GitHub events with a new chat per
 * run, the repository each event is about. `sourceKind` names a trigger's
 * source kind when it doesn't carry one; null (unknown) doesn't count as
 * GitHub.
 */
export function automationBringsRepository(
  task: AutomationRepositoryShape,
  sourceKind: (trigger: { sourceId: string }) => string | null,
  chatHasRepository: () => boolean = () => true,
): boolean {
  if (
    task.runMode === "existing_session" ||
    (task.runMode === "reusable_session" && task.reusableSessionId)
  )
    return chatHasRepository();
  return newChatBringsRepository(task, sourceKind);
}

/** The rule for runs that make their chat (`automationBringsRepository`). */
function newChatBringsRepository(
  task: AutomationRepositoryShape,
  sourceKind: (trigger: { sourceId: string }) => string | null,
): boolean {
  if ((task.agentConfig.resources ?? []).some((resource) => resource.kind === "repository"))
    return true;
  const triggers = task.events?.triggers ?? [];
  if (task.runMode !== "new_session_per_run" || triggers.length === 0) return false;
  if (task.schedule && task.schedule.type !== "manual") return false;
  // Each event's repository opens in its default folder, so a resource of its
  // own can't take that folder (the same exact-folder rule as attaching): for
  // a trigger narrowed to named repositories, none of theirs; for one about
  // any repository, none shaped like a repository's.
  const folders = (task.agentConfig.resources ?? []).flatMap(ownResourceFolder);
  if (folders.length > 0 && !triggers.every((trigger) => eventFoldersFree(trigger, folders)))
    return false;
  return triggers.every((trigger) => (trigger.sourceKind ?? sourceKind(trigger)) === "github");
}

const GITHUB_REPOSITORY_FOLDERS = "repos/github.com";

/** A resource's own folder, as the collision check compares it. */
function ownResourceFolder(resource: {
  kind: string;
  mountPath?: string | null | undefined;
}): string[] {
  if (typeof resource.mountPath !== "string") return [];
  try {
    return [resourceMountPathCollisionKey(resource.mountPath)];
  } catch {
    return [];
  }
}

/** The folder a GitHub repository named `owner/name` opens in, as the collision check compares it. */
function githubRepositoryFolder(name: unknown): string | null {
  if (typeof name !== "string") return null;
  try {
    return resourceMountPathCollisionKey(
      defaultRepositoryMountPath(`https://github.com/${name}.git`, "github"),
    );
  } catch {
    return null;
  }
}

/**
 * Whether an event about the repository whose folder this is could fire the
 * trigger, under its `data.repository.full_name` conditions as event matching
 * reads them. GitHub's spelling of that repository isn't known here, only its
 * folder (the name in lowercase). An exact inclusion (`equals`, `in`) pins it
 * to the names listed that open in this folder, and the other conditions are
 * then read on those names exactly. Without one, any spelling may come, so an
 * exclusion never rules the folder out; `contains` ignores case either way.
 * A condition it can't read counts as matching.
 */
function repositoryFolderCouldMatch(
  conditions: readonly { field: string; op: string; value?: unknown }[],
  folder: string,
): boolean {
  const lowered = folder.slice(GITHUB_REPOSITORY_FOLDERS.length + 1);
  const listed = (value: unknown) => (Array.isArray(value) ? value : [value]);
  const repository = conditions.filter(
    (condition) => condition.field === "data.repository.full_name",
  );
  let names: string[] | null = null;
  for (const condition of repository) {
    if (condition.op !== "equals" && condition.op !== "in") continue;
    const these = listed(condition.value).filter(
      (one): one is string => typeof one === "string" && githubRepositoryFolder(one) === folder,
    );
    names = names ? names.filter((name) => these.includes(name)) : these;
  }
  const holds = (condition: { op: string; value?: unknown }, name: string | null) => {
    switch (condition.op) {
      case "equals":
      case "in":
        // Already applied to `names`.
        return true;
      case "not_equals":
      case "not_in":
        return name === null || !listed(condition.value).includes(name);
      case "contains":
        return typeof condition.value === "string"
          ? lowered.includes(condition.value.toLowerCase())
          : true;
      case "not_exists":
        return false;
      default:
        return true;
    }
  };
  const candidates: (string | null)[] = names ?? [null];
  return candidates.some((name) => repository.every((condition) => holds(condition, name)));
}

/**
 * Whether every repository a trigger's events can be about keeps its default
 * folder free: no folder of the automation's own resources shaped like a
 * repository's (`repos/github.com/<owner>/<repo>`) belongs to one the
 * trigger's repository conditions let through.
 */
function eventFoldersFree(
  trigger: {
    conditions?: readonly { field: string; op: string; value?: unknown }[] | undefined;
  },
  folders: readonly string[],
): boolean {
  return !folders.some(
    (folder) =>
      folder.startsWith(`${GITHUB_REPOSITORY_FOLDERS}/`) &&
      folder.slice(GITHUB_REPOSITORY_FOLDERS.length + 1).split("/").length === 2 &&
      repositoryFolderCouldMatch(trigger.conditions ?? [], folder),
  );
}

/**
 * For runs that make their chat, `automationBringsRepository` on the server,
 * reading a trigger's source kind only when it decides the answer. Runs that
 * continue a chat are the caller's to check against that chat.
 */
export async function automationBringsRepositoryAsync(
  task: AutomationRepositoryShape,
  sourceKind: (trigger: { sourceId: string }) => Promise<string | null>,
): Promise<boolean> {
  if (newChatBringsRepository(task, () => null)) return true;
  // Not even if every unread source were GitHub: no need to read them.
  if (!newChatBringsRepository(task, () => "github")) return false;
  const kinds = new Map<string, string | null>();
  for (const trigger of task.events?.triggers ?? []) {
    if (trigger.sourceKind === undefined && !kinds.has(trigger.sourceId))
      kinds.set(trigger.sourceId, await sourceKind(trigger));
  }
  return newChatBringsRepository(task, (trigger) => kinds.get(trigger.sourceId) ?? null);
}

/**
 * Whether a removal record is of this repository: the same GitHub repository
 * id when both have one (a renamed repository keeps its id; another
 * repository that reuses the name has a new one), else the same URI.
 */
export function sessionRemovedRepositoryMatches(
  entry: SessionRemovedRepository,
  resource: GitHubRepositoryIdentity & { uri: string },
): boolean {
  const id = githubRepositoryIdOf(resource);
  const removedId = githubRepositoryIdOf(entry.resource);
  if (id !== null && removedId !== null) return id === removedId;
  const key = repositoryMembershipKey(resource.uri);
  return key !== null && repositoryMembershipKey(entry.resource.uri) === key;
}

/** The removal record of this repository (`sessionRemovedRepositoryMatches`), if any. */
export function findSessionRemovedRepositoryResource(
  removed: readonly SessionRemovedRepository[],
  resource: GitHubRepositoryIdentity & { uri: string },
): SessionRemovedRepository | undefined {
  return removed.find((entry) => sessionRemovedRepositoryMatches(entry, resource));
}

/**
 * Keep the newest record per repository (by GitHub id when known, so another
 * repository that reuses a removed one's name keeps both; else by URI) and stay within
 * `SESSION_REMOVED_REPOSITORIES_MAX`, dropping settled records before
 * records whose sandbox cleanup is still pending.
 */
export function boundSessionRemovedRepositories(
  removed: readonly SessionRemovedRepository[],
): SessionRemovedRepository[] {
  const newest = new Map<string, SessionRemovedRepository>();
  for (const entry of removed) {
    const uriKey = repositoryMembershipKey(entry.resource.uri);
    if (uriKey === null) continue;
    const id = githubRepositoryIdOf(entry.resource);
    const key = id === null ? `uri:${uriKey}` : `github:${id}`;
    newest.delete(key);
    newest.set(key, entry);
  }
  const entries = [...newest.values()];
  let excess = entries.length - SESSION_REMOVED_REPOSITORIES_MAX;
  if (excess <= 0) return entries;
  const dropped = new Set<SessionRemovedRepository>();
  for (const pending of [false, true]) {
    for (const entry of entries) {
      if (excess <= 0) break;
      if (entry.sandboxCleanupPending === pending) {
        dropped.add(entry);
        excess -= 1;
      }
    }
  }
  return entries.filter((entry) => !dropped.has(entry));
}

/** Provider-aware Git credential-helper path aliases, without a leading slash. */
export function gitRemotePathAliases(
  uri: string,
  provider: GitCredentialProvider | null | undefined,
): string[] {
  return gitRemoteUriAliases(uri, provider).map((alias) =>
    new URL(alias).pathname.replace(/^\/+|\/+$/g, ""),
  );
}
