import { type SQL, sql } from "drizzle-orm";
import {
  SITE_DATA_MAX_FILTER_STRING,
  SITE_DATA_MAX_IN_VALUES,
  parseSiteDataPath,
} from "../site-data-policy";
import { validationError } from "./errors";
import { UUID } from "./rows";
import { nowIsoPlus, nowPlus, siteDataNowOffsetMs } from "./support";
import {
  type SiteDataCaller,
  type SiteDataCollection,
  type SiteDataFilter,
  type SiteDataSort,
  pathLiteral,
} from "./types";

// --- query building --------------------------------------------------------

type SortKey = {
  field: string;
  direction: "asc" | "desc";
  expr: SQL;
  cursor: (value: unknown) => SQL;
};

const ISO_TIMESTAMP =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}(:?\d{2})?)?$/u;

export function cursorTimestamp(value: unknown): SQL {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value))
    throw validationError("Invalid cursor for this query");
  return sql`${value}::timestamptz`;
}

const SYSTEM_SORTS: Readonly<Record<string, { expr: SQL; cast: (value: unknown) => SQL }>> =
  Object.freeze(
    Object.assign(
      Object.create(null) as Record<string, { expr: SQL; cast: (value: unknown) => SQL }>,
      {
        $createdAt: { expr: sql`r.created_at`, cast: cursorTimestamp },
        $updatedAt: { expr: sql`r.updated_at`, cast: cursorTimestamp },
        $key: {
          expr: sql`(coalesce(r.record_key, '') collate "C")`,
          cast: (value: unknown) => {
            if (typeof value !== "string") throw validationError("Invalid cursor for this query");
            return sql`(${value}::text collate "C")`;
          },
        },
        $version: {
          expr: sql`r.version`,
          cast: (value: unknown) => {
            if (
              typeof value !== "number" ||
              !Number.isInteger(value) ||
              value < 0 ||
              value > 2 ** 31
            )
              throw validationError("Invalid cursor for this query");
            return sql`${value}::integer`;
          },
        },
      },
    ),
  );

export function sortKey(sort: SiteDataSort): SortKey {
  const direction = sort.direction === "desc" ? "desc" : "asc";
  if (typeof sort.field !== "string") throw validationError("Each sort needs a field");
  const system = Object.hasOwn(SYSTEM_SORTS, sort.field) ? SYSTEM_SORTS[sort.field] : undefined;
  if (system) return { field: sort.field, direction, expr: system.expr, cursor: system.cast };
  if (sort.field.startsWith("$")) throw validationError(`Cannot sort by ${sort.field}`);
  const segments = parseSiteDataPath(sort.field);
  if (!segments) throw validationError(`Invalid sort field: ${sort.field}`);
  return {
    field: sort.field,
    direction,
    expr: sql`coalesce(r.data #> ${pathLiteral(segments)}::text[], 'null'::jsonb)`,
    cursor: (value) => sql`${JSON.stringify(value ?? null)}::jsonb`,
  };
}

export function encodeCursor(signature: string, values: unknown[], id: string): string {
  return Buffer.from(JSON.stringify({ s: signature, v: values, id }), "utf8").toString("base64url");
}

export function decodeCursor(cursor: string, signature: string): { v: unknown[]; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
      s?: unknown;
      v?: unknown;
      id?: unknown;
    };
    if (
      parsed.s === signature &&
      Array.isArray(parsed.v) &&
      typeof parsed.id === "string" &&
      UUID.test(parsed.id)
    )
      return { v: parsed.v, id: parsed.id };
  } catch {
    // fall through
  }
  throw validationError("Invalid cursor for this query");
}

function compare(op: "gt" | "gte" | "lt" | "lte"): SQL {
  return sql.raw(op === "gt" ? ">" : op === "gte" ? ">=" : op === "lt" ? "<" : "<=");
}

function requireScalar(filter: SiteDataFilter): string | number {
  if (typeof filter.value === "number" && Number.isFinite(filter.value)) return filter.value;
  if (typeof filter.value === "string") return filter.value;
  throw validationError(`${filter.op} on ${filter.field} needs a number or string`);
}

