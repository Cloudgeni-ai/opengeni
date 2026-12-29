import { createHash } from "node:crypto";
import Ajv, { type ValidateFunction } from "ajv";
import {
  callerHasLimitedCredential,
  hasLiteralPermission,
  hasPermission,
  outsideAgentReach,
  siteViewerForGrant,
} from "@opengeni/core";
import type { ApiRouteDeps } from "@opengeni/core";
import type { AccessGrant, SiteDataDescribeResponse } from "@opengeni/contracts";
import {
  createPostgresSiteDataStore,
  getAppAutomationCause,
  getSiteDataScheduledRun,
  getSiteDataSite,
  getSitePublication,
  parseSiteDataPath,
  readSiteDataPath,
  recordSitePlatformUsageInTransaction,
  recordUsageEvent,
  SiteDataError,
  type Database,
  type SiteDataCaller,
  type SiteDataLimits,
  type SiteDataSite,
  type SiteDataStore,
  type SiteDataWriteOptions,
  type SiteDataWriteSummary,
  writeSiteDataPath,
} from "@opengeni/db";
import { siteLiveChangeListener, type SiteLiveSettings } from "../site-live/service";

/**
 * Site Data service: resolves who is calling (manager or viewer, and their
 * principal), applies Site state rules, and wires validation and usage
 * metering into the backend-neutral store. Every surface (HTTP, the Site
 * bridge, first-party agent tools) goes through here.
 */

export type SiteDataDeps = Pick<ApiRouteDeps, "db" | "settings">;

export type SiteDataAccess = {
  site: SiteDataSite;
  caller: SiteDataCaller;
  subjectId: string | null;
  store: SiteDataStore;
  limits: SiteDataLimits;
  writeOptions: SiteDataWriteOptions;
};

const stores = new WeakMap<object, SiteDataStore>();
const liveStores = new WeakMap<object, SiteDataStore>();

/**
 * One store per database handle. With settings, the store also sends live
 * change hints for watched Sites after its writes commit (site-live).
 */
export function siteDataStore(db: Database, settings?: SiteLiveSettings): SiteDataStore {
  const onChange = settings ? siteLiveChangeListener(settings) : undefined;
  const cache = onChange ? liveStores : stores;
  let store = cache.get(db);
  if (!store) {
    store = createPostgresSiteDataStore(db, onChange ? { onChange } : {});
    cache.set(db, store);
  }
  return store;
}

export function siteDataLimits(settings: ApiRouteDeps["settings"]): SiteDataLimits {
  return {
    recordBytesPerSite: settings.siteDataRecordBytesPerSite,
    maxRecordBytes: settings.siteDataMaxRecordBytes,
    maxCollectionsPerSite: settings.siteDataMaxCollectionsPerSite,
    fileBytesPerSite: settings.siteDataFileBytesPerSite,
    maxFileBytes: settings.siteDataMaxFileBytes,
    workspaceBytes: settings.siteDataWorkspaceBytes,
    maxRecordsPerCollection: settings.siteDataMaxRecordsPerCollection,
    viewerWritesPerMinute: settings.siteDataViewerWritesPerMinute,
    siteWritesPerMinute: settings.siteDataSiteWritesPerMinute,
    viewerReadsPerMinute: settings.siteDataViewerReadsPerMinute,
    managerWritesPerMinute: settings.siteDataManagerWritesPerMinute,
    siteValidationMsPerMinute: settings.siteDataSiteValidationMsPerMinute,
    workspaceValidationMsPerMinute: settings.siteDataWorkspaceValidationMsPerMinute,
  };
}

export function publicSiteDataLimits(limits: SiteDataLimits): SiteDataDescribeResponse["limits"] {
  return {
    recordBytesPerSite: limits.recordBytesPerSite,
    maxRecordBytes: limits.maxRecordBytes,
    maxCollectionsPerSite: limits.maxCollectionsPerSite,
    fileBytesPerSite: limits.fileBytesPerSite,
    maxFileBytes: limits.maxFileBytes,
    workspaceBytes: limits.workspaceBytes,
  };
}

// JSON Schema validation with the tool gateway's Ajv posture: no coercion,
// defaults or format assertions. Collection schemas use a strict keyword
// allowlist (no references, regexes or conditionals), so checking a record
// costs at most the schema's per-value cost for each value in the record.
// Every schema is compiled by its own Ajv instance, so nothing registers
// across tenants, and the compiled validators live in a small LRU keyed by
// the schema's digest: evicting an entry frees its Ajv.

const SCHEMA_CACHE_SIZE = 128;
/** Most schema nodes (objects or booleans) a collection schema may have. */
export const SITE_DATA_MAX_SCHEMA_NODES = 2_000;
/** Most properties one object schema may name (CSV imports allow 1,000 columns). */
export const SITE_DATA_MAX_SCHEMA_PROPERTIES = 1_000;
/** Most branches one allOf, anyOf or oneOf may have. */
export const SITE_DATA_MAX_SCHEMA_BRANCHES = 16;
/** Most enum values a whole collection schema may list. */
export const SITE_DATA_MAX_SCHEMA_ENUM_TOTAL = 500;
/** Deepest schema nesting a collection schema may have. */
export const SITE_DATA_MAX_SCHEMA_DEPTH = 16;
/** Most values an `enum` may list. */
export const SITE_DATA_MAX_SCHEMA_ENUM = 100;
/**
 * Most checks a schema may run on each repeated value (an array element or an
 * additional property): see siteDataSchemaRepeatedCost. A record can repeat a
 * value up to about 128K times, so this bounds the cost of checking it.
 */
export const SITE_DATA_MAX_SCHEMA_REPEATED_COST = 600;
/**
 * Validators with more generated code than this run unoptimized, about four
 * times slower (measured), so their repeated cost counts four times.
 */
