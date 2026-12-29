import * as primitives from "./primitives";
import { defineSchema } from "./define-schema";
import { z } from "zod";

/**
 * Site Data: persistent JSON collections and files that belong to a
 * published Site. Shared by the HTTP API, first-party agent tools and the SDK.
 */

export const SiteDataAccessMode = /* @__PURE__ */ defineSchema(() =>
  z
    .enum(["shared", "shared_read", "per_viewer", "append_only"])
    .describe(
      "shared: viewers read and write every record. shared_read: viewers read, only managers write. per_viewer: each viewer reads and writes only their own records. append_only: viewers add records and read only their own. Managers (workspace members who can publish artifacts) read every record in every mode.",
    ),
);
export type SiteDataAccessMode = z.infer<typeof SiteDataAccessMode>;

/** What anonymous guests of a public published Site may do in a collection. */
export const SiteDataGuestAccess = /* @__PURE__ */ defineSchema(() =>
  z
    .enum(["none", "read", "append", "own"])
    .describe(
      "Published apps only: what anonymous guests may do. none (default): nothing. read: read what viewers read. append: add records and read their own. own: add, read, change and delete their own.",
    ),
);
export type SiteDataGuestAccess = z.infer<typeof SiteDataGuestAccess>;

export const SiteDataAudience = /* @__PURE__ */ defineSchema(() =>
  z
    .enum(["app", "members"])
    .describe(
      "Who the data is for. app: everyone the app reaches. members: only signed-in members of the app's workspace, whatever sharing or guest access allow; they still read a connected tool's data only if they may use that tool. Only members targets hold data from the workspace's shared accounts: what a shared sync of a connected tool stores (it runs on its owner's connection), what a sync of server code with tools or vault secrets stores, and what such code writes (a collection it writes becomes members). One whose audience was never set is read as app, and the first run of a shared sync into it makes it members; one set to app explicitly stays app. Widening members to app works only while it holds no data.",
    ),
);
export type SiteDataAudience = z.infer<typeof SiteDataAudience>;

const CollectionName = primitives.string
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .describe("Collection name: a letter, then letters, digits, - or _ (up to 64).");
const FieldPath = z
  .string()
  .min(1)
  .max(300)
  .describe(
    "A data field as a dotted path (up to 4 levels), or a system field: $id, $key, $owner, $createdAt, $updatedAt, $version.",
  );
const RecordKey = z.string().min(1).max(256).describe("Your own stable record key.");
const Scalar = z.union([z.string().max(1024), z.number(), primitives.boolean, z.null()]);
const RecordData = z
  .record(primitives.string, z.unknown())
  .describe("The record's JSON object (at most 256 KB by default).");

export const SiteDataFilter = /* @__PURE__ */ defineSchema(() =>
  z.object({
    field: FieldPath,
    op: z
      .enum(["eq", "ne", "in", "gt", "gte", "lt", "lte", "contains", "exists"])
      .describe(
        "contains matches an array element or a case-insensitive substring; exists takes true or false.",
      ),
    value: z
      .union([Scalar, z.array(Scalar).max(100)])
      .optional()
      .describe(
        "The value to compare with; an array for in. $owner accepts me. For gt, gte, lt and lte on $createdAt, $updatedAt or an ISO timestamp field, $now (optionally $now+30s, $now-5m, h or d) is the server's current time.",
      ),
  }),
);
export type SiteDataFilter = z.infer<typeof SiteDataFilter>;

export const SiteDataBadgeRule = /* @__PURE__ */ defineSchema(() =>
  z.object({
    count: z
      .object({ where: z.array(SiteDataFilter).max(20).optional() })
      .optional()
      .describe("Count readable records matching where (no $now, no $owner me)."),
    dot: primitives.optionalBoolean.describe(
      "Show a dot when someone else wrote a record since the person last opened the app.",
    ),
  }),
);
export type SiteDataBadgeRule = z.infer<typeof SiteDataBadgeRule>;

/**
 * The badge rule as agent tools publish it. Filters reuse app_data_query's, so
 * the tool schema names them instead of repeating their schema in every prompt;
 * the full SiteDataBadgeRule still validates each call.
 */
export const SiteDataBadgeRuleToolInput = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      count: z
        .object({ where: z.array(z.record(z.string(), z.unknown())).max(20).optional() })
        .optional(),
      dot: primitives.optionalBoolean,
    })
    .nullable()
    .optional()
    .describe(
      "App sidebar badge. count.where: app_data_query filters (no $now or $owner me) for records that need the person; dot: true marks changes since they last opened the app. null removes it.",
    ),
);