/** Bound what a filter may carry: short strings, short lists, small JSON values. */
export function assertFilterValue(filter: SiteDataFilter): void {
  const check = (value: unknown) => {
    if (typeof value === "string" && value.length > SITE_DATA_MAX_FILTER_STRING)
      throw validationError(
        `Filter values on ${filter.field} are at most ${SITE_DATA_MAX_FILTER_STRING} characters`,
      );
    if (
      value !== null &&
      typeof value === "object" &&
      JSON.stringify(value).length > SITE_DATA_MAX_FILTER_STRING
    )
      throw validationError(
        `Filter values on ${filter.field} are at most ${SITE_DATA_MAX_FILTER_STRING} characters of JSON`,
      );
  };
  if (Array.isArray(filter.value) && filter.op === "in") {
    if (filter.value.length > SITE_DATA_MAX_IN_VALUES)
      throw validationError(
        `in on ${filter.field} needs an array of at most ${SITE_DATA_MAX_IN_VALUES}`,
      );
    for (const item of filter.value) check(item);
    return;
  }
  check(filter.value);
}

function systemFilter(caller: SiteDataCaller, filter: SiteDataFilter): SQL {
  const field = filter.field;
  const op = filter.op;
  const list = (cast: (value: unknown) => SQL): SQL => {
    if (!Array.isArray(filter.value) || filter.value.length > SITE_DATA_MAX_IN_VALUES)
      throw validationError(`in on ${field} needs an array of at most ${SITE_DATA_MAX_IN_VALUES}`);
    if (filter.value.length === 0) return sql`false`;
    return sql.join(
      filter.value.map((value) => cast(value)),
      sql`, `,
    );
  };
  if (field === "$id") {
    const cast = (value: unknown) => {
      if (typeof value !== "string" || !UUID.test(value))
        throw validationError("$id filters need record ids");
      return sql`${value}::uuid`;
    };
    if (op === "eq") return sql`r.id = ${cast(filter.value)}`;
    if (op === "ne") return sql`r.id <> ${cast(filter.value)}`;
    if (op === "in")
      return Array.isArray(filter.value) && filter.value.length === 0
        ? sql`false`
        : sql`r.id in (${list(cast)})`;
    throw validationError(`$id supports eq, ne and in`);
  }
  if (field === "$owner") {
    const cast = (value: unknown) => {
      if (typeof value !== "string") throw validationError("$owner filters need principals");
      return sql`${value === "me" ? caller.principal : value}::text`;
    };
    if (op === "eq") return sql`r.owner_principal = ${cast(filter.value)}`;
    if (op === "ne") return sql`r.owner_principal <> ${cast(filter.value)}`;
    if (op === "in")
      return Array.isArray(filter.value) && filter.value.length === 0
        ? sql`false`
        : sql`r.owner_principal in (${list(cast)})`;
    throw validationError(`$owner supports eq, ne and in`);
  }
  if (field === "$key") {
    if (op === "exists")
      return filter.value === false ? sql`r.record_key is null` : sql`r.record_key is not null`;
    const cast = (value: unknown) => {
      if (typeof value !== "string") throw validationError("$key filters need strings");
      return sql`${value}::text`;
    };
    if (op === "eq") return sql`r.record_key = ${cast(filter.value)}`;
    if (op === "ne") return sql`r.record_key is distinct from ${cast(filter.value)}`;
    if (op === "in")
      return Array.isArray(filter.value) && filter.value.length === 0
        ? sql`false`
        : sql`r.record_key in (${list(cast)})`;
    if (op === "contains")
      return sql`strpos(lower(coalesce(r.record_key, '')), lower(${cast(filter.value)})) > 0`;
    return sql`(r.record_key collate "C") ${compare(op)} (${cast(filter.value)} collate "C")`;
  }
  if (field === "$createdAt" || field === "$updatedAt" || field === "$version") {
    const column =
      field === "$createdAt"
        ? sql`r.created_at`
        : field === "$updatedAt"
          ? sql`r.updated_at`
          : sql`r.version`;
    const cast = (value: unknown) => {
      if (field === "$version") {
        if (typeof value !== "number" || !Number.isInteger(value))
          throw validationError("$version filters need integers");
        return sql`${value}::integer`;
      }
      const offset = siteDataNowOffsetMs(value);
      if (offset !== null) return nowPlus(offset);
      if (typeof value !== "string" || !ISO_TIMESTAMP.test(value))
        throw validationError(`${field} filters need ISO timestamps or $now`);
      return sql`${value}::timestamptz`;
    };
    if (op === "eq") return sql`${column} = ${cast(filter.value)}`;
    if (op === "ne") return sql`${column} <> ${cast(filter.value)}`;
    if (op === "in")
      return Array.isArray(filter.value) && filter.value.length === 0
        ? sql`false`
        : sql`${column} in (${list(cast)})`;
    if (op === "gt" || op === "gte" || op === "lt" || op === "lte")
      return sql`${column} ${compare(op)} ${cast(filter.value)}`;
    throw validationError(`${field} supports eq, ne, in, gt, gte, lt and lte`);
  }
  throw validationError(`Unknown system field: ${field}`);
}