export const SITE_DATA_LARGE_VALIDATOR_SOURCE = 200_000;
const LARGE_VALIDATOR_FACTOR = 4;
/** The repeated cost of one allOf, anyOf or oneOf branch, before its own checks. */
const SCHEMA_BRANCH_COST = 6;
/** Validators by schema digest; a schema that failed to compile keeps its error. */
const compiled = new Map<string, ValidateFunction | SiteDataError>();
/** Per-object shortcut so a batch hashes each loaded schema once. */
const compiledByObject = new WeakMap<object, ValidateFunction>();

const SCHEMA_TYPES = new Set(["string", "number", "integer", "boolean", "null", "object", "array"]);
const SCALAR_TYPES = new Set(["string", "number", "integer", "boolean", "null"]);
const NUMBER_KEYWORDS = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"]);
const COUNT_KEYWORDS = new Set([
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
]);
const TEXT_KEYWORDS = new Set(["format", "title", "description"]);
const COMBINATORS = new Set(["allOf", "anyOf", "oneOf"]);
/** Every keyword a collection schema may use. */
export const SITE_DATA_SCHEMA_KEYWORDS: readonly string[] = [
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  ...NUMBER_KEYWORDS,
  "multipleOf",
  ...COUNT_KEYWORDS,
  ...TEXT_KEYWORDS,
  ...COMBINATORS,
  "uniqueItems",
];
const ALLOWED_KEYWORDS = new Set(SITE_DATA_SCHEMA_KEYWORDS);

function isScalar(value: unknown): boolean {
  return value === null || ["string", "number", "boolean"].includes(typeof value);
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Whether an `items` schema pins every element to scalar types (uniqueItems stays linear). */
function scalarItems(items: unknown): boolean {
  if (!isRecordObject(items)) return false;
  const type = items.type;
  const types = typeof type === "string" ? [type] : Array.isArray(type) ? type : [];
  return types.length > 0 && types.every((entry) => SCALAR_TYPES.has(entry as string));
}

/**
 * The most checks a schema runs on one repeated value: an array element or an
 * additional property's value, which a record can hold about 128K of. Each
 * schema object costs 1, plus 1 per enum value, property and required name;
 * an allOf, anyOf or oneOf branch costs 6 (a failed branch is the costliest
 * check, measured). Branches apply to the same value, so their costs add;
 * children apply to different values, so only the costliest counts. Per node:
 *
 * - all(n): the costliest value n's subtree checks, n's own value included;
 * - repeated(n): the costliest value below n that sits under `items` or
 *   `additionalProperties`.
 *
 * Both are upper bounds, computed in one pass over the schema.
 */
export function siteDataSchemaRepeatedCost(schema: unknown): number {
  const visit = (node: unknown, branch = false): { all: number; repeated: number } => {
    const own = branch ? SCHEMA_BRANCH_COST : 1;
    if (!isRecordObject(node)) return { all: own, repeated: 0 };
    let all = own;
    let repeated = 0;
    if (Array.isArray(node.enum)) all += node.enum.length;
    if (Array.isArray(node.required)) all += node.required.length;
    let childAll = 0;
    let childRepeated = 0;
    if (isRecordObject(node.properties))
      for (const child of Object.values(node.properties)) {
        all += 1;
        const cost = visit(child);
        childAll = Math.max(childAll, cost.all);
        childRepeated = Math.max(childRepeated, cost.repeated);
      }
    for (const keyword of ["items", "additionalProperties"])
      if (node[keyword] !== undefined && typeof node[keyword] !== "boolean") {
        const cost = visit(node[keyword]);
        childAll = Math.max(childAll, cost.all);
        childRepeated = Math.max(childRepeated, cost.all);
      }
    for (const keyword of COMBINATORS)
      if (Array.isArray(node[keyword]))
        for (const child of node[keyword] as unknown[]) {
          const cost = visit(child, true);
          all += cost.all;
          repeated += cost.repeated;
        }
    return { all: all + childAll, repeated: repeated + childRepeated };
  };
  return visit(schema).repeated;
}

/**
 * Walk a collection schema against the keyword allowlist, counting nodes,
 * properties, enum values and depth, then bound its cost per repeated value.
 * Returns the first problem, or null when the schema is supported.
 */
export function siteDataSchemaProblem(schema: unknown): string | null {
  let nodes = 0;
  let enumValues = 0;
  const visit = (node: unknown, path: string, depth: number): string | null => {
    const at = path || "/";
    nodes += 1;
    if (nodes > SITE_DATA_MAX_SCHEMA_NODES)
      return `has more than ${SITE_DATA_MAX_SCHEMA_NODES} schemas`;
    if (depth > SITE_DATA_MAX_SCHEMA_DEPTH)
      return `is nested more than ${SITE_DATA_MAX_SCHEMA_DEPTH} levels deep`;
    if (typeof node === "boolean") return null;
    if (!isRecordObject(node)) return `has a schema at ${at} that is not an object or boolean`;
    for (const [keyword, value] of Object.entries(node)) {
      const where = `${path}/${keyword}`;
      if (!ALLOWED_KEYWORDS.has(keyword))
        return `uses ${keyword} at ${at}, which collection schemas do not support`;
      if (keyword === "type") {
        const types = typeof value === "string" ? [value] : value;
        if (
          !Array.isArray(types) ||
          types.length === 0 ||
          !types.every((type) => SCHEMA_TYPES.has(type as string))
        )
          return `has an invalid type at ${at}`;
      } else if (keyword === "properties") {
        if (!isRecordObject(value)) return `has properties at ${at} that are not an object`;
        if (Object.keys(value).length > SITE_DATA_MAX_SCHEMA_PROPERTIES)
          return `has more than ${SITE_DATA_MAX_SCHEMA_PROPERTIES} properties at ${at}`;
        for (const [name, child] of Object.entries(value)) {
          const problem = visit(child, `${where}/${name}`, depth + 1);
          if (problem) return problem;
        }
      } else if (keyword === "required") {
        if (!Array.isArray(value) || !value.every((name) => typeof name === "string"))
          return `has required at ${at} that is not a list of names`;
      } else if (keyword === "additionalProperties" || keyword === "items") {
        // `items` is a single schema; tuple forms are not supported.
        const problem = visit(value, where, depth + 1);
        if (problem) return problem;
      } else if (keyword === "enum") {
        if (!Array.isArray(value) || value.length === 0 || !value.every(isScalar))
          return `has an enum at ${at} that is not a list of strings, numbers, booleans or null`;
        if (value.length > SITE_DATA_MAX_SCHEMA_ENUM)
          return `has an enum at ${at} with more than ${SITE_DATA_MAX_SCHEMA_ENUM} values`;
        enumValues += value.length;
        if (enumValues > SITE_DATA_MAX_SCHEMA_ENUM_TOTAL)
          return `lists more than ${SITE_DATA_MAX_SCHEMA_ENUM_TOTAL} enum values in total`;
      } else if (keyword === "const") {
        if (!isScalar(value)) return `has a const at ${at} that is not a scalar`;
      } else if (NUMBER_KEYWORDS.has(keyword)) {
        if (typeof value !== "number" || !Number.isFinite(value))
          return `has ${keyword} at ${at} that is not a number`;
      } else if (keyword === "multipleOf") {
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
          return `has multipleOf at ${at} that is not a positive number`;
      } else if (COUNT_KEYWORDS.has(keyword)) {
        if (!Number.isSafeInteger(value) || (value as number) < 0)
          return `has ${keyword} at ${at} that is not a non-negative integer`;
      } else if (TEXT_KEYWORDS.has(keyword)) {
        if (typeof value !== "string") return `has ${keyword} at ${at} that is not text`;
      } else if (COMBINATORS.has(keyword)) {
        if (!Array.isArray(value) || value.length === 0)
          return `has ${keyword} at ${at} that is not a list of schemas`;
        if (value.length > SITE_DATA_MAX_SCHEMA_BRANCHES)
          return `has ${keyword} at ${at} with more than ${SITE_DATA_MAX_SCHEMA_BRANCHES} schemas`;
        for (const [index, child] of value.entries()) {
          const problem = visit(child, `${where}/${index}`, depth + 1);
          if (problem) return problem;
        }
      } else if (keyword === "uniqueItems") {
        if (typeof value !== "boolean") return `has uniqueItems at ${at} that is not a boolean`;
        if (value && !scalarItems(node.items))
          return `uses uniqueItems at ${at} without scalar items (give items a string, number, integer, boolean or null type)`;
      }
    }
    return null;
  };
  const problem = visit(schema, "", 0);
  if (problem) return problem;
  const cost = siteDataSchemaRepeatedCost(schema);
  return cost > SITE_DATA_MAX_SCHEMA_REPEATED_COST ? repeatedCostProblem(cost) : null;
}

function repeatedCostProblem(cost: number): string {
  return `is too costly to check on repeated values (cost ${cost}, at most ${SITE_DATA_MAX_SCHEMA_REPEATED_COST}): use fewer branches, enum values or properties under items or additionalProperties`;
}

function schemaDigest(schema: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(schema)).digest("hex");
}

