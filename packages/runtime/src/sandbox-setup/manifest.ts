import { Manifest, dir, gitRepo } from "@openai/agents/sandbox";
import {
  type Settings,
  collectSandboxEnvironment,
  sandboxManifestEnvironmentNamePredicate,
} from "@opengeni/config";
import {
  type ResourceRef,
  assertUniqueResourceMountPaths,
  normalizeRepositorySubpath,
  resourceMountPath,
} from "@opengeni/contracts";
import { repositoryUsesSandboxClone } from "../repositories/git-connection";
import {
  type SandboxFileDownload,
  normalizeSandboxFileDownloads,
  sandboxDownloadDirectory,
} from "./file-downloads";

export function ensureManifest(
  manifest:
    | Manifest
    | {
        root?: string;
        entries?: Record<string, any>;
        environment?: Record<string, any>;
        extraPathGrants?: any[];
      },
): Manifest {
  if (
    manifest instanceof Manifest &&
    typeof manifest.mountTargetsForMaterialization === "function"
  ) {
    return manifest;
  }
  return new Manifest({
    ...(manifest.root ? { root: manifest.root } : {}),
    entries: manifest.entries ?? {},
    environment: manifest.environment ?? {},
    ...(manifest.extraPathGrants?.length ? { extraPathGrants: manifest.extraPathGrants } : {}),
  });
}

/**
 * Where a turn's workspace is: the backend of the box it runs on (the
 * deployment's own when absent) and, on a Connected Machine, the root that
 * machine reported.
 */
export type WorkspacePlacement = {
  activeSandboxBackend?: Settings["sandboxBackend"];
  sandboxWorkspaceRoot?: string;
};

/**
 * The manifest of a turn's workspace: its root and the resources Opengeni
 * puts there. A managed sandbox has `/workspace` with its repositories and an
 * ordinary directory for each attached file. A Connected Machine is the
 * person's own machine: its reported root and no resource entries
 * (repositories are not cloned there).
 *
 * Attached files always arrive as verified downloads, never as object-storage
 * mounts. A file is a per-turn input, but a box lives across turns: later turns
 * resume it or restore it from its archive. A mount is applied only when a box
 * is created (Modal's cloud bucket mounts; the SDK refuses to add a mount to a
 * live box), so a file attached to a later message was silently missing from
 * its path. A download lands the same way on every box, first turn or later.
 */
export function buildManifest(
  settings: Settings,
  resources: ResourceRef[],
  environment = collectSandboxEnvironment(settings),
  fileResourceDownloads: SandboxFileDownload[] = [],
  placement: WorkspacePlacement = {},
): Manifest {
  const onConnectedMachine = placement.activeSandboxBackend === "selfhosted";
  if (onConnectedMachine && !placement.sandboxWorkspaceRoot) {
    throw new Error("A Connected Machine workspace requires its reported workspace root");
  }
  assertUniqueResourceMountPaths(resources);
  const entries: Record<string, any> = {};
  const downloadsByFileId = new Map(
    normalizeSandboxFileDownloads(fileResourceDownloads).map((download) => [
      download.fileId,
      download,
    ]),
  );
  for (const resource of onConnectedMachine ? [] : resources) {
    if (resource.kind === "repository") {
      const mountPath = resourceMountPath(resource);
      if (repositoryUsesSandboxClone(settings, resource)) {
        entries[mountPath] = dir();
        continue;
      }
      entries[mountPath] = gitRepo({
        repo: resource.uri,
        ref: resource.ref,
        ...(resource.subpath ? { subpath: normalizeRepositorySubpath(resource.subpath) } : {}),
      });
      continue;
    }
    if (resource.kind === "file") {
      const mountPath = resourceMountPath(resource);
      const download = downloadsByFileId.get(resource.fileId);
      if (!download) {
        throw new Error(
          `File resource ${resource.fileId} has no verified download; attached files reach a sandbox only as downloads`,
        );
      }
      entries[mountPath] = sandboxDownloadDirectory(download, mountPath);
    }
  }
  // No extraPathGrants here: remote sandbox clients (Modal) reject manifests
  // that carry them at create/apply time, which broke every Modal session.
  // Every entry is a sandbox-safe in-memory or staged local-dir source, so no
  // host path grant is required.
  // RM-3: the manifest env holds deployment constants only. Any other key is a
  // regression (user secrets are delivered per command), so drop it here.
  const keepEnvironmentName = sandboxManifestEnvironmentNamePredicate(settings);
  return new Manifest({
    root: onConnectedMachine ? placement.sandboxWorkspaceRoot! : "/workspace",
    entries,
    environment: Object.fromEntries(
      Object.entries(environment).filter(([name]) => keepEnvironmentName(name)),
    ),
  });
}
