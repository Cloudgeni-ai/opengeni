import {
  SITE_DATA_ACCESS_MODES,
  SITE_DATA_AUDIENCES,
  SITE_DATA_COLLECTION_NAME,
  SITE_DATA_GUEST_ACCESS,
  SITE_DATA_MAX_FILTERS,
  SITE_DATA_MAX_INDEXED_FIELDS,
  SITE_DATA_MAX_JSON_SCHEMA_BYTES,
  SITE_DATA_MAX_UNIQUE_SETS,
  SITE_DATA_MAX_UNIQUE_SET_FIELDS,
  type SiteDataAudience,
  type SiteDataGuestAccess,
  isPlainJsonObject,
  parseSiteDataPath,
} from "../site-data-policy";
import { validationError } from "./errors";
import { BADGE_FILTER_CALLER, assertFilterValue, compileFilter } from "./queries";
import { siteDataNowOffsetMs } from "./support";
import type {
  SiteDataBadgeRule,
  SiteDataCollection,
  SiteDataCollectionDefinition,
  SiteDataFilter,
  SiteDataFilterOp,
} from "./types";

/** Validate and normalize a collection definition. */
export function normalizeSiteDataCollectionDefinition(
  definition: SiteDataCollectionDefinition,
): Required<Omit<SiteDataCollectionDefinition, "guestAccess" | "audience" | "badge">> & {
  guestAccess?: SiteDataGuestAccess;
  audience?: SiteDataAudience;
  badge?: SiteDataBadgeRule | null;
} {
  if (!SITE_DATA_COLLECTION_NAME.test(definition.name ?? ""))
    throw validationError(
      "Collection names start with a letter and use letters, digits, - or _ (up to 64)",
    );
  if (!SITE_DATA_ACCESS_MODES.includes(definition.accessMode))
    throw validationError(`Access mode must be one of ${SITE_DATA_ACCESS_MODES.join(", ")}`);
  const privateRecords = definition.privateRecords === true;
  if (privateRecords && definition.accessMode !== "per_viewer")
    throw validationError("Only per_viewer collections can keep records private");
  if (
    definition.guestAccess !== undefined &&
    !SITE_DATA_GUEST_ACCESS.includes(definition.guestAccess)
  )
    throw validationError(`Guest access must be one of ${SITE_DATA_GUEST_ACCESS.join(", ")}`);
  if (definition.audience !== undefined && !SITE_DATA_AUDIENCES.includes(definition.audience))
    throw validationError(`Audience must be one of ${SITE_DATA_AUDIENCES.join(", ")}`);
  const jsonSchema = definition.jsonSchema ?? null;
  if (jsonSchema !== null) {
    if (!isPlainJsonObject(jsonSchema)) throw validationError("jsonSchema must be an object");
    if (Buffer.byteLength(JSON.stringify(jsonSchema), "utf8") > SITE_DATA_MAX_JSON_SCHEMA_BYTES)
      throw validationError("jsonSchema is larger than 64 KB");
  }
  const indexedFields = [...new Set(definition.indexedFields ?? [])];
  if (indexedFields.length > SITE_DATA_MAX_INDEXED_FIELDS)
    throw validationError(`At most ${SITE_DATA_MAX_INDEXED_FIELDS} indexed fields`);
  for (const field of indexedFields)
    if (!parseSiteDataPath(field)) throw validationError(`Invalid indexed field: ${field}`);
  const uniqueFields = (definition.uniqueFields ?? []).map((set) => [...new Set(set)]);
  if (uniqueFields.length > SITE_DATA_MAX_UNIQUE_SETS)
    throw validationError(`At most ${SITE_DATA_MAX_UNIQUE_SETS} unique field sets`);
  for (const set of uniqueFields) {
    if (set.length === 0 || set.length > SITE_DATA_MAX_UNIQUE_SET_FIELDS)
      throw validationError(
        `Each unique field set has 1 to ${SITE_DATA_MAX_UNIQUE_SET_FIELDS} fields`,
      );
    for (const field of set)
      if (!parseSiteDataPath(field)) throw validationError(`Invalid unique field: ${field}`);
  }
  const badge = definition.badge === undefined ? undefined : normalizeBadge(definition.badge);
  return {
    name: definition.name,
    accessMode: definition.accessMode,
    privateRecords,
    ...(definition.guestAccess === undefined ? {} : { guestAccess: definition.guestAccess }),
    ...(definition.audience === undefined ? {} : { audience: definition.audience }),
    jsonSchema,
    indexedFields,
    uniqueFields,
    ...(badge === undefined ? {} : { badge }),
  };
}

/**
 * Validate a badge rule: its filters must compile like a query's, and must not
 * depend on the time or on who reads (their matches are kept on write). A rule
 * that asks for nothing is no rule.
 */
function normalizeBadge(input: unknown): SiteDataBadgeRule | null {
  if (input === null) return null;
  if (!isPlainJsonObject(input)) throw validationError("badge must be an object or null");
  const { count, dot, ...rest } = input;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) throw validationError(`Unknown badge setting: ${unknown}`);
  if (dot !== undefined && typeof dot !== "boolean")
    throw validationError("badge.dot must be true or false");
  let where: SiteDataFilter[] | undefined;
  if (count !== undefined && count !== null) {
    if (!isPlainJsonObject(count)) throw validationError("badge.count must be an object");
    const { where: filters = [], ...countRest } = count;
    const unknownCount = Object.keys(countRest)[0];
    if (unknownCount !== undefined)
      throw validationError(`Unknown badge.count setting: ${unknownCount}`);
    if (!Array.isArray(filters) || filters.length > SITE_DATA_MAX_FILTERS)
      throw validationError(`badge.count.where has at most ${SITE_DATA_MAX_FILTERS} filters`);
    where = filters.map((filter: unknown) => {
      if (!isPlainJsonObject(filter) || typeof filter.field !== "string")
        throw validationError("Each badge filter needs a field and an op");
      const normalized = {
        field: filter.field,
        op: filter.op as SiteDataFilterOp,
        ...(filter.value === undefined ? {} : { value: filter.value }),
      };
      const values = Array.isArray(normalized.value) ? normalized.value : [normalized.value];
      if (values.some((value) => siteDataNowOffsetMs(value) !== null))
        throw validationError("Badge filters cannot use $now; the count is kept as records change");
      if (normalized.field === "$owner" && values.includes("me"))
        throw validationError(
          'Badge filters cannot use $owner "me"; each person already counts only what they can read',
        );
      // A write that leaves the data as it was still moves these, without
      // touching the badge.
      if (normalized.field === "$version" || normalized.field === "$updatedAt")
        throw validationError(
          `Badge filters cannot use ${normalized.field}; filter on data fields`,
        );
      assertFilterValue(normalized);
      // Compiling checks the field, operator and value exactly as a query does.
      compileFilter(BADGE_FILTER_CALLER, BADGE_FILTER_COLLECTION, normalized);
      return normalized;
    });
  }
  if (where === undefined && dot !== true)
    throw validationError("A badge needs count or dot: true; give null to remove it");
  return {
    ...(where === undefined ? {} : { count: { where } }),
    ...(dot === true ? { dot: true as const } : {}),
  };
}

/**
 * A badge rule as it would be stored, to compare with a stored one; undefined
 * when it is not a valid rule (defining it reports why).
 */
export function normalizedSiteDataBadge(input: unknown): SiteDataBadgeRule | null | undefined {
  try {
    return normalizeBadge(input);
  } catch {
    return undefined;
  }
}

const BADGE_FILTER_COLLECTION = { indexedFields: [] as string[] } as SiteDataCollection;
