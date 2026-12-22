import type {
  SiteDataAccessMode,
  SiteDataAudience,
  SiteDataGuestAccess,
} from "../site-data-policy";
import type {
  SiteDataBadgeRule,
  SiteDataCollection,
  SiteDataFileScope,
  SiteDataRecord,
  SiteDataStoredFile,
} from "./types";

// ---------------------------------------------------------------------------
// Postgres implementation.
// ---------------------------------------------------------------------------

export type CollectionRow = {
  id: string;
  name: string;
  access_mode: SiteDataAccessMode;
  private_records: boolean;
  guest_access?: SiteDataGuestAccess | null;
  audience?: SiteDataAudience | null;
  json_schema: Record<string, unknown> | null;
  indexed_fields: string[];
  unique_fields: string[][];
  badge?: SiteDataBadgeRule | null;
  created_at: string | Date;
  updated_at: string | Date;
  record_count?: string | number | null;
  record_bytes?: string | number | null;
};

export type RecordRow = {
  id: string;
  record_key: string | null;
  data: Record<string, unknown>;
  owner_principal: string;
  created_by: string;
  updated_by: string;
  version: number;
  size_bytes: number;
  created_at: string | Date;
  updated_at: string | Date;
  key_scope?: string;
  cursor_values?: unknown[];
};

export type FileRow = {
  id: string;
  name: string;
  content_type: string;
  size_bytes: string | number;
  sha256: string;
  object_key: string;
  scope: SiteDataFileScope;
  owner_principal: string;
  created_by: string;
  created_at: string | Date;
};

export type UsageRow = {
  collection_count: number;
  record_count: string | number;
  record_bytes: string | number;
  file_count: number;
  file_bytes: string | number;
};

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function iso(value: string | Date): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export function num(value: string | number | null | undefined): number {
  return value === null || value === undefined ? 0 : Number(value);
}

export function toCollection(row: CollectionRow): SiteDataCollection {
  return {
    id: row.id,
    name: row.name,
    accessMode: row.access_mode,
    privateRecords: row.private_records,
    guestAccess: row.guest_access ?? "none",
    ...(row.audience ? { audience: row.audience } : {}),
    jsonSchema: row.json_schema ?? null,
    indexedFields: Array.isArray(row.indexed_fields) ? row.indexed_fields : [],
    uniqueFields: Array.isArray(row.unique_fields) ? row.unique_fields : [],
    badge: row.badge ?? null,
    recordCount: num(row.record_count),
    recordBytes: num(row.record_bytes),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function toRecord(row: RecordRow): SiteDataRecord {
  return {
    id: row.id,
    key: row.record_key,
    data: row.data,
    owner: row.owner_principal,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    version: row.version,
    sizeBytes: row.size_bytes,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function toFile(row: FileRow): SiteDataStoredFile {
  return {
    id: row.id,
    name: row.name,
    contentType: row.content_type,
    sizeBytes: num(row.size_bytes),
    sha256: row.sha256,
    objectKey: row.object_key,
    scope: row.scope,
    owner: row.owner_principal,
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
  };
}
