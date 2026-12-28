import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";
import { SessionAvatar } from "./bots";
import { RetainedArtifactReferenceSchema } from "./retained-output";

export const ArtifactCatalogKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["site", "document", "spreadsheet", "presentation", "image", "file"]),
);
export type ArtifactCatalogKind = z.infer<typeof ArtifactCatalogKind>;

/** A file format an editable artifact can be downloaded as. */
export const ArtifactExportFormat = /* @__PURE__ */ defineSchema(() =>
  z.enum(["xlsx", "docx", "pptx", "pdf", "png", "webp"]),
);
export type ArtifactExportFormat = z.infer<typeof ArtifactExportFormat>;

/** Metadata only: native domain IDs, never content, storage keys or credentials. */
export const ArtifactCatalogItem = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      id: z.string().min(1).max(128),
      kind: ArtifactCatalogKind,
      title: z.string().min(1).max(1024),
      createdAt: primitives.string.datetime({ offset: true }),
      updatedAt: primitives.string.datetime({ offset: true }),
      status: z.enum(["active", "archived"]),
      /** Shared workspace metadata, not content-access authority. */
      pinned: primitives.optionalBoolean,
      /** Apps: how it looks in lists. Absent when it has none, and from older servers. */
      get avatar() {
        return SessionAvatar.optional();
      },
      /**
       * Sites, files, documents, spreadsheets and presentations: "private"
       * when only its owner (the viewer) can see it.
       */
      visibility: z.enum(["private", "workspace"]).optional(),
      /**
       * Files, documents, spreadsheets and presentations: the viewer owns it,
       * so they can share or limit it.
       */
      ownedByViewer: primitives.optionalBoolean,
      /**
       * Files and images: the viewer may delete it (`DELETE .../files/:fileId`).
       * Absent when they may not, for kinds a chat still needs, and from older
       * servers. One that something still uses is refused when they try.
       */
      deletable: primitives.optionalBoolean,
      /**
       * Documents, spreadsheets and presentations: the file formats a download
       * can produce on this deployment. Empty when it can't be downloaded;
       * absent from older servers.
       */
      exportFormats: z.array(ArtifactExportFormat).max(6).optional(),
      sourceSessionId: primitives.optionalUuid,
      versionId: z.string().min(1).max(128).optional(),
      file: RetainedArtifactReferenceSchema.optional(),
      filename: z.string().max(1024).optional(),
      contentType: z.string().max(127).optional(),
      sizeBytes: primitives.nonnegativeInteger.safe().optional(),
    })
    .strict(),
);
export type ArtifactCatalogItem = z.infer<typeof ArtifactCatalogItem>;

const QueryBoolean = /* @__PURE__ */ defineSchema(() =>
  z
    .union([primitives.boolean, z.enum(["true", "false"])])
    .transform((value) => value === true || value === "true"),
);

export const ArtifactCatalogListQuery = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      sourceSessionId: primitives.optionalUuid,
      /**
       * With `sourceSessionId`: also list the artifacts of that chat's
       * sub-sessions (the ones its lineage lists) in the same read.
       */
      includeSubSessions: QueryBoolean.optional(),
      q: primitives.string
        .trim()
        .max(200)
        .refine((value) => !value.includes("\0"))
        .optional(),
      kind: ArtifactCatalogKind.optional(),
      /** Leaves one kind out (Artifacts lists everything but apps, which have their own page). */
      excludeKind: ArtifactCatalogKind.optional(),
      sort: z.enum(["updated", "newest", "title"]).default("updated"),
      status: z.enum(["active", "archived"]).default("active"),
      limit: z.coerce.number().int().min(1).max(100).default(50),
      cursor: z.string().min(1).max(8192).optional(),
    })
    .strict(),
);
export type ArtifactCatalogListQuery = z.infer<typeof ArtifactCatalogListQuery>;
export type ArtifactCatalogListOptions = Omit<z.input<typeof ArtifactCatalogListQuery>, "limit"> & {
  limit?: number;
};

export const ArtifactCatalogListResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      items: z.array(ArtifactCatalogItem).max(100),
      nextCursor: z.string().max(8192).nullable(),
    })
    .strict(),
);
export type ArtifactCatalogListResponse = z.infer<typeof ArtifactCatalogListResponse>;

/** Exact UUID link resolution; content still uses the kind's normal read route. */
export const ArtifactLinkResolution = /* @__PURE__ */ defineSchema(() =>
  z.object({ artifactId: primitives.uuid, kind: z.enum(["file", "site"]) }).strict(),
);
export type ArtifactLinkResolution = z.infer<typeof ArtifactLinkResolution>;

export const UpdateArtifactPinRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ pinned: primitives.boolean }).strict(),
);
export type UpdateArtifactPinRequest = z.infer<typeof UpdateArtifactPinRequest>;

export const ArtifactPinResponse = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      kind: ArtifactCatalogKind,
      artifactId: z.string().min(1).max(128),
      pinned: primitives.boolean,
    })
    .strict(),
);
export type ArtifactPinResponse = z.infer<typeof ArtifactPinResponse>;
