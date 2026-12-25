import type { SessionAvatar } from "@opengeni/contracts";
import type { EditableArtifactMaterializationFormat } from "./editable-artifact-resources";
import type { RetainedArtifactReference } from "./types";

export type ArtifactCatalogKind =
  | "site"
  | "document"
  | "spreadsheet"
  | "presentation"
  | "image"
  | "file";

/** Native IDs are unique within a kind; use `${kind}:${id}` as a UI key. */
export type ArtifactCatalogItem = {
  id: string;
  kind: ArtifactCatalogKind;
  title: string;
  createdAt: string;
  updatedAt: string;
  status: "active" | "archived";
  /** Shared workspace pin; absent on older servers. Never grants content access. */
  pinned?: boolean;
  /** Apps: how it looks in lists. Absent when it has none, and from older servers. */
  avatar?: SessionAvatar;
  /** Sites, files and documents: "private" when only its owner (the viewer) can see it. */
  visibility?: "private" | "workspace";
  /** Files and documents: the viewer owns it, so they can share or limit it. */
  ownedByViewer?: boolean;
  /**
   * Files and images: the viewer may delete it with `deleteFile`. Absent when
   * they may not, and from older servers.
   */
  deletable?: boolean;
  /**
   * Documents, spreadsheets and presentations: formats a download can produce
   * on this server. Empty when it can't be downloaded; absent from older servers.
   */
  exportFormats?: EditableArtifactMaterializationFormat[];
  /** Present only when the viewer can read this session. */
  sourceSessionId?: string;
  versionId?: string;
  file?: RetainedArtifactReference;
  filename?: string;
  contentType?: string;
  sizeBytes?: number;
};

export type ArtifactCatalogListOptions = {
  sourceSessionId?: string;
  /** With `sourceSessionId`: also that chat's sub-sessions, in the same read. */
  includeSubSessions?: boolean;
  q?: string;
  kind?: ArtifactCatalogKind;
  /** Leaves one kind out. */
  excludeKind?: ArtifactCatalogKind;
  sort?: "updated" | "newest" | "title";
  status?: "active" | "archived";
  limit?: number;
  cursor?: string;
};

export type ArtifactCatalogListResponse = {
  items: ArtifactCatalogItem[];
  nextCursor: string | null;
};

export type ArtifactLinkResolution = { artifactId: string; kind: "file" | "site" };

export type ArtifactPinResponse = {
  kind: ArtifactCatalogKind;
  artifactId: string;
  pinned: boolean;
};