/** Check a schema against the allowlist and cost model, then compile it. */
function buildSiteDataValidator(schema: Record<string, unknown>): ValidateFunction {
  const problem = siteDataSchemaProblem(schema);
  if (problem) throw new SiteDataError("validation", `jsonSchema ${problem}`);
  let validator: ValidateFunction;
  try {
    validator = new Ajv({
      allErrors: false,
      coerceTypes: false,
      strict: false,
      useDefaults: false,
      validateFormats: false,
      addUsedSchema: false,
    }).compile(schema);
  } catch (error) {
    throw new SiteDataError(
      "validation",
      `jsonSchema is not a valid JSON Schema: ${error instanceof Error ? error.message : "invalid"}`,
    );
  }
  // A validator too large to run optimized has its repeated cost counted four times.
  if (validator.toString().length > SITE_DATA_LARGE_VALIDATOR_SOURCE) {
    const cost = siteDataSchemaRepeatedCost(schema) * LARGE_VALIDATOR_FACTOR;
    if (cost > SITE_DATA_MAX_SCHEMA_REPEATED_COST)
      throw new SiteDataError(
        "validation",
        `jsonSchema is large, so it ${repeatedCostProblem(cost)}`,
      );
  }
  return validator;
}

/**
 * The validator for a schema: from the cache by content digest (checked
 * before anything else, so a hit skips the allowlist walk), or checked and
 * compiled. A schema that fails is cached too, and fails again at once.
 */
function compileSiteDataSchema(schema: Record<string, unknown>, digest?: string): ValidateFunction {
  const known = compiledByObject.get(schema);
  if (known) return known;
  const key = digest ?? schemaDigest(schema);
  let result = compiled.get(key);
  if (result !== undefined) compiled.delete(key);
  else {
    try {
      result = buildSiteDataValidator(schema);
    } catch (error) {
      if (!(error instanceof SiteDataError)) throw error;
      result = error;
    }
  }
  compiled.set(key, result);
  while (compiled.size > SCHEMA_CACHE_SIZE) compiled.delete(compiled.keys().next().value!);
  if (result instanceof SiteDataError) throw result;
  compiledByObject.set(schema, result);
  return result;
}

/** Compiled validators currently cached (for tests). */
export function siteDataSchemaCacheSize(): number {
  return compiled.size;
}

