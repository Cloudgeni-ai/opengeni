import { type ResourceRef, resourceMountPath } from "@opengeni/contracts";
import { randomUUID } from "node:crypto";

export const SKIPPED_OPTIONAL_REPOSITORY_PREFIX = "Warning: skipped optional repository resource ";

/**
 * The clone script's report of a folder it moved aside instead of deleting:
 * this prefix, the run's token in brackets, a colon, then the target, the new
 * path and a reason code, tab-separated.
 */
export const RECOVERED_REPOSITORY_PREFIX = "Notice: moved repository folder aside";

const RECOVERED_REPOSITORY_NAME = /^\.opengeni-recovered-\d{8}T\d{6}Z(?:-\d+)?$/u;

const RECOVERED_REPOSITORY_REASONS: Record<string, string> = {
  unreadable: "it was not a readable Git work tree",
  "remote-commits": "the remote now has commits",
};

/** A fresh token for one clone run's move-aside reports. */
export function repositoryRecoveryNoticeToken(): string {
  return randomUUID().replaceAll("-", "");
}

/** One repository folder the clone hook moved aside before cloning fresh. */
export type RecoveredRepositoryFolder = {
  /** Absolute path of the repository folder, as the sandbox sees it. */
  target: string;
  /** Absolute path the earlier copy now has. */
  movedTo: string;
  /** Workspace-relative mount path of the repository. */
  path: string;
  /** Workspace-relative path of the earlier copy. */
  movedToPath: string;
  reason: string;
};

/**
 * The folders the clone script reported moving aside. Only whole lines carrying
 * this run's token count, for this hook's own repository targets moved to
 * their own recovery sibling, with a known reason code: no other output (a
 * remote's fetch messages) can add an entry or choose its text.
 */
export function recoveredRepositoryFolders(
  output: string,
  resources: Extract<ResourceRef, { kind: "repository" }>[],
  token: string,
): RecoveredRepositoryFolder[] {
  if (!/^[0-9a-f]{32}$/u.test(token)) return [];
  const linePrefix = `${RECOVERED_REPOSITORY_PREFIX} [${token}]: `;
  // The longest matching mount path, so `app` never claims `repos/acme/app`.
  const repositories = resources
    .map((resource) => ({ resource, mountPath: resourceMountPath(resource) }))
    .sort((left, right) => right.mountPath.length - left.mountPath.length);
  const recovered: RecoveredRepositoryFolder[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (!line.startsWith(linePrefix)) continue;
    const fields = line.slice(linePrefix.length).split("\t");
    if (fields.length !== 3) continue;
    const [target = "", movedTo = "", code = ""] = fields;
    const repository = repositories.find(({ mountPath }) => target.endsWith(`/${mountPath}`));
    if (!repository) continue;
    const recoveredName = movedTo.slice(target.length);
    if (!movedTo.startsWith(target) || !RECOVERED_REPOSITORY_NAME.test(recoveredName)) continue;
    const pinned = repository.resource.expectedCommitSha;
    const reason =
      code === "pin"
        ? pinned
          ? `its checked-out commit is not the pinned commit ${pinned}`
          : undefined
        : RECOVERED_REPOSITORY_REASONS[code];
    if (!reason) continue;
    if (recovered.some((entry) => entry.movedTo === movedTo)) continue;
    recovered.push({
      target,
      movedTo,
      path: repository.mountPath,
      movedToPath: `${repository.mountPath}${recoveredName}`,
      reason,
    });
  }
  return recovered;
}

/** The clone event's workspace-relative record of folders moved aside. */
export function recoveredRepositoriesPayload(folders: RecoveredRepositoryFolder[]) {
  return folders.length > 0
    ? {
        recoveredRepositories: folders.map((folder) => ({
          path: folder.path,
          movedTo: folder.movedToPath,
        })),
      }
    : {};
}

/** Model text for repository folders the clone hook moved aside. */
export function recoveredRepositoryFoldersNote(folders: RecoveredRepositoryFolder[]): string {
  if (folders.length === 0) return "";
  return [
    "[Opengeni setup notice] These repository folders were moved aside instead of deleted, and a fresh copy was cloned in their place:",
    ...folders.map(
      (folder) => `- ${folder.target} was moved to ${folder.movedTo} because ${folder.reason}.`,
    ),
    "Any uncommitted or unpushed work from before is in the moved copy. Tell the user, and copy back what they need; the moved copy can be deleted once it is no longer needed.",
  ].join("\n");
}
