import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import {
  defaultRepositoryMountPath,
  normalizeResourceMountPath,
  repositoryMembershipKey,
  resourceMountPathCollisionKey,
} from "../repository-paths";
import { RepositoryResourceRef, gitCredentialProviderForRepository } from "./repositories";

/** Whether `resources` currently attach the repository at `uri`. */
export function resourcesIncludeRepository(
  resources: readonly ResourceRef[],
  uri: string,
): boolean {
  const key = repositoryMembershipKey(uri);
  return (
    key !== null &&
    resources.some(
      (resource) => resource.kind === "repository" && repositoryMembershipKey(resource.uri) === key,
    )
  );
}

export const FileResourceRef = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: z.literal("file"),
    fileId: primitives.uuid,
    mountPath: z.string().min(1).optional(),
  }),
);

export type FileResourceRef = z.infer<typeof FileResourceRef>;

/**
 * Private durable metadata carried on user history items. It contains only
 * stable file references, never file bytes, and is removed before model wire
 * serialization. Keeping the references beside the message lets a later turn
 * reconstruct the same typed attachment input after a model switch or retry.
 */
export const MODEL_ATTACHMENT_REFS_FIELD = "opengeni_attachment_refs" as const;

/** Stable projection of an input file on a route that cannot take it. */
export const MODEL_FILE_OMITTED_TEXT =
  "[File content omitted because the selected model does not support this file type.]";

/** Private marker for the compact attachment-reference carrier created by compaction. */
export const MODEL_ATTACHMENT_CATALOG_MARKER = "opengeni_attachment_catalog" as const;

/**
 * Private marker on catalogs whose model-visible text is already complete in
 * `content` (provenance and upload times were frozen when compaction created
 * them). Projection must not append per-reference receipts to such a catalog.
 * Catalogs without it keep their original projection byte for byte.
 */
export const MODEL_ATTACHMENT_CATALOG_RENDERED_FIELD =
  "opengeni_attachment_catalog_rendered" as const;

/**
 * Structured timeline annotations retained beside the deterministic user-text
 * projection in canonical history. Provider adapters remove this Opengeni
 * extension field; the numbered projection in `content` remains model-visible.
 */
export const MODEL_TIMELINE_ANNOTATIONS_FIELD = "opengeni_timeline_annotations" as const;

/**
 * Private durable field on user history items: the longest side, in pixels,
 * at which this message's image attachments are shown to the model. It is
 * stamped when the message is accepted, so a later change of the bound never
 * re-renders images that an earlier request already sent. Items without it
 * keep their original full-resolution projection.
 */
export const MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION_FIELD =
  "opengeni_attachment_image_max_dimension" as const;

/** Bound stamped on newly accepted user messages with attachments. */
export const MODEL_ATTACHMENT_IMAGE_MAX_DIMENSION = 2000;

/**
 * Private durable field on user history items: image formats that model
 * providers cannot read but whose attachments this message shows the model as
 * a converted JPEG ("heif": HEIC/HEIF photos). Stamped when the message is
 * accepted, so supporting a format later never adds an image to a message an
 * earlier request already sent. Items without it show such files by reference
 * only.
 */
export const MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS_FIELD =
  "opengeni_attachment_converted_image_formats" as const;

/** Converted formats stamped on newly accepted user messages with attachments. */
export const MODEL_ATTACHMENT_CONVERTED_IMAGE_FORMATS: readonly string[] = ["heif"];

export const ResourceRef = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("kind", [RepositoryResourceRef, FileResourceRef]),
);

export type ResourceRef = z.infer<typeof ResourceRef>;

/** Durable SDK/UI artifact root. Provisioned boxes also mount this path;
 * Connected Machine execution does not treat it as an alias. */
export const VIRTUAL_WORKSPACE_ROOT = "/workspace" as const;

/**
 * Cwd-relative path for shell/exec prompts. Durable receipts and `sandbox:` UI
 * links keep the durable `/workspace/...` form. Tool receipts use the relative
 * projection so they remain usable from either a provisioned box root or a
 * Connected Machine's truthful host-native cwd.
 */
export function sandboxShellPath(virtualPath: string): string {
  if (virtualPath === VIRTUAL_WORKSPACE_ROOT) return ".";
  if (virtualPath.startsWith(`${VIRTUAL_WORKSPACE_ROOT}/`)) {
    const relative = virtualPath.slice(VIRTUAL_WORKSPACE_ROOT.length + 1);
    return relative.length > 0 ? relative : ".";
  }
  return virtualPath;
}

/** Resolve the exact mount used by API normalization, manifests, and clone hooks. */
export const DEFAULT_FILE_RESOURCE_MOUNT_ROOT = ".opengeni/files" as const;

export function resourceMountPath(resource: ResourceRef): string {
  if (resource.mountPath) return normalizeResourceMountPath(resource.mountPath);
  return resource.kind === "file"
    ? normalizeResourceMountPath(`${DEFAULT_FILE_RESOURCE_MOUNT_ROOT}/${resource.fileId}`)
    : defaultRepositoryMountPath(resource.uri, gitCredentialProviderForRepository(resource));
}

/** Fail before sandbox execution when two resources share a portable path. */
export function assertUniqueResourceMountPaths(resources: readonly ResourceRef[]): void {
  const mounted = new Set<string>();
  for (const resource of resources) {
    const path = resourceMountPath(resource);
    const key = resourceMountPathCollisionKey(path);
    if (mounted.has(key)) {
      throw new ResourceRefConflictError(`resource mount path is already attached: ${path}`);
    }
    mounted.add(key);
  }
}

export class ResourceRefConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceRefConflictError";
  }
}