function runValidator(validator: ValidateFunction, data: Record<string, unknown>): string | null {
  if (validator(data)) return null;
  const issue = validator.errors?.[0];
  return issue
    ? `${issue.instancePath || "record"} ${issue.message ?? "is invalid"}`
    : "record is invalid";
}

export function validateSiteDataRecord(
  schema: Record<string, unknown>,
  data: Record<string, unknown>,
): string | null {
  let validator: ValidateFunction;
  try {
    validator = compileSiteDataSchema(schema);
  } catch {
    return "the collection's JSON Schema is invalid";
  }
  return runValidator(validator, data);
}

/** Check a collection's JSON Schema is supported and compiles before it is stored. */
export function assertSiteDataSchema(schema: Record<string, unknown> | null | undefined): void {
  if (!schema) return;
  compileSiteDataSchema(schema);
}

/** Total record JSON one write, batch or import request may carry. */
export const SITE_DATA_MAX_REQUEST_RECORD_BYTES = 4 * 1024 * 1024;
/**
 * Schema validation time one request may spend, checked before each record
 * after the first, so one record always completes.
 */
export const SITE_DATA_VALIDATION_BUDGET_MS = 250;

/** Validation time every validating request reserves at admission. */
export const SITE_DATA_VALIDATION_RESERVE_BASE_MS = 25;
/** Additional reservation per byte of JSON the request validates (1 µs). */
export const SITE_DATA_VALIDATION_RESERVE_MS_PER_BYTE = 0.001;
/** How far a write may pass its reservation before records that grew are sent again. */
export const SITE_DATA_VALIDATION_RESERVE_SLACK_MS = 25;

/**
 * The validation time a request reserves at admission: a base plus a little
 * per byte it will validate, capped at the request budget. Small requests
 * reserve little, so many can run at once; an overrun is charged when the
 * request settles.
 */
export function siteDataValidationReservationMs(bytes: number): number {
  const sized =
    SITE_DATA_VALIDATION_RESERVE_BASE_MS +
    Math.max(0, bytes) * SITE_DATA_VALIDATION_RESERVE_MS_PER_BYTE;
  return Math.min(SITE_DATA_VALIDATION_BUDGET_MS, sized);
}

/**
 * Bytes of JSON in these values, counting only until the reservation would
 * reach the budget (larger requests reserve the whole budget anyway).
 */
export function siteDataValidationBytes(values: Iterable<unknown>): number {
  const enough =
    (SITE_DATA_VALIDATION_BUDGET_MS - SITE_DATA_VALIDATION_RESERVE_BASE_MS) /
    SITE_DATA_VALIDATION_RESERVE_MS_PER_BYTE;
  let bytes = 0;
  for (const value of values) {
    if (value === undefined) continue;
    bytes += jsonBytes(value);
    if (bytes >= enough) break;
  }
  return bytes;
}

/** The clock validation time is measured with; tests replace `now`. */
export const siteDataValidationClock = { now: (): number => performance.now() };

/** Schema compile and validation time one request spent, in milliseconds. */
export type SiteDataValidationMeter = { ms: number };

const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "");
}

function recordRef(op: Record<string, unknown>): { id: string } | { key: string } | null {
  if (typeof op.id === "string") return { id: op.id };
  if (typeof op.key === "string") return { key: op.key };
  return null;
}

/**
 * The record a patch or increment would produce from the stored record, the
 * same way the store merges it, or null when the store decides (missing
 * record, bad field, non-number).
 */
function mergedRecord(
  op: Record<string, unknown>,
  stored: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (op.op === "patch")
    return stored && isRecordObject(op.data) ? { ...stored, ...op.data } : null;
  if (op.op !== "increment" || typeof op.field !== "string") return null;
  const segments = parseSiteDataPath(op.field);
  const by = op.by ?? 1;
  if (!segments || typeof by !== "number" || !Number.isFinite(by)) return null;
  if (!stored) return typeof op.key === "string" ? writeSiteDataPath({}, segments, by) : null;
  const current = readSiteDataPath(stored, segments);
  if (current !== undefined && current !== null && typeof current !== "number") return null;
  return writeSiteDataPath(stored, segments, ((current as number | null) ?? 0) + by);
}

function contentDigest(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value) ?? "")
    .digest("hex");
}

/**
 * Check a write, batch or import before the store takes the Site's lock:
 *
 * - its records total at most 4 MB of JSON (`quota_exceeded`, `request_bytes`);
 * - every insert and put record matches its collection's schema;
 * - every patch and increment result, merged from the stored record, matches
 *   too (if the record changes before the lock, the write checks it again);
 * - schema compiling and validation spend at most 250 ms per request: once
 *   anything was compiled or checked, each later operation is refused before
 *   it runs when the budget is spent, and the event loop gets a turn after
 *   every compile or check, even for a skipped record.
 *
 * Every millisecond spent, here and inside the write, is added to `meter`
 * for the caller to settle. Returns write options that skip re-validating
 * the records already checked and keep any check left for inside the write on
 * the same budget. Inside the write only this request's compiled validators
 * are used: a schema that changed since is a retryable `conflict`
 * (reason `schema_changed`), never a compile under the Site's lock.
 *
 * With `reservedMs` (what the request reserved at admission), every patch
 * or increment result it checks is counted at 1 µs per byte of JSON, and one
 * is refused before it is checked when the request's total would pass its
 * reservation by more than 25 ms. That happens when a record grew after
 * admission (a large write landing first): a retryable `conflict` (reason
 * `record_grew`), so the retry reserves for its real size. A re-check inside
 * the write first uses what the check before the lock already counted, so
 * only real growth counts. Inserts, puts and imports carry their data at
 * admission and stay on the time budget, as does a reservation already at
 * the budget (a retry could not reserve more).
 */