function dataFilter(collection: SiteDataCollection, filter: SiteDataFilter): SQL {
  const segments = parseSiteDataPath(filter.field);
  if (!segments) throw validationError(`Invalid field: ${filter.field}`);
  const path = pathLiteral(segments);
  const value = sql`(r.data #> ${path}::text[])`;
  const json = (input: unknown) => {
    if (input === undefined) throw validationError(`${filter.op} on ${filter.field} needs a value`);
    return sql`${JSON.stringify(input)}::jsonb`;
  };
  const containment = (input: unknown): SQL | null => {
    if (input === null || typeof input === "object") return null;
    let nested: unknown = input;
    for (const segment of [...segments].reverse()) nested = { [segment]: nested };
    return sql`r.data @> ${JSON.stringify(nested)}::jsonb`;
  };
  const indexed = collection.indexedFields.includes(filter.field);
  switch (filter.op) {
    case "eq": {
      if (filter.value === null) return sql`(${value} is null or ${value} = 'null'::jsonb)`;
      const prefilter = containment(filter.value);
      return prefilter
        ? sql`(${prefilter} and ${value} = ${json(filter.value)})`
        : sql`${value} = ${json(filter.value)}`;
    }
    case "ne":
      return sql`${value} is distinct from ${json(filter.value)}`;
    case "in": {
      if (!Array.isArray(filter.value) || filter.value.length > SITE_DATA_MAX_IN_VALUES)
        throw validationError(
          `in on ${filter.field} needs an array of at most ${SITE_DATA_MAX_IN_VALUES}`,
        );
      if (filter.value.length === 0) return sql`false`;
      return sql`${value} in (${sql.join(
        filter.value.map((item) => json(item)),
        sql`, `,
      )})`;
    }
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const scalar = requireScalar(filter);
      const offset = siteDataNowOffsetMs(scalar);
      if (offset !== null)
        return sql`((case when jsonb_typeof(${value}) = 'string' then ${value} #>> '{}' end) collate "C") ${compare(filter.op)} (${nowIsoPlus(offset)} collate "C")`;
      if (typeof scalar === "number") {
        const exact = sql`(case when jsonb_typeof(${value}) = 'number' then (${value} #>> '{}')::numeric end) ${compare(filter.op)} ${scalar}::numeric`;
        return indexed
          ? sql`(exists (select 1 from site_data_record_values v where v.record_id = r.id
              and v.kind = 'index' and v.collection_id = r.collection_id and v.name = ${filter.field}
              and v.value_num ${compare(filter.op)} ${scalar}::double precision) and ${exact})`
          : exact;
      }
      return sql`((case when jsonb_typeof(${value}) = 'string' then ${value} #>> '{}' end) collate "C") ${compare(filter.op)} (${scalar}::text collate "C")`;
    }
    case "contains": {
      if (filter.value === undefined)
        throw validationError(`contains on ${filter.field} needs a value`);
      const element = sql`${value} @> jsonb_build_array(${json(filter.value)})`;
      if (typeof filter.value === "string")
        return sql`((jsonb_typeof(${value}) = 'array' and ${element})
          or (jsonb_typeof(${value}) = 'string' and strpos(lower(${value} #>> '{}'), lower(${filter.value}::text)) > 0))`;
      return sql`(jsonb_typeof(${value}) = 'array' and ${element})`;
    }
    case "exists":
      return filter.value === false ? sql`${value} is null` : sql`${value} is not null`;
    default:
      throw validationError(`Unknown filter operator: ${String((filter as SiteDataFilter).op)}`);
  }
}

/** One query filter as SQL on the record alias `r`. */
export function compileFilter(
  caller: SiteDataCaller,
  collection: SiteDataCollection,
  filter: SiteDataFilter,
): SQL {
  return filter.field.startsWith("$")
    ? systemFilter(caller, filter)
    : dataFilter(collection, filter);
}

/**
 * Badge filters never read the caller (`$owner: "me"` is refused) and only
 * read a collection's indexed fields, which change the plan, not the result.
 */
export const BADGE_FILTER_CALLER = { principal: "" } as SiteDataCaller;
