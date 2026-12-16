type Json = Record<string, unknown>;

const INT64_KEYS = [
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "minProperties",
  "maxProperties",
] as const;
const FORMATS: Record<string, ReadonlySet<string>> = {
  STRING: new Set(["enum", "date-time"]),
  NUMBER: new Set(["float", "double"]),
  INTEGER: new Set(["int32", "int64"]),
};
const MAX_DEPTH = 32;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(root: Json, ref: string): unknown {
  const match = /^#\/(\$defs|definitions)\/([^/]+)$/u.exec(ref);
  if (!match) return undefined;
  const table = root[match[1]!];
  const name = decodeURIComponent(match[2]!).replaceAll("~1", "/").replaceAll("~0", "~");
  return isRecord(table) ? table[name] : undefined;
}

function typesOf(schema: Json): { types: string[]; nullable: boolean } {
  const raw = Array.isArray(schema.type)
    ? schema.type
    : typeof schema.type === "string"
      ? [schema.type]
      : [];
  const types = raw.filter((type): type is string => typeof type === "string");
  return {
    types: [...new Set(types.filter((type) => type !== "null").map((type) => type.toUpperCase()))],
    nullable: types.includes("null"),
  };
}

/**
 * A JSON Schema tool definition as the Gemini Schema object the official CLI
 * sends in `functionDeclarations[].parameters`: upper-case types, `nullable`,
 * `anyOf` for unions, string `enum`s, sorted `properties`, and int64 limits
 * encoded as decimal strings. Keywords Gemini's Schema does not define
 * (additionalProperties, $schema, patterns, defaults, const objects) are left
 * out; the tool still validates its arguments itself.
 */
export function geminiSchema(
  schema: unknown,
  root?: Json,
  depth = 0,
  seen = new Set<string>(),
): Json {
  if (!isRecord(schema) || depth > MAX_DEPTH) return {};
  const top = root ?? schema;
  if (typeof schema.$ref === "string") {
    if (seen.has(schema.$ref)) return { type: "OBJECT" };
    const target = resolveRef(top, schema.$ref);
    const next = new Set(seen).add(schema.$ref);
    const { $ref: _ref, ...rest } = schema;
    return geminiSchema(isRecord(target) ? { ...target, ...rest } : rest, top, depth + 1, next);
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length) {
    const { allOf, ...rest } = schema;
    const merged: Json = { ...rest };
    for (const member of allOf) {
      if (!isRecord(member)) continue;
      const resolved =
        typeof member.$ref === "string" ? (resolveRef(top, member.$ref) ?? member) : member;
      if (!isRecord(resolved)) continue;
      for (const [key, value] of Object.entries(resolved)) {
        if (key === "properties" && isRecord(value))
          merged.properties = {
            ...(isRecord(merged.properties) ? merged.properties : {}),
            ...value,
          };
        else if (key === "required" && Array.isArray(value))
          merged.required = [
            ...new Set([...(Array.isArray(merged.required) ? merged.required : []), ...value]),
          ];
        else if (!(key in merged)) merged[key] = value;
      }
    }
    return geminiSchema(merged, top, depth + 1, seen);
  }
  const union = Array.isArray(schema.anyOf)
    ? schema.anyOf
    : Array.isArray(schema.oneOf)
      ? schema.oneOf
      : null;
  if (union) {
    const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = schema;
    let nullable = false;
    const variants: Json[] = [];
    for (const member of union) {
      if (isRecord(member) && (member.type === "null" || member.const === null)) {
        nullable = true;
        continue;
      }
      variants.push(geminiSchema(member, top, depth + 1, seen));
    }
    const base = geminiSchema(rest, top, depth + 1, seen);
    if (variants.length === 1) {
      const only = { ...variants[0], ...base };
      return nullable ? ordered({ ...only, nullable: true }) : ordered(only);
    }
    return ordered({
      ...base,
      ...(nullable ? { nullable: true } : {}),
      ...(variants.length ? { anyOf: variants } : {}),
    });
  }
  const { types, nullable: typeNullable } = typesOf(schema);
  let nullable = typeNullable || schema.nullable === true;
  let enumValues: string[] | undefined;
  if (Array.isArray(schema.enum)) {
    if (schema.enum.includes(null)) nullable = true;
    const values = schema.enum.filter((value) => value !== null);
    if (values.length && values.every((value) => typeof value === "string"))
      enumValues = values as string[];
  } else if (typeof schema.const === "string") enumValues = [schema.const];
  let type = types.length === 1 ? types[0] : undefined;
  if (!type && enumValues) type = "STRING";
  if (!type && types.length === 0) {
    if (isRecord(schema.properties)) type = "OBJECT";
    else if (schema.items !== undefined) type = "ARRAY";
  }
  if (types.length > 1) {
    const { type: _type, ...rest } = schema;
    return ordered({
      ...(nullable ? { nullable: true } : {}),
      anyOf: types.map((member) =>
        geminiSchema({ ...rest, type: member.toLowerCase() }, top, depth + 1, seen),
      ),
    });
  }
  const out: Json = {};
  if (type) out.type = type;
  if (type && typeof schema.format === "string" && FORMATS[type]?.has(schema.format))
    out.format = schema.format;
  if (typeof schema.title === "string") out.title = schema.title;
  if (typeof schema.description === "string") out.description = schema.description;
  if (nullable) out.nullable = true;
  if (enumValues && (type === "STRING" || !type)) out.enum = enumValues;
  if (type === "ARRAY") {
    const items = Array.isArray(schema.items) ? schema.items[0] : schema.items;
    out.items = geminiSchema(items ?? {}, top, depth + 1, seen);
  }
  if (type === "OBJECT" && isRecord(schema.properties)) {
    const properties: Json = {};
    for (const key of Object.keys(schema.properties).sort())
      properties[key] = geminiSchema(schema.properties[key], top, depth + 1, seen);
    out.properties = properties;
    if (Array.isArray(schema.required)) {
      const required = schema.required.filter(
        (key): key is string => typeof key === "string" && Object.hasOwn(properties, key),
      );
      if (required.length) out.required = [...new Set(required)];
    }
  }
  for (const key of INT64_KEYS) {
    const value = schema[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      out[key] = String(value);
  }
  const minimum =
    typeof schema.minimum === "number"
      ? schema.minimum
      : typeof schema.exclusiveMinimum === "number"
        ? schema.exclusiveMinimum
        : undefined;
  const maximum =
    typeof schema.maximum === "number"
      ? schema.maximum
      : typeof schema.exclusiveMaximum === "number"
        ? schema.exclusiveMaximum
        : undefined;
  if ((type === "NUMBER" || type === "INTEGER") && minimum !== undefined) out.minimum = minimum;
  if ((type === "NUMBER" || type === "INTEGER") && maximum !== undefined) out.maximum = maximum;
  return out;
}

const ORDER = [
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "enum",
  "items",
  "properties",
  "required",
  "anyOf",
  ...INT64_KEYS,
  "minimum",
  "maximum",
];

function ordered(schema: Json): Json {
  const out: Json = {};
  for (const key of ORDER) if (key in schema) out[key] = schema[key];
  return out;
}