export async function prevalidateSiteDataWrite(
  access: Pick<SiteDataAccess, "store" | "caller" | "limits" | "writeOptions">,
  operations: readonly unknown[],
  options: {
    budgetMs?: number;
    meter?: SiteDataValidationMeter;
    reservedMs?: number;
  } = {},
): Promise<SiteDataWriteOptions> {
  const budgetMs = options.budgetMs ?? SITE_DATA_VALIDATION_BUDGET_MS;
  const meter = options.meter ?? { ms: 0 };
  // The merged records this request has checked, at the reservation's 1 µs
  // per byte. Only a reservation below the budget is enforced: a retry could
  // reserve more.
  const reservedMs =
    options.reservedMs !== undefined && options.reservedMs < budgetMs
      ? options.reservedMs
      : undefined;
  let checkedMs = 0;
  // What the checks before the lock counted, which re-checks inside the
  // write use first: checking the same record again is not growth.
  let creditMs = 0;
  const reserveForMerge = (data: Record<string, unknown>, recheck: boolean) => {
    const needMs = jsonBytes(data) * SITE_DATA_VALIDATION_RESERVE_MS_PER_BYTE;
    const fromCredit = recheck ? Math.min(creditMs, needMs) : 0;
    const addMs = needMs - fromCredit;
    if (
      reservedMs !== undefined &&
      checkedMs + addMs > reservedMs + SITE_DATA_VALIDATION_RESERVE_SLACK_MS
    )
      throw new SiteDataError(
        "conflict",
        "A record grew after this request reserved time to check it against the schema; send it again",
        { reason: "record_grew", retryable: true },
      );
    creditMs = recheck ? creditMs - fromCredit : creditMs + needMs;
    checkedMs += addMs;
  };
  let requestBytes = 0;
  for (const op of operations)
    if (isRecordObject(op) && op.data !== undefined) requestBytes += jsonBytes(op.data);
  if (requestBytes > SITE_DATA_MAX_REQUEST_RECORD_BYTES)
    throw new SiteDataError(
      "quota_exceeded",
      `One request can carry at most ${SITE_DATA_MAX_REQUEST_RECORD_BYTES / 1024 / 1024} MB of records; send them in smaller requests`,
      { quota: "request_bytes", limit: SITE_DATA_MAX_REQUEST_RECORD_BYTES },
    );
  let spentMs = 0;
  // Compiles and validations measured so far.
  let measured = 0;
  const overBudget = (index?: number) =>
    new SiteDataError(
      "validation",
      "Checking these records against the collection schema took too long; send fewer or smaller records per request",
      { reason: "validation_budget", budgetMs, ...(index === undefined ? {} : { index }) },
    );
  const timed = <T>(run: () => T): T => {
    const started = siteDataValidationClock.now();
    measured += 1;
    try {
      return run();
    } finally {
      const elapsed = Math.max(0, siteDataValidationClock.now() - started);
      spentMs += elapsed;
      meter.ms += elapsed;
    }
  };
  // This request's validators (or compile errors) by schema digest. The write
  // reuses them even if the shared cache evicted them meanwhile, and never
  // compiles under the Site's lock. Compiling counts as spent time.
  const validators = new Map<string, ValidateFunction | SiteDataError>();
  const digests = new WeakMap<object, string>();
  const digestOf = (schema: Record<string, unknown>) => {
    let digest = digests.get(schema);
    if (digest === undefined) {
      digest = schemaDigest(schema);
      digests.set(schema, digest);
    }
    return digest;
  };
  const validatorFor = (schema: Record<string, unknown>): ValidateFunction => {
    const digest = digestOf(schema);
    let validator = validators.get(digest);
    if (validator === undefined) {
      validator = timed(() => {
        try {
          return compileSiteDataSchema(schema, digest);
        } catch (error) {
          if (error instanceof SiteDataError) return error;
          throw error;
        }
      });
      validators.set(digest, validator);
    }
    if (validator instanceof SiteDataError) throw validator;
    return validator;
  };
  const check = (validator: ValidateFunction, data: Record<string, unknown>) =>
    timed(() => runValidator(validator, data));
  const schemas = new Map<string, Record<string, unknown> | null>();
  const validated = new WeakMap<object, ValidateFunction>();
  const validatedMerges = new Map<string, ValidateFunction>();
  const prevalidate = async (index: number, op: Record<string, unknown>) => {
    const collection = op.collection as string;
    if (!schemas.has(collection)) {
      const loaded = await access.store.getCollection(access.caller, collection);
      schemas.set(collection, loaded?.jsonSchema ?? null);
    }
    const schema = schemas.get(collection);
    if (!schema) return;
    // Once anything was compiled or checked, every later operation waits for
    // budget: one operation always completes.
    if (measured > 0 && spentMs > budgetMs) throw overBudget(index);
    let validator: ValidateFunction;
    try {
      validator = validatorFor(schema);
    } catch {
      return; // The write reports the invalid schema.
    }
    if (op.op === "insert" || op.op === "put") {
      if (!isRecordObject(op.data)) return;
      // Oversized records are refused by the store's size check instead.
      if (jsonBytes(op.data) > access.limits.maxRecordBytes) return;
      const problem = check(validator, op.data);
      if (problem)
        throw new SiteDataError(
          "validation",
          `Record does not match the collection schema: ${problem}`,
          { index },
        );
      validated.set(op.data, validator);
    } else {
      const ref = recordRef(op);
      if (!ref) return;
      const stored = await access.store.get(access.caller, collection, ref).catch(() => null);
      const merged = mergedRecord(op, stored ? stored.data : null);
      if (!merged || jsonBytes(merged) > access.limits.maxRecordBytes) return;
      // A record that grew since admission is sent again, not checked here.
      reserveForMerge(merged, false);
      // An invalid result is left to the write, which sees the current record.
      if (check(validator, merged) === null) validatedMerges.set(contentDigest(merged), validator);
    }
  };
  for (const [index, op] of operations.entries()) {
    if (!isRecordObject(op) || typeof op.collection !== "string") continue;
    if (op.op !== "insert" && op.op !== "put" && op.op !== "patch" && op.op !== "increment")
      continue;
    const before = measured;
    await prevalidate(index, op);
    // Yield after any compile or check, even when the record was skipped.
    if (measured > before) await yieldToEventLoop();
  }
  return {
    ...access.writeOptions,
    validate: (schema, data) => {
      const known = validators.get(digestOf(schema));
      // The schema changed after the request was checked: never compile under
      // the Site's lock; the caller retries against the new schema.
      if (known === undefined)
        throw new SiteDataError(
          "conflict",
          "The collection's schema changed while this request was being checked; send it again",
          { reason: "schema_changed", retryable: true },
        );
      if (known instanceof SiteDataError) return "the collection's JSON Schema is invalid";
      if (validated.get(data) === known) return null;
      if (validatedMerges.size > 0 && validatedMerges.get(contentDigest(data)) === known)
        return null;
      // Only patch and increment results get here (inserts and puts were
      // checked before the lock). One must fit what the request reserved,
      // with some slack: a merge into a record that grew after admission is
      // sent again, reserving for its real size, instead of being checked
      // under the Site's lock.
      reserveForMerge(data, true);
      // Anything left for inside the write stays on the request's budget; a
      // single-operation request still completes its one record.
      if (operations.length > 1 && measured > 0 && spentMs > budgetMs) throw overBudget();
      return check(known, data);
    },
  };
}