export const SiteDataSort = /* @__PURE__ */ defineSchema(() =>
  z.object({
    field: FieldPath,
    direction: z.enum(["asc", "desc"]).optional().describe("Defaults to asc."),
  }),
);
export type SiteDataSort = z.infer<typeof SiteDataSort>;

export const SiteDataQueryRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    collection: CollectionName,
    where: z.array(SiteDataFilter).max(20).optional().describe("All filters must match."),
    sort: z
      .array(SiteDataSort)
      .max(2)
      .optional()
      .describe("Up to two sort keys. Defaults to newest first."),
    limit: z.number().int().min(1).max(200).optional().describe("Page size, 50 by default."),
    cursor: z.string().max(4096).nullable().optional().describe("nextCursor from the last page."),
    count: primitives.optionalBoolean.describe("Also return the total number of matches."),
    scope: z
      .enum(["own", "all"])
      .optional()
      .describe("own returns only the caller's records; all returns every readable record."),
  }),
);
export type SiteDataQueryRequest = z.infer<typeof SiteDataQueryRequest>;

export const SiteDataGetRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      collection: CollectionName,
      id: primitives.optionalUuid.describe("Record id."),
      key: RecordKey.optional(),
    })
    .refine((value) => (value.id === undefined) !== (value.key === undefined), {
      message: "Give exactly one of id or key",
    }),
);
export type SiteDataGetRequest = z.infer<typeof SiteDataGetRequest>;

const RecordRef = {
  id: primitives.optionalUuid.describe("Record id; give id or key."),
  key: RecordKey.optional(),
};
const ExpectedVersion = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Fail with a conflict unless the record has this version (0: must not exist).");

export const SiteDataWriteOperation = /* @__PURE__ */ defineSchema(() =>
  z.discriminatedUnion("op", [
    z.object({
      op: z.literal("insert"),
      collection: CollectionName,
      key: RecordKey.optional(),
      data: RecordData,
      idempotencyKey: z
        .string()
        .min(1)
        .max(256)
        .optional()
        .describe(
          "Retrying with the same key returns the record the first attempt created (replayed: true) instead of adding another.",
        ),
    }),
    z.object({
      op: z.literal("put").describe("Create or replace the record with this key."),
      collection: CollectionName,
      key: RecordKey,
      data: RecordData,
      expectedVersion: ExpectedVersion,
    }),
    z.object({
      op: z.literal("patch").describe("Shallow-merge data into the record."),
      collection: CollectionName,
      ...RecordRef,
      data: RecordData,
      expectedVersion: ExpectedVersion,
    }),
    z.object({
      op: z.literal("delete"),
      collection: CollectionName,
      ...RecordRef,
      expectedVersion: ExpectedVersion,
    }),
    z.object({
      op: z.literal("increment").describe("Atomically add to a numeric field."),
      collection: CollectionName,
      ...RecordRef,
      field: FieldPath,
      by: z.number().optional().describe("Amount to add, 1 by default."),
    }),
  ]),
);
export type SiteDataWriteOperation = z.infer<typeof SiteDataWriteOperation>;

export const SiteDataWriteRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operations: z
      .array(SiteDataWriteOperation)
      .min(1)
      .max(100)
      .describe("Up to 100 operations, applied together or not at all."),
  }),
);
export type SiteDataWriteRequest = z.infer<typeof SiteDataWriteRequest>;

export const SiteDataCollectionDefinitionRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    accessMode: SiteDataAccessMode,
    privateRecords: primitives.optionalBoolean.describe(
      "per_viewer only: keep records private even from the app's managers.",
    ),
    guestAccess: SiteDataGuestAccess.optional().describe(
      "Anonymous guests of a public published app; omitted keeps the current rule (none for a new collection).",
    ),
    audience: SiteDataAudience.optional().describe(
      "Who the collection is for; omitted keeps the current one (none set for a new collection, read as app).",
    ),
    jsonSchema: z
      .record(primitives.string, z.unknown())
      .nullable()
      .optional()
      .describe("Optional JSON Schema every written record must match."),
    indexedFields: z
      .array(z.string().min(1).max(300).describe("Dotted data path."))
      .max(10)
      .optional()
      .describe("Fields to index for faster numeric range filters."),
    uniqueFields: z
      .array(
        z
          .array(z.string().min(1).max(300).describe("Dotted data path."))
          .min(1)
          .max(4)
          .describe("A set of fields whose combined value must be unique."),
      )
      .max(5)
      .optional()
      .describe("Unique field sets. Per-viewer collections enforce them per viewer."),
    badge: SiteDataBadgeRule.nullable()
      .optional()
      .describe("App sidebar badge; omitted keeps the current one, null removes it."),
  }),
);
export type SiteDataCollectionDefinitionRequest = z.infer<
  typeof SiteDataCollectionDefinitionRequest