/** The worker-signed session an agent grant acts in, if any. */
function agentSessionIds(grant: AccessGrant): { sessionId: string; turnId: string | null } | null {
  if (grant.principalKind !== "agent_attempt" && grant.metadata?.delegated !== true) return null;
  const sessionId = grant.metadata?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) return null;
  const turnId = grant.metadata?.turnId;
  return { sessionId, turnId: typeof turnId === "string" && turnId.length > 0 ? turnId : null };
}

/** A stable principal for an agent session: its own, distinct from any person. */
function agentPrincipal(grant: AccessGrant): string {
  const sessionId = grant.metadata?.sessionId;
  return typeof sessionId === "string" && sessionId.length > 0
    ? `agent:session:${sessionId}`
    : `agent:${grant.subjectId}`;
}

/**
 * The record owner: the person, or the person an agent or schedule acts for.
 * A person-less agent owns records as its scheduled task when a schedule's
 * run created its session (`schedule:<taskId>`, stable across runs), and as
 * its own session otherwise (`agent:session:<sessionId>`).
 */
export function siteDataPrincipal(
  grant: AccessGrant,
  subjectId: string | null,
  scheduledTaskId: string | null = null,
): string {
  if (subjectId) return `user:${subjectId}`;
  if (grant.principalKind === "agent_attempt" || agentSessionIds(grant)) {
    return scheduledTaskId ? `schedule:${scheduledTaskId}` : agentPrincipal(grant);
  }
  return `service:${grant.subjectId}`;
}

/**
 * The writer recorded on records: agents are distinct from the person they act
 * for. A connected agent (a coding agent signed in over MCP) writes as its
 * connection, `agent:connection:<connectionId>`; the record's owner stays the
 * person.
 */
export function siteDataActor(grant: AccessGrant, subjectId: string | null): string {
  if (grant.principalKind === "agent_attempt") return agentPrincipal(grant);
  const connectionId = outsideAgentReach(grant)?.connectionId;
  if (connectionId) return `agent:connection:${connectionId}`;
  return siteDataPrincipal(grant, subjectId);
}

/** Personless credentials that may manage data with publish permission. */
const PERSONLESS_MANAGER_KINDS = new Set(["api_key", "configured_key", "service"]);

/**
 * Managers may manage the Site's data and publication, each with
 * `artifacts:publish`: any person in the workspace who can see the Site (its
 * owner, a workspace admin or any other member with artifact publishing), an
 * agent acting for one of those people, or a person-less workspace API key,
 * configured key or service credential. Sites are shared, versioned work, like
 * every other artifact, so a teammate can keep a Site someone else started
 * running. Who can see a Site is still its audience: an "Only me" Site never
 * reaches anyone but its owner. An agent without a person (for example a
 * person-less scheduled task) is a viewer, whatever credential started it. A
 * member agent's origin surface does not change this role, and a Site frame
 * always gets viewer reach.
 */
export function siteDataRole(
  grant: AccessGrant,
  _site: Pick<SiteDataSite, "ownerSubjectId" | "createdBySubjectId">,
  subjectId: string | null,
): "manager" | "viewer" {
  if (!hasPermission(grant.permissions, "artifacts:publish", grant.permissionMode)) return "viewer";
  if (hasLiteralPermission(grant.permissions, "workspace:admin")) return "manager";
  if (subjectId === null)
    return grant.principalKind !== undefined && PERSONLESS_MANAGER_KINDS.has(grant.principalKind)
      ? "manager"
      : "viewer";
  return "manager";
}

export type SiteDataSurface = {
  /** The pinned Site id a host attached to a Site-originated request. */
  frameSiteId?: string | null;
  /** Management surfaces: describe, define, delete, reset, import, export. */
  management?: boolean;
};

/** Why an outside agent can't manage an app's data, and how the person changes it. */
export const OUTSIDE_AGENT_VIEWER_MESSAGE =
  "Connected agents read and write app data as viewers. The person who connected this agent can let it manage app data in Organization settings > Connected agents.";

/** Why an outside agent can't use an app that people outside the workspace can open. */
export const OUTSIDE_AGENT_MEMBERS_ONLY_MESSAGE =
  "This app is open to people outside the workspace, so connected agents can't use its data: what a visitor writes could carry instructions to an agent that runs on someone's computer. Make the app members-only to use it from here.";

/**
 * Outside agents reach only apps whose audience is the workspace's members: a
 * Site never published, or one published to members.
 */
async function requireMembersOnlyAppForOutsideAgent(
  deps: SiteDataDeps,
  scope: { accountId: string; workspaceId: string },
  siteId: string,
): Promise<void> {
  const publication = await getSitePublication(deps.db, scope, siteId);
  // Whatever its status: a suspended or unpublished app still holds what
  // visitors wrote while it was open.
  if (publication && publication.access !== "members")
    throw new SiteDataError("forbidden", OUTSIDE_AGENT_MEMBERS_ONLY_MESSAGE, {
      code: "outside_agent_members_only",
    });
}

/**
 * A viewer of a published Site, resolved and authorized by site-runtime (the
 * gateway-signed API): a signed-in person (`user:<subject>`) or an anonymous
 * guest (`guest:<visitor>`). Always a framed viewer of exactly this Site;
 * guests reach only what each collection's guest rule allows.
 */
export type PublishedSiteDataViewer = {
  kind: "published_viewer";
  accountId: string;
  workspaceId: string;
  site: SiteDataSite;
  principal: string;
  guest: boolean;
  /** How the viewer reaches the Site (Site SQL's `:viewer_access`), when known. */
  access?: "member" | "invited" | "user" | "guest";
  /** The viewer's verified email address in lowercase (Site SQL's `:viewer_email`), when known. */
  email?: string | null;
  /** The app's assistant acts in a turn sent with a limited credential. */
  limitedCredential?: boolean;
};

/** Who is calling Site Data: an access grant, or a published Site viewer. */
export type SiteDataAuthority = AccessGrant | PublishedSiteDataViewer;

export function isPublishedViewer(
  authority: SiteDataAuthority,
): authority is PublishedSiteDataViewer {
  return (authority as { kind?: unknown }).kind === "published_viewer";
}

function publishedViewerAccess(
  deps: SiteDataDeps,
  viewer: PublishedSiteDataViewer,
  siteId: string,
  surface: SiteDataSurface,
): SiteDataAccess {
  if (viewer.site.id !== siteId)
    throw new SiteDataError("forbidden", "An app can only use its own data");
  if (surface.management)
    throw new SiteDataError("forbidden", "Only the app's managers can manage its data");
  if (viewer.site.status !== "active") throw new SiteDataError("forbidden", "This app is archived");
  const caller: SiteDataCaller = {
    accountId: viewer.accountId,
    workspaceId: viewer.workspaceId,
    siteId,
    role: "viewer",
    principal: viewer.principal,
    actor: viewer.principal,
    framed: true,
    ...(viewer.guest ? { guest: true } : {}),
    ...(viewer.limitedCredential ? { limitedCredential: true } : {}),
  };
  const subjectId = viewer.principal.startsWith("user:")
    ? viewer.principal.slice("user:".length)
    : null;
  const limits = siteDataLimits(deps.settings);
  return {
    site: viewer.site,
    caller,
    subjectId,
    store: siteDataStore(deps.db, deps.settings),
    limits,
    writeOptions: {
      limits,
      validate: validateSiteDataRecord,
      afterWrite: (tx, summary) => meterSiteData(tx, viewer, caller, subjectId, "write", summary),
    },
  };
}

/**
 * Resolve the Site and caller. not_found when the caller cannot see the Site
 * (by audience); forbidden for an archived Site (viewers and Site frames) and
 * for management by anyone but a manager outside the Site frame.
 */
export async function resolveSiteDataAccess(
  deps: SiteDataDeps,
  authority: SiteDataAuthority,
  siteId: string,
  surface: SiteDataSurface = {},
): Promise<SiteDataAccess> {
  if (isPublishedViewer(authority)) return publishedViewerAccess(deps, authority, siteId, surface);
  const grant = authority;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId };
  const agentIds = agentSessionIds(grant);
  const [limitedCredential, scheduledRun, automationCause] = await Promise.all([
    // Work this caller's changes start keeps its limit.
    callerHasLimitedCredential(deps.db, grant),
    agentIds ? getSiteDataScheduledRun(deps.db, scope, agentIds.sessionId) : null,
    // The run behind this agent's turn (also through the chats that
    // started it), so App change events carry its chain depth.
    agentIds ? getAppAutomationCause(deps.db, scope, agentIds).catch(() => null) : null,
  ]);
  const scheduledTaskId = scheduledRun?.taskId ?? null;
  const framed = surface.frameSiteId !== undefined && surface.frameSiteId !== null;
  if (surface.frameSiteId != null && surface.frameSiteId !== siteId)
    throw new SiteDataError("forbidden", "An app can only use its own data");
  const viewer = await siteViewerForGrant(deps.db, grant);
  const site = await getSiteDataSite(deps.db, scope, viewer, siteId);
  if (!site) throw new SiteDataError("not_found", "App not found");
  // An outside agent (a coding agent connected over MCP) usually has a shell
  // on someone's computer. It reaches only members-only apps, so nothing a
  // guest or an invited outsider wrote can carry instructions to it, and it
  // reads like a viewer unless its connection was given app management.
  const outsideAgent = outsideAgentReach(grant);
  if (outsideAgent) await requireMembersOnlyAppForOutsideAgent(deps, scope, siteId);
  // Site HTML is untrusted: whoever views it, a Site frame gets viewer reach.
  // Managers keep full reach only through the Data view, the API and agent tools.
  const manages =
    siteDataRole(grant, site, viewer.subjectId) === "manager" &&
    (outsideAgent === null || outsideAgent.appData === "manager");
  const role = framed ? "viewer" : manages ? "manager" : "viewer";
  if (site.status !== "active" && (framed || role !== "manager"))
    throw new SiteDataError("forbidden", "This app is archived");
  if (surface.management && (framed || role !== "manager")) {
    if (outsideAgent?.appData === "viewer" && !framed)
      throw new SiteDataError("forbidden", OUTSIDE_AGENT_VIEWER_MESSAGE, {
        code: "outside_agent_viewer",
      });
    throw new SiteDataError("forbidden", "Only the app's managers can manage its data");
  }
  const caller: SiteDataCaller = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    siteId,
    role,
    principal: siteDataPrincipal(grant, viewer.subjectId, scheduledTaskId),
    actor: siteDataActor(grant, viewer.subjectId),
    framed,
    ...(limitedCredential ? { limitedCredential: true } : {}),
    ...(automationCause
      ? {
          chainDepth: automationCause.chainDepth,
          automationId: automationCause.taskId,
          automationRunId: automationCause.runId,
        }
      : scheduledRun
        ? { chainDepth: scheduledRun.chainDepth }
        : {}),
  };
  const limits = siteDataLimits(deps.settings);
  return {
    site,
    caller,
    subjectId: viewer.subjectId,
    store: siteDataStore(deps.db, deps.settings),
    limits,
    writeOptions: {
      limits,
      validate: validateSiteDataRecord,
      afterWrite: (tx, summary) =>
        meterSiteData(tx, grant, caller, viewer.subjectId, "write", summary),
    },
  };
}