>;

export const SiteDataConfirmRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({ confirm: z.literal(true).describe("Must be true.") }),
);

export const SiteDataImportRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      format: z.enum(["json", "csv"]),
      records: z
        .array(RecordData)
        .max(1000)
        .optional()
        .describe("JSON format: the records to import."),
      csv: primitives.string
        .max(2 * 1024 * 1024)
        .optional()
        .describe("CSV format: a header row, then one record per row. Values import as text."),
      keyField: z
        .string()
        .min(1)
        .max(300)
        .optional()
        .describe("Use this field as each record's key, so re-importing replaces records."),
    })
    .refine((value) => (value.format === "json" ? !!value.records : value.csv !== undefined), {
      message: "Give records for json or csv for csv",
    }),
);
export type SiteDataImportRequest = z.infer<typeof SiteDataImportRequest>;

export const SiteDataFileScope = /* @__PURE__ */ defineSchema(() =>
  z
    .enum(["shared", "private"])
    .describe("shared: every viewer can open it. private: only the uploader and managers."),
);
export type SiteDataFileScope = z.infer<typeof SiteDataFileScope>;

export const SiteDataErrorCode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["validation", "conflict", "not_found", "forbidden", "quota_exceeded", "rate_limited"]),
);
export type SiteDataErrorCode = z.infer<typeof SiteDataErrorCode>;

/** HTTP status for each Site Data error code. */
export const SITE_DATA_ERROR_STATUS: Record<SiteDataErrorCode, number> = {
  validation: 422,
  conflict: 409,
  not_found: 404,
  forbidden: 403,
  quota_exceeded: 413,
  rate_limited: 429,
};

export type SiteDataRecordResponse = {
  id: string;
  key: string | null;
  data: Record<string, unknown>;
  owner: string;
  createdBy: string;
  updatedBy: string;
  version: number;
  sizeBytes: number;
  createdAt: string;
  updatedAt: string;
};

export type SiteDataCollectionResponse = {
  id: string;
  name: string;
  accessMode: SiteDataAccessMode;
  privateRecords: boolean;
  guestAccess: SiteDataGuestAccess;
  /** Who the collection is for; absent while none was set, or from servers without audiences (treat as app). */
  audience?: SiteDataAudience;
  jsonSchema: Record<string, unknown> | null;
  indexedFields: string[];
  uniqueFields: string[][];
  /** The sidebar badge rule; absent from servers without app badges. */
  badge?: {
    count?: { where: Array<{ field: string; op: string; value?: unknown }> };
    dot?: true;
  } | null;
  recordCount: number;
  recordBytes: number;
  createdAt: string;
  updatedAt: string;
};

export type SiteDataLimitsResponse = {
  recordBytesPerSite: number;
  maxRecordBytes: number;
  maxCollectionsPerSite: number;
  fileBytesPerSite: number;
  maxFileBytes: number;
  workspaceBytes: number;
};

export type SiteDataDescribeResponse = {
  siteId: string;
  collections: SiteDataCollectionResponse[];
  usage: {
    collectionCount: number;
    recordCount: number;
    recordBytes: number;
    fileCount: number;
    fileBytes: number;
    workspaceBytes: number;
  };
  limits: SiteDataLimitsResponse;
  /**
   * Present as "viewer" when the caller reads the app like a viewer (a
   * connected outside agent without app management), so record counts cover
   * the whole app but writes follow each collection's viewer rules.
   */
  access?: "viewer";
};

export type SiteDataFileResponse = {
  id: string;
  name: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  scope: SiteDataFileScope;
  owner: string;
  createdBy: string;
  createdAt: string;
};

export type SiteDataQueryResponse = {
  records: SiteDataRecordResponse[];
  nextCursor: string | null;
  count?: number;
};

export type SiteDataWriteResultResponse =
  | { op: "insert"; record: SiteDataRecordResponse; replayed?: boolean }
  | { op: "put" | "patch" | "increment"; record: SiteDataRecordResponse }
  | { op: "delete"; deleted: { id: string } };

export type SiteDataWriteResponse = { results: SiteDataWriteResultResponse[] };

export type SiteDataImportResponse = { imported: number };

export type SiteDataFileListResponse = {
  files: SiteDataFileResponse[];
  nextCursor: string | null;
};

export type SiteDataFileUrlResponse = {
  url: string;
  expiresAt: string;
  file: SiteDataFileResponse;
};