/**
 * Usage metering in `usage_only` mode (docs/credit-boundaries-rollout.md): the
 * workspace pays for viewer-triggered usage; events are recorded in the write
 * transaction and never debit credits until a reviewed rate is enabled. The
 * workspace's Site storage level (Site SQL plus Site Data) is refreshed in
 * its platform usage in the same transaction; any charge for it settles with
 * the next platform usage the API meters (a Site SQL call or a gateway
 * request report).
 */
export async function meterSiteData(
  tx: Database,
  grant: Pick<AccessGrant, "accountId" | "workspaceId">,
  caller: SiteDataCaller,
  subjectId: string | null,
  kind: "write" | "upload",
  summary: SiteDataWriteSummary,
): Promise<void> {
  const usageId = crypto.randomUUID();
  const common = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId,
    sourceResourceType: "site",
    sourceResourceId: caller.siteId,
  };
  await recordSitePlatformUsageInTransaction(
    tx,
    { accountId: grant.accountId, workspaceId: grant.workspaceId },
    { refreshStorage: true },
  );
  if (kind === "upload") {
    await recordUsageEvent(tx, {
      ...common,
      eventType: "site_data.file_upload_bytes",
      quantity: summary.bytesWritten,
      unit: "byte",
      idempotencyKey: `site_data.file_upload_bytes:${usageId}`,
    });
    return;
  }
  await recordUsageEvent(tx, {
    ...common,
    eventType: "site_data.write",
    quantity: summary.operations,
    unit: "operation",
    idempotencyKey: `site_data.write:${usageId}`,
  });
  if (summary.bytesWritten > 0)
    await recordUsageEvent(tx, {
      ...common,
      eventType: "site_data.write_bytes",
      quantity: summary.bytesWritten,
      unit: "byte",
      idempotencyKey: `site_data.write_bytes:${usageId}`,
    });
}

// --- files -----------------------------------------------------------------

const FILE_TYPES: RegExp[] = [
  /^image\/(png|jpeg|gif|webp|avif)$/u,
  /^application\/pdf$/u,
  /^text\/(plain|csv|markdown)$/u,
  /^application\/json$/u,
  /^audio\/(mpeg|mp4|ogg|wav|webm|aac)$/u,
  /^video\/(mp4|webm|ogg|quicktime)$/u,
  /^application\/zip$/u,
  /^application\/vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)$/u,
  /^application\/octet-stream$/u,
];

const SIGNATURES: Array<[RegExp, (bytes: Uint8Array) => boolean]> = [
  [/^image\/png$/u, (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  [/^image\/jpeg$/u, (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  [/^image\/gif$/u, (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46],
  [
    /^image\/webp$/u,
    (b) => b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57,
  ],
  [/^application\/pdf$/u, (b) => b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46],
];

/** Normalize and check a declared upload type; images and PDFs must match their bytes. */
export function siteDataFileContentType(
  declared: string | null | undefined,
  bytes: Uint8Array,
): string {
  const essence = (declared || "application/octet-stream").split(";", 1)[0]!.trim().toLowerCase();
  if (!FILE_TYPES.some((pattern) => pattern.test(essence)))
    throw new SiteDataError(
      "validation",
      "This file type is not supported. Use an image, PDF, text, CSV, JSON, audio, video, Office or zip file.",
      { contentType: essence },
    );
  for (const [pattern, matches] of SIGNATURES)
    if (pattern.test(essence) && !matches(bytes))
      throw new SiteDataError("validation", "The file's contents do not match its type", {
        contentType: essence,
      });
  return essence;
}

export function siteDataFileName(name: string | null | undefined): string {
  const cleaned = (name ?? "")
    .replace(/[\u0000-\u001f\u007f/\\]/gu, "")
    .trim()
    .slice(0, 255);
  if (!cleaned) throw new SiteDataError("validation", "Give the file a name");
  return cleaned;
}

export function siteDataObjectKey(workspaceId: string, siteId: string, fileId: string): string {
  return `workspaces/${workspaceId}/site-data/${siteId}/files/${fileId}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
